import assert from 'node:assert/strict';
import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findActivation, parseOpenTargetArgs } from '../desktop/src/activation.ts';
import { uploadBundle } from '../desktop/src/import-bundle.ts';
import { decodeDraft, type DraftKey } from '../shared/canvas-drafts.ts';
import { desktopDrafts, openDrafts } from '../desktop/src/canvasDrafts.ts';
import { windowsDiskType } from '../desktop/src/libraryDisk.ts';
import * as libraryService from '../desktop/src/libraryService.ts';
import { createMaintenance } from '../desktop/src/maintenance.ts';
import { waitForSidecar } from '../desktop/src/sidecar-ipc.ts';
import { quiesce, stopPaused } from '../desktop/src/sidecarQuiesce.ts';
import { identifyLibrary, LibraryWriter } from '../server/projects/library-lock.ts';
import { requireProjectsLocation, resolveProjectsLocation } from '../server/projects/location.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import type { LibraryCommand } from '../shared/library-contract.ts';

const { confirmLibrary, manageLibrary, prepareLibrary, repair } = libraryService;

async function fixture(t: TestContext) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'library switch ')));
  t.mock.method(os, 'homedir', () => home);
  const profile = path.join(home, '.opentv');
  const env = {
    HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home, SystemRoot: rawProcessEnv().SystemRoot,
    OPENTV_HOME: profile, OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), OPENTV_TELEMETRY: '0',
    PATH: '', CI: 'true', OPENTV_PRISM_ENV: 'off', OPENTV_DESKTOP_APP: '1', PORT: '0',
  };
  const target = path.join(home, '新 作品');
  const current = requireProjectsLocation(env);
  const { configPath: file, dir: old } = current;
  const owner = {};
  const children: Array<() => Promise<void> | void> = [];
  t.after(async () => {
    for (const close of children) await close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([old, target, profile].map(dir => fs.mkdir(dir)));
  let child: ChildProcess | undefined;
  let ready: Awaited<ReturnType<typeof waitForSidecar>>;
  async function start() {
    const location = await prepareLibrary(file, env).catch(error => {
      const current = requireProjectsLocation(env);
      if (current.source !== 'default') throw error;
      return current;
    });
    const processHandle = fork(new URL('../server/index.ts', import.meta.url), [], {
      cwd: home, execArgv: ['--experimental-strip-types'], timeout: 45000,
      env: { ...env, OPENTV_PROJECTS_DIR: location.dir, OPENTV_PROJECTS_DIR_SOURCE: location.source,
        OPENTV_PROJECTS_REVISION: String(location.revision) },
    });
    const done = once(processHandle, 'close');
    children.push(async () => {
      if (processHandle.connected) processHandle.send('opentv:shutdown');
      await done;
    });
    child = processHandle;
    let origin = '';
    if (location.pendingList) {
      origin = (await waitForSidecar(child, '', 20000, undefined, 'opentv:library-ready')).url;
      await confirmLibrary(location, env);
      child.send('opentv:library-confirmed');
    }
    ready = await waitForSidecar(child, origin, 20000);
  }
  async function create(id: string) {
    const headers = { 'Content-Type': 'application/json', ...(ready.apiToken && { 'X-OpenTV-Token': ready.apiToken }) };
    const health = await fetch(ready.url + '/api/health?media=0', { headers });
    assert.equal((await health.json()).projectsDir, requireProjectsLocation(env).dir);
    const response = await fetch(ready.url + '/api/projects', {
      method: 'POST', headers, body: JSON.stringify({ id, name: id }),
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).project.id, id);
  }
  const options: Parameters<typeof manageLibrary>[3] = {
    env, maintenance: createMaintenance(), protectedDirs: [profile], trusted: () => true,
    detect: async () => 'fixed', pick: async () => target, save: work => work(),
    checkDrafts() {}, relaunch() {}, restore: start,
    sidecar: {
      async quiesce() {
        if (!child) return { state: 'idle', async resume() {}, async stopForSwitch() { return true; } };
        const owner = child;
        return { ...await quiesce(owner, false), stopForSwitch: () => stopPaused(owner) };
      },
    },
  };
  const send = (command: LibraryCommand) => manageLibrary(requireProjectsLocation(env), owner, command, options);
  async function commit(action: 'choose' | 'back' | 'locate' = 'choose') {
    const result = await send({ action });
    assert.ok(result.plan, result.error);
    return send({ action: 'commit', id: result.plan.id });
  }
  async function stop() {
    await children.at(-1)!();
    child = undefined;
  }
  return { cleanup: (fn: () => void) => children.push(fn), stop, ready: () => ready, env, home, profile, old, target, file, owner, options, start, create, send, commit };
}

async function snapshot(dir: string) {
  const files = new Map<string, Buffer>();
  for (const name of await fs.readdir(dir, { recursive: true })) {
    const full = path.join(dir, name);
    if ((await fs.stat(full)).isFile()) files.set(name, await fs.readFile(full));
  }
  return files;
}

test('real sidecars stop and restart across a verified switch and return without touching either library', async t => {
  const f = await fixture(t);
  await f.start();
  await f.create('original');
  await fs.writeFile(path.join(f.old, '.linked-projects.json'), JSON.stringify([{ id: 'offline', rootDir: path.join(f.home, 'offline') }]));
  const original = await snapshot(f.old);
  const explicit = new LibraryWriter(requireProjectsLocation(f.env, { projectsRoot: f.target }));
  const { plan } = await f.send({ action: 'choose' });
  assert.equal(plan?.projects, 1);
  assert.equal(plan?.links, 1);
  assert.deepEqual(await f.send({ action: 'commit', id: plan!.id }), {});
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  assert.throws(() => explicit.enter(), { code: 'library_busy' });
  assert.throws(() => new LibraryWriter(requireProjectsLocation({ ...f.env, OPENTV_PROJECTS_DIR: f.old })), { code: 'library_busy' });
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.target);
  await f.start();
  await f.create('new-project');
  assert.ok((await snapshot(f.target)).has(path.join('new-project', 'project.json')));
  assert.deepEqual(await snapshot(f.old), original);
  assert.deepEqual(await f.commit('back'), {});
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.old);
  await f.start();
  assert.deepEqual(await snapshot(f.old), original);
  assert.ok((await snapshot(f.target)).has(path.join('new-project', 'project.json')));
});

test('restart, commit and managed tool errors restore a writable old service and allow retry', async t => {
  const f = await fixture(t);
  await f.start();
  f.options.relaunch = () => { throw new Error('restart'); };
  assert.equal((await f.commit()).error, 'restart');
  await f.create('after-restart-failure');
  f.options.relaunch = () => {};
  const rename = fs.rename;
  const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === f.file) throw new Error('disk full');
    await rename(from, to);
  });
  assert.equal((await f.commit()).error, 'failed');
  fault.mock.restore();
  await f.create('after-commit-failure');
  const custom = path.join(f.profile, 'run-mcp.mjs');
  await fs.writeFile(custom, 'hand edited');
  const failed = await f.commit();
  assert.equal(failed.error, 'tools');
  assert.deepEqual(failed.tools, ['MCP']);
  assert.ok(failed.retry);
  await f.create('after-tool-failure');
  assert.equal(await fs.readFile(custom, 'utf8'), 'hand edited');
  await fs.unlink(custom);
  f.options.pick = async () => assert.fail('Retry uses the native choice');
  const retry = await f.send({ action: 'retry', id: failed.retry });
  assert.ok(retry.plan);
  assert.deepEqual(await f.send({ action: 'commit', id: retry.plan.id }), {});
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.target);
});

test('native choice and plan cancellation, forged sender, paths, replay, overrides, drafts and target races', async t => {
  const f = await fixture(t);
  const { options, send } = f;
  const call = (command: unknown) => manageLibrary(requireProjectsLocation(f.env), f.owner, command, options);
  assert.equal((await call({ action: 'choose', path: f.target })).error, 'failed');
  options.trusted = () => false;
  assert.equal((await call({ action: 'choose' })).error, 'failed');
  options.trusted = () => true;
  options.pick = async () => undefined;
  assert.deepEqual(await send({ action: 'choose' }), {});
  options.pick = async () => f.target;
  const { plan } = await send({ action: 'choose' });
  assert.ok(plan);
  assert.equal((await call({ action: 'commit', id: plan.id, path: f.home })).error, 'failed');
  assert.deepEqual(await send({ action: 'cancel', id: plan.id }), {});
  assert.equal((await send({ action: 'commit', id: plan.id })).error, 'failed');
  const override = requireProjectsLocation({ ...f.env, OPENTV_PROJECTS_DIR: f.target });
  assert.equal((await manageLibrary(override, f.owner, { action: 'choose' }, options)).error, 'failed');
  const db = desktopDrafts(f.profile, 'test');
  try {
    const key = ['other', f.old, 'project', 'canvas', 'writer'] as const;
    db.run({ action: 'put', key: [...key], payload: 'pending', writeId: 'write' });
    options.checkDrafts = () => { if (db.hasDrafts()) throw Object.assign(new Error(), { problem: 'drafts' }); };
    assert.equal((await f.commit()).error, 'drafts');
    assert.equal(db.run({ action: 'read', key: [...key] }).payload, 'pending');
  } finally {
    db.close();
  }
  options.checkDrafts = () => {};
  options.save = async () => {};
  assert.equal((await f.commit()).error, 'drafts');
  options.save = work => work();
  const selected = await send({ action: 'choose' });
  await fs.writeFile(path.join(f.target, '.other'), 'keep');
  assert.equal((await send({ action: 'commit', id: selected.plan!.id })).error, 'nonempty');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
});

test('an unknown Windows disk is distinct from a failed PowerShell check', () => {
  assert.equal(windowsDiskType('unknown\r\n'), 'unknown');
  assert.equal(windowsDiskType(''), 'diskCheck');
  assert.equal(windowsDiskType('unexpected'), 'diskCheck');
});

test('reject unsafe targets with a reason before stopping the service', async t => {
  const f = await fixture(t);
  const choose = async (dir: string) => {
    f.options.pick = async () => dir;
    return (await f.send({ action: 'choose' })).error;
  };
  assert.equal(await choose(path.parse(f.home).root), 'root');
  assert.equal(await choose('\\\\server\\share'), 'network');
  assert.equal(await choose(f.profile), 'protected');
  assert.equal(await choose(f.old), 'nested');
  assert.equal(await choose(f.home), 'nested');
  const nested = path.join(f.old, 'nested');
  await fs.mkdir(nested);
  assert.equal(await choose(nested), 'nested');
  assert.equal(await choose(path.join(f.home, 'OneDrive', 'work')), 'cloud');
  for (const kind of ['removable', 'network', 'unknown', 'cloud'] as const) {
    f.options.detect = async () => kind;
    assert.equal(await choose(f.target), kind);
  }
  f.options.detect = async () => 'fixed';
  t.mock.method(fs, 'open', async () => { throw new Error('read-only'); });
  assert.equal(await choose(f.target), 'writable');
});

test('missing, replaced and corrupt preferences never initialize a folder and recovery checks identity', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  await confirmLibrary(await prepareLibrary(f.file, f.env), f.env);
  const renamed = f.target + ' moved';
  await fs.rename(f.target, renamed);
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_missing' });
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
  await fs.mkdir(f.target);
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_replaced' });
  const detect = f.options.detect;
  await assert.rejects(repair(f.file, f.env, 'locate', f.target, detect), { code: 'library_replaced' });
  assert.deepEqual(await fs.readdir(f.target), []);
  await repair(f.file, f.env, 'locate', renamed, detect);
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  const relocated = await prepareLibrary(f.file, f.env);
  assert.ok(relocated.pendingList);
  await assert.rejects(libraryService.rollbackLaunch(relocated, relocated.pendingList, f.env));
  await confirmLibrary(relocated, f.env);
  assert.equal(requireProjectsLocation(f.env).dir, renamed);
  await fs.writeFile(f.file, '{');
  await assert.rejects(prepareLibrary(f.file, f.env));
  await fs.unlink(f.file);
  await assert.rejects(prepareLibrary(f.file, f.env));
});

test('a failed first boot can only roll back the exact verified library and list', async t => {
  const { rollbackLaunch, recoverySource } = await import('../desktop/src/libraryService.ts');
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  const digest = recoverySource(f.file)?.pendingList;
  assert.ok(digest);
  const pendingFile = path.join(f.target, '.unrecognized');
  await fs.writeFile(pendingFile, 'unrelated');
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_stale' });
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  await fs.unlink(pendingFile);
  const location = await prepareLibrary(f.file, f.env);
  await assert.rejects(rollbackLaunch(location, 'stale', f.env));
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.target);
  await rollbackLaunch(location, digest, f.env);
  await f.start();
  await f.create('restored');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  assert.deepEqual(await fs.readdir(f.target), []);
});

test('offline recovery returns to the registered root but never trusts a replacement or a corrupt backup', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  await confirmLibrary(await prepareLibrary(f.file, f.env), f.env);
  await fs.rename(f.target, f.target + ' offline');
  await fs.rename(f.old, f.old + ' offline');
  await fs.mkdir(f.old);
  const back = () => repair(f.file, f.env, 'back', undefined, f.options.detect);
  await assert.rejects(back(), { code: 'library_replaced' });
  await fs.rmdir(f.old);
  await fs.rename(f.old + ' offline', f.old);
  await back();
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  await confirmLibrary(await prepareLibrary(f.file, f.env), f.env);
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
  await fs.writeFile(f.file, '{');
  await fs.writeFile(f.file + '.previous', '{');
  await assert.rejects(back());
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
});

test('busy sidecar, broken metadata or a missing canvas halt the switch', async t => {
  const f = await fixture(t);
  f.options.sidecar.quiesce = async () => ({ state: 'unavailable', async resume() {}, async stopForSwitch() { return false; } });
  assert.equal((await f.commit()).error, 'busy');
  const dir = path.join(f.old, 'project');
  await fs.mkdir(dir);
  const file = path.join(dir, 'project.json');
  await fs.writeFile(file, '{');
  assert.equal((await f.send({ action: 'choose' })).error, 'list');
  await fs.writeFile(file, JSON.stringify({
    id: 'project', name: 'project', updatedAt: new Date().toISOString(), canvases: [{ id: 'canvas', file: 'missing.json' }],
  }));
  assert.equal((await f.send({ action: 'choose' })).error, 'list');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
});

test('a consumed archive, link and project flags do not cross a library restart', async t => {
  const f = await fixture(t);
  await f.start();
  await f.create('source');
  const { url, apiToken } = f.ready();
  const response = await fetch(url + '/api/projects/source/export?wait=1', {
    headers: apiToken ? { 'X-OpenTV-Token': apiToken } : {},
  });
  assert.equal(response.status, 200);
  const file = path.join(f.home, 'launch.opendesign-tv.zip');
  await fs.writeFile(file, Buffer.from(await response.arrayBuffer()));
  const args = ['.', '--lang=en', file, 'opendesign-tv://open?project=source', '--open-project=source',
    '--open-canvas', 'first', '--open-view', 'projects'];
  const activation = findActivation(args, false);
  assert.ok(activation && 'file' in activation);
  await uploadBundle(url, activation.file, apiToken);
  const original = await snapshot(f.old);
  // Run the real desktop IPC handler. Only Electron and disk classification
  // are synthetic. Model Electron's documented default of inheriting argv.
  const stub = (code: string) => 'data:text/javascript,' + encodeURIComponent(code);
  const electron = stub(`
    export const app = {
      isPackaged: true,
      relaunch(options) { this.forwarded = options?.args ?? process.argv.slice(1); },
      exit() {},
    };
    export const BrowserWindow = {}, nativeTheme = {};
    export const dialog = { showOpenDialog: () => ({ filePaths: [${JSON.stringify(f.target)}] }) };
  `);
  const service = stub(`
    import { manageLibrary as manage } from '${new URL('../desktop/src/libraryService.ts', import.meta.url).href}';
    export function manageLibrary(location, owner, command, options) {
      return manage(location, owner, command, { ...options, detect: async () => 'fixed' });
    }
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron') return { shortCircuit: true, url: electron };
      if (specifier.endsWith('/libraryService.mjs')) return { shortCircuit: true, url: service };
      return next(specifier, context);
    },
  });
  const argv = process.argv;
  t.after(() => { hooks.deregister(); process.argv = argv; });
  process.argv = [process.execPath, ...args];
  const { app } = await import(electron);
  const { libraryRequest } = await import(new URL('../desktop/src/libraryDesktop.ts', import.meta.url).href);
  const win = { isDestroyed: () => false, setEnabled() {} };
  const paths = { home: f.home, temp: f.home, profile: f.profile, logs: f.profile, cache: f.profile };
  let busy = false;
  const send = (command: LibraryCommand) => libraryRequest(win, command, {
    ...f.options, location: requireProjectsLocation(f.env), appRoot: f.profile,
    storage: { paths, maintenance: f.options.maintenance }, prepare() {}, hasPending: () => busy,
    afterCanvasSave: (_: string, work: () => Promise<void>) => work(),
  });
  for (const action of ['choose', 'back'] as const) {
    const { plan } = await send({ action });
    assert.ok(plan);
    assert.deepEqual(await send({ action: 'commit', id: plan.id }), {});
    const forwarded = app.forwarded;
    await f.start();
    assert.deepEqual(forwarded, ['.', '--lang=en']);
    assert.equal(findActivation(forwarded, false), undefined);
    assert.equal(parseOpenTargetArgs(forwarded), null);
    assert.deepEqual(await fs.readdir(f.target), []);
    assert.deepEqual(await snapshot(f.old), original);
    process.argv = [process.execPath, ...forwarded];
  }
  busy = true;
  const { plan } = await send({ action: 'back' });
  assert.equal((await send({ action: 'commit', id: plan.id })).error, 'busy');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
});

test('SIGKILL while reserving either root leaves no orphan lock and a committed switch resumes', async t => {
  const f = await fixture(t);
  for (const phase of ['reservation-1', 'reservation-2', 'committed']) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types',
      fileURLToPath(new URL('./fixtures/library-launch.ts', import.meta.url)), phase, f.file, f.target],
    { env: f.env, encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.stdout, phase, result.stderr);
    if (process.platform === 'win32') assert.notEqual(result.status, 0);
    else assert.equal(result.signal, 'SIGKILL', result.stderr);
    if (phase !== 'committed') {
      assert.equal(requireProjectsLocation(f.env).dir, f.old);
      for (const dir of [f.old, f.target]) new LibraryWriter(requireProjectsLocation(f.env, { projectsRoot: dir })).enter().close();
    }
  }
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  await f.start();
  await f.create('resumed');
  assert.equal(requireProjectsLocation(f.env).dir, f.target);
});

test('admission survives SIGKILL before and after confirmation, including other profiles', async t => {
  const { rollbackLaunch } = await import('../desktop/src/libraryService.ts');
  const f = await fixture(t);
  await f.start();
  await f.create('original');
  assert.deepEqual(await f.commit(), {});
  await f.start();
  assert.deepEqual(await f.commit('back'), {});
  const pending = await prepareLibrary(f.file, f.env);
  assert.ok(pending.pendingList);
  const run = (phase: string, other = false) => {
    const env = other ? { ...f.env, OPENTV_HOME: path.join(f.home, 'other') } : f.env;
    const result = spawnSync(process.execPath, ['--experimental-strip-types',
      fileURLToPath(new URL('./fixtures/library-launch.ts', import.meta.url)), phase, f.file, f.old],
    { env, encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    if (phase === 'write') {
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    }
    assert.equal(result.stdout, phase, result.stderr);
    if (process.platform === 'win32') assert.notEqual(result.status, 0);
    else assert.equal(result.signal, 'SIGKILL', result.stderr);
  };
  for (const phase of ['prepared', 'before', 'listening', 'after']) {
    if (phase === 'listening') {
      const child = fork(new URL('../server/index.ts', import.meta.url), [], {
        cwd: f.home, execArgv: ['--experimental-strip-types'], timeout: 25000,
        env: { ...f.env, OPENTV_PROJECTS_DIR: pending.dir, OPENTV_PROJECTS_DIR_SOURCE: pending.source,
          OPENTV_PROJECTS_REVISION: String(pending.revision) },
      });
      const done = once(child, 'close');
      try {
        await waitForSidecar(child, '', 20000, undefined, 'opentv:library-ready');
        assert.equal(run('write', true), 'blocked');
      } finally {
        child.kill('SIGKILL');
        await done;
      }
    } else run(phase);
    const confirmed = phase === 'after';
    assert.equal(resolveProjectsLocation(f.env).ok, confirmed);
    assert.equal(run('write'), confirmed ? 'written' : 'blocked');
    assert.equal(run('write', true), confirmed ? 'written' : 'blocked');
    assert.equal((await prepareLibrary(f.file, f.env)).dir, f.old);
  }
  await assert.rejects(rollbackLaunch(pending, pending.pendingList, f.env), { code: 'library_stale' });
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.old, 'original', 'project.json'), 'utf8')).name, 'external edit');
  await f.start();
  await f.create('after-crash');
});

for (const moved of [false, true]) {
  test('offline drafts survive eight days and return by verified ' + (moved ? 'relocation' : 'original path'), async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.commit(), {});
    await f.start();
    await f.create('work');
    await f.stop();
    const project = path.join(f.target, 'work');
    const meta = JSON.parse(await fs.readFile(path.join(project, 'project.json'), 'utf8'));
    const canvas = JSON.parse(await fs.readFile(path.join(project, meta.canvases[0].file), 'utf8'));
    const key: DraftKey = ['local', project, 'work', canvas.id, 'writer'];
    const payload = JSON.stringify({ canvas: { ...canvas, name: 'unsaved' }, base: canvas, past: [], future: [] });
    assert.ok(decodeDraft(key, payload));
    const open = () => desktopDrafts(f.profile, 'prod', requireProjectsLocation(f.env));
    const before = open();
    before.run({ action: 'put', key, payload, writeId: 'edit' });
    before.close();
    const offline = f.target + ' moved';
    await fs.rename(f.target, offline);
    await repair(f.file, f.env, 'back', undefined, f.options.detect);
    await f.start();
    const current = open();
    f.cleanup(current.close);
    f.options.draftDirs = current.draftDirs;
    f.options.checkDrafts = () => {
      if (current.hasDrafts()) throw Object.assign(new Error('unsaved'), { problem: 'drafts' });
    };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 86400000 });
    assert.deepEqual(current.run({ action: 'list', scope: 'local' }).keys, []);
    if (moved) {
      await fs.cp(offline, f.target, { recursive: true });
      assert.equal((await f.send({ action: 'back' })).error, 'replaced');
      assert.equal((await f.send({ action: 'locate' })).error, 'replaced');
      f.options.pick = async () => offline;
      assert.ok((await f.send({ action: 'choose' })).plan);
    } else await fs.rename(offline, f.target);
    assert.deepEqual((await f.send({ action: 'info' })).info?.draftDirs, [f.target]);
    assert.throws(() => current.run({ action: 'remove', key }), /another project folder/);
    const action = moved ? 'locate' : 'back';
    const local: DraftKey = ['local', path.join(f.old, 'work'), 'work', canvas.id, 'current'];
    current.run({ action: 'put', key: local, payload, writeId: 'other' });
    assert.equal((await f.commit(action)).error, 'drafts');
    current.run({ action: 'remove', key: local });
    assert.deepEqual(await f.commit(action), {});
    await f.start();
    const restored = open();
    try {
      if (moved) key[1] = path.join(offline, 'work');
      assert.deepEqual(restored.run({ action: 'list', scope: 'local' }).keys, [key]);
      assert.equal(restored.run({ action: 'read', key }).payload, payload);
      assert.deepEqual(requireProjectsLocation(f.env).knownRoots.map(root => root.path), [f.old]);
    } finally {
      restored.close();
    }
  });
}

for (const [fields, older] of [[[], false], [['id'], false], [[], true], [['id'], true]] as const) {
  test('offline drafts of a preference with ' + (fields.length ? 'no volume' : 'only a path') +
      (older ? ' from an earlier build' : '') + ' survive a return', async t => {
    const f = await fixture(t);
    const root = identifyLibrary(f.old);
    const active = { path: f.target, ...(fields.length ? { id: identifyLibrary(f.target).id } : {}) };
    await fs.writeFile(f.file, JSON.stringify({ schemaVersion: 1, revision: 2, active,
      knownRoots: [{ path: f.old, id: root.id, volumeId: root.volumeId }] }));
    const open = () => desktopDrafts(f.profile, 'prod', requireProjectsLocation(f.env));
    const key: DraftKey = ['local', path.join(f.target, 'work'), 'work', 'canvas', 'writer'];
    const linked: DraftKey = ['local', path.join(f.home, 'linked'), 'linked', 'canvas', 'writer'];
    const before = older ? openDrafts(path.join(f.profile, 'canvas-drafts-prod.sqlite')) : open();
    // Without an owner, a linked path outside the folder cannot be attributed.
    const kept = older ? [key] : [key, linked];
    for (const item of kept) before.run({ action: 'put', key: item, payload: '{}', writeId: 'edit' });
    before.close();
    await fs.rename(f.target, f.target + ' offline');
    await repair(f.file, f.env, 'back', undefined, f.options.detect);
    await f.start();
    const current = open();
    f.cleanup(current.close);
    assert.equal(current.hasDrafts(), false);
    assert.deepEqual(current.draftDirs(), [f.target]);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 86400000 });
    assert.deepEqual(current.run({ action: 'list', scope: 'local' }).keys, []);
    assert.throws(() => current.run({ action: 'remove', key }), /another project folder/);
    await fs.rename(f.target + ' offline', f.target);
    assert.deepEqual(await f.commit('back'), {});
    await f.start();
    const restored = open();
    f.cleanup(restored.close);
    assert.deepEqual(new Set(restored.run({ action: 'list', scope: 'local' }).keys?.map(item => item[1])), new Set(kept.map(item => item[1])));
    assert.equal(restored.run({ action: 'read', key }).payload, '{}');
  });
}

test('a path-only active folder keeps its drafts when it is also a registered folder', async t => {
  const f = await fixture(t);
  const root = identifyLibrary(f.target);
  await fs.writeFile(f.file, JSON.stringify({ schemaVersion: 1, revision: 2, active: { path: f.target },
    knownRoots: [{ path: f.target, id: root.id, volumeId: root.volumeId }] }));
  const key: DraftKey = ['local', path.join(f.target, 'work'), 'work', 'canvas', 'writer'];
  for (let i = 0; i < 2; i++) {
    const drafts = desktopDrafts(f.profile, 'prod', requireProjectsLocation(f.env));
    f.cleanup(drafts.close);
    if (!i) drafts.run({ action: 'put', key, payload: '{}', writeId: 'edit' });
    assert.deepEqual(drafts.run({ action: 'list', scope: 'local' }).keys, [key]);
    assert.equal(drafts.hasDrafts(), true);
  }
});

test('legacy roots require the saved path and every available identity field', async t => {
  const f = await fixture(t);
  const root = identifyLibrary(f.old);
  const config = { schemaVersion: 1, revision: 2, active: { path: f.target }, knownRoots: [{ path: f.old, id: root.id }] };
  await fs.writeFile(f.file, JSON.stringify(config));
  assert.ok((await f.send({ action: 'back' })).plan?.legacy);
  await fs.rename(f.target, f.target + ' offline');
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_missing' });
  await assert.rejects(repair(f.file, f.env, 'locate', f.target + ' offline', f.options.detect), { code: 'library_replaced' });
  await fs.rename(f.old, f.old + ' offline');
  await fs.mkdir(f.old);
  await assert.rejects(repair(f.file, f.env, 'back', undefined, f.options.detect), { code: 'library_replaced' });
  await fs.rmdir(f.old);
  await fs.rename(f.old + ' offline', f.old);
  await repair(f.file, f.env, 'back', undefined, f.options.detect);
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  await confirmLibrary(await prepareLibrary(f.file, f.env), f.env);
  assert.equal(requireProjectsLocation(f.env).volumeId, root.volumeId);
});

test('OS metadata survives switching, failed drive checks are retryable and plans expire', async t => {
  const f = await fixture(t);
  for (const name of ['.DS_Store', 'desktop.ini', 'Thumbs.db']) await fs.writeFile(path.join(f.target, name), 'keep');
  const original = await snapshot(f.target);
  f.options.detect = async () => { throw new Error('restricted'); };
  assert.equal((await f.send({ action: 'choose' })).error, 'diskCheck');
  f.options.detect = async () => 'fixed';
  const { plan } = await f.send({ action: 'choose' });
  assert.ok(plan);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 121000 });
  assert.equal((await f.send({ action: 'commit', id: plan.id })).error, 'failed');
  assert.deepEqual(await f.commit(), {});
  await f.start();
  assert.deepEqual(await snapshot(f.target), original);
});

test('first backup and missing cleanup files preserve the original error', async t => {
  const f = await fixture(t);
  const rename = fs.rename;
  for (const backup of [true, false]) {
    const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to === f.file + (backup ? '.previous' : '')) {
        if (!backup) await fs.unlink(f.file + '.previous');
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      }
      await rename(from, to);
    });
    assert.equal((await f.commit()).error, 'writable');
    fault.mock.restore();
    assert.equal(requireProjectsLocation(f.env).dir, f.old);
  }
});

test('migration commands bind the picker to a trusted owner and confirm through the listening sidecar', async t => {
  const f = await fixture(t);
  await f.start();
  await f.create('studio');
  const before = await snapshot(f.old);
  const location = requireProjectsLocation(f.env);
  const rejected = { error: 'failed' };
  const bad = { ...f.options, trusted: () => false };
  for (const action of ['copyPlan', 'copyStatus', 'copyCancel']) {
    assert.deepEqual(await manageLibrary(location, f.owner, { action }, bad), rejected);
  }
  assert.deepEqual(await manageLibrary(location, f.owner, { action: 'copyPlan', dir: f.target }, f.options), rejected);
  assert.deepEqual(await manageLibrary({ ...location, source: 'env' }, f.owner, { action: 'copyPlan' }, f.options), rejected);
  const { preview } = await f.send({ action: 'copyPlan' });
  assert.ok(preview);
  assert.deepEqual(preview.problems, []);
  const id = preview.id;
  assert.deepEqual(await manageLibrary(location, {}, { action: 'start', id }, f.options), rejected);
  for (const action of ['start', 'resume', 'abandon', 'forget', 'openPrevious']) {
    assert.deepEqual(await manageLibrary(location, f.owner, { action, id }, bad), rejected);
    assert.deepEqual(await manageLibrary(location, f.owner, { action, id, path: f.old }, f.options), rejected);
  }
  assert.equal((await f.send({ action: 'start', id })).outcome?.status, 'pendingRestart');
  await f.start();
  const current = requireProjectsLocation(f.env);
  const owner = {};
  const send = (value: unknown) => manageLibrary(current, owner, value, f.options);
  assert.equal(current.dir, f.target);
  assert.equal((await send({ action: 'copyStatus' })).migration?.last?.result, 'completed');
  let opened: string | undefined;
  f.options.openPrevious = async dir => { opened = dir; return ''; };
  assert.deepEqual(await send({ action: 'openPrevious', id }), {});
  assert.equal(opened, f.old);
  await send({ action: 'copyDismiss' });
  assert.equal((await manageLibrary(current, {}, { action: 'copyStatus' }, f.options)).migration?.last, undefined);
  await f.create('after-copy');
  assert.deepEqual(await snapshot(f.old), before);
});

test('migration cancellation is reachable while the service pauses and leaves the old library writable', async t => {
  const f = await fixture(t);
  const { preview } = await f.send({ action: 'copyPlan' });
  assert.ok(preview);
  let paused = false;
  f.options.sidecar.quiesce = async () => {
    paused = true;
    assert.equal((await f.send({ action: 'copyProgress' })).progress?.phase, 'stopping');
    await f.send({ action: 'copyCancel' });
    return { state: 'idle', async resume() {}, async stopForSwitch() { return true; } };
  };
  const result = await f.send({ action: 'start', id: preview.id });
  assert.ok(paused);
  assert.equal(result.outcome?.status, 'cancelled');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  await f.start();
  await f.create('still-writable');
});

test('rollback shows a file-specific result once and keeps the unfinished migration accessible', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.old, 'take.mov'), 'original');
  const { preview } = await f.send({ action: 'copyPlan' });
  assert.ok(preview);
  assert.equal((await f.send({ action: 'start', id: preview.id })).outcome?.status, 'pendingRestart');
  await fs.writeFile(path.join(f.target, 'take.mov'), 'changed');
  const restored = await prepareLibrary(f.file, f.env);
  assert.equal(restored.dir, f.old);
  const { migration } = await f.send({ action: 'copyStatus' });
  assert.equal(migration?.last?.result, 'rolledBack');
  assert.equal(migration.last.reason?.file, 'take.mov');
  assert.equal(migration.pending[0].id, preview.id);
  assert.ok((await f.send({ action: 'openPrevious', id: preview.id })).error);
  await f.send({ action: 'copyDismiss' });
  const again = await manageLibrary(restored, {}, { action: 'copyStatus' }, f.options);
  assert.equal(again.migration?.last, undefined);
  assert.equal(again.migration?.dismissedCopy, preview.id);
  assert.equal(again.migration?.pending[0].id, preview.id);
  assert.equal(await fs.readFile(path.join(f.old, 'take.mov'), 'utf8'), 'original');
});
