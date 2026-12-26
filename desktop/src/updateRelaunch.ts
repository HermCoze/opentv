import { isUiUrl } from './window-security.ts';
import type { Updater } from './updates.ts';
import { viewPaths, findActivation, relaunchArgs, type Activation } from './activation.ts';
import { lstatSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

function canvasPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048 || !/^\/projects\/[^/?#\\]+\/canvas(?:\/[^/?#\\]+)?$/.test(value)) return false;
  return value.split('/').every(part => !/^(?:\.|\.\.)$|[/\\\x00-\x1f]/.test(decodeURIComponent(part)));
}

// Only persist files selected via an existing activation. Recheck the
// ordinary import rules and file identity after ShipIt replaces the app.
function fileStamp(file: string) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('/');
  } catch {
    // fail-open: the user may have detached a volume during the update.
    return undefined;
  }
}

export function save(profile: string, target: string, route: string | Activation[]) {
  try {
    const state = Array.isArray(route)
      ? { pending: route.map(item => 'file' in item ? { file: item.file, stamp: fileStamp(item.file) } : item) }
      : canvasPath(route) ? { pathname: route } : undefined;
    if (state) writeFileSync(path.join(profile, 'relaunch-route.json'),
      JSON.stringify({ target, ...state }), { mode: 0o600, flag: 'wx' });
  } catch {
    // fail-open: a read-only profile must not prevent installation.
    return false;
  }
  return true;
}

export function restartArgs(profile: string, version: string, args: string[], pending: Activation[]) {
  if (pending.length && !save(profile, version, pending)) throw new Error('Cannot preserve pending opens');
  return relaunchArgs(args);
}

export function saveRestart(profile: string, target: string, pending: Activation[], win: Electron.BrowserWindow | null, origin: string | null) {
  if (pending.length) return save(profile, target, pending);
  const url = win && !win.isDestroyed() && win.webContents.getURL();
  if (url && isUiUrl(url, origin)) save(profile, target, new URL(url).pathname);
}

export function consume(profile: string, version: string, isolated: boolean, queue: Activation[], explicitTarget = false) {
  const file = path.join(profile, 'relaunch-route.json');
  try {
    const data = readFileSync(file, 'utf8');
    unlinkSync(file);
    const { target, pathname, pending } = JSON.parse(data);
    if (target !== version) return;
    if (canvasPath(pathname)) return pathname;
    if (!Array.isArray(pending)) return;
    const restored: Activation[] = [];
    for (const item of pending) {
      if (typeof item?.file === 'string' && path.isAbsolute(item.file) && typeof item.stamp === 'string') {
        const existing = findActivation([item.file], isolated);
        if (existing && 'file' in existing && fileStamp(existing.file) === item.stamp) restored.push(existing);
      } else if (!explicitTarget && typeof item?.route === 'string' && (canvasPath(item.route) ||
          Object.values(viewPaths).includes(item.route) || /^\/\?template=[a-zA-Z0-9_-]{1,128}$/.test(item.route))) {
        restored.push({ route: item.route });
      }
    }
    queue.unshift(...restored);
  } catch {
    // fail-open: missing or malformed local state opens the usual home page.
    return undefined;
  }
}

// The service is already stopped. Never leave a headless, unusable process
// behind if Squirrel rejects the handoff after quitAndInstall returns.
export function afterCommit(profile: string, app: Pick<Electron.App, 'getVersion' | 'relaunch' | 'quit'>,
  staged: { updater: Updater; target: string } | null, pending: Activation[], rejected?: (error: unknown) => void) {
  const saved = staged && pending.length && save(profile, staged.target, pending);
  let recovering = false;
  function recover() {
    if (recovering) return;
    recovering = true;
    if (staged) staged.updater.autoInstallOnAppQuit = false;
    // An explicit restart can also have left a target-version handoff.
    // Retire it before saving the pending opens for the still-running version.
    if (saved || !staged) consume(profile, staged?.target ?? '', false, [], true);
    if (pending.length) save(profile, app.getVersion(), pending);
    try {
      app.relaunch({ args: [] });
    } finally {
      app.quit();
    }
  }
  if (!staged) return recover();
  staged.updater.once('error', recover);
  try {
    staged.updater.quitAndInstall(true, true);
  } catch (error) {
    try {
      rejected?.(error);
    } finally {
      recover();
    }
  }
}
