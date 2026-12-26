import type { CursorOverlayPayload } from './cursorOverlay.ts';
import type { UpdateStatus } from '../../shared/update-status.ts';
import type { StorageAction } from '../../shared/storage.ts';
import type { UiLocale } from '../../shared/ui-preferences.ts';
import type { UpdateBannerSource, UpdateReadyState } from './updateBanner.ts';
import { contextBridge, ipcRenderer, webFrame } from 'electron';

declare const __OPENTV_TEST_BUILD__: boolean;

export type DesktopPlatform = 'darwin' | 'win32' | 'linux';

export type DesktopMenuAction =
  | 'new-project'
  | 'link-folder'
  | 'open-settings'
  | 'reload-app';

export interface DesktopAppInfo {
  isDesktop: true;
  platform: DesktopPlatform;
  arch: string;
  appVersion: string;
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  isPackaged: boolean;
  projectsDir: string;
}

export interface OpenTVDesktopBridge {
  readonly isDesktop: true;
  readonly platform: DesktopPlatform;
  readonly insetLeft: number;
  canvasDrafts: import('../../shared/canvas-drafts.ts').DesktopDrafts;
  readonly startupLocale?: string;
  readonly resumeLocale: boolean;
  pageZoom: () => number;
  library: { manage: import('../../shared/library-contract.ts').LibraryAction };
  storage: StorageAction;
  saveMedia: (source: string, title: string) => Promise<string | null | false>;
  selectFolder: () => Promise<string | null>;
  getAppInfo: () => Promise<DesktopAppInfo>;
  getTrackingContext: () => Promise<{ install_id: string; tracert_session_id: string } | undefined>;
  checkForUpdates: () => Promise<void>;
  exportDiagnostics: (client?: unknown) => Promise<void>;
  openLogsDir: () => Promise<void>;
  rendererError: (reason: unknown, fault: unknown) => Promise<void>;
  subscribeUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void;
  subscribeUpdateChecking: (callback: (checking: boolean) => void) => () => void;
  subscribeUpdateReady: (callback: (state: UpdateReadyState | null) => void) => () => void;
  updateReadyAction: (action: 'shown' | 'later' | 'skip' | 'restart', version: string, source?: UpdateBannerSource) => Promise<void>;
  switchApiEnvironment?: (environment: 'prod' | 'test') => Promise<void>;
  setLocale: (locale: UiLocale) => Promise<void>;
  setTheme: (theme: 'light' | 'dark', themeSource?: 'light' | 'dark' | 'system') => Promise<void>;
  openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>;
  windowMinimize: () => Promise<void>;
  windowToggleMaximize: () => Promise<void>;
  windowClose: () => Promise<void>;
  subscribeMenuActions: (callback: (action: DesktopMenuAction) => void) => () => void;
  getNativePermissions: () => Promise<{
    supported: boolean;
    accessibility: boolean;
    screenCapture: boolean;
    microphone: boolean;
    appPath: string | null;
  }>;
  openPermissionGuide: (pane: 'accessibility' | 'screen', locale?: string) => Promise<{
    supported: boolean;
    accessibility: boolean;
    screenCapture: boolean;
    microphone: boolean;
    appPath: string | null;
  }>;
  closePermissionGuide: (returnToApp?: boolean) => Promise<void>;
  startAppDrag: () => void;
  relaunchApp: () => Promise<void>;
  captureWindow: () => Promise<string | null>;
  updateCursorOverlay: (payload: CursorOverlayPayload) => Promise<void>;
}

const rawPlatform = typeof process !== 'undefined' ? process.platform : 'linux';
const platform: DesktopPlatform =
  rawPlatform === 'darwin' || rawPlatform === 'win32' ? rawPlatform : 'linux';

ipcRenderer.on('opentv:service-offline', () => {
  window.dispatchEvent(new Event('opentv:service-offline'));
});
ipcRenderer.on('opentv:service-recovered', () => {
  window.dispatchEvent(new Event('opentv:service-recovered'));
});

// Replay the current state if Settings opens after a menu check has started.
let status: UpdateStatus = null;
const statusListeners = new Set<(value: UpdateStatus) => void>();
ipcRenderer.on('opentv:update-status', (_event, value: UpdateStatus) => {
  status = value;
  for (const listener of statusListeners) listener(value);
});

let checking = false;
const updateListeners = new Set<(checking: boolean) => void>();
ipcRenderer.on('opentv:update-checking', (_event, value: boolean) => {
  checking = value;
  for (const listener of updateListeners) listener(checking);
});

// A staged update survives reloads and reopened Mac windows, so ask on subscribe.
const readyListeners = new Set<(state: UpdateReadyState | null) => void>();
ipcRenderer.on('opentv:update-ready', (_event, state: UpdateReadyState | null) => {
  for (const listener of readyListeners) listener(state ?? null);
});

const bridge: OpenTVDesktopBridge = {
  isDesktop: true,
  ...(__OPENTV_TEST_BUILD__ ? {
    switchApiEnvironment: (environment: 'prod' | 'test') => ipcRenderer.invoke('opentv:switch-api-environment', environment),
  } : {}),
  platform,
  insetLeft: platform === 'darwin' ? 76 : 0,
  canvasDrafts: request => ipcRenderer.invoke('opentv:canvas-drafts', request),
  resumeLocale: process.argv.includes('--opentv-resume-locale'),
  startupLocale: process.argv.find(arg => arg.startsWith('--opentv-startup-locale='))?.split('=')[1],
  pageZoom: () => webFrame.getZoomFactor(),
  library: { manage: command => ipcRenderer.invoke('opentv:storage', 'library@1', command) },
  storage: (command, group) => ipcRenderer.invoke('opentv:storage', command, group),
  saveMedia: (source, title) => ipcRenderer.invoke('opentv:save-media', source, title),
  selectFolder: () => ipcRenderer.invoke('opentv:select-folder'),
  getAppInfo: () => ipcRenderer.invoke('opentv:get-app-info'),
  getTrackingContext: () => ipcRenderer.invoke('opentv:tracking-context'),
  exportDiagnostics: client => ipcRenderer.invoke('opentv:export-diagnostics', client),
  openLogsDir: () => ipcRenderer.invoke('opentv:open-logs-dir'),
  rendererError: (reason, fault) => ipcRenderer.invoke('opentv:renderer-error', reason, fault),
  checkForUpdates: () => ipcRenderer.invoke('opentv:check-for-updates'),
  subscribeUpdateStatus(callback) {
    statusListeners.add(callback);
    callback(status);
    return () => { statusListeners.delete(callback); };
  },
  subscribeUpdateChecking(callback) {
    updateListeners.add(callback);
    callback(checking);
    return () => { updateListeners.delete(callback); };
  },
  subscribeUpdateReady(callback) {
    readyListeners.add(callback);
    void ipcRenderer.invoke('opentv:update-ready-state').then(state => {
      if (readyListeners.has(callback)) callback(state ?? null);
    }, () => console.warn('Desktop update state unavailable'));
    return () => { readyListeners.delete(callback); };
  },
  updateReadyAction: (action, version, source) => ipcRenderer.invoke('opentv:update-ready-action', action, version, source),
  setLocale: locale => ipcRenderer.invoke('opentv:set-locale', locale),
  setTheme: (theme, themeSource) => ipcRenderer.invoke('opentv:set-theme', theme, themeSource),
  openExternal: url => ipcRenderer.invoke('opentv:open-external', url),
  windowMinimize: () => ipcRenderer.invoke('opentv:window-minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('opentv:window-toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('opentv:window-close'),
  subscribeMenuActions: callback => {
    const handler = (_event: unknown, action: DesktopMenuAction) => {
      callback(action);
    };
    ipcRenderer.on('opentv:menu-action', handler);
    return () => {
      ipcRenderer.removeListener('opentv:menu-action', handler);
    };
  },
  getNativePermissions: () => ipcRenderer.invoke('opentv:get-native-permissions'),
  openPermissionGuide: (pane, locale) => ipcRenderer.invoke('opentv:open-permission-guide', pane, locale),
  closePermissionGuide: (returnToApp?: boolean) => ipcRenderer.invoke('opentv:close-permission-guide', Boolean(returnToApp)),
  startAppDrag: () => ipcRenderer.send('opentv:start-app-drag'),
  relaunchApp: () => ipcRenderer.invoke('opentv:relaunch-app'),
  captureWindow: () => ipcRenderer.invoke('opentv:capture-window'),
  updateCursorOverlay: payload => ipcRenderer.invoke('opentv:cursor-overlay', payload),
};

contextBridge.exposeInMainWorld('__OPENTV_DESKTOP__', bridge);
contextBridge.exposeInMainWorld('opentvDesktop', { selectFolder: bridge.selectFolder });
