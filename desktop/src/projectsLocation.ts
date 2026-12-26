import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyLibrary, LibraryError, verifyLibrary, withLibraryMaintenance } from '../../server/projects/library-lock.ts';
import { sameProjectRoot, type ProjectsLocation, type ProjectsLocationConfig } from '../../server/projects/location.ts';
import { renameWithRetry } from '../../server/rename-with-retry.ts';
import type { DesktopMaintenance } from './maintenance.ts';
import type { DesktopSidecarManager } from './sidecar.ts';

type Root = ReturnType<typeof identifyLibrary>;

function checkRoot(expected: Root) {
  const actual = identifyLibrary(expected.path);
  if (actual.id !== expected.id || actual.volumeId !== expected.volumeId || !sameProjectRoot(expected.path, actual.path)) {
    throw new LibraryError('library_replaced');
  }
}

async function replace(file: string, data: Buffer, check: () => void) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temp, file, { assertLocked: check });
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
        const { configPath, revision } = current;
        const { syncLibraryTools } = await import('../../server/mcp/library-tools.ts');
        const receipt = await syncLibraryTools(path.dirname(configPath), target.path, options.env);
        if (!receipt.ok) throw Object.assign(new Error('Managed tool sync needs attention'), { code: 'library_tools', receipt });
        try {
          const now = new Date().toISOString();
          const config: ProjectsLocationConfig = {
            schemaVersion: 1, revision: revision + 1, active: { ...target, updatedAt: now },
            knownRoots: [...current.knownRoots.filter(root =>
              !sameProjectRoot(root.path, source.path) && !sameProjectRoot(root.path, target.path)),
              { ...source, lastUsedAt: now }],
          };
          await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
          if (current.source === 'config') await replace(configPath + '.previous', await readFile(configPath), check);
          await replace(configPath, Buffer.from(JSON.stringify(config) + '\n'), check);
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
