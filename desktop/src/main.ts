import { startupLog } from './startup-log.ts';
import { BRAND } from '../../shared/brand.ts';
import type { UpdateStatus } from '../../shared/update-status.ts';
import { resolveProjectsLocation } from '../../server/projects/location.ts';
import { resolveRuntimeStatePath } from '../../server/mcp/runtime-path.ts';
import type { StorageCommand, StorageGroup } from '../../shared/storage-contract.ts';
import { initializeStorage, updateCacheRoot } from './storageLayout.ts';
import { desktopTargetRoute, findActivation, parseLink, parseOpenTargetArgs, type Activation, type DesktopOpenTarget } from './activation.ts';
import { nativeStrings, resolveNativeLocale } from './i18n.ts';
import { API_ENV, desktopEnvironment } from '../../shared/api-environment.ts';
import { mainFrameGuard, isUiUrl, secureWindow } from './window-security.ts';
import { app, session, safeStorage, autoUpdater, BrowserWindow, Notification, dialog, ipcMain, Menu, nativeTheme, powerMonitor, powerSaveBlocker, shell } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopAppInfo, DesktopMenuAction, DesktopPlatform } from './preload.ts';
import { parseUiLocale, type UiLocale } from '../../shared/ui-preferences.ts';
import { isAllowedExternalUrl } from '../../shared/external-urls.ts';
import type { UpdateChannel } from './updatePolicy.ts';
import type { createDesktopUpdates } from './updates.ts';
import { protectExit } from './exitWork.ts';
import { createShutdown, onWindowsSessionEnd, updateErrorCategory } from './shutdown.ts';
import { prepareInstallUnlessRelaunching, stopThenRelaunch, type PendingRelaunch } from './relaunch.ts';
import { toastRequest, updateReadiness } from './updateActivation.ts';
import { createDesktopTracker } from './desktopTracking.ts';
import { createSessionHealth } from './sessionHealth.ts';
import { splashUrl, startupPaths } from './startup.ts';
import { startMemorySampler } from './memory-sampler.ts';
import { cacheController } from './compile-cache.ts';
import type { createUpdateTracking } from './updateTracking.ts';
import type { UpdateBanner } from './updateBanner.ts';
import { draftHandler } from './canvasDraftFrame.ts';
import type { guardCanvasLeave } from './canvasLeave.ts';
import { startDiagnostics } from './observability.ts';
import { resolveIsolatedDesktopHome } from '../../server/config-path.ts';
import { desktopLocaleFallback, pinFirstLocale, resolveDesktopConfigPath, readPersistedDesktopPreferences, resolveDesktopStartupTheme } from './preferences.ts';
import { desktopRecovery } from './desktopRecovery.ts';
import { DesktopSidecarManager } from './sidecar.ts';
import type { PermissionIpcHost } from './permissionGuide.ts';

// OpenSkydive permission code stays out of the startup bundle.
type PermissionGuide = typeof import('./permissionGuide.ts');
let permissionGuide: Promise<PermissionGuide> | undefined;
let guideModule: PermissionGuide | undefined;
const loadPermissionGuide = () => permissionGuide ??= import('./permissionGuide.ts').then(mod => guideModule = mod);

// Keep the launch setting for sidecar restarts. Remove it before Electron
// creates windows or the main process starts any other children.
const extraCa = process.env.OPENTV_EXTRA_CA_CERTS;
delete process.env.OPENTV_EXTRA_CA_CERTS;

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const platform: DesktopPlatform = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
const candidate = desktopEnvironment?.candidate;
declare const __OPENTV_UPDATE_CHANNEL__: UpdateChannel;
const updateChannel = typeof __OPENTV_UPDATE_CHANNEL__ === 'undefined' ? 'none' : __OPENTV_UPDATE_CHANNEL__;

// Pin the 0.1.0 profile before the singleton lock, session or updater can read it.
const isolated = Boolean(candidate) || updateChannel === 'test';
const profileName = isolated ? BRAND.internal.candidateProfileName : BRAND.internal.profileName;
const profile = path.join(app.getPath('appData'), profileName);
const crashDumps = path.join(profile, 'Crashpad');
const logs = platform === 'darwin'
  ? path.join(app.getPath('home'), 'Library', 'Logs', profileName)
  : path.join(profile, 'logs');
// Recursive creation also prepares the profile on first launch.
mkdirSync(crashDumps, { recursive: true, mode: 0o700 });
try { mkdirSync(logs, { recursive: true, mode: 0o700 }); } catch { /* fail-open: logging is best effort. */ }
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('crashDumps', crashDumps);
if (existsSync(logs)) app.setPath('logs', logs);

// Electron 43 takes the macOS Keychain service and Linux password store name
// from app.name during PostCreateMainMessageLoop, before ready.
if (platform !== 'win32') app.setName(profileName);
if (platform === 'win32' && app.isPackaged) app.setAppUserModelId(isolated ? 'io.opentv.desktop.candidate' : 'io.opentv.desktop');

// SSE and video ranges can occupy all six HTTP/1.1 slots on the app origin.
app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1,localhost');
const initialArgs = process.argv.slice(1);
const toastLaunch = platform === 'win32' ? toastRequest(initialArgs) : undefined;
const singleLock = toastLaunch ? app.requestSingleInstanceLock(toastLaunch) : app.requestSingleInstanceLock();
// Only an existing instance can own this card. Exit after forwarding even
// if we acquired the lock, before creating a sidecar, window or updater.
if (!singleLock || toastLaunch) {
  app.quit();
  process.exit(0);
}

const { appRoot, resolveDesktopIconPath } = startupPaths(srcDir, app.isPackaged ? process.resourcesPath : undefined);
const env = process.env;
const isolatedHome = resolveIsolatedDesktopHome(desktopEnvironment);
const location = resolveProjectsLocation(env, { baseDir: appRoot, configHome: isolatedHome });
if (!location.ok) {
  dialog.showErrorBox(BRAND.displayName, location.message);
  process.exit(1);
}
const projectsDir = location.dir;
const updateCache = app.isPackaged && updateCacheRoot(os.homedir(), platform, updateChannel, env);
// Gate all window requests during the probe, including second-instance and sidecar focus.
let startupProbe = platform === 'win32' && !!updateCache && existsSync(path.join(updateCache, 'pending', 'update-info.json'));
let startupInterrupted = false;
let closeTransition: (() => void) | undefined;
const storage = initializeStorage({
  updates: updateCache ? { root: updateCache, canClean: () => updates?.canCleanCache() ?? false, reserve: () => updates!.reserveCache() } : undefined,
  home: os.homedir(), temp: os.tmpdir(), profile, logs,
  projects: projectsDir, projectsConfigPath: location.configPath,
  cache: path.resolve(appRoot, env.OPENTV_TEMPLATE_CACHE_DIR?.trim() || path.join(os.homedir(), '.opentv', 'cache'),
    API_ENV === 'test' ? 'test' : '.'),
  runtime: resolveRuntimeStatePath(),
});

let relaunchRoute: string | undefined;
let relaunch: typeof import('./updateRelaunch.ts') | undefined;
let pendingOpenTarget: DesktopOpenTarget | null = parseOpenTargetArgs(initialArgs);

const warmProfile = existsSync(path.join(profile, 'Preferences')), hadStorage = warmProfile || existsSync(path.join(profile, 'Local Storage'));
const isCandidate = Boolean(candidate) || updateChannel !== 'stable';
const tracker = app.isPackaged ? createDesktopTracker(appRoot, app.getVersion(), isolatedHome) : undefined;
let startupFailed = false;
let shutdown: ReturnType<typeof createShutdown>;
const configPath = resolveDesktopConfigPath({ candidateHome: isolatedHome, apiEnv: API_ENV, appRoot, env: process.env });
const diagnostics = startDiagnostics({
  tracker, logs, crashDumps, dist: srcDir, config: configPath, channel: isCandidate ? 'candidate-' + API_ENV : 'stable',
  locale: currentLocale, window: () => mainWindow, stopping: () => startupFailed || !!shutdown?.active,
  archive: client => sidecar.archive(client),
});
const boot = startupLog(diagnostics.logger);
app.on('quit', boot.close);
const cache = cacheController(profile, app.getVersion(), srcDir, appRoot, env, boot.record, boot.cacheFailed, app.isPackaged);
app.on('will-quit', cache.stop);
let refreshTaskProgress: (() => void) | undefined;
const sidecar: DesktopSidecarManager = new DesktopSidecarManager({
  extraCa, storage: safeStorage, cacheDir: cache.sidecar,
  diagnostics: { ...diagnostics.sidecar, startup: boot.message },
  onSpawn: child => {
    boot.mark('sidecar_spawn');
    const pending: unknown[] = [];
    const start = (message: { type?: string }) => {
      if (message?.type !== 'opentv:activity') return;
      // Keep the first burst in order until the watcher takes over the IPC channel.
      pending.push(message);
      if (pending.length > 1) return;
      void import('./taskActivity.ts').then(({ watchTasks }) => {
        child.off('message', start);
        if (!child.connected) return;
        refreshTaskProgress = watchTasks(child, powerSaveBlocker, Notification, () => mainWindow, () => {
          if (shutdown.active) return;
          if (mainWindow) focusMainWindow(mainWindow);
          else void openMainWindow();
        }, currentLocale, pending);
      }).catch(() => {
        child.off('message', start);
        console.warn('Desktop task monitoring unavailable');
      });
    };
    child.on('message', start);
  },
  onRuntimeConfig(config) {
    if (config.killSwitches?.openSkydive === false) guideModule?.stopVoiceWindows();
    updates?.applyRuntimeConfig(config);
  },
  proxyOptions: { ready: app.whenReady() }, resolveProxy: url => session.defaultSession.resolveProxy(url),
  appRoot, projectsDir, projectsSource: location.source, projectsRevision: location.revision,
  packaged: app.isPackaged, appVersion: app.getVersion(), isPackaged: app.isPackaged,
  onFocusStudio: (payload) => {
    const { projectId, canvasId, view } = payload;
    const target = projectId || view ? { projectId, canvasId, view } : null;
    if (shutdown.active) {
      reopenRequested = true;
      if (target) enqueue({ route: desktopTargetRoute(target) });
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusMainWindow(mainWindow);
      // If SSE was paused/disconnected (e.g. hidden tab), navigate directly.
      if (target && payload.activeClients === 0) {
        enqueue({ route: desktopTargetRoute(target) });
      }
    } else if (app.isReady()) {
      if (target) pendingOpenTarget = target;
      void openMainWindow();
    }
  },
});

const startupPreferences = readPersistedDesktopPreferences({ configPath });
const startup = startupPreferences.locale ? { locale: startupPreferences.locale, resume: false } : desktopLocaleFallback(profile, configPath, API_ENV, warmProfile);
let nativeLocale: UiLocale = startup.locale;
function currentLocale() {
  return resolveNativeLocale(nativeLocale, () => app.getLocale());
}

function strings() { return nativeStrings[currentLocale()]; }

let mainWindow: BrowserWindow | null = null;
let requestWake: (() => void) | undefined;
let currentTheme: 'light' | 'dark' = 'dark';
let sidecarAppUrl: string | null = null;
const pending: Activation[] = [];
const initial = pendingOpenTarget ? undefined : findActivation(initialArgs, isolated);
if (initial) pending.push(initial);
let draining = false;
let opening: Promise<void> | undefined;

function enqueue(activation: Activation) {
  pending.push(activation);
  if (!app.isReady() || opening || shutdown.active) return;
  if (!mainWindow) void openMainWindow();
  else void drainActivations();
}

async function navigateTo(win: BrowserWindow, route: string) {
  focusMainWindow(win);
  let loading: Promise<void> | undefined;
  await afterCanvasSave('reload', () => {
    if (!win.isDestroyed() && sidecarAppUrl) loading = win.loadURL(sidecarAppUrl + route);
  });
  await loading;
}

async function drainActivations(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pending.length && sidecarAppUrl && mainWindow && !mainWindow.isDestroyed() && !shutdown.active) {
      const activation = pending.shift()!;
      try {
        if ('route' in activation) {
          await navigateTo(mainWindow, activation.route);
          continue;
        }
        const origin = sidecarAppUrl, token = sidecar.apiToken;
        const { uploadBundle, importedCanvasRoute } = await import('./import-bundle.ts');
        if (shutdown.active || sidecarAppUrl !== origin || sidecar.apiToken !== token) throw new Error('Local service unavailable');
        const route = importedCanvasRoute(await uploadBundle(origin, activation.file, token));
        if (route && mainWindow && !mainWindow.isDestroyed()) await navigateTo(mainWindow, route);
      } catch (err) {
        const t = strings();
        const message = err instanceof Error ? err.message : String(err);
        dialog.showErrorBox(BRAND.displayName, 'route' in activation ? t.openFailed(message) : t.importFailed(message));
      }
    }
  } finally {
    draining = false;
  }
}
const health = tracker && createSessionHealth(
  tracker, profile, app.getVersion(), isCandidate ? 'candidate' : 'stable', { sessionId: tracker.processSessionId, warm: warmProfile, incidentId: diagnostics.incidentId });
app.on('quit', () => health?.end());
if (platform === 'win32') onWindowsSessionEnd(app, () => { health?.end('windows_session_end'); diagnostics.endSession(); });
const performanceTracker = !candidate && updateChannel === 'stable' ? tracker : undefined;
let updateTracking: ReturnType<typeof createUpdateTracking> | undefined;
let loadingTracking: Promise<void> | undefined;
function initializeUpdates() {
  if (!tracker || updateChannel === 'none' || API_ENV === 'test' || updateTracking) return;
  return loadingTracking ??= import('./updateTracking.ts').then(({ createUpdateTracking }) => {
    updateTracking = createUpdateTracking(appRoot, profile, app.getVersion(), tracker, updateChannel);
  }).catch(() => {
    loadingTracking = undefined;
    diagnostics.logger.log('updater', 'warn', 'tracking_load_failed');
  });
}

// Protocol links can replace the initial document immediately after loadURL.
const initialActivations = Promise.withResolvers<void>();

let relaunchAfterStop: PendingRelaunch | undefined;
const recovery = desktopRecovery({
  tracker, diagnostics, Window: BrowserWindow, dialogs: dialog, manager: sidecar,
  locale: currentLocale, shuttingDown: () => startupFailed || shutdown.active,
  rendererGone: reason => { health?.rendererGone(reason); },
  prepareStorage: async (url, ses) => sidecar.apiToken ? (await import('./renderer-storage.ts')).migrateRendererStorage(ses, url, hadStorage, sidecar.preferredPort) : undefined,
  publish: url => { sidecarAppUrl = url; },
  ready() {
    diagnostics.logger.log('main', 'info', 'window_loaded');
    initialActivations.resolve(drainActivations());
  },
});
shutdown = createShutdown(
  () => stopThenRelaunch(() => {
    const writer = cache.stop();
    return writer ? recovery.stop().finally(() => writer) : recovery.stop();
  }, () => relaunchAfterStop,
    () => diagnostics.logger.log('main', 'warn', 'relaunch_after_failed_sidecar_stop')),
  (automatic, rejected) => automatic !== undefined && relaunch && (startupProbe || reopenRequested || pending.length)
    ? relaunch.afterCommit(profile, app, automatic, pending, rejected)
    : app.quit(),
  reason => {
    const t = strings();
    const detail = reason === 'move' ? updates!.installMessages![currentLocale()].detail : reason === 'withdrawn' ? t.withdrawn : reason === 'offline' ? t.offline :
      reason === 'failed' ? t.verificationFailed : t.installFailed;
    dialog.showErrorBox(BRAND.displayName, detail);
  },
  {
    platform,
    report: (event, afterStop) => updateTracking?.report(event, afterStop),
    flushFailure: () => updateTracking?.flush(),
    beforeRestart: target => relaunch?.saveRestart(profile, target, pending, mainWindow, sidecarAppUrl),
    async flush() {
      // Only after the final update check can the pending discard commit.
      await afterCanvasSave?.beforeStop();
      if (!startupProbe) health?.cancelLaunch();
      if (!startupFailed && updateTracking) await updateTracking.flush();
      else if (tracker?.isActive()) await tracker.flush(1000);
    },
    staged: () => relaunchAfterStop ? undefined : updates?.staged,
  },
  async (mode, beforeNative) => {
    if (!relaunchAfterStop && updates?.staged) relaunch ??= await import('./updateRelaunch.ts');
    return prepareInstallUnlessRelaunching(() => Boolean(relaunchAfterStop), () => updates)(mode, beforeNative);
  },
  mode => startupFailed ? Promise.resolve(() => {}) :
    protectExit(sidecar, relaunchAfterStop ? 'relaunch' : mode, mainWindow, dialog, strings(), updates?.mandatory),
  storage.maintenance);

// open() joins this supervised launch and handles any failure with the window.
void recovery.start().then(started => {
  if (started) boot.mark('sidecar_ready');
}, () => {});

let afterCanvasSave: ReturnType<typeof guardCanvasLeave>;
async function requestRelaunch(win: BrowserWindow | null, beforeRelaunch?: () => void) {
  if (shutdown.requested) return false;
  const proceed = async () => {
    relaunchAfterStop = { afterFailedStop: !beforeRelaunch, run() { beforeRelaunch?.(); app.relaunch(); } };
    await shutdown.quit();
    if (!shutdown.active) {
      relaunchAfterStop = undefined;
      return false as const;
    }
  };
  await (win && !win.isDestroyed() ? afterCanvasSave('quit', proceed) : proceed());
  return Boolean(relaunchAfterStop);
}

function dispatchMenuAction(action: DesktopMenuAction): void {
  if (action === 'reload-app' && mainWindow && !mainWindow.isDestroyed()) {
    recovery.reload();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('opentv:menu-action', action);
  }
}

let updateStatus: UpdateStatus = null;
type Updates = ReturnType<typeof createDesktopUpdates>;
let updates: Updates | undefined;
let loadingUpdates: Promise<Updates | undefined> | undefined;
let windowLoaded = false;
let stopUpdates: (() => void) | undefined;

function loadUpdates() {
  return loadingUpdates ??= import('./updates.ts').then(({ createDesktopUpdates }) => {
    if (shutdown.active || startupFailed) return;
    const instance = createUpdates(createDesktopUpdates);
    // The sidecar may publish or replace its cache before the window or this chunk is ready.
    if (sidecar.runtimeConfig) instance.applyRuntimeConfig(sidecar.runtimeConfig);
    updates = instance;
    return instance;
  }).catch(() => {
    loadingUpdates = undefined;
    diagnostics.logger.log('updater', 'warn', 'updater_load_failed');
    return undefined;
  });
}

function startUpdates(instance: Updates) {
  if (!windowLoaded || stopUpdates || shutdown.active) return;
  stopUpdates = instance.start(powerMonitor);
  app.on('will-quit', stopUpdates);
}

function sendUpdateStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('opentv:update-checking', updates?.manual ?? false);
    mainWindow.webContents.send('opentv:update-status', updateStatus);
  }
}

// A required dialog takes priority unless it failed to load.
let fallbackVersion: string | undefined;
let updateBanner: UpdateBanner | undefined;
let loadingBanner: Promise<void> | undefined;
function syncUpdateBanner() {
  const staged = updates?.staged;
  const ready = staged && !updates?.deferred && (!updates?.mandatory || staged.target === fallbackVersion) ? staged.target : undefined;
  if (updateBanner || !ready) return updateBanner?.sync(ready, Boolean(updates?.mandatory || updates?.minimum));
  loadingBanner ??= import('./updateBanner.ts').then(({ createUpdateBanner }) => {
    updateBanner = createUpdateBanner({
      send(state) {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('opentv:update-ready', state);
      },
      report: event => updateTracking?.report(event),
      store: path.join(app.getPath('userData'), 'update-reminders.json'),
    });
    app.on('will-quit', updateBanner.dispose);
  });
  void loadingBanner.then(syncUpdateBanner, () => {});
}

function checkForUpdates() {
  if (shutdown.requested) return;
  if (!updates) return loadUpdates().then(instance => {
    if (shutdown.requested) return;
    if (!instance) return dialog.showErrorBox(BRAND.displayName, strings().checkFailed);
    startUpdates(instance);
    return manualCheck(instance);
  });
  return manualCheck(updates);
}

function manualCheck(instance: Updates) {
  if (instance.manual) return instance.check('manual');
  const check = instance.check('manual');
  sendUpdateStatus();
  return check.finally(sendUpdateStatus);
}

const voiceEnabled = () => sidecar.runtimeConfig?.killSwitches?.openSkydive !== false;
function registerIpc(): void {
  const { fromMain, recheck } = mainFrameGuard(() => mainWindow, () => sidecarAppUrl);
  function handle<Args extends unknown[]>(channel: string, run: (win: BrowserWindow, ...args: Args) => unknown) {
    ipcMain.handle(channel, (event, ...args: Args) => {
      const win = fromMain(event);
      if (win) return run(win, ...args);
    });
  }

  handle('opentv:save-media', (win, source: unknown, title: unknown) => {
    const { origin, apiToken }: import('./saveMedia.ts').MediaService = sidecar;
    const session = { origin, apiToken, sidecar, trusted: recheck(win) };
    return import('./saveMedia.ts').then(m => m.saveMedia(win, source, title, session, diagnostics.logger))
      .catch(() => false);
  });
  handle('opentv:tracking-context', () => tracker?.getDesktopTrackingContext());
  ipcMain.handle('opentv:canvas-drafts', draftHandler(() => mainWindow,
    async () => (await import('./canvasDraftIpc.ts')).createDraftHandler(profile, API_ENV, app)));
  handle('opentv:storage', async (win, command: StorageCommand, group: StorageGroup) => {
    const trusted = recheck(win);
    const loadFailed = (): never => {
      diagnostics.logger.log('main', 'error', 'storage_load_failed');
      throw new Error('Storage unavailable');
    };
    const { manageStorage } = await import('./storage.ts').catch(loadFailed);
    if (!trusted()) return;
    return manageStorage(storage, command, group, {
      trusted, loadFailed, currentLocale, openPath: dir => shell.openPath(dir),
      showMessageBox: options => dialog.showMessageBox(win, options),
    });
  });

  handle('opentv:check-for-updates', () => checkForUpdates());
  handle('opentv:update-ready-state', () => updateBanner?.state() ?? null);
  handle('opentv:update-ready-action', (_win, action: unknown, version: unknown, source: unknown) => {
    if (!updateBanner || typeof version !== 'string' || shutdown.requested) return;
    if (action === 'shown') return updateBanner.shown(version);
    if (action === 'skip' && updateBanner.state()?.version === version) return updates?.defer(version);
    if (action === 'later') return updateBanner.later(version);
    const staged = updates?.staged;
    if (action === 'restart' && staged?.target === version &&
        updateBanner.restart(version, source === 'settings' ? 'settings' : 'banner')) {
      // The shared path saves the canvas and refuses to stop running jobs.
      void restartAndInstall(staged.updater, version);
    }
  });
  handle('opentv:export-diagnostics', (_win, client: unknown) => diagnostics.exportArchive(client));
  handle('opentv:open-logs-dir', () => diagnostics.openLogs());
  handle('opentv:renderer-error', (_win, reason: unknown, fault: unknown) => diagnostics.rendererError(reason, fault));

  if (candidate) {
    handle('opentv:switch-api-environment', async (win, next: unknown) => {
      if ((next !== 'prod' && next !== 'test') || next === API_ENV || shutdown.requested) return;
      const t = strings();
      const { response } = await dialog.showMessageBox(win, {
        title: BRAND.displayName, type: 'info',
        message: t.switchTo(next.toUpperCase()),
        detail: (next === 'prod' ? t.charges : '') + t.tasksStop,
        buttons: t.switchButtons,
        defaultId: 0, cancelId: 0,
      });
      if (response === 1 && win === mainWindow) await requestRelaunch(win, () => candidate.saveSelection(next));
    });
  }

  handle('opentv:select-folder', async parent => {
    const t = strings();
    const options = {
      title: t.folderTitle,
      buttonLabel: t.selectFolder,
      defaultPath: projectsDir,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = await dialog.showOpenDialog(parent, options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  });

  handle('opentv:get-app-info', (): DesktopAppInfo => ({
    isDesktop: true,
    platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? '',
    chromeVersion: process.versions.chrome ?? '',
    nodeVersion: process.versions.node ?? '',
    isPackaged: app.isPackaged,
    projectsDir,
  }));

  handle('opentv:set-locale', (_win, value: unknown) => {
    const next = parseUiLocale(value);
    if (!next || next !== value) return;
    nativeLocale = next;
    // Electron's system locale may already have changed since the last menu was built.
    if (strings() !== menuStrings) installMenu();
  });

  const guideAllowed = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, name: string) =>
    voiceEnabled() && (fromMain(event) || !['get-native-permissions', 'capture-window', 'cursor-overlay'].includes(name) && guideModule?.isPermissionGuideSender(event));
  const guideHost: PermissionIpcHost = {
    mainWindow: () => mainWindow,
    fromMain,
    preloadPath: path.join(srcDir, 'permission-guide-preload.cjs'),
    iconPath: resolveDesktopIconPath,
    focusMain: win => focusMainWindow(win, false),
  };
  for (const name of ['get-native-permissions', 'open-permission-guide', 'close-permission-guide', 'relaunch-app', 'capture-window', 'cursor-overlay']) {
    ipcMain.handle('opentv:' + name, (event, ...args) => guideAllowed(event, name) ? loadPermissionGuide().then<unknown>(mod => !guideAllowed(event, name) ? undefined : name !== 'relaunch-app'
      ? mod.handlePermissionIpc(guideHost, name, event, args) : (mod.closePermissionGuideWindow(), requestRelaunch(mainWindow))) : undefined);
  }
  ipcMain.on?.('opentv:start-app-drag', event => {
    if (guideAllowed(event, 'start-app-drag')) void loadPermissionGuide().then(mod => voiceEnabled() && mod.handlePermissionIpc(guideHost, 'start-app-drag', event, []));
  });

  handle(
    'opentv:set-theme',
    (_win, theme: 'light' | 'dark', themeSource?: 'light' | 'dark' | 'system') => {
      if (themeSource === 'system') {
        // Restore OS theme tracking before reading shouldUseDarkColors so window chrome matches OS immediately.
        nativeTheme.themeSource = 'system';
        currentTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
      } else {
        currentTheme = theme === 'light' ? 'light' : 'dark';
        nativeTheme.themeSource = currentTheme;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        const bg = currentTheme === 'light' ? '#f7f7f8' : '#080808';
        try {
          mainWindow.setBackgroundColor(bg);
        } catch {
          // fail-open: the window background is cosmetic on unsupported Electron platforms.
        }
        if (platform === 'win32') {
          try {
            mainWindow.setTitleBarOverlay({
              color: bg,
              symbolColor: currentTheme === 'light' ? '#111111' : '#f5f5f5',
              height: 40,
            });
          } catch {
            // fail-open: setBackgroundColor is unsupported on some Electron platforms.
          }
        }
      }
    },
  );

  handle('opentv:open-external', async (_win, url: string) => {
    if (!isAllowedExternalUrl(url)) {
      return { ok: false, error: 'Unsupported external URL protocol' };
    }
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  handle('opentv:window-minimize', win => win.minimize());
  handle('opentv:window-toggle-maximize', win => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle('opentv:window-close', win => win.close());
}

// Preserve the passive restart command across locale changes, including with no open window.
let menuUpdateVersion: string | undefined;
let menuStrings: ReturnType<typeof strings>;
function installMenu(): void {
  const isMac = platform === 'darwin';
  const readyVersion = menuUpdateVersion;
  const t = strings();
  const checkItem = {
    label: t.check,
    enabled: app.isPackaged && updateChannel !== 'none',
    click: () => { void checkForUpdates()?.catch(() => diagnostics.logger.log('updater', 'warn', 'check_failed')); },
  };
  const template: Array<Record<string, unknown>> = [
    ...(isMac
      ? [{
          label: BRAND.displayName,
          submenu: [
            { role: 'about', label: t.about },
            checkItem,
            ...(readyVersion ? [{
              label: t.restartToInstall(readyVersion),
              click: () => {
                const staged = updates?.staged;
                if (staged?.target === readyVersion) void restartAndInstall(staged.updater, readyVersion);
              },
            }] : []),
            { type: 'separator' },
            { label: t.settings, accelerator: 'CmdOrCtrl+,', click: () => dispatchMenuAction('open-settings') },
            { type: 'separator' },
            { role: 'hide', label: t.hide },
            { role: 'hideOthers', label: t.hideOthers },
            { role: 'unhide', label: t.showAll },
            { type: 'separator' },
            { role: 'quit', label: t.quitApp },
          ],
        }]
      : []),
    {
      label: t.file,
      submenu: [
        // On Windows/Linux the renderer checks focus and dialogs before handling these shortcuts.
        {
          label: t.newProject,
          accelerator: 'CmdOrCtrl+N',
          registerAccelerator: isMac,
          click: () => dispatchMenuAction('new-project'),
        },
        {
          label: t.connect,
          accelerator: 'CmdOrCtrl+O',
          registerAccelerator: isMac,
          click: () => dispatchMenuAction('link-folder'),
        },
        { type: 'separator' },
        ...(isMac
          ? [{ role: 'close', label: t.close }]
          : [{ role: 'quit', label: t.quit }]),
      ],
    },
    {
      label: t.edit,
      submenu: [
        { role: 'undo', label: t.undo },
        { role: 'redo', label: t.redo },
        { type: 'separator' },
        { role: 'cut', label: t.cut },
        { role: 'copy', label: t.copy },
        { role: 'paste', label: t.paste },
        { role: 'selectAll', label: t.selectAll },
      ],
    },
    {
      label: t.view,
      submenu: [
        { label: t.reload, accelerator: 'CmdOrCtrl+R', click: () => dispatchMenuAction('reload-app') },
        // Reserve canvas shortcuts and avoid Ctrl+Alt (AltGr) on international keyboards.
        { role: 'zoomIn', accelerator: isMac ? 'Cmd+Alt+=' : 'Ctrl+F10' },
        { role: 'zoomOut', accelerator: isMac ? 'Cmd+Alt+-' : 'Ctrl+F9' },
        { role: 'resetZoom', accelerator: isMac ? 'Cmd+Alt+0' : 'Ctrl+F8' },
        { role: 'toggleDevTools', label: t.devTools },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t.fullscreen },
      ],
    },
    ...(isMac ? [{
      role: 'windowMenu',
      label: t.window,
      submenu: [
        { role: 'minimize', label: t.minimize },
        { role: 'zoom', label: t.zoom },
        { type: 'separator' },
        { role: 'front', label: t.front },
      ],
    }] : []),
    // Windows uses a hidden title bar with an overlay. Settings exposes About & Updates.
    {
      label: t.help,
      submenu: [
        ...(platform === 'linux' ? [checkItem] : []),
        { label: t.exportDiagnostics + '…', accelerator: 'CmdOrCtrl+Shift+D', click: () => void diagnostics.exportArchive() },
        { label: t.openLogs, click: () => void diagnostics.openLogs() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  menuStrings = t;
}

function openMainWindow(preferences = readPersistedDesktopPreferences({ configPath }), initial = false): Promise<void> {
  if (startupProbe) { startupInterrupted = true; return Promise.resolve(); }
  if (startupFailed || shutdown.active) return Promise.resolve();
  if (mainWindow || opening) return opening ?? Promise.resolve();
  // A Mac window can close before its service is ready. Its pending launch
  // must neither block a reopen nor drain activations for the replacement.
  const task = createMainWindow(preferences, initial).finally(() => {
    if (opening !== task) return;
    opening = undefined;
    void drainActivations();
  });
  return opening = task;
}

async function createMainWindow(preferences: typeof startupPreferences, initial: boolean): Promise<void> {
  // Load the guard before creating the first window. A closing window
  // never has to load code to wait for its pending SQLite removals.
  const { guardCanvasLeave, confirmDiscard } = await import('./canvasLeave.ts');
  if (startupFailed || shutdown.active) return;
  const native = await import('./nativeWindow.ts').catch(failStartup);
  if (!native || startupFailed || shutdown.active) return;
  const { win, theme } = native.createNativeWindow({
    srcDir, profile, platform, savedTheme: preferences.theme, iconPath: resolveDesktopIconPath(),
    additionalArguments: ['--opentv-startup-locale=' + currentLocale(), ...(startup.resume ? ['--opentv-resume-locale'] : [])],
    partition: candidate ? 'persist:opentv-candidate-' + API_ENV : undefined,
    isTrusted: url => isUiUrl(url, sidecarAppUrl), strings, resolveTheme: resolveDesktopStartupTheme,
  });
  currentTheme = theme;
  boot.mark('window_shown');
  secureWindow(win, () => sidecarAppUrl, session.defaultSession, url => shell.openExternal(url), {
    apiToken: () => sidecar.apiToken,
    enabled: voiceEnabled,
    onPermissionRequest: (permission, callback) =>
      void loadPermissionGuide().then(mod => voiceEnabled() ? mod.answerMediaPermission(permission, callback) : callback(false), () => callback(false)),
    onDisplayMediaRequest: (_request, callback) =>
      void loadPermissionGuide().then(mod => voiceEnabled() ? mod.pickDisplaySource(callback) : callback({}), () => callback({})),
  });
  mainWindow = win;
  if (closeTransition) { const close = closeTransition; closeTransition = undefined; close(); }
  reopenRequested = false;
  refreshTaskProgress?.();
  win.webContents.on('did-finish-load', sendUpdateStatus);
  let closing = false;
  let loaded = false;
  let revealed = false;
  // One external activation can restore, show and focus the same window,
  // then navigate it. Consume the request on the first foreground signal.
  let waking = false;
  requestWake = () => {
    if (loaded && revealed && (win.isMinimized() || !win.isVisible() || !BrowserWindow.getFocusedWindow())) {
      waking = true;
    }
  };
  win.on('focus', () => {
    if (!waking) return;
    waking = false;
    if (!closing && !shutdown.active) health?.warmLaunch();
  });
  win.once('ready-to-show', () => {
    if (closing || startupFailed || shutdown.active) return;
    revealed = true;
    if (initial) { health?.windowRevealed(); boot.record('window_revealed'); }
    else if (loaded) health?.warmLaunch();
    if (platform === 'darwin' && typeof win.setWindowButtonPosition === 'function') {
      try {
        win.setWindowButtonPosition({ x: 16, y: 14 });
      } catch {
        console.warn('Window button positioning unavailable');
      }
    }
  });

  // A cancelled close must leave startup untouched, including on macOS.
  afterCanvasSave = guardCanvasLeave(win, () => startupFailed || shutdown.active, () => confirmDiscard(win, dialog, strings()), {
    canFlush: recovery.canFlush,
    quitOnClose: platform === 'darwin' ? undefined : () => app.quit(),
    stopping: () => shutdown.stopping,
    onCloseApproved() {
      closing = true;
      // The Dock indicator outlives the last window on macOS.
      if (platform === 'darwin' && !win.isDestroyed()) win.setProgressBar(-1);
      health?.cancelLaunch();
    },
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      requestWake = undefined;
      opening = undefined;
      health?.cancelLaunch();
    }
  });

  await recovery.open(win, afterCanvasSave, {
    splash: splashUrl(currentTheme === 'light', currentLocale()),
    closing: () => closing,
    initialUrl(origin) {
      if (initial) boot.navigating();
      const target = pendingOpenTarget;
      pendingOpenTarget = null;
      const route = target ? desktopTargetRoute(target) : !pending.length && relaunchRoute;
      relaunchRoute = undefined;
      return route ? new URL(route, origin).href : origin;
    },
    loaded() {
      loaded = true;
      if (!initial) {
        if (revealed) health?.warmLaunch();
        return;
      }
      boot.loaded(win, initialActivations.promise, health, tracker, performanceTracker, warmProfile,
        () => !shutdown.active && !startupFailed, cache.warm);
    },
    launch: initial ? {
      sidecarReady: () => health?.sidecarReady(),
      failed: failStartup,
    } : undefined,
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  const link = parseLink(url, isolated);
  if (link) enqueue(link);
});

app.on('open-file', (event, filePath) => {
  const activation = findActivation([filePath], isolated);
  if (!activation || !('file' in activation)) return;
  event.preventDefault();
  enqueue(activation);
});

function focusMainWindow(win: BrowserWindow, external = true): void {
  if (win.isDestroyed()) return;
  if (external && !opening && win === mainWindow) requestWake?.();
  const wasMinimized = win.isMinimized();
  const applyFocus = () => {
    if (win.isDestroyed()) return;
    if (platform === 'darwin') {
      app.focus?.({ steal: true });
    }
    if (!win.isVisible()) win.show();
    if (typeof win.moveTop === 'function') win.moveTop();
    win.focus();
    win.webContents.focus?.();
  };
  if (wasMinimized) {
    win.once('restore', () => {
      applyFocus();
    });
    win.restore();
    applyFocus();
    if (platform === 'darwin') {
      // macOS deminiaturize animation can settle after restore() returns and drop key window focus.
      setTimeout(() => applyFocus(), 150);
    }
    return;
  }
  applyFocus();
}

let updatePrompts: ReturnType<typeof import('./updatePrompts.ts').createUpdatePrompts> | undefined;

app.on('second-instance', (_event, argv, cwd, data) => {
  const args = argv.slice(1);
  const request = platform === 'win32' ? toastRequest(args, data) : undefined;
  if (request) {
    if (request.updateToast) updatePrompts?.activate(request.updateToast);
    return;
  }
  const target = parseOpenTargetArgs(args);
  const activation = target ? { route: desktopTargetRoute(target) } : findActivation(args, isolated, cwd);
  if (activation) enqueue(activation);
  else if (mainWindow && !mainWindow.isDestroyed()) focusMainWindow(mainWindow);
  else if (shutdown.active) reopenRequested = true;
  else if (app.isReady()) void openMainWindow();
});

let reopenRequested = false;
app.on('window-all-closed', () => {
  if (startupProbe || closeTransition) return;
  if (platform !== 'darwin') {
    app.quit();
  } else if (updates?.staged && !updates.deferred && !shutdown.active && !startupFailed) {
    const target = updates.staged.target;
    void updateReadiness(sidecar).then(async state => {
      if (state !== 'idle' || shutdown.active || mainWindow || opening || draining || pending.length || updates?.staged?.target !== target) return;
      reopenRequested = false;
      const result = await shutdown.quit(async () => await updateReadiness(sidecar) === 'idle' &&
        !reopenRequested && !mainWindow && !opening && !draining && !pending.length);
      if (!shutdown.active && (reopenRequested || pending.length)) void openMainWindow();
      if (result === 'withdrawn' && !shutdown.active && !updates?.staged) void updates?.check('scheduled').catch(() => diagnostics.logger.log('updater', 'warn', 'check_failed'));
    });
  }
});

app.on('activate', () => {
  if (shutdown.active) {
    reopenRequested = true;
    return;
  }
  if (!mainWindow && app.isReady()) {
    void openMainWindow();
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow(mainWindow);
  }
});

app.on('before-quit', event => {
  if (startupFailed || !mainWindow || mainWindow.isDestroyed() || shutdown.requested) return shutdown.beforeQuit(event);
  event.preventDefault();
  void afterCanvasSave('quit', async () => {
    await shutdown.quit();
    if (!shutdown.active) return false as const;
  });
});

const restartAndInstall: typeof shutdown.restartAndInstall = async (updater, version) => {
  if (shutdown.requested || updates?.staged?.target !== version) return;
  reopenRequested = false;
  if (await updateReadiness(sidecar) !== 'idle') {
    if (!updates?.mandatory) dialog.showErrorBox(BRAND.displayName, strings().waitForTasks);
    return;
  }
  const win = mainWindow;
  if (!win || win.isDestroyed()) return shutdown.restartAndInstall(updater, version).finally(() => {
    if (!shutdown.active && (reopenRequested || pending.length)) void openMainWindow();
  });
  await afterCanvasSave('quit', async () => {
    // Never hide the window or stop the service until the final check succeeds.
    win.setEnabled(false);
    try {
      await shutdown.restartAndInstall(updater, version);
      if (!shutdown.active) return false as const;
    } finally {
      if (!shutdown.active && !win.isDestroyed()) win.setEnabled(true);
    }
  });
  if (!shutdown.active && pending.length) void drainActivations();
};

function createUpdates(create: typeof createDesktopUpdates) {
  async function prompts() {
    if (updatePrompts) return updatePrompts;
    try {
      const { createUpdatePrompts } = await import('./updatePrompts.ts');
      if (shutdown.requested) return;
      if (fallbackVersion) {
        fallbackVersion = undefined;
        syncUpdateBanner();
      }
      return updatePrompts ??= createUpdatePrompts({
        window: () => mainWindow, sidecar, locale: currentLocale, strings, shutdown, updates: updates!, isolated,
      });
    } catch (error) {
      diagnostics.logger.log('updater', 'warn', 'update_dialog_unavailable');
      throw error;
    }
  }

  return create({
    initialize: initializeUpdates,
    logger: diagnostics.logger.updater,
    macLocation: async () => (await import('./macInstall.ts')).macInstallEligibility(process.execPath, () => (app as typeof app & { isInApplicationsFolder(): boolean }).isInApplicationsFolder()),
    report(event) {
      diagnostics.logger.log('updater', 'error_category' in event ? 'warn' : 'info', event.type, {
        outcome: 'outcome' in event ? event.outcome : undefined,
        category: 'error_category' in event ? event.error_category : undefined,
      });
      updateTracking?.report(event);
    },
    packaged: app.isPackaged,
    channel: updateChannel,
    currentVersion: app.getVersion(),
    changed: syncUpdateBanner,
    status(value) {
      updateStatus = value;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('opentv:update-status', value);
    },
    invalidated() {
      updatePrompts?.invalidate();
      if (menuUpdateVersion) {
        menuUpdateVersion = undefined;
        installMenu();
      }
    },
    async required(version, ready, url, options) {
      if (shutdown.requested) return;
      const reminder = options?.reminder;
      return prompts().then(ui => ui?.required(version, ready, url, options), () => {
        if (shutdown.requested) return;
        if (reminder ? updates?.minimum === reminder.minimum : updates?.mandatory) {
          if (!reminder) {
            fallbackVersion = version;
            syncUpdateBanner();
          }
          dialog.showErrorBox(BRAND.displayName, strings().required(version));
        }
        return 'wait' as const;
      });
    },
    async notify(notice) {
      if (shutdown.requested) return;
      return prompts().then(ui => ui?.notify(notice), () => {
        if (!shutdown.requested) dialog.showErrorBox(BRAND.displayName, notice === 'current' ? strings().upToDate : strings().checkFailed);
      });
    },
    userData: app.getPath('userData'),
    openExternal: url => shell.openExternal(url),
    promptRelease: async (...args) => (await prompts())?.promptRelease(...args),
    nativeMacUpdater: autoUpdater,
    async showReady(version, ...args) {
      if (shutdown.requested) return;
      // On macOS isSupported() can be true even when the user hasn't granted
      // permission. Keep a passive command available even with no window open.
      if (platform === 'darwin') {
        menuUpdateVersion = version;
        installMenu();
      }
      return (await prompts())?.showReady(version, ...args);
    },
    confirmRestart: async (...args) => (await prompts())?.confirmRestart(...args),
    restartAndInstall,
  });
}

void app.whenReady().then(async () => {
  boot.mark('electron_ready');
  health?.electronReady();
  if (platform !== 'win32') powerMonitor.on('shutdown', () => { health?.end('power_shutdown'); diagnostics.endSession(); });
  app.setName(BRAND.displayName);

  if (!startupPreferences.locale && nativeLocale === 'system') {
    nativeLocale = pinFirstLocale(profile, API_ENV, () => app.getLocale());
  }
  if (platform === 'darwin') autoUpdater.on('error', error => {
    diagnostics.logger.log('updater', 'warn', 'native_error', { category: updateErrorCategory(error) });
  });
  if (existsSync(path.join(profile, 'relaunch-route.json'))) {
    relaunch = await import('./updateRelaunch.ts');
    relaunchRoute = relaunch.consume(profile, app.getVersion(), isolated, pending, Boolean(pendingOpenTarget));
  }
  diagnostics.ready();
  if (startupProbe && updateCache) {
    try {
      const [probe, routes] = await Promise.all([import('./startupUpdate.ts'), import('./updateRelaunch.ts'), initializeUpdates()]);
      relaunch = routes;
      if (await probe.finishUpdate({
        profile, cache: updateCache, channel: updateChannel, current: app.getVersion(), args: initialArgs, isolated, env,
        onFallback: close => { closeTransition = close; }, locale: currentLocale(), sidecar, start: recovery.start, commit: shutdown.installOnStartup,
        interrupted: () => startupInterrupted || !!pendingOpenTarget || !!pending.length || !!relaunchRoute || shutdown.active,
        report: event => updateTracking?.report(event), failedStartup: updateTracking?.failedStartup,
      })) return;
    } catch {
      diagnostics.logger.log('updater', 'warn', 'startup_install_unavailable');
    }
    startupProbe = false;
    if (shutdown.active) return;
  }
  registerIpc();
  installMenu();
  if (performanceTracker) {
    app.on('will-quit', startMemorySampler(performanceTracker, () => app.getAppMetrics(), () => sidecar.readRss()));
  }
  // Only cross-version confirmations need tracking before the first check.
  const pendingUpdate = ['pending-update.json', 'pending-update-results.json'].some(file => existsSync(path.join(profile, file)));
  await Promise.all([openMainWindow(startupPreferences, true), pendingUpdate && initializeUpdates()]);
  if (startupFailed || shutdown.active) return;
  void cache.prune();
  const refresh = () => {
    sidecar.refreshProxy();
    sidecar.refreshProjects();
    updateBanner?.refresh();
  };
  app.on('browser-window-focus', refresh);
  powerMonitor.on('resume', refresh);
  const proxyTimer = setInterval(() => sidecar.refreshProxy(), 60_000).unref();
  app.on('will-quit', () => clearInterval(proxyTimer));
  windowLoaded = true;
  const instance = await loadUpdates();
  if (instance) startUpdates(instance);
}).finally(() => { closeTransition?.(); closeTransition = undefined; }).catch(failStartup);

// Handle renderer crashes once, whether before or after loadURL resolves.
async function failStartup(error: unknown) {
  if (startupFailed || shutdown.active) return;
  startupFailed = true;
  boot.failed(error);
  try {
    // Finish recording the failure before the final shutdown drain.
    await Promise.allSettled([health?.failed(error), diagnostics.startupFailed(error)]);
  } finally {
    // A concurrent Stay must not cancel the failed launch's mandatory exit.
    if (shutdown.checking) await shutdown.checking;
    await shutdown.quit();
  }
}
