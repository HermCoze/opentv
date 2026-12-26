import { create } from 'zustand';
import type { LibraryCommand, LibraryResult } from '@shared/library-contract';
import type { MigrationStatus } from '@shared/library-migration';
import { getHost, library } from '../../host';

export async function requestLibrary(command: LibraryCommand): Promise<LibraryResult> {
  try {
    const result = await getHost().invoke<LibraryResult>(library, 'manage', command);
    if (result.ok && result.data) return result.data;
  } catch {
    return { error: 'failed' };
  }
  return { error: 'failed' };
}

export const useMigration = create<{
  open?: 'plan' | 'status';
  status?: MigrationStatus;
  unavailable?: boolean;
}>(() => ({}));

export async function refreshMigration(launch = false) {
  const host = getHost();
  if (host.surface !== 'desktop' || !host.available(library)) return;
  const { migration: status, error } = await requestLibrary({ action: 'copyStatus' });
  if (useMigration.getState().open) return;
  const notify = launch && status && (status.pending.some(item => item.id !== status.dismissedCopy) || status.last || status.outcome);
  useMigration.setState({ status, unavailable: !!error, open: notify ? 'status' : undefined });
}
