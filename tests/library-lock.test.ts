import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import lockfile from 'proper-lockfile';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMaintenance } from '../desktop/src/maintenance.ts';
import { commitProjectsLocation } from '../desktop/src/projectsLocation.ts';
import { identifyLibrary, LibraryWriter, withLibraryMaintenance } from '../server/projects/library-lock.ts';
import { requireProjectsLocation } from '../server/projects/location.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { cleanupServerHome, createServer } from './fixtures/server.ts';

async function fixture(t: TestContext) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'library locks '));
  const beforeRemove = cleanupServerHome(t, home, 5);
  t.mock.method(os, 'homedir', () => home);
  const env = { HOME: home, USERPROFILE: home, OPENTV_HOME: path.join(home, '.opentv') };
  const current = requireProjectsLocation(env);
  const targetDir = path.join(home, 'other library');
  await fs.mkdir(targetDir);
  const target = identifyLibrary(targetDir);
  const writer = new LibraryWriter(current);
  writer.enter().close();
  const source = identifyLibrary(current.dir);
  const events: string[] = [];
  const options = {
    env, maintenance: createMaintenance(),
    sidecar: {
      async quiesce(interrupt: boolean) {
        assert.equal(interrupt, false);
        return {
          state: 'idle' as const,
          async stopForSwitch() { events.push('stop'); return true; },
          async resume() { events.push('resume'); },
        };
      },
    },
    async restore() { events.push('restore'); },
  };
  return { home, env, current, source, target, options, writer, events, beforeRemove };
}

test('a live writer in another profile drains under both gates and a crash releases OS locks', async t => {
  const { env, source, target, writer } = await fixture(t);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { LibraryWriter } from './server/projects/library-lock.ts';
    import { requireProjectsLocation } from './server/projects/location.ts';
    const owner = new LibraryWriter(requireProjectsLocation({ OPENTV_HOME: 'other-profile' }, { projectsRoot: process.argv[1] }));
    const held = owner.enter();
    process.send('registered');
    process.once('message', () => process.exit(9));
  `, source.path], { env: { ...env, SystemRoot: rawProcessEnv().SystemRoot },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.connected) child.disconnect(); });
  const exit = once(child, 'exit');
  assert.deepEqual(await Promise.race([once(child, 'message'), exit]), ['registered', undefined]);
  await assert.rejects(withLibraryMaintenance([target, source], { timeoutMs: 0 }, async () => assert.fail()), { code: 'library_busy' });
  const controller = new AbortController();
  const pending = withLibraryMaintenance([source, target], { signal: controller.signal }, async () => assert.fail());
  assert.throws(() => writer.enter(), { code: 'library_busy' });
  assert.throws(() => new LibraryWriter(requireProjectsLocation({}, { projectsRoot: target.path })).enter(), { code: 'library_busy' });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  writer.enter().close();
  const drained = withLibraryMaintenance([source, target], {}, async () => 'exclusive');
  child.send('crash');
  assert.equal((await exit)[0], 9);
  assert.equal(await drained, 'exclusive');
  writer.enter().close();
});

test('a switch invalidates an existing MCP connection even after switching back', async t => {
  const { env, current, source, target, options, writer } = await fixture(t);
  const deps = createDefaultMcpDeps({ env, transport: 'stdio', configPath: path.join(env.OPENTV_HOME, 'config.json') });
  const first = await commitProjectsLocation(current, target, options);
  assert.equal(first.revision, 1);
  const stale = await callOpenTvMcpTool('opentv_create_project', { name: 'stale' }, deps);
  assert.equal(stale.structuredContent?.code, 'library_stale');
  assert.deepEqual(await fs.readdir(source.path), []);
  const next = requireProjectsLocation(env);
  const saved = new LibraryWriter(next);
  const second = await commitProjectsLocation(next, source, options);
  assert.equal(second.revision, 2);
  assert.deepEqual(JSON.parse(await fs.readFile(current.configPath + '.previous', 'utf8')), first);
  assert.throws(() => writer.enter(), { code: 'library_stale' });
  assert.throws(() => saved.enter(), { code: 'library_stale' });
  await assert.rejects(commitProjectsLocation(next, source, options), { code: 'library_stale' });
  new LibraryWriter(requireProjectsLocation(env)).enter().close();
});

test('startup and repeated access never recreate missing or replaced saved directories', async t => {
  const { env, current, target, options } = await fixture(t);
  await commitProjectsLocation(current, target, options);
  const store = new ProjectStore(undefined, {}, env);
  await fs.rename(target.path, target.path + '.offline');
  await assert.rejects(store.ensureRoot(), { code: 'library_missing' });
  await assert.rejects(createServer(), { code: 'library_missing' });
  assert.throws(() => createDefaultMcpDeps({ env }), { code: 'library_missing' });
  await assert.rejects(fs.stat(target.path), { code: 'ENOENT' });
  await fs.mkdir(target.path);
  await assert.rejects(createServer(), { code: 'library_replaced' });
  assert.throws(() => new ProjectStore(undefined, {}, env), { code: 'library_replaced' });
  assert.deepEqual(await fs.readdir(target.path), []);
});

test('failure before rename preserves the active preference and restores the service and writers', async t => {
  const { env, current, source, target, options, events } = await fixture(t);
  await commitProjectsLocation(current, target, options);
  const previous = await fs.readFile(current.configPath);
  const saved = requireProjectsLocation(env);
  const rename = fs.rename;
  const interrupted = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === saved.configPath) throw new Error('interrupted');
    return rename(from, to);
  });
  events.length = 0;
  await assert.rejects(commitProjectsLocation(saved, source, options), /interrupted/);
  interrupted.mock.restore();
  assert.deepEqual(events, ['stop', 'restore', 'resume']);
  assert.deepEqual(await fs.readFile(saved.configPath), previous);
  assert.deepEqual(await fs.readFile(saved.configPath + '.previous'), previous);
  new LibraryWriter(saved).enter().close();
  assert.equal((await commitProjectsLocation(saved, source, options)).revision, 2);
});

test('maintenance rejects HTTP writes and cancellation restores admission to the listening server', async t => {
  const { current, source, target, beforeRemove } = await fixture(t);
  const server = await createServer({ projectsDir: current.dir, enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  await server.listen(0);
  const controller = new AbortController();
  const waiting = withLibraryMaintenance([target, source], { signal: controller.signal }, async () => assert.fail());
  const save = () => server.app.request('/api/projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'new project' }),
  });
  const refused = await save();
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).code, 'library_busy');
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.ok((await save()).ok);
});

test('an unverifiable launcher blocks commit and restores the previous writer', async t => {
  const { env, current, target, options, events, writer } = await fixture(t);
  await fs.mkdir(env.OPENTV_HOME);
  const file = path.join(env.OPENTV_HOME, 'run-mcp.mjs');
  await fs.writeFile(file, 'custom');
  await assert.rejects(commitProjectsLocation(current, target, options), { code: 'library_tools' });
  assert.deepEqual(events, ['stop', 'restore', 'resume']);
  assert.equal(await fs.readFile(file, 'utf8'), 'custom');
  assert.equal(requireProjectsLocation(env).revision, 0);
  writer.enter().close();
});

test('process exit between fsync and preference rename leaves a retryable old revision', async t => {
  const { env, current, source, target, options } = await fixture(t);
  const first = await commitProjectsLocation(current, target, options);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { createMaintenance } from './desktop/src/maintenance.ts';
    import { commitProjectsLocation } from './desktop/src/projectsLocation.ts';
    import { identifyLibrary } from './server/projects/library-lock.ts';
    import { requireProjectsLocation } from './server/projects/location.ts';
    const current = requireProjectsLocation(process.env);
    const rename = fs.rename;
    fs.rename = (from, to) => {
      if (to === current.configPath) process.exit(23);
      return rename(from, to);
    };
    await commitProjectsLocation(current, identifyLibrary(process.argv[1]), {
      env: process.env, maintenance: createMaintenance(), async restore() {},
      sidecar: { async quiesce() { return { state: 'idle', async stopForSwitch() { return true; }, async resume() {} }; } },
    });
  `, source.path], { env: { ...env, SystemRoot: rawProcessEnv().SystemRoot }, stdio: ['ignore', 'ignore', 'inherit'] });
  assert.equal((await once(child, 'exit'))[0], 23);
  assert.deepEqual(JSON.parse(await fs.readFile(current.configPath, 'utf8')), first);
  const saved = requireProjectsLocation(env);
  new LibraryWriter(saved).enter().close();
  assert.equal((await commitProjectsLocation(saved, source, options)).revision, 2);
});

test('admission closes before draining saves and an unavailable child never authorizes a switch', async t => {
  const { options, writer, current, target, events } = await fixture(t);
  const states = ['busy', 'unavailable'] as const;
  let calls = 0;
  const sidecar = { async quiesce() {
    assert.throws(() => writer.enter(), { code: 'library_busy' });
    return { state: states[calls++], async resume() {}, async stopForSwitch() { return assert.fail(); } };
  } };
  await assert.rejects(commitProjectsLocation(current, target, { ...options, sidecar }), { code: 'library_busy' });
  assert.equal(calls, 2);
  assert.deepEqual(events, []);
  writer.enter().close();
});

for (const [saved, method] of [[false, 'PATCH'], [true, 'PATCH'], [false, 'POST']] as const) {
  test('admitted HTTP ' + method + ' rejects a replacement after a partial body: ' + (saved ? 'saved' : 'default'), async t => {
    const { env, current, target, options, beforeRemove } = await fixture(t);
    if (saved) await commitProjectsLocation(current, target, options);
    const dir = saved ? target.path : current.dir;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import { createServer } from './server/index.ts';
      const server = await createServer({ enableWatcher: false, writeRuntimeState: false });
      await server.store.createProject({ id: 'same', name: 'original' });
      const { url } = await server.listen(0, '127.0.0.1');
      const writer = server.store.library;
      const run = writer.run.bind(writer);
      writer.run = work => run(() => { process.send('admitted'); return work(); });
      process.once('disconnect', async () => { await server.close(); process.exit(); });
      process.send(url);
    `], { env: { ...env, SystemRoot: rawProcessEnv().SystemRoot, OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    beforeRemove(async () => { if (child.connected) child.disconnect(); await exit; });
    const [url] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(typeof url, 'string');
    const replacement = dir + '.next';
    await fs.cp(dir, replacement, { recursive: true });
    const file = (root: string) => path.join(root, 'same', 'project.json');
    const read = async (root: string) => JSON.parse(await fs.readFile(file(root), 'utf8'));
    await fs.writeFile(file(replacement), JSON.stringify({ ...await read(dir), name: 'replacement' }));
    const admitted = once(child, 'message');
    const endpoint = method === 'POST' ? '/api/projects' : '/api/projects/same';
    const req = request(url + endpoint, { method, headers: { 'Content-Type': 'application/json' } });
    beforeRemove(() => { req.destroy(); });
    const response = once(req, 'response');
    req.write('{"name":"changed');
    assert.equal((await Promise.race([admitted, exit]))[0], 'admitted');
    await fs.rename(dir, dir + '.old');
    await fs.rename(replacement, dir);
    req.end('-in-flight"}');
    const [res] = await response;
    let body = '';
    for await (const chunk of res) body += chunk;
    assert.deepEqual([res.statusCode, JSON.parse(body).code, (await read(dir)).name, (await read(dir + '.old')).name],
      [503, 'library_replaced', 'replacement', 'original']);
    assert.deepEqual(await fs.readdir(dir), ['same']);
  });
}

test('watcher refresh and listing never recreate an opened default', async t => {
  const { current, beforeRemove } = await fixture(t);
  const server = await createServer({ writeRuntimeState: false });
  beforeRemove(() => server.close());
  await server.listen(0, '127.0.0.1');
  await server.store.createProject({ name: 'original' });
  const refresh = Promise.withResolvers<void>();
  const sync = server.watcher.syncProjects.bind(server.watcher);
  t.mock.method(server.watcher, 'syncProjects', () => sync(server.store).finally(refresh.resolve));
  await fs.rename(current.dir, current.dir + '.old');
  server.watcher.refresh();
  await refresh.promise;
  await assert.rejects(fs.stat(current.dir), { code: 'ENOENT' });
  await assert.rejects(server.store.listProjects(), { code: 'library_missing' });
  await assert.rejects(server.store.createProject({ name: 'lost' }), { code: 'library_missing' });
  await assert.rejects(fs.stat(current.dir), { code: 'ENOENT' });
});

test('an asset index mutation rechecks the library after waiting in the lock', async t => {
  const { current, env } = await fixture(t);
  const store = new ProjectStore(undefined, {}, env);
  const { project } = await store.createProject({ name: 'original' });
  await assert.rejects(store.updateAssetIndex(project, async () => {
    await fs.rename(current.dir, current.dir + '.old');
    await fs.cp(current.dir + '.old', current.dir, { recursive: true });
  }), { code: 'library_replaced' });
  await assert.rejects(fs.stat(path.join(project.rootDir, 'assets-index.json')), { code: 'ENOENT' });
});

test('a waiting metadata save never acquires a file lock in the replacement', async t => {
  const { current, beforeRemove } = await fixture(t);
  const server = await createServer({ enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  const { project } = await server.store.createProject({ name: 'original' });
  const replacement = current.dir + '.next';
  await fs.cp(current.dir, replacement, { recursive: true });
  const file = path.join(project.rootDir, 'project.json');
  await fs.mkdir(file + '.lock');
  const waiting = Promise.withResolvers<void>();
  const lock = lockfile.lock;
  t.mock.method(lockfile, 'lock', async (...args: Parameters<typeof lock>) => {
    try { return await lock(...args); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') waiting.resolve();
      throw error;
    }
  });
  const save = server.app.request('/api/projects/' + project.id, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'changed' }),
  });
  await Promise.race([waiting.promise, Promise.resolve(save).then(() => assert.fail('save did not wait'))]);
  await fs.rename(current.dir, current.dir + '.old');
  await fs.rename(replacement, current.dir);
  const response = await save;
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'library_replaced');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).name, 'original');
  await assert.rejects(fs.stat(file + '.lock'), { code: 'ENOENT' });
});

test('a Windows sharing retry does not publish or clean up a copied temporary file', async t => {
  const { current, env } = await fixture(t);
  const store = new ProjectStore(undefined, {}, env);
  const { project } = await store.createProject({ name: 'original' });
  const file = path.join(project.rootDir, 'project.json');
  const rename = fs.rename;
  t.mock.property(process, 'platform', 'win32');
  let temp = '';
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (temp || to !== file) return rename(from, to);
    temp = from;
    await rename(current.dir, current.dir + '.old');
    await fs.cp(current.dir + '.old', current.dir, { recursive: true });
    throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
  });
  await assert.rejects(store.updateProject(project.id, { name: 'changed' }), { code: 'library_replaced' });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).name, 'original');
  assert.equal(JSON.parse(await fs.readFile(temp, 'utf8')).name, 'changed');
});
