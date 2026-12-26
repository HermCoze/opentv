import { createMaintenance } from './maintenance.ts';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { UpdateChannel } from './updatePolicy.ts';

// Match electron-updater's ElectronAppAdapter and the package names from
// scripts/update-channel.mjs. Neither the renderer nor layout.json picks a path.
export function updateCacheRoot(home: string, platform: NodeJS.Platform, channel: UpdateChannel, env: NodeJS.ProcessEnv) {
  if (channel === 'none') return;
  const name = channel === 'test' ? '@opentvdesktop-test-updater' : '@opentvdesktop-updater';
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Caches', name);
  if (platform !== 'win32' || env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR) return;
  const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  if (path.win32.isAbsolute(base)) return path.win32.join(base, name);
}

export interface Paths {
  updates?: { root: string; canClean: () => boolean; reserve: () => () => void };
  home: string;
  profile: string;
  projects: string;
  projectsConfigPath?: string;
  logs: string;
  temp: string;
  cache: string;
  runtime: string;
}

export function storageLayout(paths: Paths) {
  const data = path.join(paths.home, '.opentv');
  return {
    formatVersion: 1,
    profile: paths.profile,
    runtime: paths.runtime,
    roots: {
      updates: paths.updates ? [paths.updates.root] : [],
      projects: [paths.projects],
      models: [path.join(data, 'local-h3', 'models', 'MiniMax-H3'), path.join(data, 'openskydive')],
      templates: [path.join(paths.cache, 'template-bundles')],
      vision: [path.join(paths.temp, 'opentv-vision-face-cluster-v1')],
      logs: [paths.logs, path.join(data, 'logs')],
      crashes: [path.join(paths.profile, 'Crashpad')],
    },
  };
}

// The manifest records the installed layout. Never use paths from disk as
// cleanup authority. A newer or corrupt manifest makes this version read-only.
function ensureLayout(paths: Paths, startup = false): boolean {
  const file = path.join(paths.profile, 'layout.json');
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    const layout = storageLayout(paths);
    if (info) {
      if (!info.isFile()) return false;
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      if (manifest.formatVersion !== 1) return false;
      if (!startup || JSON.stringify(manifest) === JSON.stringify(layout)) return true;
    }
    // Stage even the first write so a disk-full error leaves no broken manifest.
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(layout, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    return true;
  } catch {
    // fail-open: let startup and scans proceed, but never allow cleanup without a valid layout.
    return false;
  }
}

// Publish the manifest before Settings opens, but check it again for each operation.
export function initializeStorage(paths: Paths) {
  ensureLayout(paths, true);
  return { paths, maintenance: createMaintenance(), writable: () => ensureLayout(paths) };
}
