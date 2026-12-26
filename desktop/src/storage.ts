import { BRAND } from '../../shared/brand.ts';
import { lstatSync, unlinkSync } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { directorySafe, managedNames, managedTemplateCache, reserveH3 } from '../../server/storage-maintenance.ts';
import { API_ENV } from '../../shared/api-environment.ts';
import { storageGroups, type StorageCommand, type StorageGroup, type StorageRow } from '../../shared/storage-contract.ts';
import { archivedLogFiles, rotations } from './logger.ts';
import { storageLayout, type initializeStorage, type Paths } from './storageLayout.ts';
import type { NativeLocale } from './i18n.ts';

function managed(group: StorageGroup, relative: string, index: number, mtimeMs: number) {
  switch (group) {
    case 'projects': return false;
    case 'updates':
      return ['installer.exe', 'update.zip', 'current.blockmap', 'pending/current.blockmap', 'pending/update-info.json'].includes(relative) ||
        /^pending\/(?:(?:[0-2]-)?temp-)?(?:OpenDesign-TV|OpenTV)-[\w.-]+-(?:win-x64-setup\.exe|mac-(?:x64|arm64)\.zip)$/.test(relative);
    case 'models': return managedNames.models.test(relative);
    case 'templates':
    case 'vision': return managedNames[group].test(relative);
    case 'logs': return index === 0
      ? archivedLogFiles.includes(relative)
      : /^local-h3\.log(?:\.1)?$/.test(relative);
    case 'crashes': {
      // Never touch pending/. Windows reports/ mixes queued and uploaded files,
      // so keep a full week of dumps in both upload databases on every platform.
      const dump = /^(upload-(?:stable|candidate-prod)\/)?(?:(?:reports|completed)\/)?[a-f0-9-]{36}\.dmp$/i.exec(relative);
      return !!dump && (!dump[1] || mtimeMs <= Date.now() - 7 * 86400000);
    }
  }
}

interface Entry {
  file: string;
  ino: number;
  dev: number;
  size: number;
  mtimeMs: number;
}

async function inspect(paths: Paths, group: StorageGroup, writable: boolean) {
  const roots = storageLayout(paths).roots[group];
  const models = group === 'models' ? await import('./storage-inspect.ts').catch(cause => {
    throw new Error('Cannot load storage inspection for models', { cause });
  }) : undefined;
  // Match automatic retention. A custom cache may belong to other tools.
  if (group === 'templates' && paths.cache !== managedTemplateCache(paths.home, API_ENV)) writable = false;
  const row: StorageRow = { group, bytes: 0, reclaimable: 0, partial: false, available: false };
  const files: Entry[] = [];
  let folder: string | undefined;
  for (const [index, root] of roots.entries()) {
    try {
      if (group !== 'projects' && !await directorySafe(root, paths)) {
        row.partial = true;
        continue;
      }
      if (!(await lstat(root)).isDirectory()) {
        row.partial = true;
        continue;
      }
      const sky = index === 1 ? models?.openSkydive : undefined;
      const before = row.bytes;
      const stack = [root];
      let marker: Entry | undefined;
      const candidates: Entry[] = [];
      while (stack.length) {
        const dir = stack.pop()!;
        let entries;
        try {
          if (!(await lstat(dir)).isDirectory()) throw new Error('Storage changed');
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (!sky) throw error;
          row.partial = true;
          continue;
        }
        if (group !== 'projects' && entries.some(entry => entry.name === 'project.json')) {
          row.partial = true;
          continue;
        }
        for (const entry of entries) {
          const file = path.join(dir, entry.name);
          if (sky) {
            const name = path.relative(root, file).split(path.sep).join('/');
            if (!sky.files.has(name) && !sky.directories.has(name)) continue;
            if (!(entry.isDirectory() ? sky.directories.has(name) : entry.isFile() && sky.files.has(name))) {
              row.partial = true;
              continue;
            }
          }
          if (entry.isDirectory()) {
            stack.push(file);
            continue;
          }
          if (!entry.isFile()) {
            if (entry.isSymbolicLink()) row.partial = true;
            continue;
          }
          const stat = await lstat(file).catch(error => {
            if (!sky) throw error;
            row.partial = true;
          });
          if (!stat?.isFile()) continue;
          row.bytes += stat.size;
          if (!writable || group === 'projects' || stat.nlink !== 1) continue;
          const relative = path.relative(root, file).split(path.sep).join('/');
          const { ino, dev, size, mtimeMs } = stat;
          const item = { file, ino, dev, size, mtimeMs };
          if (group === 'models' && !sky && relative === '.fl2va-complete') marker = item;
          else if (sky || managed(group, relative, index, mtimeMs)) candidates.push(item);
        }
      }
      if (models && !sky && candidates.length && !models.completeH3(paths.home, root, row.partial, Boolean(marker))) {
        candidates.length = 0;
      }
      if (candidates.length) {
        if (marker) candidates.push(marker); // Leave the marker for retries after partial failure.
        for (const entry of candidates) {
          files.push(entry);
          row.reclaimable += entry.size;
        }
      }
      if ((!sky || row.bytes > before) && (!folder || before === 0)) folder = root;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') row.partial = true;
    }
  }
  row.available = Boolean(folder);
  return { row, files, folder };
}

type Storage = ReturnType<typeof initializeStorage>;

export function createInventory({ paths, maintenance, writable: isWritable }: Storage) {
  const inventory = {
    async scan() {
      const writable = isWritable();
      const groups = storageGroups.filter(group => group !== 'updates' || paths.updates);
      const rows = await Promise.all(groups.map(async group => (await inspect(paths, group, writable)).row));
      const cache = rows.find(row => row.group === 'updates');
      if (cache && !paths.updates?.canClean()) cache.reclaimable = 0;
      return rows;
    },
    async folder(group: StorageGroup) {
      if (group === 'projects') {
        // An unreadable project must not stop the user from opening its parent.
        const [root] = storageLayout(paths).roots.projects;
        // fail-open: a missing root is reported to the caller as an unavailable folder.
        return (await lstat(root).catch(() => undefined))?.isDirectory() ? root : undefined;
      }
      return (await inspect(paths, group, false)).folder;
    },
    async clean(group: StorageGroup, confirm: (bytes: number) => Promise<boolean>) {
      if (group === 'projects' || !isWritable()) throw new Error('Read-only storage');
      const { row, files } = await inspect(paths, group, true);
      if (group === 'updates' && !paths.updates?.canClean()) throw new Error('Update busy');
      if (!row.reclaimable || !await confirm(row.reclaimable)) return;
      const release = group === 'updates' ? paths.updates?.reserve()
        : group === 'logs' || group === 'models' ? await reserveH3(group === 'logs' ? 'logs' : 'clean', paths.home) : undefined;
      try {
        if (!isWritable()) throw new Error('Read-only storage');
        // Check the same files again after the native prompt. Never recursively
        // remove a directory or touch files created while waiting for consent.
        const verified = await inspect(paths, group, true);
        const current = new Map(verified.files.map(entry => [entry.file, entry]));
        const rotates = (entry: Entry) => group === 'logs' && rotations.includes(path.basename(entry.file));
        const confirmed = files.filter(entry => {
          const next = current.get(entry.file);
          // A sidecar rollover can replace both archives during the prompt.
          if (next && rotates(entry) && next.ino !== entry.ino) return false;
          if (!next || next.ino !== entry.ino || next.dev !== entry.dev ||
              next.size !== entry.size || next.mtimeMs !== entry.mtimeMs) throw new Error('Storage changed');
          return true;
        });
        for (const entry of confirmed) {
          if (!await directorySafe(path.dirname(entry.file), paths)) throw new Error('Unsafe directory');
          // Do not yield to DesktopLogger between checking and unlinking a rotation.
          const rotation = rotates(entry);
          const stat = rotation ? lstatSync(entry.file) : await lstat(entry.file);
          if (rotation && stat.ino !== entry.ino) continue;
          if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino ||
              stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) throw new Error('Storage changed');
          if (rotation) unlinkSync(entry.file);
          else await unlink(entry.file);
        }
      } finally {
        await release?.();
      }
    },
  };
  // Native prompts queue behind each other. Repeated requests join the open
  // one, so a second click can never stack another confirmation.
  let cleaning: Promise<void> | undefined;
  return {
    ...inventory,
    clean(group: StorageGroup, confirm: (bytes: number) => Promise<boolean>) {
      cleaning ??= maintenance.run(() => inventory.clean(group, confirm)).finally(() => { cleaning = undefined; });
      return cleaning;
    },
  };
}

interface StorageHost {
  trusted: () => boolean;
  loadFailed: () => never;
  currentLocale: () => NativeLocale;
  openPath: (dir: string) => Promise<string>;
  showMessageBox: (options: {
    title: string; type: 'info'; message: string; detail: string;
    buttons: string[]; defaultId: number; cancelId: number;
  }) => Promise<{ response: number }>;
}

// IPC calls share the active confirmation, but each profile has its own inventory.
const inventories = new WeakMap<Storage, ReturnType<typeof createInventory>>();

export async function manageStorage(storage: Storage, command: StorageCommand, group: StorageGroup,
  { trusted, loadFailed, currentLocale, openPath, showMessageBox }: StorageHost) {
  let inventory = inventories.get(storage);
  if (!inventory) {
    inventory = createInventory(storage);
    inventories.set(storage, inventory);
  }
  if (command === 'scan') return inventory.scan();
  if (!storageGroups.includes(group)) throw new Error('Invalid storage group');
  if (command === 'reveal') {
    const dir = await inventory.folder(group);
    if (!dir || !trusted() || await openPath(dir)) throw new Error('Folder unavailable');
    return [];
  }
  if (command !== 'clean') throw new Error('Invalid storage command');
  await inventory.clean(group, async bytes => {
    const { formatStorage, storageText } = await import('../../shared/storage.ts').catch(loadFailed);
    if (!trusted()) return false;
    if (group === 'updates' && !storage.paths.updates?.canClean()) throw new Error('Update busy');
    const locale = currentLocale();
    const t = storageText[locale];
    const action = group === 'models' ? t.remove : t.clean;
    const result = await showMessageBox({
      title: BRAND.displayName, type: 'info',
      message: `${action} · ${t[group]} (${formatStorage(bytes, locale)})`,
      detail: group === 'models' ? t.modelWarning : t.warning,
      buttons: [t.cancel, action], defaultId: 0, cancelId: 0,
    });
    return result.response === 1 && Boolean(trusted());
  });
  return inventory.scan();
}
