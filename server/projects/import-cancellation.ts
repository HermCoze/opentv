import { rm } from './project-files.ts';
export async function commitImportedAsset(index: Record<string, unknown>, key: string, item: unknown, path: string, signal?: AbortSignal) {
  if (signal?.aborted) { await rm(path, { force: true }); signal.throwIfAborted(); }
  index[key] = item;
}
