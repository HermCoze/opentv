import type { identifyLibrary } from '../../server/projects/library-lock.ts';

export type Root = ReturnType<typeof identifyLibrary>;
export type Phase = 'planning' | 'stopping' | 'copying' | 'verifying' | 'switching' | 'restarting' | 'abandoning';
export type Progress = { phase: Phase; bytes: number; total: number; reused: number };
export type Issue = { code: string; file?: string; missing?: string };
export type Plan = {
  id: string; from: string; to: string; projects: number; links: number; files: number;
  bytes: number; required: number; free: number; conflicts: string[]; problems: Issue[];
};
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
