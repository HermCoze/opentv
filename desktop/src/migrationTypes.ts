import type { identifyLibrary } from '../../server/projects/library-lock.ts';

import type { Issue, Plan } from '../../shared/library-migration.ts';
export type { Issue, Phase, Plan, Progress } from '../../shared/library-migration.ts';

export type Root = ReturnType<typeof identifyLibrary>;
export type Operation = {
  id: string; source: Root; target: Root; revision: number; stamp: string; bytes: number; metadata: Record<string, string>;
};
export type Run = {
  action: 'plan' | 'copy' | 'reopen' | 'check' | 'abandon';
  op: Operation;
  cancelled: Int32Array;
  journal?: string;
};
export type Report = { plan: Plan; stamp: string; reused: number };
export function issue(error: unknown, file?: string): Issue {
  const e = error as Partial<Issue> & { problem?: string };
  if (error instanceof SyntaxError) return { code: 'invalidJson', file };
  return { code: e.problem ?? e.code ?? 'failed', file: e.file ?? file, ...(e.missing && { missing: e.missing }) };
}

export function stop(code: string, file?: string, missing?: string): never {
  throw Object.assign(new Error('Library copy stopped'), { code, file, missing });
}
