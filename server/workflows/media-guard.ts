import { assertActiveLibrary } from '../projects/library-scope.ts';
import { hash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CanvasNode } from '../../shared/types.ts';

export const digest = (value: string) => hash('sha256', value);

// Images and videos use distinct paths and ledgers.
export function lockGuard(file: string, busy: (cause: unknown) => Error) {
  assertActiveLibrary();
  const guard = new DatabaseSync(path.toNamespacedPath(file));
  try {
    guard.exec('BEGIN IMMEDIATE');
  } catch (error) {
    guard.close();
    const code = Number((error as { errcode?: number }).errcode) & 255;
    if (code !== 5 && code !== 6) throw error;
    throw busy(error);
  }
  return () => { if (guard.isOpen) guard.close(); };
}

export class Reservations {
  protected readonly held = new Map<string, { node: CanvasNode; release: () => void }>();

  has(id: string) { return this.held.has(id); }

  release(id: string) {
    const entry = this.held.get(id);
    this.held.delete(id);
    entry?.release();
  }

  close() {
    const failures = [];
    for (const id of this.held.keys()) {
      try { this.release(id); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Media reservation close failed.');
  }
}
