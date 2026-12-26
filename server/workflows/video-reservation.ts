import { mkdirSync, rmSync } from '../projects/project-files.ts';
import { MediaNodeBusyError } from '../providers/errors.ts';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { digest, lockGuard, Reservations } from './media-guard.ts';
import type { CanvasDocument, CanvasNode, ProjectMetadata } from '../../shared/types.ts';

function location(root: string, canvasId: string, nodeId: string) {
  return path.join(root, '.opentv', 'video-locks', digest(JSON.stringify([canvasId, nodeId])));
}

export { MediaNodeBusyError };
const busy = (cause: unknown) => new MediaNodeBusyError(cause);

// A separate SQLite reservation holds the node through provider waits and local saves.
// It cannot time out under a suspended desktop, and the OS releases it on process exit.
export function reserveMediaNode(root: string, canvasId: string, nodeId: string) {
  const file = location(root, canvasId, nodeId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return lockGuard(file + '.guard', busy);
}

// ProjectStore serializes claims with deletion. Probe and close every handle
// before removing project.json, including on Windows where open files block rm.
export function removeIdleVideoGuards(root: string) {
  const dir = path.join(root, '.opentv', 'video-locks');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.guard$/.test(name)) continue;
    const file = path.join(dir, name);
    lockGuard(file, busy)();
    rmSync(file);
  }
}

export function checkMediaSnapshot(previous: CanvasNode, current?: CanvasNode) {
  if (current?.type !== previous.type || previous.data.lastJobId !== current.data.lastJobId ||
      (['running', 'queued'].includes(previous.data.status) && previous.data.status !== current.data.status)) {
    throw new MediaNodeBusyError();
  }
}

// Reserve before the workflow writes queued job IDs. Release children individually
// so cancelling one does not block a manual run for the lifetime of its siblings.
export class WorkflowReservations extends Reservations {

  claim(project: ProjectMetadata, canvasId: string, nodes: CanvasNode[]) {
    for (const node of nodes) {
      if (node.type !== 'video') continue;
      this.held.set(node.id, { node, release: reserveMediaNode(project.rootDir, canvasId, node.id) });
    }
  }

  check(canvas: CanvasDocument) {
    const current = new Map(canvas.nodes.map(n => [n.id, n]));
    for (const { node } of this.held.values()) checkMediaSnapshot(node, current.get(node.id));
  }
}
