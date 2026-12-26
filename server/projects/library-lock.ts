import { inLibrary } from './library-scope.ts';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { readPreference, sameProjectRoot, type ProjectsLocation } from './location.ts';

type Failure = 'library_missing' | 'library_replaced' | 'library_stale' | 'library_busy' | 'library_unavailable';

export class LibraryError extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(`Project library unavailable (${code}). Reconnect and retry.`);
    this.code = code;
  }
}

export function identifyLibrary(dir: string) {
  try {
    const root = realpathSync.native(dir);
    const info = statSync(root, { bigint: true });
    if (!info.isDirectory() || !info.ino) throw new LibraryError('library_replaced');
    // Include creation time to distinguish reuse of a directory entry's inode.
    return { path: root, volumeId: String(info.dev), id: `${info.ino}-${info.birthtimeNs}` };
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    throw new LibraryError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'library_missing' : 'library_unavailable');
  }
}

type Root = ReturnType<typeof identifyLibrary>;

export function verifyLibrary(location: ProjectsLocation, inspectPending = false) {
  const { source, dir, configPath, revision, activeId } = location;
  if (source === 'default' || source === 'config') {
    const saved = readPreference(configPath, inspectPending);
    if (source === 'default' ? saved : !saved?.ok || !sameProjectRoot(saved.dir, dir) ||
        revision !== saved.revision || activeId !== saved.activeId || location.volumeId !== saved.volumeId) throw new LibraryError('library_stale');
    if (saved?.ok) {
      const root = identifyLibrary(dir);
      // Schema 1 originally allowed path-only preferences. Pin the observed
      // identity for this writer and enforce every field that was persisted.
      const history = saved.knownRoots.filter(item => sameProjectRoot(item.path, dir));
      if ((activeId !== undefined && saved.volumeId !== undefined && !sameProjectRoot(root.path, dir)) ||
          [{ id: activeId, volumeId: saved.volumeId }, ...history].some(expected =>
            (expected.id !== undefined && root.id !== expected.id) ||
            (expected.volumeId !== undefined && root.volumeId !== expected.volumeId))) {
        throw new LibraryError('library_replaced');
      }
      return root;
    }
  }
}

function sameIdentity(a: Root, b: Root) {
  return a.volumeId === b.volumeId && a.id === b.id;
}

function key(root: Root) {
  return createHash('sha256').update(root.volumeId + ':' + root.id).digest('hex');
}

// Publish the preference address under the same per-user gates as writers.
// A crash needs no cleanup: only a still-pending preference for this identity
// closes admission, even to a tool using a different profile or explicit path.
function reservation(id: string) {
  return path.join(os.homedir(), '.opentv-library-locks', id + '.pending');
}

export function reservationPath(root: Root) {
  return reservation(key(root));
}

function checkReservation(id: string, owner?: string) {
  const file = reservation(id);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) throw new LibraryError('library_unavailable');
  const address = readFileSync(file, 'utf8');
  if (address === owner) return;
  const saved = readPreference(address, true);
  if (!saved?.ok || saved.pendingList === undefined) return;
  const roots = [{ path: saved.dir, id: saved.activeId, volumeId: saved.volumeId }, saved.knownRoots.at(-1)];
  if (roots.some(root => root?.id && root.volumeId && key(root as Root) === id)) throw new LibraryError('library_busy');
}

// SQLite rollback-mode read transactions hold shared OS locks. No PID files,
// lock stealing or timers that expire while a writer is suspended. Never unlink
// these files. The per-user namespace is independent of the OpenTV profile.
function lock(name: string, exclusive: boolean) {
  let db: DatabaseSync | undefined;
  try {
    const directory = path.join(os.homedir(), '.opentv-library-locks');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!lstatSync(directory).isDirectory() || (info && (!info.isFile() || info.nlink !== 1))) {
      throw new LibraryError('library_unavailable');
    }
    db = new DatabaseSync(file);
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new LibraryError('library_unavailable');
    db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT count(*) FROM sqlite_schema');
    return db;
  } catch (error) {
    db?.close();
    throw new LibraryError((error as { errcode?: number }).errcode === 5 ? 'library_busy' : 'library_unavailable');
  }
}

// Resolve existing ancestors too, so an alias of a missing last component
// cannot turn a saved library into a first-run directory.
function canonical(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch (error) {
    const parent = path.dirname(dir);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dir) return dir;
    return path.join(canonical(parent), path.basename(dir));
  }
}

export function isLibraryPath(root: string, file: string) {
  const relative = path.relative(canonical(root), canonical(file));
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function preferenceFor(location: ProjectsLocation) {
  if (location.source === 'config' || location.source === 'default') return location;
  const saved = readPreference(location.configPath, true);
  if (saved?.ok && saved.pendingList !== undefined &&
      [saved.dir, saved.knownRoots.at(-1)?.path].some(dir => dir && sameProjectRoot(canonical(location.dir), canonical(dir)))) {
    throw new LibraryError('library_busy');
  }
  if (saved?.ok && (sameProjectRoot(location.dir, saved.dir) ||
      sameProjectRoot(canonical(location.dir), canonical(saved.dir)))) return saved;
  return location;
}

export class LibraryWriter {
  readonly location: ProjectsLocation;
  private readonly preference: ProjectsLocation;
  private identity?: Root;
  private lockKey?: string;

  constructor(location: ProjectsLocation, forwardedRevision?: string) {
    if (forwardedRevision && (location.source === 'config' || location.source === 'default') &&
        String(location.revision) !== forwardedRevision) throw new LibraryError('library_stale');
    this.location = location;
    this.preference = preferenceFor(location);
    const saved = verifyLibrary(this.preference, location.pendingList !== undefined);
    try {
      this.identity = saved ?? identifyLibrary(location.dir);
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== 'library_missing') throw error;
    }
  }

  // Initialization is the only operation allowed to create the root. Once
  // opened, even a watcher or a caller outside HTTP must verify the binding.
  assertCurrent() {
    const { dir } = this.location;
    const saved = verifyLibrary(this.preference);
    if (!saved && !this.identity) mkdirSync(dir, { recursive: true });
    const root = saved && this.location === this.preference ? saved : identifyLibrary(dir);
    if ((saved && root !== saved && !sameIdentity(saved, root)) ||
        (this.identity && !sameIdentity(this.identity, root))) throw new LibraryError('library_replaced');
    this.identity ??= root;
    // The lock filename is stable for this identity. Still re-read the
    // preference and stat the directory on every check.
    return this.lockKey ??= key(root);
  }

  enter() {
    // An explicit writer may have been constructed before the switch.
    if (this.preference.source === 'explicit' || this.preference.source === 'env') preferenceFor(this.preference);
    const id = this.assertCurrent();
    const gate = lock(id + '.gate', false);
    try {
      checkReservation(id);
      this.assertCurrent();
      return lock(id + '.writers', false);
    } finally {
      gate.close();
    }
  }

  async run<T>(work: () => Promise<T>) {
    const registration = this.enter();
    try {
      const result = await inLibrary(this, work);
      // Some adapters translate errors into responses before returning here.
      this.assertCurrent();
      return result;
    } finally {
      registration.close();
    }
  }
}

// Close admission to both roots before draining either. Servers keep their
// registration through shutdown because jobs and watchers can outlive HTTP.
export async function withLibraryMaintenance<T>(roots: Root[], options: {
  signal?: AbortSignal;
  stop?: () => Promise<void>;
  timeoutMs?: number;
  recoveryConfig?: string;
}, work: () => Promise<T>) {
  const keys = [...new Set(roots.map(key))].sort();
  const held: DatabaseSync[] = [];
  const { signal } = options;
  try {
    signal?.throwIfAborted();
    for (const id of keys) held.push(lock(id + '.gate', true));
    for (const id of keys) checkReservation(id, options.recoveryConfig);
    await options.stop?.();
    const until = performance.now() + (options.timeoutMs ?? 3000);
    for (const id of keys) {
      for (;;) {
        signal?.throwIfAborted();
        try {
          held.push(lock(id + '.writers', true));
          break;
        } catch (error) {
          if (!(error instanceof LibraryError) || error.code !== 'library_busy' || performance.now() >= until) throw error;
          await delay(25, undefined, { signal });
        }
      }
    }
    return await work();
  } finally {
    for (const db of held.reverse()) db.close();
  }
}
