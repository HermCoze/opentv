import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { probeOriginHealth } from '../cli/client.ts';

test('health detection accepts released and newer servers but no other service', async t => {
  let body: unknown;
  const server = createServer((_, response) => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(body)));
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = { ok: true, version: '0.1.0', ffmpegAvailable: false, ffprobeAvailable: false };
  const probe = async (value: unknown) => {
    body = value;
    return probeOriginHealth('http://127.0.0.1:' + address.port);
  };
  for (const accepted of [
    base,
    { ...base, projectsDir: '/srv/projects', pid: 42, mediaBatches: true },
    { ...base, projectsDir: 'D:\\Projects', ffmpegAvailable: true, ffmpegPath: 'C:\\ffmpeg.exe' },
    { ...base, addedLater: { nested: true } },
  ]) assert.equal(await probe(accepted), true, JSON.stringify(accepted));
  for (const rejected of [
    null, 'ok', [], { ok: true }, { ok: true, version: '1.2.3' }, { ...base, version: ' ' },
    { ...base, service: 'image-resizer' }, { ...base, projectsDir: 'relative' }, { ...base, pid: 0 },
    { ...base, ffmpegAvailable: true }, { ...base, ffprobePath: '/bin/ffprobe' },
  ]) assert.equal(await probe(rejected), false, JSON.stringify(rejected));
});
