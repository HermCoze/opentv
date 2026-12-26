import fs from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { mock } from 'node:test';

if (!isMainThread) {
  const write = fs.writeSync;
  mock.method(fs, 'writeSync', (fd, bytes, offset, length) => {
    if (length < 1024 * 1024) return write(fd, bytes, offset, length);
    write(fd, bytes, offset, 4096);
    write(1, 'midfile');
    process.kill(process.pid, 'SIGKILL');
  });
}
