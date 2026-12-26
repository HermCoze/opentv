import fs from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { mock } from 'node:test';

if (!isMainThread) {
  mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('Full disk'), { code: 'ENOSPC' }); });
}
