import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { ProjectStore } from '../server/projects/store.ts';
import { rawProcessEnv } from '../server/providers/store.ts';

const hostedHealth = { ok: true, version: '0.1.13', ffmpegAvailable: false, ffprobeAvailable: false };

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cli library ')));
  const profile = path.join(home, '.opentv');
  const active = path.join(home, 'server library');
  const local = path.join(home, 'OpenTVProjects');
  const runtime = path.join(profile, 'runtime.json');
  const binding = path.join(home, '.opentv.json');
  const out = path.join(home, 'final.opendesign-tv.zip');
  const env = {
    HOME: home, USERPROFILE: home, SystemRoot: rawProcessEnv().SystemRoot, OPENTV_HOME: profile,
    OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
  };
  const processEnv = rawProcessEnv();
  const { HOME, USERPROFILE } = processEnv;
  processEnv.HOME = processEnv.USERPROFILE = home;
  t.after(() => {
    if (HOME === undefined) delete processEnv.HOME;
    else processEnv.HOME = HOME;
    if (USERPROFILE === undefined) delete processEnv.USERPROFILE;
    else processEnv.USERPROFILE = USERPROFILE;
  });
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(profile);
  function cli(...args: string[]) {
    return new Promise<{ exit: number; data?: { projectsDir?: string; projectId?: string }; error?: { code: string; message: string } }>((resolve, reject) => {
      execFile(process.execPath, ['--experimental-strip-types', path.resolve('cli/index.ts'), ...args],
        { cwd: home, env, timeout: 30_000 }, (error, stdout, stderr) => {
          try {
            resolve({ exit: Number(error?.code ?? 0), ...JSON.parse(stdout) });
          } catch {
            reject(error ?? new Error(stderr));
          }
        });
    });
  }

  async function start() {
    await new ProjectStore(local, {}, env).createProject({ id: 'same', name: 'Earlier cut' });
    await new ProjectStore(active, {}, env).createProject({ id: 'same', name: 'Current cut' });
    const server = spawn(process.execPath, ['--experimental-strip-types', 'server/index.ts'], {
      env: { ...env, OPENTV_PROJECTS_DIR: active, OPENTV_PORT: '0' }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    const closed = once(server, 'close');
    cleanup.push(async () => {
      if (server.exitCode === null && !server.signalCode) server.kill('SIGKILL');
      await closed;
    });
    for (let i = 0; i < 300 && !existsSync(runtime) && server.exitCode === null; i++) await delay(50);
    const record = JSON.parse(await readFile(runtime, 'utf8'));
    assert.equal(record.pid, server.pid);
    assert.equal(record.projectsDir, active);
    assert.equal((await cli('project', 'use', 'same')).exit, 0);
    const exported = await cli('project', 'export', '--out', out);
    assert.equal(exported.exit, 0);
    assert.equal(exported.data?.projectsDir, active);
    const archive = await readFile(out);
    const original = await readFile(binding);
    assert.equal(JSON.parse(original.toString()).projectName, 'Current cut');
    assert.ok((await JSZip.loadAsync(archive)).file('current-cut/project.json'));
    return {
      record,
      async stop() {
        server.kill('SIGKILL');
        await closed;
        assert.ok(existsSync(runtime));
      },
      async unchanged() {
        assert.deepEqual(await readFile(out), archive);
        assert.deepEqual(await readFile(binding), original);
      },
    };
  }
  return { home, env, active, local, runtime, out, binding, cli, start, cleanup };
}

test('an environment proxy never sees requests to a local Studio', async t => {
  const { env, out, cli, start, cleanup } = await fixture(t);
  const { record } = await start();
  let connections = 0;
  const proxy = createServer((_, res) => res.writeHead(502).end());
  proxy.on('connection', () => connections++);
  proxy.on('connect', (_, socket) => socket.destroy());
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanup.push(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  Object.assign(env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:' + address.port, NO_PROXY: '' });
  const check = async (...args: string[]) => {
    for (const command of [['project', 'list'], ['project', 'import', out]]) {
      assert.equal((await cli(...command, ...args)).exit, 0);
    }
    assert.equal(connections, 0);
  };
  await check();
  await check('--server-url', record.origin);
  await check('--server-url', 'http://localhost:' + record.port);

  const paths: string[] = [];
  const ipv6 = createServer((req, res) => {
    paths.push(req.url!);
    req.resume();
    res.end(JSON.stringify(req.url === '/api/health' ? hostedHealth : { project: {}, canvas: {} }));
  });
  ipv6.listen(0, '::1');
  await once(ipv6, 'listening');
  cleanup.push(() => new Promise<void>(resolve => ipv6.close(() => resolve())));
  const listener = ipv6.address();
  assert.ok(listener && typeof listener === 'object');
  assert.equal((await cli('project', 'import', out, '--server-url', 'http://[::1]:' + listener.port)).exit, 0);
  assert.deepEqual(paths, ['/api/health', '/api/projects/import?wait=1']);
  assert.equal(connections, 0);

  Object.assign(env, { OPENTV_SERVER_URL: record.origin });
  await check();
});

test('a v0.1.13 canvas binding can point to project B while retaining project A’s root', async t => {
  const { local, binding, cli } = await fixture(t);
  const store = new ProjectStore(local);
  const first = await store.createProject({ name: 'First' });
  const second = await store.createProject({ name: 'Second' });
  const original = JSON.stringify({
    projectId: second.project.id, canvasId: second.canvas.id, rootDir: first.project.rootDir,
  });
  await writeFile(binding, original);
  assert.equal((await cli('canvas', 'list')).data?.projectId, second.project.id);
  assert.equal(await readFile(binding, 'utf8'), original);
  assert.equal((await cli('project', 'use', second.project.id)).exit, 0);
  assert.equal(JSON.parse(await readFile(binding, 'utf8')).rootDir, second.project.rootDir);
  await writeFile(binding, original);
  assert.equal((await cli('project', 'unuse')).exit, 0);
  assert.equal(existsSync(binding), false);
});

test('a killed server and a reused port never receive a project upload', async t => {
  const { runtime, out, cli, start, cleanup } = await fixture(t);
  const { record, stop, unchanged } = await start();
  await stop();
  let response = { status: 200, body: 'ok', type: 'text/plain' };
  let firstHealthy = false;
  let bytes = 0;
  let unexpected = 0;
  const listener = createServer(async (req, res) => {
    if (req.url !== '/api/health' || req.method !== 'GET' || req.headers.authorization || req.headers['x-opentv-token']) unexpected++;
    for await (const chunk of req) bytes += chunk.length;
    if (firstHealthy) {
      firstHealthy = false;
      res.end(JSON.stringify({ ...hostedHealth, projectsDir: record.projectsDir }));
      return;
    }
    res.writeHead(response.status, { 'Content-Type': response.type }).end(response.body);
  });
  listener.listen(record.port, '127.0.0.1');
  await once(listener, 'listening');
  cleanup.push(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const upload = (...args: string[]) => cli('project', 'import', out, '--use', ...args);
  for (response of [
    { status: 200, body: '<html>Unrelated</html>', type: 'text/html' },
    { status: 200, body: '{"status":"UP","service":"other"}', type: 'application/json' },
    { status: 200, body: '{"ok":true,"service":"other"}', type: 'application/json' },
    { status: 200, body: '{"ok":true,"service":"image-resizer","version":"1.2.3"}', type: 'application/json' },
    { status: 200, body: JSON.stringify({ ...hostedHealth, projectsDir: record.projectsDir, service: 'other' }), type: 'application/json' },
    { status: 200, body: '{"ok":true,"version":"1.2.3"}', type: 'application/json' },
    { status: 200, body: '{"ok":true}', type: 'application/json' },
    { status: 200, body: 'ok', type: 'text/plain' },
    { status: 200, body: 'ok from another service', type: 'text/plain' },
    { status: 404, body: 'Not found', type: 'text/plain' },
  ]) {
    for (const pid of [record.pid, process.pid]) {
      await writeFile(runtime, JSON.stringify({ ...record, pid }));
      assert.equal((await upload()).error?.code, 'library_stale');
      assert.equal((await cli('project', 'unuse')).error?.code, 'library_stale');
      const explicit = await cli('project', 'import', out, '--server-url', record.origin);
      assert.equal(explicit.error?.code, response.status === 404 ? 'STUDIO_UNHEALTHY' : 'STUDIO_UNAVAILABLE');
      assert.equal(bytes, 0);
      assert.equal(unexpected, 0);
      await unchanged();
    }
  }
  // Recheck after discovery, immediately before sending archive bytes.
  firstHealthy = true;
  response = { status: 200, body: '<html>Replaced</html>', type: 'text/html' };
  assert.equal((await upload()).error?.code, 'STUDIO_INSTANCE_CHANGED');
  await writeFile(runtime, JSON.stringify(record));
  response = { status: 200, body: '{"ok":true}', type: 'application/json' };
  assert.equal((await upload()).error?.code, 'library_stale');
  assert.equal(bytes, 0);
  assert.equal(unexpected, 0);
  await unchanged();
});

test('remote and legacy servers bind without a local PID or a local library', async t => {
  const { binding, local, cli, cleanup } = await fixture(t);
  let health = '';
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith('/api/health')) return res.end(health);
    res.end(JSON.stringify({ result: { structuredContent: { project: { id: 'same' } } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  // A path-prefixed URL follows the remote transport, even on a local fixture.
  const origin = 'http://127.0.0.1:' + address.port + '/studio';
  const remote = (...args: string[]) => cli(...args, '--server-url', origin);
  for (health of [JSON.stringify(hostedHealth), JSON.stringify({ ...hostedHealth, mediaBatches: true }),
    JSON.stringify({ ...hostedHealth, projectsDir: local })]) {
    assert.equal((await remote('project', 'use', 'same')).exit, 0);
    const original = await readFile(binding, 'utf8');
    assert.equal(JSON.parse(original).projectId, 'same');
    assert.ok(!original.includes(origin));
    assert.equal((await remote('canvas', 'list')).exit, 0);
    assert.equal((await remote('project', 'unuse')).exit, 0);
    assert.equal(existsSync(local), false);
  }
});

test('a live runtime PID and directory-free health require an OpenTV identity response before upload', async t => {
  const { runtime, out, cli, start, cleanup } = await fixture(t);
  const { record, stop, unchanged } = await start();
  await stop();
  await writeFile(runtime, JSON.stringify({ ...record, pid: process.pid }));
  const requests: string[] = [];
  let bytes = 0;
  let identified = false;
  const listener = createServer(async (req, res) => {
    requests.push(req.method + ' ' + req.url);
    for await (const chunk of req) bytes += chunk.length;
    if (req.url === '/api/runtime-config' && identified) {
      identified = false;
      return res.end(JSON.stringify({ featureFlags: { hostedSkillsCatalogEnabled: true, pricingPageEnabled: true }, notices: [] }));
    }
    res.end(JSON.stringify(hostedHealth));
  });
  listener.listen(record.port, '127.0.0.1');
  await once(listener, 'listening');
  cleanup.push(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const upload = () => cli('project', 'import', out, '--use');
  assert.equal((await upload()).error?.code, 'library_stale');
  const pair = ['GET /api/health', 'GET /api/runtime-config'];
  assert.deepEqual(requests.splice(0), pair);
  identified = true;
  assert.equal((await upload()).error?.code, 'STUDIO_INSTANCE_CHANGED');
  assert.deepEqual(requests, [...pair, ...pair]);
  assert.equal(bytes, 0);
  await unchanged();
});
