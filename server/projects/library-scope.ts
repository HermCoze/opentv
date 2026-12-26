import { AsyncLocalStorage } from 'node:async_hooks';
import type { LibraryWriter } from './library-lock.ts';

// A detached job inherits its initiating writer without importing the SQLite
// lock implementation into standalone media tools.
const activeWriter = new AsyncLocalStorage<LibraryWriter>();

export function inLibrary<T>(writer: LibraryWriter, work: () => T): T {
  return activeWriter.run(writer, work);
}

export function assertActiveLibrary() {
  activeWriter.getStore()?.assertCurrent();
}
