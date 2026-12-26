import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { identifyLibrary, verifyLibrary } from '../../server/projects/library-lock.ts';
import { sameProjectRoot, type ProjectsLocation } from '../../server/projects/location.ts';
import type { LibraryResult } from '../../shared/library-contract.ts';
import type { MigrationCommand, MigrationStatus, Progress, Result } from '../../shared/library-migration.ts';
import { loadMigration, type Options } from './libraryService.ts';
import { copyResult } from './migrationStatus.ts';
import { stop } from './migrationTypes.ts';

type Session = {
  controller: AbortController;
  trusted(): boolean;
  engine: ReturnType<typeof import('./libraryMigration.ts').migration>;
  progress?: Progress;
  busy: boolean;
};
const sessions = new WeakMap<object, Session>();
// Restoring the service can reload the renderer on a new loopback port.
const outcomes = new WeakMap<object, Result>();

async function status(location: ProjectsLocation, owner: object, options: Options): Promise<MigrationStatus> {
  const last = await copyResult(location, true);
  const prefix = path.basename(location.configPath) + '.copy-';
  const entries = await readdir(path.dirname(location.configPath)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const pending = entries.some(name => name.startsWith(prefix))
    ? (await (await loadMigration()).migration(location, options).status()).pending : [];
  const result: MigrationStatus = { pending, outcome: outcomes.get(owner) };
  if (last) {
    const seen = await readFile(location.configPath + '.seen', 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (seen === last.copy + '/' + location.revision) result.dismissedCopy = last.copy;
    else {
      result.last = { ...last, previous: last.result === 'completed' ? location.knownRoots.at(-1)?.path : undefined };
    }
  }
  return result;
}

export async function manageMigration(location: ProjectsLocation, owner: object, command: MigrationCommand,
  options: Options): Promise<LibraryResult> {
  const { trusted } = options;
  if (!trusted()) stop('invalid');
  const current = sessions.get(owner);
  if (command.action === 'copyProgress') return { progress: current?.progress };
  if (command.action === 'copyCancel') {
    current?.controller.abort();
    if (!current?.busy) sessions.delete(owner);
    return {};
  }
  if (current?.busy) return { error: 'busy' };
  if (command.action === 'copyStatus') {
    const migration = await status(location, owner, options);
    if (!trusted()) stop('invalid');
    return { migration };
  }
  if (command.action === 'copyDismiss' || command.action === 'openPrevious') {
    const last = await copyResult(location);
    verifyLibrary(location);
    if (!trusted()) stop('invalid');
    if (command.action === 'openPrevious') {
      const root = location.knownRoots.at(-1);
      if (last?.result !== 'completed' || last.copy !== command.id || !root || !options.openPrevious) stop('invalid');
      const actual = identifyLibrary(root.path);
      if (!sameProjectRoot(actual.path, root.path) || actual.id !== root.id || actual.volumeId !== root.volumeId ||
          await options.openPrevious(actual.path)) stop('replaced');
      return {};
    }
    outcomes.delete(owner);
    if (last) {
      const file = location.configPath + '.seen';
      const temp = file + '.' + randomUUID();
      await writeFile(temp, last.copy + '/' + location.revision, { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    }
    return {};
  }

  if (command.action === 'start' && !current?.trusted()) stop('invalid');
  const controller = new AbortController();
  const session: Session = command.action === 'start' && current ? current : {
    controller, trusted, busy: false,
    engine: (await loadMigration()).migration(location, {
      ...options, signal: controller.signal, save: work => options.save(work, true),
      progress(value) { session.progress = value; },
    }),
  };
  if (!trusted() || sessions.get(owner) !== current || current?.busy) stop('invalid');
  sessions.set(owner, session);
  session.busy = true;
  let keep = false;
  try {
    if (command.action === 'copyPlan') {
      const dir = await options.pick();
      if (!dir || !trusted() || controller.signal.aborted) return {};
      const preview = await session.engine.plan(dir);
      if (!trusted() || controller.signal.aborted) return {};
      keep = !preview.problems.length;
      return { preview };
    }
    if (!('id' in command)) stop('invalid');
    const outcome = await session.engine.execute(command.action, command.id);
    if (outcome.status !== 'pendingRestart') outcomes.set(owner, outcome);
    return { outcome };
  } finally {
    session.busy = false;
    if (!keep) sessions.delete(owner);
  }
}
