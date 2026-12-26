import { createMaintenance } from './maintenance.ts';
import type { ExitMode } from './exitWork.ts';
import type { app } from 'electron';
import type { UpdateStatus } from '../../shared/update-status.ts';
import type { AppUpdater } from 'electron-updater';

import { classifyTrackingError } from '../../shared/tracking-config.ts';
import type { UpdateEvent } from './updateTracking.ts';

// Electron broadcasts confirmed WM_ENDSESSION to all surviving windows.
// The workspace may already be gone. A query alone can still be cancelled.
export function onWindowsSessionEnd(application: typeof app, end: () => void) {
  application.on('browser-window-created', (_, win) => win.once('session-end', end));
}

export function updateErrorCategory(error: unknown): Extract<UpdateStatus, { failure: string }>['failure'] {
  const { code, message, statusCode } = (error ?? {}) as NodeJS.ErrnoException & { statusCode?: number };
  // builder-util-runtime's full download path puts the HTTP status only in
  // the message. Match its envelope before inspecting any URL or reason text.
  if (typeof message === 'string' && /^Cannot download "https?:\/\/[^"]+", status [45]\d\d:/.test(message)) return 'network';
  const detail = `${code ?? ''} ${typeof error === 'string' ? error : message ?? ''}`;
  if (/checksum|sha(?:2|256|512).*mismatch|digest mismatch/i.test(detail)) return 'checksum';
  if (/signature|code ?sign|not signed|unsigned|signed incorrectly/i.test(detail)) return 'signature';
  if (/\b(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO)\b|no space|disk full|out of space/i.test(detail)) return 'disk';
  if (statusCode || /ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENET|EHOST|ERR_(?:PROXY|INTERNET|TUNNEL|CONNECTION|NETWORK|NAME_NOT_RESOLVED)|net::ERR_|offline|http error|socket hang up/i.test(detail)) return 'network';
  return ['network', 'timeout'].includes(classifyTrackingError(error)) ? 'network' : 'other';
}

export function failure(error?: unknown) {
  return { outcome: 'failure', error_category: updateErrorCategory(error) } as const;
}

export type Updater = Pick<AppUpdater, 'logger' | 'allowDowngrade' | 'autoDownload' | 'autoInstallOnAppQuit' | 'disableWebInstaller' |
  'allowPrerelease' | 'isUpdateSupported' | 'setFeedURL' | 'once' | 'on' | 'checkForUpdates' | 'quitAndInstall'> & {
  readonly netSession?: { closeAllConnections?: () => Promise<void> };
};

export function busyCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EBUSY' || code === 'ERROR_SHARING_VIOLATION' ? code : undefined;
}

function installFailure(error: unknown) {
  return busyCode(error)
    ? { outcome: 'failure', error_category: 'file_busy' } as const : failure(error);
}

interface InstallTracking {
  platform?: NodeJS.Platform;
  beforeRestart?: (version: string) => void;
  report: (event: UpdateEvent, afterStop?: boolean) => void;
  flush: () => Promise<unknown> | undefined;
  flushFailure?: () => Promise<unknown> | undefined;
  staged: () => { updater: Updater; target: string } | undefined;
}

export type QuitGuard = () => Promise<boolean>;

export type InstallPreparation =
  | { status: 'ready' | 'withdrawn' | 'move' | 'cancelled' }
  | { status: 'offline' | 'failed'; error: unknown };

export function createShutdown(
  stop: () => Promise<void>,
  quit: (automatic?: ReturnType<InstallTracking['staged']> | null, rejected?: (error: unknown) => void) => void,
  showInstallError: (reason?: InstallPreparation['status']) => void, tracking?: InstallTracking,
  prepareInstall?: (mode: 'quit' | 'restart', beforeNative?: QuitGuard) => Promise<InstallPreparation>,
  protect?: (mode: ExitMode) => Promise<false | (() => void | Promise<void>)>,
  maintenance = createMaintenance(),
) {
  let quitRequested = false;
  let checking: ReturnType<typeof check> | undefined;
  let state: 'running' | 'stopping' | 'stopped' = 'running';

  // Once the service has stopped there is no later pre-quit drain and no
  // install marker for a failed preflight. Flush only the tracking queue.
  async function drainFailure() {
    if (!tracking) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1250); }),
        tracking.flushFailure ? tracking.flushFailure() : tracking.flush(),
      ]);
    } catch {
      console.warn('quit_update_failure_flush_failed');
    } finally {
      clearTimeout(timer);
    }
  }

  // A native handoff can throw, emit an error, or do both. Preserve the
  // first cause before recovery starts another copy of the application.
  function watchHandoff(updater: Updater, target: string, mode: 'quit' | 'startup') {
    let reported = false;
    const reject = (error: unknown) => {
      if (reported) return;
      reported = true;
      tracking?.report({ type: 'install_finished', target, mode, ...installFailure(error) });
    };
    updater.once('error', reject);
    return reject;
  }

  async function check(mode: ExitMode) {
    try {
      return await protect?.(mode);
    } catch {
      console.warn('shutdown_check_failed');
      return false;
    }
  }

  async function duringShutdown<T>(work: () => Promise<T>) {
    const release = maintenance.reserve();
    if (!release) return;
    try {
      return await work();
    } finally {
      if (state === 'running') release();
    }
  }

  function shutdown(restart?: Updater, version?: string, canQuit?: QuitGuard) {
    if (state === 'running' && !checking) return duringShutdown(() => finish(restart, version, canQuit));
    return Promise.resolve();
  }

  async function finish(restart?: Updater, version?: string, canQuit?: QuitGuard) {
    if (state !== 'running' || checking) return;
    quitRequested = false;
    const mode = restart ? 'restart' : 'quit';
    // Keep launch and recovery live through a cancellable quit prompt. Update
    // preflights still gate activations until they commit or reopen the app.
    if (canQuit || restart) state = 'stopping';
    checking = protect && check(canQuit ? 'automatic' : mode);
    const resume = checking && await checking;
    checking = undefined;
    if (resume === false) {
      state = 'running';
      return 'cancelled' as const;
    }
    state = 'stopping';
    let failed = false;
    let prepared = !prepareInstall;
    let committed = false;
    let armed: ReturnType<InstallTracking['staged']>;
    async function drainAndStop() {
      if (tracking) await tracking.flush();
      await stop();
    }
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      state = 'stopped';
      if (restart) {
        // NSIS also listens for normal quit. A failed restart must not install.
        restart.autoInstallOnAppQuit = false;
        if (version) tracking?.report({ type: 'install_finished', target: version, mode, ...installFailure(error) });
        showInstallError();
        if (committed) return quit(null);
      }
      quit();
    };
    try {
      if (prepareInstall) {
        const target = version ?? tracking?.staged()?.target;
        // Squirrel cannot undo a native handoff. For automatic Mac quits,
        // check for new work after the feed refresh and stop the service
        // before native verification can stage a ZIP.
        const result = await prepareInstall(mode, canQuit && (async () => {
          if (!await canQuit()) return false;
          committed = true; // Stopping aborts supervision even if cleanup rejects.
          await drainAndStop();
          return true;
        }));
        prepared = result.status === 'ready';
        if (!prepared) {
          if (target && 'error' in result && (restart || result.status !== 'offline')) {
            tracking?.report({ type: 'install_finished', target, mode, ...installFailure(result.error) });
            if (committed) await drainFailure();
          }
          if (restart) {
            restart.autoInstallOnAppQuit = false;
            await resume?.();
            state = 'running';
            showInstallError(result.status);
            return;
          }
        }
        if (canQuit && !committed && !quitRequested) {
          await resume?.();
          state = 'running';
          return result.status;
        }
      }
      if (prepared && !restart && tracking?.platform === 'win32') armed = tracking.staged();
      if (!committed) await drainAndStop();
      armed = undefined;
      // A download can finish during shutdown. Use the pinned version, never
      // the metadata from a later scheduled check.
      const staged = restart || !prepared ? undefined : tracking?.staged();
      const target = version ?? staged?.target;
      if (target) tracking?.report({ type: 'install_started', target, mode }, true);

      // Allow the final before-quit from Electron or Squirrel through.
      state = 'stopped';
      if (!restart) {
        const rejected = staged && watchHandoff(staged.updater, staged.target, 'quit');
        if (committed) return quit(staged ?? null, rejected);
        return quit();
      }

      // Squirrel can report an error after quitAndInstall returns.
      committed = true;
      restart.on('error', fail);
      // NSIS needs silent mode plus explicit relaunch. Squirrel ignores both arguments.
      if (version) tracking?.beforeRestart?.(version);
      restart.quitAndInstall(true, true);
    } catch (error) {
      if (armed) {
        // A failed service stop must not let the Windows exit hook start
        // replacing files still held by the old process.
        armed.updater.autoInstallOnAppQuit = false;
        try {
          tracking?.report({ type: 'install_finished', target: armed.target, mode, ...installFailure(error) });
          await drainFailure();
        } catch {
          console.warn('quit_update_failure_flush_failed');
        }
      }
      fail(error);
    }
  }

  async function install(staged: { target: string; updater: Updater }, claim: () => boolean) {
    if (state !== 'running' || checking) return false;
    await tracking?.flush();
    if (state !== 'running' || checking) return false;
    const resume = protect && await check('automatic');
    if (resume === false) return false;
    let claimed = false;
    try {
      claimed = state === 'running' && !checking && claim();
    } finally {
      if (!claimed) await resume?.();
    }
    if (!claimed) return false;
    state = 'stopping';
    const install = { mode: 'startup', target: staged.target } as const;
    try {
      await stop();
    } catch (error) {
      // No install_started receipt exists yet to replay this failure.
      try {
        tracking?.report({ ...install, type: 'install_finished', ...installFailure(error) });
        await tracking?.flush();
      } catch {
        console.warn('startup_update_failure_flush_failed');
      }
      state = 'stopped';
      quit(null);
      return true;
    }
    state = 'stopped';
    tracking?.report({ ...install, type: 'install_started' }, true);
    quit(staged, watchHandoff(staged.updater, staged.target, 'startup'));
    return true;
  }

  return {
    // The startup probe owns a separate, disarmed NSIS client. A failed
    // handoff after stopping the sidecar must reopen the installed version.
    async installOnStartup(staged: { target: string; updater: Updater }, claim: () => boolean) {
      return await duringShutdown(() => install(staged, claim)) ?? false;
    },
    get checking() { return checking; },
    get stopping() { return !!checking || state === 'stopping'; },
    get requested() { return !!checking || state !== 'running'; },
    get active() { return state !== 'running'; },
    quit: (canQuit?: QuitGuard) => shutdown(undefined, undefined, canQuit),
    beforeQuit(event: { preventDefault(): void }) {
      if (state === 'stopped') return;
      event.preventDefault();
      if (state === 'stopping') quitRequested = true;
      void shutdown();
    },
    async restartAndInstall(updater: Updater, version: string) { await shutdown(updater, version); },
  };
}
