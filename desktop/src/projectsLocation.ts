import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyLibrary, LibraryError, reservationPath, verifyLibrary, withLibraryMaintenance } from '../../server/projects/library-lock.ts';
import { readPreference, sameProjectRoot, type ProjectsLocation, type ProjectsLocationConfig } from '../../server/projects/location.ts';
import { renameWithRetry } from '../../server/rename-with-retry.ts';
import type { Issue } from './migrationTypes.ts';
import type { DesktopMaintenance } from './maintenance.ts';
import type { DesktopSidecarManager } from './sidecar.ts';

type Root = ReturnType<typeof identifyLibrary>;

function checkRoot(expected: Root) {
  const actual = identifyLibrary(expected.path);
  if (actual.id !== expected.id || actual.volumeId !== expected.volumeId || !sameProjectRoot(expected.path, actual.path)) {
    throw new LibraryError('library_replaced');
  }
}

async function replace(file: string, data: Buffer, check: () => void, beforeRename?: () => Promise<void>) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temp, file, { assertLocked: check, beforeRename });
    if (process.platform !== 'win32') {
      const dir = await open(path.dirname(file), 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } catch (error) {
    await unlink(temp).catch(() => console.warn('Could not remove temporary library preference'));
    throw error;
  }
}

// Main process only. The caller owns target preflight and restart. Never
// restart the old service unless the paused child has actually exited.
export function commitProjectsLocation(current: ProjectsLocation, target: Root, options: {
  maintenance: DesktopMaintenance;
  env: NodeJS.ProcessEnv;
  sidecar: Pick<DesktopSidecarManager, 'quiesce'>;
  restore: () => Promise<void>;
  signal?: AbortSignal;
  restart?: { validate(): Promise<string>; relaunch(): void; check(): void };
}) {
  return options.maintenance.run(async () => {
    if (current.source !== 'default' && current.source !== 'config' || !Number.isSafeInteger(current.revision + 1)) {
      throw new LibraryError('library_stale');
    }
    const source = verifyLibrary(current) ?? identifyLibrary(current.dir);
    if (target.path.trim() !== target.path || /[\r\n]/.test(target.path) || sameProjectRoot(source.path, target.path)) {
      throw new LibraryError('library_unavailable');
    }
    const check = () => {
      options.signal?.throwIfAborted();
      options.restart?.check();
      verifyLibrary(current);
      checkRoot(source);
      checkRoot(target);
    };
    check();
    let resume: (() => Promise<void>) | undefined;
    let stopped = false;
    try {
      return await withLibraryMaintenance([source, target], {
        signal: options.signal,
        async stop() {
          // With admission closed, an accepted save can finish without a
          // later request taking its place. Never interrupt a busy sidecar.
          const deadline = performance.now() + 3000;
          let pause = await options.sidecar.quiesce(false);
          while (pause.state === 'busy' && performance.now() < deadline) {
            await delay(100, undefined, { signal: options.signal });
            pause = await options.sidecar.quiesce(false);
          }
          if (pause.state !== 'idle') throw new LibraryError('library_busy');
          resume = pause.resume;
          check();
          const clean = await pause.stopForSwitch();
          stopped = true;
          if (!clean) throw new LibraryError('library_unavailable');
        },
      }, async () => {
        check();
        const pendingList = await options.restart?.validate();
        check();
        const { configPath, revision } = current;
        const { syncLibraryTools } = await import('../../server/mcp/library-tools.ts');
        const receipt = await syncLibraryTools(path.dirname(configPath), target.path, options.env);
        if (!receipt.ok) throw Object.assign(new Error('Managed tool sync needs attention'), { code: 'library_tools', receipt });
        try {
          const now = new Date().toISOString();
          const config: ProjectsLocationConfig = {
            ...(pendingList && { lastStatus: { pendingList } }),
            schemaVersion: 1, revision: revision + 1, active: { ...target, updatedAt: now },
            knownRoots: [...current.knownRoots.filter(root =>
              !sameProjectRoot(root.path, source.path) && !sameProjectRoot(root.path, target.path) &&
              (root.id !== target.id || root.volumeId !== target.volumeId)),
              { ...source, lastUsedAt: now }],
          };
          await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
          const before = current.source === 'config' ? await readFile(configPath) : undefined;
          const backup = before ?? Buffer.from(JSON.stringify({ schemaVersion: 1, revision, active: source, knownRoots: [] }));
          if (pendingList) {
            for (const root of [source, target]) await replace(reservationPath(root), Buffer.from(configPath), check);
          }
          // A lone .previous disables first-run resolution. Publish the pending copy before its first backup.
          const firstCopy = !before && pendingList?.startsWith('copy:');
          if (!firstCopy && (before || options.restart)) await replace(configPath + '.previous', backup, check);
          const pending = Buffer.from(JSON.stringify(config) + '\n');
          try {
            await replace(configPath, pending, () => {
              if (before || !options.restart) check();
              else {
                options.restart.check();
                checkRoot(source);
                checkRoot(target);
                if (readPreference(configPath)?.ok) throw new LibraryError('library_stale');
              }
            });
            if (firstCopy) await replace(configPath + '.previous', backup, () => {
              if (!readPreference(configPath, true)?.ok) throw new LibraryError('library_stale');
              checkRoot(source);
              checkRoot(target);
            });
            options.restart?.relaunch();
          } catch (error) {
            if (options.restart) {
              const installed = readPreference(configPath, true);
              if (installed?.ok && installed.pendingList === pendingList && installed.revision === revision + 1) {
                if (before) await replace(configPath, before, () => checkRoot(source));
                else await unlink(configPath);
              }
              if (!before) await unlink(configPath + '.previous').catch((cleanup: NodeJS.ErrnoException) => {
                if (cleanup.code !== 'ENOENT') throw cleanup;
              });
            }
            throw error;
          }
          return config;
        } catch (error) {
          const restored = await syncLibraryTools(path.dirname(configPath), source.path, options.env);
          if (!restored.ok) throw Object.assign(new Error('Managed tool recovery needs attention', { cause: error }),
            { code: 'library_tools', receipt: restored });
          throw error;
        }
      });
    } catch (error) {
      if (stopped) await options.restore();
      throw error;
    } finally {
      await resume?.();
    }
  });
}

// Repair uses the same writer, admission gates and tool transaction as a
// switch. The original root can be offline, so lock its persisted identity.
export async function recoverLocation(
  saved: ProjectsLocation, target: Root, configPath: string, env: NodeJS.ProcessEnv,
  validate: () => Promise<string>, mode: 'prepare' | 'finish' | 'back' | 'locate' | 'rollback',
  copyState?: { beforeRename?: () => Promise<void>; reason?: Issue; sourceWarning?: Issue },
) {
  const active = { id: saved.activeId, volumeId: saved.volumeId, path: saved.dir };
  const returning = mode === 'back' || mode === 'rollback';
  const expected = returning ? saved.knownRoots.at(-1) : active;
  if (!expected || ((!expected.id || !expected.volumeId) && !sameProjectRoot(expected.path, target.path)) ||
      (expected.id !== undefined && expected.id !== target.id) ||
      (expected.volumeId !== undefined && expected.volumeId !== target.volumeId) ||
      !Number.isSafeInteger(saved.revision + 1)) throw new LibraryError('library_replaced');
  const fromBackup = saved.configPath !== configPath;
  const check = () => {
    checkRoot(target);
    const current = readPreference(saved.configPath, true);
    if (!current?.ok || JSON.stringify(current) !== JSON.stringify(saved) ||
        (fromBackup && readPreference(configPath, true)?.ok)) throw new LibraryError('library_stale');
  };
  const roots = active.id && active.volumeId ? [active as Root, target] : [target];
  const previous = saved.knownRoots.at(-1);
  if (mode === 'finish' && saved.pendingList?.startsWith('copy:') && previous?.id && previous.volumeId) {
    roots.push(previous as Root);
  }
  return withLibraryMaintenance(roots, { recoveryConfig: configPath }, async () => {
    check();
    const list = await validate();
    if (!returning && saved.pendingList !== undefined && saved.pendingList !== list) throw new LibraryError('library_stale');
    const { syncLibraryTools } = await import('../../server/mcp/library-tools.ts');
    const receipt = await syncLibraryTools(path.dirname(configPath), target.path, env);
    if (!receipt.ok) throw Object.assign(new Error('Managed tool sync needs attention'), { code: 'library_tools', receipt });
    if (mode === 'prepare') return;
    const knownRoots = saved.knownRoots.filter(item => !sameProjectRoot(item.path, target.path));
    const copy = saved.pendingList?.startsWith('copy:') ? saved.pendingList.split(':')[1] : undefined;
    if (returning && !copy) knownRoots.push(active);
    // An explicit choice in recovery must not bounce back to an unavailable
    // library if this launch fails. Keep the same admission barrier until ready.
    const manual = mode === 'back' || mode === 'locate';
    if (manual) {
      for (const root of roots) await replace(reservationPath(root), Buffer.from(configPath), check);
    }
    const config: ProjectsLocationConfig = {
      ...(copy && { lastStatus: { copy, result: returning ? 'rolledBack' : 'completed',
        reason: copyState?.reason, sourceWarning: copyState?.sourceWarning } }),
      ...(manual && { lastStatus: { pendingList: list, manualRecovery: true } }),
      schemaVersion: 1, revision: saved.revision + (mode === 'finish' ? 0 : 1),
      active: { ...target, updatedAt: new Date().toISOString() }, knownRoots,
    };
    if (!fromBackup && !saved.pendingList) await replace(configPath + '.previous', await readFile(configPath), check);
    await replace(configPath, Buffer.from(JSON.stringify(config) + '\n'), check, copyState?.beforeRename);
    return config;
  });
}
