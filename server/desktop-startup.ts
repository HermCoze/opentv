import { inLibrary } from './projects/library-scope.ts';
import { LibraryError } from './projects/library-lock.ts';
import type { AppEvent, WorkflowJob } from '../shared/types.ts';
import { eventBus, type WorkflowOutcome } from './events.ts';
import type { ProjectStore } from './projects/store.ts';
import type { ProjectWatcher } from './projects/watcher.ts';
import { cleanAbandonedExports } from './workflows/http-jobs.ts';

export function startupMaintenance(store: ProjectStore, watcher: ProjectWatcher | undefined,
  tempRoot: string | undefined, recover: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  let recovery: Promise<void> | undefined;
  const recoverOnce = () => recovery ??= recover().catch(() => console.warn('Agent configuration recovery pending'));
  async function watch() {
    await store.ensureRoot();
    if (!watcher) return;
    watcher.watchProjectsRoot(store);
    await watcher.syncProjects(store).catch(() => undefined);
  }
  return {
    recoverOnce,
    start() {
      return pending ??= Promise.allSettled([watch(), cleanAbandonedExports(tempRoot), recoverOnce()]).then(results => {
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
    },
    async drain() {
      await pending?.catch(() => {});
    },
  };
}

// Only activity metadata crosses the child IPC channel. Never forward the
// event payload, which can contain project content or provider errors.
export function desktopActivity(event: AppEvent, outcome?: WorkflowOutcome) {
  if (event.type !== 'job:progress') return;
  const job = event.payload?.job as WorkflowJob | undefined;
  if (!job) return;
  // One user action can upload or copy several attachments and compact
  // context before generation starts. These are not independent tasks.
  if (job.kind === 'asset-upload' || job.kind === 'asset-copy' || job.kind === 'agent-compact') return;
  // The synchronous stitch endpoint emits no terminal event on failure.
  // HttpJobs reports its full lifetime separately, including cancellation.
  if (job.workflowJobId || (job.kind === 'stitch' && job.seq === undefined)) return;
  const progress = job.progress ?? 0;
  // HTTP completion means a result is readable, even when some nodes failed.
  // Keep the counts private and never turn cancellation or a paused job into a failure.
  if (job.kind === 'workflow' && (job.status === 'completed' || job.status === 'error') && outcome?.failedNodes) {
    return {
      type: 'opentv:activity', id: job.id, status: 'error', progress,
      ...(outcome.succeededNodes > 0 && { failedNodes: outcome.failedNodes }),
    };
  }
  if (job.kind === 'workflow' && job.status === 'completed' && outcome?.cancelledNodes && !outcome.succeededNodes) {
    return { type: 'opentv:activity', id: job.id, status: 'cancelled', progress };
  }
  return { type: 'opentv:activity', id: job.id, status: job.status, progress };
}

export function announceDesktopReady(url: string, shutdown: () => void, apiToken?: string,
  boot?: ReturnType<typeof import('./startup-log.ts').sidecarStartupLog>) {
  if (!process.send) return;
  if (!process.connected) return shutdown();
  eventBus.onJobProgress = (event, outcome) => {
    const activity = desktopActivity(event, outcome);
    if (!activity || !process.connected) return;
    try {
      process.send?.(activity, error => { if (error) eventBus.onJobProgress = undefined; });
    } catch {
      eventBus.onJobProgress = undefined;
    }
  };
  process.send({ type: 'opentv:ready', url, apiToken }, error => { if (error) shutdown(); });
  boot?.record('ready');
}

export function announceEmbeddedReady(env: NodeJS.ProcessEnv, origin: string) {
  env.OPENTV_SERVER_URL = origin;
  if (process.connected) process.send?.({ origin });
}

// The lifetime registration covers detached jobs, startup recovery and watcher
// callbacks. Requests also check admission so maintenance can drain the server.
export function serverLibrary(store: ProjectStore) {
  const library = store.hosted ? undefined : store.library;
  let registration: ReturnType<ProjectStore['library']['enter']> | undefined;
  const guard: import('hono').MiddlewareHandler = async (c, next) => {
    if (!/^\/(api|mcp)(\/|$)/.test(c.req.path)) return next();
    try {
      // Hosted stores have no desktop maintenance registration, but their
      // nested writes must still retain the identity of the serving store.
      if (library) await library.run(next);
      else await inLibrary(store.library, next);
      if (c.error instanceof LibraryError) throw c.error;
    } catch (error) {
      if (!(error instanceof LibraryError)) throw error;
      c.res = c.json({ code: error.code, error: error.message }, 503, { 'Retry-After': '1' });
    }
  };
  return {
    guard,
    open() {
      if (!library?.location.pendingList) registration ??= library?.enter();
    },
    async confirm(url: string) {
      if (!library?.location.pendingList || registration) return;
      await confirmDesktopLibrary(url);
      registration = library.enter();
    },
    close() { registration?.close(); registration = undefined; },
  };
}

// Bind first, but start no project maintenance or writers until the parent
// validates this listener and commits the exact pending revision.
function confirmDesktopLibrary(url: string) {
  return new Promise<void>((resolve, reject) => {
    function finish(message: unknown) {
      if (message !== 'opentv:library-confirmed') return;
      process.off('message', finish);
      resolve();
    }
    if (!process.connected || !process.send) return reject(new Error('Desktop parent unavailable'));
    process.on('message', finish);
    process.send({ type: 'opentv:library-ready', url }, error => { if (error) reject(error); });
  });
}
