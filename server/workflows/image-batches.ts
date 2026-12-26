import { assertActiveLibrary } from '../projects/library-scope.ts';
import { mkdirSync } from '../projects/project-files.ts';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, lockGuard, Reservations } from './media-guard.ts';
import type { AssetRef, CanvasDocument, CanvasNode } from '../../shared/types.ts';
import type { ExecutionReceipt } from './execution-guard.ts';
import type { ProviderGatewayLike } from './executor.ts';
import type { NodeModelValidationContext } from './execution-provider.ts';

type Scope = { accountHash: string; workspaceId?: string };
type Attempt = {
  key: string;
  status: 'unsubmitted' | 'unknown' | 'submitted' | 'saved' | 'failed';
  endpoint?: string;
  requestFingerprint?: string;
  uploaded?: string[];
  firstSubmittedAt?: number;
  taskId?: string;
};
type Item = Attempt & { index: number; previous: Attempt[]; outputs?: Pick<AssetRef, 'id' | 'relativePath'>[] };
type Batch = Scope & {
  id: string; total: number; items: Item[]; inputFingerprint: string; model: string;
  warnedFor?: string; jobId: string; operation?: string;
  operations?: string[];
  staleRecoveryTake?: string;
};

export function imageLedger(root: string, canvasId: string, nodeId: string) {
  return path.join(root, '.opentv', 'images', digest(JSON.stringify([canvasId, nodeId])));
}

export class ImageNodeBusyError extends Error {}

// A separate, empty SQLite lock survives suspend and is released by the OS on process exit.
export function reserveImage(file: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return lockGuard(file + '.guard', cause => new ImageNodeBusyError('Image node busy. Check the current run before retrying.', { cause }));
}

function withLedger<T>(file: string, run: (db: DatabaseSync) => T) {
  // Even a SELECT must be able to roll back a hot journal after a process crash.
  assertActiveLibrary();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return run(db);
  } finally { db.close(); }
}

const schema = 'PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS ';
const rowsSql = 'SELECT data FROM batches ORDER BY rowid DESC';

function readRows(file: string, latest: boolean): string[] {
  if (!statSync(file, { throwIfNoEntry: false })?.size) return [];
  return withLedger(file, db => {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    if (!table.get('batches')) return [];
    const rows = db.prepare(rowsSql + (latest ? ' LIMIT 1' : '')).all().map(row => String(row.data));
    // Never fall back to an earlier batch. A legacy writer changing the row invalidates the marker.
    if (latest && rows.length && table.get('retired') &&
        db.prepare('SELECT 1 FROM retired WHERE digest=?').get(digest(rows[0]))) return [];
    return rows;
  });
}

export function readImageBatches(file: string, latest = false): Batch[] {
  return readRows(file, latest).map(row => JSON.parse(row));
}

function save(file: string, batch: Batch) {
  withLedger(file, db => {
    db.exec(schema + 'batches (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO batches VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(batch.id, JSON.stringify(batch));
  });
}

function attached(node: CanvasNode, item: Item) {
  return node.data.takeHistory?.find(t => t.id === 'take-' + item.key)?.outputAssets;
}

function saved(batch: Batch) {
  return batch.items.every(item => item.status === 'saved');
}

// A paid failure stays submitted on disk. A different process (or eviction) must
// check the original task again before it can offer a new, billable generation.
const charged = new Map<string, string>();
export function chargedImage(item: Attempt) {
  return item.status === 'submitted' && !!item.taskId && charged.get(item.key) === item.taskId;
}

export function unresolved(item: Item) {
  return item.status === 'unknown' || (item.status === 'submitted' && !chargedImage(item));
}

export function reconcile(file: string, node: CanvasNode, locked = false) {
  const [raw] = readRows(file, true);
  if (raw === undefined) return;
  const last: Batch = JSON.parse(raw);
  for (const item of last.items) {
    if (!unresolved(item)) continue;
    const assets = attached(node, item);
    if (assets?.length) {
      markSaved(last, item, assets);
      if (locked) save(file, last);
    }
  }
  // Reconciliation can change the in-memory batch. Retire only the exact original row, if still current.
  const retire = (job: string) => withLedger(file, db => {
    if (last.items.some(unresolved)) throw unknownImageOrder();
    db.exec(schema + 'retired (digest TEXT PRIMARY KEY, job TEXT)');
    const insert = db.prepare(`INSERT OR IGNORE INTO retired SELECT ?, ? WHERE ? = (${rowsSql} LIMIT 1)`);
    if (!insert.run(digest(raw), job, raw).changes) return;
    for (const item of last.items) charged.delete(item.key);
  });
  return { batch: last, retire };
}

function markSaved(batch: Batch, item: Item, assets: AssetRef[]) {
  const prior = new Set(batch.items.slice(0, item.index).flatMap(i => i.outputs?.map(a => a.id) ?? []));
  const outputs = assets.filter(a => !prior.has(a.id)).map(({ id, relativePath }) => ({ id, relativePath }));
  if (outputs.length) {
    item.status = 'saved';
    item.outputs = outputs;
  }
}

export function imageState(root: string, canvasId: string, node: CanvasNode) {
  if (node.type !== 'image') return;
  const batch = reconcile(imageLedger(root, canvasId, node.id), node)?.batch;
  if (!batch) return;
  const pending = batch.items.find(unresolved);
  return {
    lookup: pending?.status === 'submitted' ? batch : undefined,
    // Preflight can proceed to the locked check, but never bypass an unknown submission.
    receiptJob: pending?.status === 'unknown' ? undefined : batch.jobId,
    // A reconciled canvas can look complete after only the first take was saved.
    needsRun: !saved(batch) || Boolean(batch.staleRecoveryTake &&
      node.data.takeHistory?.at(node.data.activeTakeIndex ?? -1)?.id === batch.staleRecoveryTake),
    unknown: pending?.status === 'unknown',
  };
}

// Only while holding the node reservation. A crash may precede removal of the matching MCP marker.
export async function settleImageReceipt(file: string, node: CanvasNode, receipt: ExecutionReceipt) {
  const owner = await receipt.pendingJob();
  if (!owner) return;
  const last = reconcile(file, node, true)?.batch;
  if (last?.jobId !== owner || last.items.some(unresolved)) return;
  const complete = last.items.every(i => i.status === 'saved' && attached(node, i)?.length);
  await receipt.finishRecovered(owner, complete ? last.operation : undefined);
}

// Ignore an injected account binding only when it preserves the draft's provider choice.
export function implicitAccount(node: CanvasNode, required?: string) {
  return required === 'opendesign-account' && (!node.data.providerId || node.data.providerId === 'opendesign');
}

export async function accountImage(gateway: ProviderGatewayLike, node: CanvasNode, required?: string, signal?: AbortSignal,
  context?: NodeModelValidationContext) {
  if (node.type !== 'image') return false;
  if (required) return required === 'opendesign-account';
  if (node.data.providerId === 'opendesign-account' || node.data.providerId === 'opendesign') return true;
  if (node.data.providerId && node.data.providerId !== 'atlascloud') return false;
  if (node.data.model?.trim().startsWith('opendesign:')) return true;
  try {
    return await gateway.isAccountImage?.(node, signal, context) ?? false;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    // Discovery is advisory. The actual dispatch reports model errors and requires a batch for account images.
    return false;
  }
}

export function checkImageOwner(node: CanvasNode, canvas: CanvasDocument) {
  const current = canvas.nodes.find(n => n.id === node.id);
  if (current?.type !== node.type || node.data.lastJobId !== current.data.lastJobId ||
      (['queued', 'running'].includes(node.data.status) && node.data.status !== current.data.status)) {
    throw new Error('Image run changed. Check the latest result.');
  }
  return current;
}

export class ImageReservations extends Reservations {
  claim(root: string, canvas: CanvasDocument, nodes: CanvasNode[]) {
    for (const node of nodes) {
      if (node.type === 'image') this.held.set(node.id, { node, release: reserveImage(imageLedger(root, canvas.id, node.id)) });
    }
  }
}

export function unknownImageOrder(cause?: unknown) {
  return new Error('The previous image may have been charged. Check workspace orders. Within 24 hours retry unchanged inputs manually, or edit the prompt to start a new order after checking.', { cause });
}

function fresh(id: string, index: number, previous: Attempt[] = []): Item {
  return { index, previous, key: id + '-b' + index + '-r' + previous.length, status: 'unsubmitted' };
}

export class ImageBatch {
  private readonly file: string;
  private readonly node: CanvasNode;
  private readonly batch: Batch;
  private receiptPending = false;
  readonly start: number;
  readonly prior: AssetRef[] = [];
  private current?: Item;

  constructor(file: string, node: CanvasNode, total: number, inputFingerprint: string, manual: boolean,
    jobId: string, operation?: string, expected?: Batch, restart = false) {
    if (!Number.isInteger(total) || total < 1 || total > 4) throw new Error('Invalid image count.');
    this.file = file;
    this.node = node;
    const last = reconcile(file, node, true)?.batch;
    const pending = last?.items.find(unresolved);
    const lookup = pending?.status === 'submitted';
    if ((lookup ? last?.id : undefined) !== expected?.id) throw new Error('Image order changed. Check the latest result.');
    if (!lookup && !inputFingerprint) throw new Error('Cannot verify the image inputs.');
    const same = last && last.inputFingerprint === inputFingerprint && last.total === total;
    if (pending?.status === 'unknown' && last) {
      if (!manual) throw unknownImageOrder();
      if (!same && last.warnedFor !== inputFingerprint) {
        last.warnedFor = inputFingerprint;
        save(file, last);
        throw new Error('Check the previous image order. It may have been charged. Run again with these changed inputs to place a new order.');
      }
    }
    if (restart && pending) throw unknownImageOrder();
    const next = !restart && (lookup || same) ? last?.items.find(i => i.status !== 'saved') : undefined;
    if (operation && !lookup && readImageBatches(file).some(b =>
      (!next || b.id !== last?.id) && (b.operation === operation || b.operations?.includes(operation)))) {
      throw new Error('Image operation already recorded. Check its orders before retrying.');
    }
    if (last && next) {
      this.batch = last;
      this.start = next.index;
      for (const item of last.items.slice(0, next.index)) {
        const assets = attached(node, item);
        const own = assets?.filter(a => item.outputs?.some(o => o.id === a.id)) ?? [];
        this.prior.push(...own);
      }
      if (!lookup && this.missingPrior) {
        throw new Error('An earlier image is missing from the canvas. Check its version or change the prompt to start over.');
      }
      // The pending receipt has one owner, but every caller that continued this batch must remain deduplicated.
      const operations = new Set(last.operations);
      if (last.operation) operations.add(last.operation);
      if (same && operation) operations.add(operation);
      last.operations = [...operations];
      if (!lookup) {
        last.jobId = jobId;
        last.operation = operation;
      }
      last.staleRecoveryTake = lookup && (!same || this.missingPrior) ? 'take-' + next.key : undefined;
      return;
    }
    const id = randomUUID();
    this.start = 0;
    this.batch = { id, jobId, operation, operations: operation ? [operation] : [], total, inputFingerprint, accountHash: '', model: '',
      items: Array.from({ length: total }, (_, i) => fresh(id, i)) };
  }

  localFrame() {
    this.current = this.batch.items[0];
  }

  retryReceipt() {
    if (!this.receiptPending) return;
    try {
      save(this.file, this.batch);
      this.receiptPending = false;
    } catch { console.warn('Image receipt write failed. The original submission key is preserved.'); }
  }

  private get missingPrior() {
    return this.batch.items.slice(0, this.start).some(item =>
      !item.outputs?.length || item.outputs.some(output => !this.prior.some(asset => asset.id === output.id)));
  }

  get completesRecovery() { return this.start + 1 === this.batch.total && !this.missingPrior; }

  get saved() { return saved(this.batch); }

  get canRelease() { return !this.batch.items.some(unresolved); }

  submissionError(cause: unknown) {
    return this.current?.status === 'unknown' ? unknownImageOrder(cause) : cause;
  }

  get takeId() { return this.current && 'take-' + this.current.key; }

  item(index: number) {
    const batch = this.batch;
    let item = batch.items[index];
    if (chargedImage(item)) throw unknownImageOrder();
    if (item.status === 'failed') {
      const { index: slot, previous, ...attempt } = item;
      batch.items[index] = item = fresh(batch.id, slot, [...previous, attempt]);
    }
    if (item.key !== fresh(batch.id, index, item.previous).key || item.key.length > 128 || item.status === 'saved') {
      throw new Error('Invalid image order. Check the original submission.');
    }
    const replay = item.status === 'unknown';
    const persist = (change: Partial<Attempt>) => {
      const next = { ...item, ...change };
      // Publish the transition to the receipt owner only after SQLite has committed it.
      save(this.file, { ...batch, items: batch.items.with(index, next) });
      this.current = batch.items[index] = item = next;
    };
    const checkTime = () => {
      const elapsed = Date.now() - (item.firstSubmittedAt ?? NaN);
      if (!(elapsed >= 0 && elapsed < 86_400_000)) throw unknownImageOrder();
    };
    return {
      model: batch.model, taskId: item.taskId, uploaded: replay ? item.uploaded : undefined,
      prepare: (scope: Scope, model: string) => {
        if (!scope.accountHash || (batch.accountHash && (batch.accountHash !== scope.accountHash ||
            batch.workspaceId !== scope.workspaceId || batch.model !== model))) {
          throw new Error('Return to the original image account, workspace and model to check the order.');
        }
        if (replay) checkTime();
        Object.assign(batch, scope, { model });
        this.current = item;
        // A crash can leave the take on the canvas before committed() updates the ledger.
        if (item.taskId) save(this.file, batch);
        return item.key;
      },
      dispatch: (endpoint: string, body: string, uploaded: string[]) => {
        const requestFingerprint = digest(body);
        if (replay || item.status === 'unknown') {
          checkTime();
          if (item.endpoint !== endpoint || item.requestFingerprint !== requestFingerprint) throw unknownImageOrder();
          return;
        }
        if (item.status !== 'unsubmitted') throw new Error('Image already submitted.');
        persist({ endpoint, uploaded, requestFingerprint, firstSubmittedAt: Date.now(), status: 'unknown' });
      },
      accepted: (taskId: string) => {
        if (typeof taskId !== 'string' || !taskId.trim()) throw unknownImageOrder();
        item.taskId = taskId;
        item.status = 'submitted';
        // The write-ahead key remains durable. Keep saving the paid result if the receipt write fails.
        this.receiptPending = true;
        this.retryReceipt();
      },
      failed: (cost?: number) => {
        if (cost && item.taskId) {
          if (charged.size >= 1024) charged.delete(charged.keys().next().value!);
          charged.set(item.key, item.taskId);
          return;
        }
        if (cost || (replay && !item.taskId)) throw unknownImageOrder();
        persist({ status: 'failed' });
      },
    };
  }

  committed(canvas: CanvasDocument) {
    const item = this.current;
    if (!item) return;
    const node = canvas.nodes.find(n => n.id === this.node.id);
    const assets = node && attached(node, item);
    if (!assets?.length) throw new Error('Image was not saved to the canvas.');
    markSaved(this.batch, item, assets);
    if (this.batch.accountHash) {
      this.receiptPending = true;
      this.retryReceipt();
    }
    this.current = undefined;
  }
}

export type ImageBatchItem = ReturnType<ImageBatch['item']>;
