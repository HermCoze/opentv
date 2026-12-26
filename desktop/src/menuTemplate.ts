import { BRAND } from '../../shared/brand.ts';
import type { NativeLocale, nativeStrings } from './i18n.ts';
import type { DesktopMenuAction } from './preload.ts';

export function menuTemplate(platform: string, t: typeof nativeStrings[NativeLocale], readyVersion: string | undefined,
  checkItem: Record<string, unknown>, restart: () => void, dispatchMenuAction: (action: DesktopMenuAction) => void,
  diagnostics: { exportArchive(): unknown; openLogs(): unknown },
): Array<Record<string, unknown>> {
  const isMac = platform === 'darwin';
  return [
    ...(isMac
      ? [{
          label: BRAND.displayName,
          submenu: [
            { role: 'about', label: t.about },
            checkItem,
            ...(readyVersion ? [{
              label: t.restartToInstall(readyVersion),
              click: restart,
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
}
