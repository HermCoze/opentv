import { readFile } from 'node:fs/promises';
import type { ProjectsLocation } from '../../server/projects/location.ts';
import { stop, type Issue } from './migrationTypes.ts';

export function ticketFile(location: ProjectsLocation, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) stop('invalid');
  return location.configPath + '.copy-' + id;
}

export async function copyResult(location: ProjectsLocation, details = false) {
  if (location.source !== 'config' || location.pendingList) return;
  const { revision, lastStatus }: {
    revision: number;
    lastStatus?: { copy?: string; result?: string; reason?: Issue; sourceWarning?: Issue };
  } = JSON.parse(await readFile(location.configPath, 'utf8'));
  if (revision === location.revision && typeof lastStatus?.copy === 'string' &&
      (lastStatus.result === 'rolledBack' || lastStatus.result === 'completed')) {
    return { copy: lastStatus.copy as string, result: lastStatus.result as 'completed' | 'rolledBack',
      ...(details && lastStatus.reason && { reason: lastStatus.reason }),
      ...(details && lastStatus.sourceWarning && { sourceWarning: lastStatus.sourceWarning }) };
  }
}
