import type { Action, Pending, Result } from '../../shared/library-migration.ts';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, opendir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { identifyLibrary, verifyLibrary, withLibraryMaintenance } from '../../server/projects/library-lock.ts';
import { sameProjectRoot, type ProjectsLocation } from '../../server/projects/location.ts';
import { overlaps, probe } from './libraryDisk.ts';
import { checkDestination, inventory, systemMetadata, type Options } from './libraryService.ts';
import { commitProjectsLocation } from './projectsLocation.ts';
import { copyResult, ticketFile } from './migrationStatus.ts';
export { copyResult } from './migrationStatus.ts';
import { checkAttributes } from './migrationAttributes.ts';
import { identity, regular, syncDirectory, version } from './migrationFiles.ts';
import { issue, stop, type Issue, type Operation, type Plan, type Progress, type Report, type Root, type Run } from './migrationTypes.ts';

type Context = Omit<Options, 'pick'> & { progress?(value: Progress): void };
type Ticket = Operation & { journalId: string };

async function worker(action: Run['action'], op: Operation, context?: Pick<Context, 'signal' | 'progress'>, journal?: string) {
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const cancel = () => Atomics.store(cancelled, 0, 1);
  context?.signal?.throwIfAborted();
  const url = new URL(import.meta.url.endsWith('.ts') ? './migrationWorker.ts' : '../desktop/src/migrationWorker.mjs', import.meta.url);
  const thread = new Worker(url, { workerData: { action, op, journal, cancelled } satisfies Run });
  context?.signal?.addEventListener('abort', cancel);
  try {
    return await new Promise<Report>((resolve, reject) => {
      let report: Report | undefined;
      let error: unknown;
      thread.on('message', (msg: { progress?: Progress; problem?: Issue; result?: Report }) => {
        if (msg.progress) {
          try { context?.progress?.(msg.progress); } catch (e) { error = e; cancel(); }
        }
        if (msg.problem) error ??= msg.problem;
        if (msg.result) report = msg.result;
      });
      thread.on('error', e => { error = e; });
      // Keep both maintenance gates until no worker can still write.
      thread.on('exit', code => {
        if (error || code || !report) reject(error ?? new Error('Copy worker exited'));
        else resolve(report);
      });
    });
  } finally { context?.signal?.removeEventListener('abort', cancel); }
}

function manifest(op: Operation) {
  return path.join(path.dirname(op.target.path), '.opentv-copy-' + op.id + '.sqlite');
}

async function createTicket(location: ProjectsLocation, op: Operation) {
  const file = ticketFile(location, op.id);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const journal = await open(manifest(op), 'wx', 0o600);
  try {
    const ticket: Ticket = { ...op, journalId: identity(await journal.stat({ bigint: true })) };
    await journal.sync();
    syncDirectory(path.dirname(manifest(op)));
    // Publish a complete ticket before the worker can create any library entries.
    const temp = file + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(ticket));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, file);
    syncDirectory(path.dirname(file));
    return ticket;
  } finally { await journal.close(); }
}

async function readTicket(location: ProjectsLocation, id: string) {
  const file = ticketFile(location, id);
  if (!(await lstat(file)).isFile()) stop('invalid');
  const op: Ticket = JSON.parse(await readFile(file, 'utf8'));
  if (op?.id !== id || !op.source?.id || !op.target?.id || !op.journalId ||
      typeof op.source.path !== 'string' || typeof op.target.path !== 'string' ||
      !path.isAbsolute(op.source.path) || !path.isAbsolute(op.target.path)) stop('invalid');
  return op;
}

async function checkJournal(op: Ticket) {
  const stat = await lstat(manifest(op), { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== op.journalId) stop('replaced');
  return manifest(op);
}

async function cleanup(location: ProjectsLocation, op: Ticket) {
  try { await unlink(await checkJournal(op)); }
  catch (error) { if (issue(error).code !== 'ENOENT') throw error; }
  await unlink(ticketFile(location, op.id));
}

function match(expected: Root, actual: Root) {
  if (expected.id !== actual.id || expected.volumeId !== actual.volumeId ||
      !sameProjectRoot(expected.path, actual.path)) stop('replaced');
}

async function destination(location: ProjectsLocation, dir: string, context: Context, empty: boolean) {
  if (!context.trusted() || !['config', 'default'].includes(location.source)) stop('invalid');
  const { source, target, known } = await checkDestination(location, dir, context);
  if (!sameProjectRoot(source.path, location.dir)) stop('unsupported');
  if (known || overlaps(source.path, target.path) || overlaps(source.path, location.configPath)) stop('nested');
  const metadata: Record<string, string> = {};
  if (empty) {
    for await (const entry of await opendir(dir)) {
      if (!systemMetadata(entry)) stop('nonempty', entry.name);
      const stat = await lstat(path.join(dir, entry.name), { bigint: true });
      regular(stat, target.volumeId);
      metadata[entry.name] = version(stat);
    }
  }
  return { source, target, metadata };
}

async function filesRemain(target: Root) {
  match(target, identifyLibrary(target.path));
  const folder = await opendir(target.path);
  try {
    const entry = await folder.read();
    match(target, identifyLibrary(target.path));
    return !!entry;
  } finally { await folder.close(); }
}

export function migration(location: ProjectsLocation, context: Context) {
  let selected: Operation | undefined;
  function check() {
    if (!context.trusted()) stop('invalid');
    if (context.signal?.aborted) stop('cancelled');
    context.checkDrafts();
  }
  async function plan(dir: string): Promise<Plan> {
    selected = undefined;
    const id = randomUUID();
    try {
      check();
      const roots = await destination(location, dir, context, true);
      const op = { id, ...roots, revision: location.revision, stamp: '', bytes: 0 };
      const result = await worker('plan', op, context);
      if (!result.plan.problems.length) {
        check();
        await checkAttributes(op.source.path, context.env, context.signal);
        await probe(dir);
        selected = { ...op, stamp: result.stamp, bytes: result.plan.bytes };
      }
      return result.plan;
    } catch (error) {
      return { id, from: location.dir, to: dir, projects: 0, links: 0, files: 0, bytes: 0,
        required: 0, free: 0, conflicts: [], problems: [issue(error)] };
    }
  }
  async function checkRevision(op: Operation) {
    if (location.revision === op.revision) return;
    const previous = await copyResult(location);
    if (previous?.copy !== op.id || previous.result !== 'rolledBack') stop('stale');
  }

  async function validate(op: Operation, action: 'start' | 'resume') {
    const { source, target } = await destination(location, op.target.path, context, action === 'start');
    match(op.target, target);
    match(op.source, source);
    const current = await inventory(source.path);
    if (current.records.some(r => overlaps(r.rootDir, target.path))) stop('nested');
    return current;
  }

  async function checkPending(op: Ticket) {
    const { source, target } = await destination(location, op.target.path, context, false);
    match(op.target, target);
    const roots = new Map([[source.path, source]]);
    for (const root of [op.source, ...location.knownRoots]) {
      if (!root.id || !root.volumeId) stop('replaced');
      const actual = identifyLibrary(root.path);
      match({ path: root.path, id: root.id, volumeId: root.volumeId }, actual);
      roots.set(actual.path, actual);
    }
    for (const root of roots.values()) {
      const registry = path.join(root.path, '.linked-projects.json');
      const entry = await lstat(registry).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (entry && !entry.isFile()) stop('registry');
      if (overlaps(root.path, target.path) ||
          (await inventory(root.path)).records.some(r => overlaps(r.rootDir, target.path))) stop('nested');
    }
    await checkJournal(op);
    return [...roots.values(), target];
  }

  async function abandon(ticket: Ticket): Promise<Result> {
    const { id } = ticket;
    const roots = await checkPending(ticket);
    let result: Result | undefined;
    await context.save(async () => {
      let stopped = false;
      let resume: (() => Promise<void>) | undefined;
      try {
        // Keep registry writers and source edits out through the last unlink.
        await withLibraryMaintenance(roots, {
          signal: context.signal,
          async stop() {
            const pause = await context.sidecar.quiesce(false);
            if (pause.state !== 'idle') stop('library_busy');
            resume = pause.resume;
            const clean = await pause.stopForSwitch();
            stopped = true;
            if (!clean) stop('library_unavailable');
          },
        }, async () => {
          const current = await readTicket(location, id);
          match(ticket.target, current.target);
          await checkPending(current);
          const { plan } = await worker('abandon', current, context, manifest(current));
          const retained = await filesRemain(current.target);
          await cleanup(location, current);
          result = { status: 'abandoned', retained, problems: plan.problems };
        });
      } finally {
        if (stopped) await context.restore();
        else await resume?.();
      }
    });
    if (!result) stop('drafts');
    return result;
  }

  async function status() {
    if (!context.trusted()) stop('invalid');
    const last = await copyResult(location, true);
    const pending: Pending[] = [];
    for (const id of await pendingCopies(location)) {
      const item: Pending = { id, actions: ['forget'] };
      pending.push(item);
      try {
        const op = await readTicket(location, id);
        item.from = op.source.path;
        item.to = op.target.path;
        await checkPending(op);
        item.actions.unshift('abandon');
        await checkRevision(op);
        match(op.source, identifyLibrary(location.dir));
        check();
        item.actions.unshift('resume');
      } catch (error) { item.problem = issue(error); }
    }
    return { last, pending };
  }

  async function forget(id: string): Promise<Result> {
    const file = ticketFile(location, id);
    const remove = async () => {
      if (!context.trusted() || !['config', 'default'].includes(location.source)) stop('invalid');
      verifyLibrary(location);
      if (!(await lstat(file)).isFile()) stop('invalid');
      await unlink(file);
      return { status: 'forgotten' as const, retained: true, problems: [] };
    };
    let op: Ticket;
    try { op = await readTicket(location, id); }
    catch (error) {
      // Legacy torn tickets cannot identify a volume. Only remove the local record.
      if (!(error instanceof SyntaxError) && issue(error).code !== 'invalid') throw error;
      return remove();
    }
    return withLibraryMaintenance([op.target], {}, remove);
  }

  async function execute(action: 'start' | Action, id: string): Promise<Result> {
    let abandoning: Ticket | undefined;
    try {
      if (!context.trusted()) stop('invalid');
      if (action === 'forget') return await context.maintenance.run(() => forget(id));
      if (action === 'abandon') return await context.maintenance.run(async () => {
        abandoning = await readTicket(location, id);
        return abandon(abandoning);
      });
      const ticket = action === 'resume' ? await readTicket(location, id) : undefined;
      const op = ticket ?? selected;
      if (!op || op.id !== id) stop('stale');
      selected = undefined;
      await checkRevision(op);
      check();
      let reused: number | undefined;
      await context.save(async () => {
        context.progress?.({ phase: 'stopping', bytes: 0, total: op.bytes, reused: 0 });
        await commitProjectsLocation(location, op.target, {
          ...context,
          restart: {
            check,
            async validate() {
              if (ticket) await checkPending(ticket);
              const current = await validate(op, action);
              await checkAttributes(op.source.path, context.env, context.signal);
              const currentTicket = action === 'start' ? await createTicket(location, op) : await readTicket(location, id);
              const result = await worker('copy', op, context, await checkJournal(currentTicket));
              reused = result.reused;
              check();
              context.progress?.({ phase: 'switching', bytes: op.bytes, total: op.bytes, reused: result.reused });
              const next = await inventory(op.target.path);
              if (next.digest !== current.digest) stop('list');
              return ['copy', id, next.digest, result.stamp].join(':');
            },
            relaunch() {
              check();
              context.progress?.({ phase: 'restarting', bytes: op.bytes, total: op.bytes, reused: reused ?? 0 });
              check();
              context.relaunch();
            },
          },
        });
      });
      if (reused === undefined) stop('drafts');
      return { status: 'pendingRestart', problems: [], reused };
    } catch (error) {
      const retained = action === 'abandon' ? {
        retained: !abandoning || await filesRemain(abandoning.target).catch(() => {
          console.warn('Could not verify whether the migration destination is empty');
          return true;
        }),
      } : {};
      if (context.signal?.aborted) return { status: 'cancelled', problems: [], ...retained };
      return { status: 'failed', problems: [issue(error)], ...retained };
    }
  }
  return { plan, execute, status };
}

export async function pendingCopies(location: ProjectsLocation) {
  const files = await opendir(path.dirname(location.configPath)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!files) return [];
  const prefix = path.basename(location.configPath) + '.copy-';
  const result: string[] = [];
  const last = await copyResult(location);
  for await (const file of files) {
    if (!file.isFile() || !file.name.startsWith(prefix)) continue;
    const id = file.name.slice(prefix.length);
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    if (last?.result === 'completed' && last.copy === id) {
      // A crash after the preference rename can leave either or both receipts.
      try {
        const ticket = await readTicket(location, id);
        match(ticket.target, identifyLibrary(location.dir));
        await cleanup(location, ticket);
        continue;
      } catch { console.warn('Could not retire the completed library copy journal'); }
    }
    result.push(id);
  }
  return result;
}

export async function restartDigest(saved: ProjectsLocation, dir: string, list: string, action: 'reopen' | 'check') {
  const id = saved.pendingList!.split(':')[1];
  const op = await readTicket(saved, id);
  match(op.target, identifyLibrary(dir));
  match(op.source, identifyLibrary(op.source.path));
  const report = await worker(action, op, undefined, await checkJournal(op));
  return ['copy', id, list, report.stamp].join(':');
}

export async function finished(saved: ProjectsLocation) {
  const op = await readTicket(saved, saved.pendingList!.split(':')[1]);
  await cleanup(saved, op);
}
