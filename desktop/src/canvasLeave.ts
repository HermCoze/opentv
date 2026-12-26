import { BRAND } from '../../shared/brand.ts';
import type { BrowserWindow } from 'electron';
import { editors } from './canvasDraftFrame.ts';

export async function confirmDiscard(
  win: BrowserWindow, dialog: typeof import('electron').dialog,
  t: Pick<(typeof import('./i18n.ts').nativeStrings)['en-US'], 'saveFailed' | 'leaveWarning' | 'leaveButtons' | 'draftWarning' | 'draftButtons'>,
) {
  const editor = editors.get(win);
  const verified = () => !!editor && editors.get(win) === editor &&
    Array.from(editor.removals.values()).some(entry => entry.verified());
  const recoverable = verified();
  const result = await dialog.showMessageBox(win, {
    title: BRAND.displayName,
    type: 'warning',
    message: t.saveFailed,
    detail: recoverable ? t.draftWarning : t.leaveWarning,
    buttons: recoverable ? t.draftButtons : t.leaveButtons,
    defaultId: 0,
    cancelId: 0,
  });
  if (recoverable && result.response === 1) return verified() ? 'keep' as const : false;
  return result.response === (recoverable ? 2 : 1);
}

// If Chromium cannot acknowledge the discard before forced destruction,
// delete the pre-dialog writes directly in the same profile database.
export function snapshotDrafts(win: BrowserWindow) {
  const editor = editors.get(win);
  const snapshot = Array.from(editor?.removals ?? []);
  return () => {
    if (!editor || editors.get(win) !== editor) return;
    for (const [slot, entry] of snapshot) {
      if (editor.removals.get(slot) !== entry) continue;
      entry.remove();
      editor.removals.delete(slot);
    }
  };
}

// Keep the sidecar alive until the renderer finishes. Only the main process
// prompts, so a late renderer reply cannot display another dialog or discard edits.
export function guardCanvasLeave(
  win: BrowserWindow,
  shuttingDown: () => boolean,
  confirmDiscard: () => Promise<boolean | 'keep'>,
  { canFlush = () => true, onCloseApproved, quitOnClose, stopping }: {
    canFlush?: () => boolean;
    onCloseApproved?: () => void;
    quitOnClose?: () => void;
    stopping?: () => boolean;
  } = {},
) {
  let pendingQuit: (() => Promise<void>) | undefined;
  function beforeStop() {
    return pendingQuit?.();
  }
  let checking = false;
  let closing = false;
  let reloading = false;

  async function evaluate(script: string, timeout: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        win.webContents.executeJavaScript(script),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeout); }),
      ]);
    } catch {
      // fail-open: a crashed renderer cannot respond. Leave its draft available for recovery.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function afterCanvasSave(action: 'close' | 'reload' | 'quit' | 'switch', proceed: () => void | Promise<void | false>) {
    if (checking || closing || shuttingDown() || win.isDestroyed()) return;
    checking = true;
    try {
      // There is nothing to flush before the first load or after a renderer crash.
      const available = canFlush();
      const saved = !available || await evaluate(
        `typeof window.flushCanvasSaves === 'function' ? window.flushCanvasSaves() :
          !location.pathname.match(/^[/]projects[/][^/]+[/](canvas|storyboard|interactive)([/]|$)/i) && ${!editors.get(win)?.removals.size}`, 7500);
      if (action === 'switch') {
        // This path never offers to discard or keep a pending edit.
        if (!available || !canFlush() || win.isDestroyed()) throw Object.assign(new Error('Editor unavailable'), { problem: 'busy' });
        if (saved === true) await proceed();
        return;
      }
      const unresponsive = saved === undefined;
      if (win.isDestroyed()) return;
      if (!saved && canFlush()) {
        const fallback = snapshotDrafts(win);
        const choice = await confirmDiscard();
        if (!choice || win.isDestroyed()) return;
        const discard = async () => {
          if (await evaluate('window.discardCanvasDrafts?.()', 300) !== true) fallback();
        };
        // An update or a busy-task prompt can still cancel quit. Commit
        // inside the approved shutdown path, before stopping the sidecar.
        if (choice === true && action === 'quit') {
          // Forced destruction and shutdown can race. Both must join the
          // same deletion before either can take the editor away.
          let removal: Promise<void> | undefined;
          pendingQuit = () => removal ??= discard();
        } else if (choice === true) await discard();
        if (win.isDestroyed()) return;
      }
      if (action === 'reload') reloading = true;
      else closing = true;
      // A hung renderer may never dispatch beforeunload. Start shutdown first
      // so window-all-closed cannot race the updater's quitAndInstall.
      try {
        if (action === 'close') onCloseApproved?.();
        if (!unresponsive || action !== 'close') {
          // Final update validation can abort an approved restart.
          if (await proceed() === false) {
            pendingQuit = undefined;
            closing = false;
          }
        }
      } catch (error) {
        pendingQuit = undefined;
        closing = reloading = false;
        throw error;
      }
      if (unresponsive && closing && !win.isDestroyed()) {
        await beforeStop();
        if (!win.isDestroyed()) win.destroy();
      }
    } finally {
      checking = false;
    }
  }

  win.on('close', event => {
    if (stopping?.() || (checking && !closing)) return event.preventDefault();
    if (closing || shuttingDown()) return;
    event.preventDefault();
    if (quitOnClose) return quitOnClose();
    void afterCanvasSave('close', () => win.close());
  });
  win.webContents.on('will-prevent-unload', event => {
    // Electron uses preventDefault here to override a renderer veto.
    if (closing || reloading || shuttingDown()) event.preventDefault();
  });
  win.webContents.on('did-finish-load', () => { reloading = false; });
  win.webContents.on('did-fail-load', () => { reloading = false; });
  return Object.assign(afterCanvasSave, { beforeStop });
}
