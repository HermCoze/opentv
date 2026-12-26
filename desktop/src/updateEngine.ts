import { readDeferral, saveDeferral } from './updateDeferral.ts';
import { checkFailure } from './checkFailure.ts';
import { downloadFailure, type DownloadMode } from './downloadDiagnostics.ts';
import { BRAND } from '../../shared/brand.ts';
import templates from './install-messages.json' with { type: 'json' };
import type { MacLocation } from './macInstall.ts';
import type { UpdateTrigger } from './updateTracking.ts';
import { manualInstaller, requiresUpdate } from './updateFeed.ts';
import { failure, updateErrorCategory, type InstallPreparation, type QuitGuard, type UpdateNotice, type UpdateOptions, type Reminder, type Updater } from './updates.ts';

const RESTART_VERIFY_TIMEOUT_MS = 10_000;
const QUIT_VERIFY_TIMEOUT_MS = 3_000;

const installMessages = Object.fromEntries(Object.entries(templates).map(([locale, { title, detail }]) => [
  locale, { title: title.replace('{app}', BRAND.displayName), detail: detail.replace('{app}', BRAND.displayName) },
]));

function displayVersion(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64) return;
  return /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(value) ? value : undefined;
}

export function createUpdateEngine({
  packaged, channel = 'stable', currentVersion = '', invalidated, changed, required, userData, promptRelease, openExternal, confirmRestart, restartAndInstall,
  showReady, nativeMacUpdater, report, logger, macLocation, status,
  platform = process.platform, arch = process.arch, env = process.env, signed = async () => (await import('./macInstall.ts')).hasDeveloperId(),
  load = async () => (await import('./updateDownloads.ts')).loadUpdater(platform, env, channel),
}: UpdateOptions, manual: () => boolean, retry: (delay: number, trigger: UpdateTrigger) => void, policyPrompt: () => void) {
  let developerId: Promise<boolean> | undefined;
  let updater: Updater | undefined;
  let downloaded: string | undefined;
  let payloads: string | undefined;

  let mode: DownloadMode = 'unobserved';
  let transferred: number | undefined;
  let total: number | undefined;
  let closing = false;
  let nativeHandoff = false;
  let reminded: string | undefined;
  let promptTarget: string | undefined;
  let feedTarget: string | undefined;
  let minimum: string | undefined;
  let background = true;
  let recheckTransfer: (() => void) | undefined;
  let backgroundCheck = false;
  let prompts: ReturnType<typeof import('./updateOffers.ts').createUpdatePrompts> | undefined;
  const enabled = packaged && channel !== 'none';
  const installer = manualInstaller(channel, platform, arch);

  let skipped = readDeferral(userData);
  const deferred = () => Boolean(downloaded && skipped === downloaded && !promptTarget);

  function defer(version: string, prompt: 'banner' | 'restart') {
    if (closing || nativeHandoff || promptTarget || !updater || downloaded !== version || deferred()) return;
    updater.autoInstallOnAppQuit = false;
    skipped = version;
    invalidated?.();
    changed?.();
    report?.({ type: 'prompt_choice', target: version, prompt, choice: 'skip_version' });
    try {
      saveDeferral(userData, version);
    } catch (error) {
      report?.({ type: 'prompt_failed', target: version, prompt, action: 'skip', ...failure(error) });
      return 'deferFailed' as const;
    }
  }

  function belowMinimum(version: string) {
    return minimum && !requiresUpdate(currentVersion, version, minimum);
  }

  function updateRequirement(nextFeed: string | undefined) {
    const target = minimum && (!nextFeed || belowMinimum(nextFeed)) ? minimum : nextFeed;
    if (promptTarget !== target || feedTarget !== nextFeed) {
      feedTarget = nextFeed;
      promptTarget = target;
      changed?.();
    }
  }

  function applyPolicy(next: string | undefined, allowBackground: boolean) {
    if (next !== minimum) reminded = undefined;
    minimum = next;
    background = allowBackground;
    if (!background && backgroundCheck && updater) {
      updater.autoDownload = updater.autoInstallOnAppQuit = false;
    }
    recheckTransfer?.();
    if (!nativeHandoff && downloaded && belowMinimum(downloaded)) invalidate();
    updateRequirement(feedTarget);
  }

  function payloadIdentity(info: { files?: { url: string; sha512: string }[] }) {
    return JSON.stringify(info.files?.map(file => [file.url, file.sha512]));
  }

  function invalidate() {
    if (updater) updater.autoInstallOnAppQuit = false;
    downloaded = undefined;
    payloads = undefined;
    invalidated?.();
    changed?.();
  }

  // Flush idle sockets on the isolated electron-updater partition before each
  // feed check so half-open HTTP/2 connections dropped by upstream/proxy idle
  // timeouts do not stall for Chromium's ~10s PING liveness window.
  function resetUpdaterConnections(client: Updater): Promise<void> | undefined {
    try {
      const session = client.netSession;
      if (typeof session?.closeAllConnections !== 'function') return;
      return Promise.resolve(session.closeAllConnections()).catch(error => {
        logger?.warn?.(`reset_updater_connections_failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } catch (error) {
      logger?.debug?.(`updater_net_session_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }

  // electron-updater coalesces in-flight checks. A timed-out response must
  // never authorize an install requested later. Wait within the same deadline
  // for the old request to settle, then ask for fresh metadata.
  let checking: Promise<void> | undefined;
  function readFeed(client: Updater) {
    const reset = resetUpdaterConnections(client);
    const request = reset ? reset.then(() => client.checkForUpdates()) : client.checkForUpdates();
    const clear = () => { if (checking === next) checking = undefined; };
    const next = request.then(clear, clear);
    checking = next;
    return request;
  }

  // Never hand a ZIP to ShipIt until shutdown. Once Squirrel has staged it,
  // changing autoInstallOnAppQuit cannot withdraw it. NSIS consults this flag
  // from its quit hook, so disarm it while refreshing the feed.
  async function prepareInstall(mode: 'quit' | 'restart' = 'restart', beforeNative?: QuitGuard): Promise<InstallPreparation> {
    closing = true;
    const ready = updater;
    let armed = false;
    let cancelled = false;
    let offline = false;
    let checked = false;
    let location: MacLocation | undefined;
    let reason: 'withdrawn' | 'location' | 'offline' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!ready) return { status: 'withdrawn' };
      ready.autoInstallOnAppQuit = false;
      ready.autoDownload = false;
      ready.allowDowngrade = false;
      if (!downloaded) return { status: 'withdrawn' };
      const timeoutMs = mode === 'restart' ? RESTART_VERIFY_TIMEOUT_MS : QUIT_VERIFY_TIMEOUT_MS;
      const fresh = await Promise.race([
        (async () => {
          if (checking) await checking;
          return offline ? null : readFeed(ready);
        })(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs).unref(); }),
      ]);
      if (!fresh) {
        offline = true;
        reason = 'offline';
        return { status: 'offline', error: new Error('Update check offline') };
      }
      checked = true;
      if (!fresh.isUpdateAvailable || fresh.updateInfo.version !== downloaded || payloadIdentity(fresh.updateInfo) !== payloads) {
        reason = 'withdrawn';
        return { status: 'withdrawn' };
      }
      const floor = (fresh.updateInfo as { minVersion?: unknown }).minVersion;
      const skipOnQuit = (version: string) => mode === 'quit' && version === skipped && !minimum &&
        !requiresUpdate(currentVersion, version, floor);
      if (skipOnQuit(downloaded)) {
        cancelled = true;
        return { status: 'cancelled' };
      }
      if (platform === 'darwin') {
        location = await macLocation?.();
        if (location && location !== 'applications') {
          reason = 'location';
          return { status: 'move' };
        }
        const { verifyMacUpdate } = await import('./macInstall.ts');
        if (beforeNative && !await beforeNative()) {
          cancelled = true;
          return { status: 'cancelled' };
        }
        if (!downloaded || belowMinimum(downloaded)) return { status: 'withdrawn' };
        // The signed minimum can be withdrawn while the sidecar stops.
        if (skipOnQuit(downloaded)) {
          cancelled = true;
          return { status: 'cancelled' };
        }
        nativeHandoff = true;
        if (!await verifyMacUpdate(nativeMacUpdater)) {
          reason = 'withdrawn';
          return { status: 'withdrawn' };
        }
      }
      ready.autoInstallOnAppQuit = true;
      armed = true;
      return { status: 'ready' };
    } catch (error) {
      offline = !checked && updateErrorCategory(error) === 'network';
      if (offline) reason = 'offline';
      return { status: offline ? 'offline' : 'failed', error };
    } finally {
      clearTimeout(timer);
      if (!armed) {
        nativeHandoff = false;
        if (mode === 'restart' || beforeNative) closing = false;
        if (reason && !(mode === 'restart' && reason === 'offline')) report?.({ type: 'install_skipped', target: downloaded, reason, ...(reason === 'location' && { install_location: location }) });
        if (downloaded && !offline && !cancelled) invalidate();
      }
    }
  }

  // A plain relaunch keeps a downloaded update for a later quit. Stop further
  // checks and disarm the NSIS quit hook now, even for a download that is still
  // in progress and finishes during shutdown, so no installer races app.relaunch().
  function prepareRelaunch() {
    closing = true;
    if (updater) updater.autoInstallOnAppQuit = false;
  }

  async function enforce(target: string, move = false, offer?: Reminder['offer']) {
    if (!required || closing) return;
    policyPrompt();
    const reminder = !feedTarget && minimum ? { minimum, offer } : undefined;
    if (reminder && !manual() && reminded === reminder.minimum) return;
    if (downloaded && !belowMinimum(downloaded) && (!reminder || offer === 'restart')) target = downloaded;
    const ready = !move && (reminder ? offer === 'restart' : downloaded === target);
    const choice = reminder || move
      ? await required(target, ready, installer, { reminder, move })
      : await required(target, ready, installer);
    if (reminder && minimum !== reminder.minimum) return;
    if (choice === 'later') {
      reminded = minimum;
      return;
    }
    if (choice === 'quit' || !choice || closing || !promptTarget) return;
    if (choice === 'restart' && updater && downloaded === target) await restartAndInstall(updater, target);
    if (!closing && promptTarget && (!reminder || choice === 'retry')) {
      if (choice === 'retry') retry(1000, 'manual');
      else retry(30_000, 'scheduled');
    }
  }

  async function run(trigger: UpdateTrigger, retrying: boolean): Promise<UpdateNotice | void | 'refresh' | 'transient'> {
    if (!enabled) return 'development';
    const portable = platform === 'win32' && Boolean(env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR);
    const canInstall = (platform === 'darwin' && await (developerId ??= signed())) || (platform === 'win32' && !portable);
    if (!canInstall && !portable && !(platform === 'linux' && env.APPIMAGE)) return promptTarget ? enforce(promptTarget) : 'unsupported';

    const location = platform === 'darwin' ? await macLocation?.() : undefined;
    // An unsupported location blocks the payload, never the minimum-version policy.
    const blocked = location && location !== 'applications';
    if (blocked && downloaded) invalidate();
    backgroundCheck = trigger !== 'manual';
    const paused = () => backgroundCheck && !background;
    const check = { trigger, ...(location && { install_location: location }), metadata_only: !canInstall || Boolean(blocked || downloaded || paused()) };
    report?.({ type: 'check_started', ...check });
    let result;
    try {
      if (!updater) {
        const { restrictDownloads, observeDownloadMode, createUpdatePrompts } = await import('./updateDownloads.ts');
        prompts = createUpdatePrompts({
          userData, promptRelease, openExternal, showReady, confirmRestart, restartAndInstall, installer, report, failure,
          manual, defer, current: target => !closing && !deferred() && downloaded === target,
        });
        updater = await load();
        if (logger) updater.logger = logger;
        updater.on('error', () => {});
        updater.allowPrerelease = channel === 'test';
        updater.on('download-progress', progress => {
          transferred = progress.transferred;
          total = progress.total;
          if (Number.isFinite(progress.percent)) status?.({ percent: Math.max(0, Math.min(100, Math.floor(progress.percent))) });
        });
        if (canInstall) restrictDownloads(updater, platform, arch, displayVersion);
        if (canInstall && updater.logger && report) {
          updater.logger = observeDownloadMode(updater.logger, value => {
            mode = value;
            if (value === 'fallback') {
              transferred = total = undefined;
              status?.({ percent: 0 });
            }
          });
        }
      }
      if (closing) return;
      if (paused()) check.metadata_only = true;
      // NSIS registers its exit hook during download. Mac remains unarmed.
      updater.autoInstallOnAppQuit = !check.metadata_only && platform === 'win32';
      transferred = total = undefined;
      mode = 'unobserved';
      // Channel changes in electron-updater can re-enable downgrades.
      updater.allowDowngrade = false;
      updater.autoDownload = !check.metadata_only;
      result = await readFeed(updater);
    } catch (error) {
      if (updater && !downloaded) updater.autoInstallOnAppQuit = false;
      if (!downloaded || manual()) status?.({ failure: updateErrorCategory(error) });
      const failed = failure(error);
      report?.({ type: 'check_finished', ...check, ...failed, check_failure: checkFailure(error, failed.error_category, !updater) });
      if (promptTarget) return enforce(promptTarget, blocked);
      return 'failed';
    }
    const version = displayVersion(result?.updateInfo?.version);
    const checked = { type: 'check_finished', ...check, target: version } as const;
    if (!result || (result.isUpdateAvailable && !version)) {
      status?.({ failure: 'other' });
      report?.({ ...checked, ...failure(), check_failure: result ? 'manifest_invalid' : 'empty_result' });
    } else {
      report?.({ ...checked, outcome: result.isUpdateAvailable ? 'available' : 'current' });
    }
    if (closing) return;
    if (!result?.isUpdateAvailable) updater.autoInstallOnAppQuit = false;
    if (downloaded && result && (!result.isUpdateAvailable || downloaded !== version || payloadIdentity(result.updateInfo) !== payloads)) {
      invalidate();
      if (result.isUpdateAvailable && version) return 'refresh';
    }
    if (result && version) {
      const floor = (result.updateInfo as { minVersion?: unknown }).minVersion;
      updateRequirement(requiresUpdate(currentVersion, version, floor)
        ? (result.isUpdateAvailable ? version : String(floor)) : undefined);
    }
    if (blocked) {
      if (result?.isUpdateAvailable && version) {
        report?.({ type: 'install_skipped', target: version, reason: 'location', install_location: location });
      }
      if (promptTarget) return enforce(promptTarget, true);
      if (!result || (result.isUpdateAvailable && !version)) return 'failed';
      return result.isUpdateAvailable ? 'move' : 'current';
    }
    if (downloaded) return promptTarget ? enforce(promptTarget, false, result?.isUpdateAvailable ? 'restart' : undefined) : manual() ? prompts!.offerRestart(updater, downloaded) : undefined;
    if (promptTarget && !result?.isUpdateAvailable) return enforce(promptTarget);
    if (!result) return 'failed';
    if (!result.isUpdateAvailable) return 'current';
    if (canInstall && check.metadata_only) {
      const available = version && !belowMinimum(version);
      if (manual() && backgroundCheck && available) return 'refresh';
      return promptTarget ? enforce(promptTarget, false, available ? 'download' : undefined) : undefined;
    }
    if (canInstall) {
      const start = performance.now();
      const metrics = () => ({
        type: 'download_finished', target: version, duration_ms: Math.round(performance.now() - start),
        differential: mode === 'delta', download_mode: mode, download_retry: retrying,
        transferred_bytes: transferred, total_bytes: total,
      } as const);
      let cancelled = false;
      const token = result.cancellationToken;
      try {
        recheckTransfer = () => {
          if (cancelled || (!paused() && (!version || !belowMinimum(version)))) return;
          cancelled = true;
          updater!.autoInstallOnAppQuit = false;
          token?.cancel();
        };
        recheckTransfer();
        report?.({ type: 'download_started', target: version });
        if (!result.downloadPromise) throw new Error('Missing download');
        status?.({ percent: 0 });
        await result.downloadPromise;
        status?.(null);
        report?.({ ...metrics(), outcome: 'success' });
        if (closing) return;
        if (cancelled || !version || belowMinimum(version)) {
          updater.autoInstallOnAppQuit = false;
          if (cancelled && manual() && backgroundCheck && version && !belowMinimum(version)) return 'refresh';
          return promptTarget ? enforce(promptTarget) : undefined;
        }
        downloaded = version;
        if (deferred()) updater.autoInstallOnAppQuit = false;
        payloads = payloadIdentity(result.updateInfo);
        changed?.();
      } catch (error) {
        updater.autoInstallOnAppQuit = false;
        status?.({ failure: updateErrorCategory(error) });
        const detail = cancelled ? 'cancelled' : downloadFailure(error);
        const failed = failure(error);
        report?.({ ...metrics(), ...failed, download_failure: detail });
        if (!promptTarget && !closing && backgroundCheck && background && failed.error_category === 'network' &&
            (detail === 'connection' || detail === 'timeout' || detail === 'http_5xx')) return 'transient';
        if (cancelled && manual() && backgroundCheck && version && !belowMinimum(version)) return 'refresh';
        return promptTarget ? enforce(promptTarget) : 'download';
      } finally {
        recheckTransfer = undefined;
      }
    }
    if (promptTarget) return enforce(promptTarget, false,
      downloaded ? 'restart' : version && !belowMinimum(version) ? 'manual' : undefined);
    if (!version) return 'failed';
    if (canInstall) {
      if (manual()) return prompts!.offerRestart(updater, version);
      if (deferred()) return;
      return prompts!.notifyReady(updater, version);
    }

    return prompts!.offerRelease(version);
  }

  async function check(trigger: UpdateTrigger, retrying = false) {
    try { return await run(trigger, retrying); } finally { backgroundCheck = false; }
  }

  return {
    defer, get deferred() { return deferred(); },
    run: check, prepareInstall, prepareRelaunch, installMessages,
    get cacheBusy() { return Boolean(downloaded || promptTarget || closing); },
    get mandatory() { return Boolean(feedTarget); },
    get closing() { return closing; },
    applyPolicy,
    get staged() {
      return downloaded && updater ? { target: downloaded, updater } : undefined;
    },
  };
}
