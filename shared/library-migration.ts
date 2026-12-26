export type Phase = 'planning' | 'stopping' | 'copying' | 'verifying' | 'switching' | 'restarting' | 'abandoning';
export type Progress = { phase: Phase; bytes: number; total: number; reused: number };
export type Issue = { code: string; file?: string; missing?: string };
export type Plan = {
  id: string; from: string; to: string; projects: number; links: number; files: number;
  bytes: number; required: number; free: number; conflicts: string[]; problems: Issue[];
};
export type Action = 'resume' | 'abandon' | 'forget';
export type Pending = { id: string; from?: string; to?: string; actions: Action[]; problem?: Issue };
export type Result = {
  status: 'pendingRestart' | 'abandoned' | 'forgotten' | 'cancelled' | 'failed';
  problems: Issue[]; reused?: number; retained?: boolean;
};

export type MigrationStatus = {
  pending: Pending[];
  dismissedCopy?: string;
  last?: { copy: string; result: 'completed' | 'rolledBack'; reason?: Issue; sourceWarning?: Issue; previous?: string };
  outcome?: Result;
};
export type MigrationCommand =
  | { action: 'copyPlan' | 'copyStatus' | 'copyProgress' | 'copyCancel' | 'copyDismiss' }
  | { action: 'start' | Action | 'openPrevious'; id: string };
