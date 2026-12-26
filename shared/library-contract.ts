export type LibraryProblem = 'nonempty' | 'network' | 'removable' | 'cloud' | 'root' | 'protected'
  | 'nested' | 'writable' | 'unknown' | 'diskCheck' | 'replaced' | 'drafts' | 'busy' | 'failed' | 'tools' | 'list' | 'restart';
export interface LibraryInfo {
  dir: string;
  source: 'default' | 'config' | 'env' | 'explicit';
  free?: number;
  previous?: string;
  draftDirs?: string[];
}
export interface LibraryPlan {
  id: string;
  from: string;
  to: string;
  projects: number;
  links: number;
  legacy?: boolean;
}
export type LibraryResult = {
  info?: LibraryInfo;
  plan?: LibraryPlan;
  error?: LibraryProblem;
  tools?: string[];
  retry?: string;
};
export type LibraryCommand = { action: 'info' | 'choose' | 'back' | 'locate' } | { action: 'commit' | 'cancel' | 'retry'; id: string };
export type LibraryAction = (command: LibraryCommand) => Promise<LibraryResult>;

export function libraryCommand(value: unknown): value is LibraryCommand {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'action')) return false;
  const { action, id } = value as Record<string, unknown>;
  if (action === 'info' || action === 'choose' || action === 'back' || action === 'locate') return Object.keys(value).length === 1;
  return (action === 'commit' || action === 'cancel' || action === 'retry') && Object.keys(value).length === 2 &&
    Object.hasOwn(value, 'id') && typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
}
