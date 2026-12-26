import fs, { type FSWatcher } from 'node:fs';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { version } from './migrationFiles.ts';
import { stop } from './migrationTypes.ts';

// Watch before the last full traversal. A second traversal alone has the same
// race: a writer can edit an early entry while the other tree is still being read.
export async function guardCopy(roots: string[]) {
  const watchers: FSWatcher[] = [];
  const recursive = process.platform === 'win32' || process.platform === 'darwin';
  let failure: string | undefined;
  const close = () => { for (const watcher of watchers) watcher.close(); };
  const stamp = (dir: string) => version(fs.lstatSync(dir, { bigint: true }));
  function watch(dir: string) {
    const watcher = fs.watch(dir, { recursive }, () => { failure = 'changed'; });
    watcher.on('error', () => { failure = 'watch'; });
    watcher.on('close', () => { failure = 'watch'; });
    watchers.push(watcher);
  }
  // Linux emulates recursive watching with a handle per file. Only directories
  // need watches here. Each child is watched before examining its own children.
  async function descend(dir: string) {
    for await (const entry of await opendir(dir)) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      watch(child);
      await descend(child);
    }
  }
  try {
    const initial = roots.map(stamp);
    roots.forEach(watch);
    if (!recursive) for (const dir of roots) await descend(dir);
    return {
      close,
      async beforeRename() {
        // Drain queued notifications, including coalesced macOS events, on
        // every Windows rename retry as well as the first publication attempt.
        await delay(process.platform === 'darwin' ? 200 : 10);
        if (failure) stop(failure);
        if (roots.some((dir, i) => stamp(dir) !== initial[i])) stop('changed');
      },
    };
  } catch {
    close();
    stop('watch');
  }
}
