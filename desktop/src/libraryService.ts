// Loaded by the main process from the staged server graph, which already
// contains the managed installer. No HTTP route or renderer path parameter.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readdir, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { LibraryPlan, LibraryResult } from '../../shared/library-contract.ts';
import { libraryCommand } from '../../shared/library-contract.ts';
import { identifyLibrary, isLibraryPath, verifyLibrary } from '../../server/projects/library-lock.ts';
import { readPreference, sameProjectRoot, type ProjectsLocation } from '../../server/projects/location.ts';
import { readRegistry } from '../../server/projects/listing.ts';
import { readProjectFile } from '../../server/projects/schema.ts';
import { checkDisk, diskType, overlaps, probe, problem } from './libraryDisk.ts';
import { copyResult, ticketFile } from './migrationStatus.ts';
import { issue, type Issue } from './migrationTypes.ts';
import { commitProjectsLocation, recoverLocation } from './projectsLocation.ts';

type Root = ReturnType<typeof identifyLibrary>;
export type Options = Omit<Parameters<typeof commitProjectsLocation>[2], 'restart'> & {
  protectedDirs: string[];
  detect?: typeof diskType;
  pick(): Promise<string | undefined>;
  openPrevious?(dir: string): Promise<string>;
  trusted(): boolean;
  save(work: () => Promise<void>, cancellable?: boolean): Promise<void>;
  checkDrafts(): void;
  draftDirs?(): string[];
  relaunch(): void;
};

function matches(a: Root, b: { id?: string; volumeId?: string }) {
  return a.id === b.id && a.volumeId === b.volumeId;
}

export function failure(error: unknown): LibraryResult {
  const e = error as { problem?: LibraryResult['error']; code?: string; receipt?: Record<string, string> };
  if (e.receipt) return { error: 'tools', tools: ['cli', 'mcp'].filter(tool =>
    ['modified', 'failed'].includes(e.receipt![tool])).map(tool => tool.toUpperCase()) };
  if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(e.code ?? '')) return { error: 'writable' };
  if (e.code === 'ENOENT') return { error: 'replaced' };
  if (e.code === 'library_busy') return { error: 'busy' };
  if (['library_missing', 'library_replaced', 'library_stale'].includes(e.code ?? '')) return { error: 'replaced' };
  return { error: e.problem ?? 'failed' };
}

export function systemMetadata(entry: import('node:fs').Dirent) {
  return entry.isFile() && /^(\.DS_Store|desktop\.ini|Thumbs\.db)$/i.test(entry.name);
}

// Read only metadata and registrations. Never call ensureRoot on an offline
// target, and count offline links even when the remote directory can't open.
export async function inventory(dir: string) {
  const ids = new Set<string>();
  const valid = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const project = path.join(dir, entry.name);
      const file = path.join(project, 'project.json');
      try {
        if (!(await lstat(file)).isFile()) problem('list');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const meta = await readProjectFile('project', file);
      if (!valid(meta.id) || entry.name !== meta.id || ids.has(meta.id)) problem('list');
      for (const ref of meta.canvases ?? []) {
        const canvas = path.resolve(project, ref.file);
        if (!isLibraryPath(project, canvas) || !(await lstat(canvas)).isFile()) problem('list');
      }
      ids.add(meta.id);
    }
    const records = await readRegistry(path.join(dir, '.linked-projects.json'), valid, () => problem('list'));
    const projects = ids.size;
    for (const link of records) {
      if (ids.has(link.id) || overlaps(link.rootDir, dir)) problem('list');
      ids.add(link.id);
    }
    const names = entries.filter(entry => !systemMetadata(entry)).map(entry => entry.name).sort();
    const digest = createHash('sha256').update(JSON.stringify([[...ids].sort(), records, names])).digest('hex');
    return { projects, links: records.length, records, digest };
  } catch {
    problem('list');
  }
}

export async function checkDestination(location: ProjectsLocation, dir: string, options: Pick<Options, 'env' | 'detect' | 'protectedDirs'>) {
  const source = verifyLibrary(location) ?? identifyLibrary(location.dir);
  await checkDisk(dir, options.env, options.detect);
  const target = identifyLibrary(dir);
  if (!sameProjectRoot(target.path, dir) || dir.trim() !== dir || /[\r\n]/.test(dir)) problem('unknown');
  if (overlaps(dir, location.dir) || matches(source, target)) problem('nested');
  if (options.protectedDirs.some(root => overlaps(root, dir))) problem('protected');
  const known = location.knownRoots.find(root => sameProjectRoot(root.path, dir))
    ?? location.knownRoots.find(root => matches(target, root));
  if (known && ((known.id !== undefined && known.id !== target.id) ||
      (known.volumeId !== undefined && known.volumeId !== target.volumeId))) problem('replaced');
  const legacy = !!known && (!known.id || !known.volumeId);
  if (location.knownRoots.some(root => root !== known && (overlaps(root.path, dir) || matches(target, root)))) problem('nested');
  for (let parent = path.dirname(dir); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    try {
      if (await lstat(path.join(parent, 'project.json'))) problem('nested');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { source, target, known, legacy };
}

export async function preflight(location: ProjectsLocation, dir: string, options: Pick<Options, 'env' | 'detect' | 'protectedDirs'>) {
  const { source, target, known, legacy } = await checkDestination(location, dir, options);
  const current = await inventory(location.dir);
  if (current.records.some(record => overlaps(dir, record.rootDir))) problem('nested');
  if (!known && !(await readdir(dir, { withFileTypes: true })).every(systemMetadata)) problem('nonempty');
  const next = await inventory(dir);
  if (next.records.some(record => overlaps(location.dir, record.rootDir))) problem('nested');
  await probe(dir);
  return { source, target, current, next, legacy };
}

const planLifetime = 2 * 60_000;
type Selection = Awaited<ReturnType<typeof preflight>> & { plan: LibraryPlan; expires: number; retryOnly?: boolean; trusted(): boolean };
const selections = new WeakMap<object, Selection>();

export async function manageLibrary(location: ProjectsLocation, owner: object, value: unknown, options: Options): Promise<LibraryResult> {
  const { trusted } = options;
  try {
    if (!trusted() || !libraryCommand(value)) problem('failed');
    const { dir, source } = location;
    const previous = location.knownRoots.at(-1)?.path;
    if (value.action === 'info') {
      verifyLibrary(location);
      // fail-open: a failed space query must not hide the effective path.
      const free = await statfs(dir).then(s => s.bavail * s.bsize, () => undefined);
      return { info: { dir, source, previous, free, draftDirs: options.draftDirs?.() } };
    }
    if (source !== 'default' && source !== 'config') problem('failed');
    if (value.action !== 'choose' && value.action !== 'back' && value.action !== 'locate' &&
        value.action !== 'commit' && value.action !== 'cancel' && value.action !== 'retry') {
      const { manageMigration } = await import('./migrationBridge.ts');
      return await manageMigration(location, owner, value, options);
    }
    const selection = selections.get(owner);
    if ('id' in value && selection?.plan.id !== value.id) problem('failed');
    selections.delete(owner);
    if ('id' in value && selection && Date.now() >= selection.expires) problem('failed');
    if (value.action === 'retry') {
      if (!selection?.retryOnly || !selection.trusted() || selection.plan.id !== value.id) problem('failed');
    } else if ('id' in value) {
      if (!selection || !selection.trusted()) problem('failed');
      if (value.action === 'cancel') return {};
      if (selection.retryOnly) problem('failed');
      let saved = false;
      const execute = async () => {
        const check = () => {
          if (!trusted() || !selection.trusted()) problem('failed');
          options.checkDrafts();
        };
        check();
        await commitProjectsLocation(location, selection.target, {
          ...options,
          restart: {
            check,
            async validate() {
              const fresh = await preflight(location, selection.target.path, options);
              if (!matches(fresh.source, selection.source) || !matches(fresh.target, selection.target) ||
                  fresh.current.digest !== selection.current.digest || fresh.next.digest !== selection.next.digest) problem('replaced');
              return fresh.next.digest;
            },
            relaunch() {
              try { options.relaunch(); } catch { problem('restart'); }
            },
          },
        });
        saved = true;
      };
      try {
        await options.save(execute);
      } catch (error) {
        // A retry issues a fresh plan, never replays an approved commit.
        if (failure(error).error === 'tools' && trusted()) {
          const id = randomUUID();
          selections.set(owner, { ...selection, expires: Date.now() + planLifetime, retryOnly: true, plan: { ...selection.plan, id }, trusted });
          return { ...failure(error), retry: id };
        }
        throw error;
      }
      return saved ? {} : { error: 'drafts' };
    }
    const picked = value.action === 'retry' ? selection?.target.path
      : value.action === 'back' ? previous : await options.pick();
    if (!picked || !trusted()) return {};
    const result = await preflight(location, picked, options);
    if (value.action === 'locate') {
      const expected = location.knownRoots.at(-1);
      if (!expected || !matches(result.target, expected)) problem('replaced');
    }
    if (value.action === 'retry' && selection && !matches(result.target, selection.target)) problem('replaced');
    if (!trusted()) return {};
    const plan = {
      ...(result.legacy && { legacy: true }), id: randomUUID(), from: dir, to: result.target.path,
      projects: result.current.projects, links: result.current.links,
    };
    selections.set(owner, { ...result, plan, expires: Date.now() + planLifetime, trusted });
    return { plan };
  } catch (error) {
    return failure(error);
  }
}

export function recoverySource(file: string) {
  const current = readPreference(file, true);
  if (current?.ok) return current;
  if (!current || !['recovery_required', 'corrupt_config', 'invalid_config'].includes(current.errorCode)) return;
  const previous = readPreference(file + '.previous');
  if (previous?.ok) return previous;
}

export async function repair(file: string, env: NodeJS.ProcessEnv, mode: 'back' | 'locate' | 'prepare', picked?: string, detect = diskType) {
  const saved = recoverySource(file);
  if (!saved) problem('replaced');
  const action = mode === 'back' && saved.configPath !== file ? 'locate' : mode;
  const dir = mode === 'locate' ? picked : action === 'back' ? saved.knownRoots.at(-1)?.path : saved.dir;
  if (!dir) problem('replaced');
  if (action !== 'prepare') await checkDisk(dir, env, detect);
  if (action === 'locate' && saved.knownRoots.some(root => overlaps(root.path, dir))) problem('nested');
  const target = identifyLibrary(dir);
  if (!sameProjectRoot(dir, target.path)) problem('replaced');
  return recoverLocation(saved, target, file, env, async () => {
    const list = await inventory(dir);
    if (saved.pendingList?.startsWith('copy:') && action !== 'back') {
      await probe(dir);
      return (await loadMigration()).restartDigest(saved, dir, list.digest, 'reopen');
    }
    if (!saved.pendingList?.startsWith('copy:')) await probe(dir);
    return list.digest;
  }, action);
}

export async function prepareLibrary(file: string, env: NodeJS.ProcessEnv) {
  const saved = readPreference(file, true);
  if (!saved?.ok) problem('replaced');
  if (saved.pendingList !== undefined) {
    try {
      await repair(file, env, 'prepare');
    } catch (error) {
      if (!saved.pendingList.startsWith('copy:')) throw error;
      await rollbackLaunch(saved, saved.pendingList, env, issue(error));
      const restored = readPreference(file);
      if (!restored?.ok) throw error;
      verifyLibrary(restored);
      return restored;
    }
  }
  verifyLibrary(saved, true);
  if (!saved.pendingList) {
    // The preference can be durable before either cleanup unlink completes.
    // Keep the copy engine off normal startup even for a migrated library.
    try {
      const last = await copyResult(saved);
      if (last?.result === 'completed' && (await lstat(ticketFile(saved, last.copy))).isFile()) {
        await (await loadMigration()).pendingCopies(saved);
      }
    } catch (error) {
      if (issue(error).code !== 'ENOENT') console.warn('Could not check for completed library copy records');
    }
  }
  return saved;
}

// Do not write a probe to the source or inside the final observation interval.
async function checkWritable(dir: string) {
  try {
    await access(dir, constants.W_OK);
    const { bavail, bsize } = await statfs(dir);
    if (!(bavail * bsize > 0)) problem('writable');
  } catch {
    problem('writable');
  }
}

// Only the listening child can trigger this transition. The atomic preference
// replacement both opens admission and permanently invalidates rollback.
export async function confirmLibrary(location: ProjectsLocation, env: NodeJS.ProcessEnv) {
  if (location.pendingList === undefined) problem('replaced');
  const copy = location.pendingList.startsWith('copy:');
  let guard: Awaited<ReturnType<typeof import('./migrationGuard.ts').guardCopy>> | undefined;
  try {
    const target = identifyLibrary(location.dir);
    await recoverLocation(location, target, location.configPath, env, async () => {
      verifyLibrary(location, true);
      if (copy) {
        const previous = location.knownRoots.at(-1);
        if (!previous?.id || !previous.volumeId || !matches(identifyLibrary(previous.path), previous)) problem('replaced');
        await probe(location.dir);
        guard = await (await import('./migrationGuard.ts')).guardCopy([previous.path, location.dir]);
      }
      const list = await inventory(location.dir);
      return copy ? (await loadMigration()).restartDigest(location, location.dir, list.digest, 'check') : list.digest;
    }, 'finish', copy ? {
      async beforeRename() {
        await checkWritable(location.dir);
        await guard!.beforeRename();
      },
    } : undefined);
  } catch (error) {
    if (copy) await rollbackLaunch(location, location.pendingList, env, issue(error));
    throw error;
  } finally { guard?.close(); }
  if (copy) {
    try { await (await loadMigration()).finished(location); }
    catch { console.warn('Could not retire the completed library copy journal'); }
  }
}

// A failed confirmation must reject the child handshake even after rollback.
// The desktop's failed-start handler may then observe the same rollback again.
export async function rollbackLaunch(location: ProjectsLocation, digest: string, env: NodeJS.ProcessEnv,
  reason: Issue = { code: 'startup' }) {
  const previous = location.knownRoots.at(-1);
  if (!previous?.id || !previous.volumeId || location.manualRecovery || location.pendingList !== digest) problem('replaced');
  const target = identifyLibrary(previous.path);
  if (!sameProjectRoot(previous.path, target.path)) problem('replaced');
  const state: { reason: Issue; sourceWarning?: Issue } = { reason };
  const copy = digest.startsWith('copy:');
  if (copy) {
    const current = readPreference(location.configPath);
    if (current?.ok && current.revision === location.revision + 1 && sameProjectRoot(current.dir, target.path)) {
      const last = await copyResult(current);
      if (last?.copy === digest.split(':')[1] && last.result === 'rolledBack') return;
    }
  }
  return recoverLocation(location, target, location.configPath, env, async () => {
    if (copy) {
      // The old library is authoritative even if it has changed or is full.
      try { await checkWritable(target.path); } catch (error) { state.sourceWarning = issue(error); }
      return '';
    }
    verifyLibrary(location, true);
    if ((await inventory(location.dir)).digest !== digest) problem('replaced');
    await probe(target.path);
    return (await inventory(target.path)).digest;
  }, 'rollback', state);
}

export function loadMigration() {
  return import('./libraryMigration.ts');
}
