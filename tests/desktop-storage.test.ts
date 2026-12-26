import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import manifest from '../scripts/local-h3/fl2va.json' with { type: 'json' };
import { fingerprint, receiptPath } from '../scripts/local-h3/weights.mjs';
import { API_ENV } from '../shared/api-environment.ts';
import { clearRuntimeStateIfOwned, readRuntimeState, writeRuntimeState } from '../server/mcp/runtime-state.ts';
import { uploadBundle } from '../desktop/src/import-bundle.ts';
import { findActivation, parseLink } from '../desktop/src/activation.ts';
import { DesktopLogger, logFiles, streams } from '../desktop/src/logger.ts';
import { createInventory as openInventory, manageStorage } from '../desktop/src/storage.ts';
import { initializeStorage, storageLayout, updateCacheRoot, type Paths } from '../desktop/src/storageLayout.ts';
import { directorySafe, pruneCache, reserveH3, rotateH3Log } from '../server/storage-maintenance.ts';
import type { TestContext } from 'node:test';

const createInventory = (paths: Paths) => openInventory(initializeStorage(paths));

test('a live runtime owner survives a second writer and its shutdown', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'runtime.json');
  const state = { pid: process.pid, host: 'localhost', origin: 'http://localhost:1', port: 1,
    mcpUrl: 'http://localhost:1/mcp', projectsDir: dir, startedAt: '', version: '', managedBy: 'server' as const };
  await writeRuntimeState(state, file);
  const first = await readFile(file, 'utf8');
  await writeRuntimeState({ ...state, pid: 2147483647 }, file);
  assert.equal(await clearRuntimeStateIfOwned(2147483647, file), false);
  assert.equal(await readFile(file, 'utf8'), first);
  await writeFile(file, JSON.stringify({ ...state, pid: 2147483647 }));
  await writeRuntimeState(state, file);
  assert.deepEqual(await readRuntimeState(file), state);
});

test('activation permits only channel-local canvas and preview routes', async t => {
  assert.deepEqual(parseLink('opendesign-tv://open?project=abc-3', false), { route: '/projects/abc-3/canvas' });
  assert.deepEqual(parseLink('opendesign-tv-candidate://template/?id=tpl_a', true), { route: '/?template=tpl_a' });
  assert.equal(parseLink('opendesign-tv://open?project=x', true), undefined);
  for (const input of ['open?project=..', 'open?project=%2f', 'open?project=a&project=b', 'open?project=a#',
    'open?project=abc\n', 'open?project=a&clone=1', 'template?id=..\\foo', 'user@open?project=a',
    'open:80?project=a', 'open/../open?project=a', 'open?project=' + 'a'.repeat(300)]) {
    assert.equal(parseLink('opendesign-tv://' + input, false), undefined, input);
  }
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'activation-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const name of ['a.ODTV', 'a.opentv.zip', 'a.opendesign-tv.zip', 'a.zip']) {
    const file = path.join(cwd, name);
    await writeFile(file, '');
    assert.deepEqual(findActivation(['--', name], false, cwd), name === 'a.zip' ? undefined : { file });
    assert.equal(findActivation(['opendesign-tv://open?project=x%0a', name], false, cwd), undefined);
  }
});

test('desktop imports reject empty or oversized archives before opening a connection', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'project.odtv');
  await writeFile(file, '');
  await assert.rejects(uploadBundle('http://127.0.0.1:1', file), /Invalid project archive size/);
  await truncate(file, 512 * 1024 * 1024 + 1);
  await assert.rejects(uploadBundle('http://127.0.0.1:1', file), /Invalid project archive size/);
});

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'inventory-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = {
    home, temp: path.join(home, 'tmp'), profile: path.join(home, 'profile'), projects: path.join(home, 'projects'),
    logs: path.join(home, 'profile', 'logs'), cache: path.join(home, '.opentv', 'cache', API_ENV === 'test' ? 'test' : '.'),
    runtime: path.join(home, '.opentv', 'runtime.json'),
  };
  const { roots } = storageLayout(paths);
  for (const dir of Object.values(roots).flat()) await mkdir(dir, { recursive: true, mode: 0o700 });
  const manifest = path.join(paths.profile, 'layout.json');
  const inventory = createInventory(paths);
  return { paths, roots, manifest, inventory };
}

const approve = async () => true;
const hash = '0'.repeat(64) + '.zip';

test('update cache follows builder channel names and native cache roots, excluding portable and metadata-only builds', () => {
  const home = 'C:\\Users\\张 三';
  const local = 'D:\\本地 缓存';
  assert.equal(updateCacheRoot(home, 'win32', 'stable', { LOCALAPPDATA: local }), local + '\\@opentvdesktop-updater');
  assert.equal(updateCacheRoot(home, 'win32', 'test', {}), home + '\\AppData\\Local\\@opentvdesktop-test-updater');
  assert.equal(updateCacheRoot('/Users/A B', 'darwin', 'stable', {}), '/Users/A B/Library/Caches/@opentvdesktop-updater');
  assert.equal(updateCacheRoot(home, 'win32', 'stable', { PORTABLE_EXECUTABLE_FILE: 'app.exe' }), undefined);
  assert.equal(updateCacheRoot(home, 'win32', 'none', {}), undefined);
  assert.equal(updateCacheRoot(home, 'linux', 'test', {}), undefined);
});

test('a busy updater still reports cache usage but offers no deletion or confirmation', async t => {
  const { paths } = await fixture(t);
  const root = updateCacheRoot(paths.home, 'darwin', 'stable', {})!;
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'installer.exe'), 'staged');
  let busy = true;
  const inventory = createInventory({ ...paths, updates: {
    root, canClean: () => !busy, reserve: () => assert.fail('busy cache must stay locked'),
  } });
  const row = async () => (await inventory.scan()).find(row => row.group === 'updates')!;
  assert.equal((await row()).bytes, 6);
  assert.equal((await row()).reclaimable, 0);
  await assert.rejects(inventory.clean('updates', async () => assert.fail('unexpected prompt')), /Update busy/);
  busy = false;
  assert.equal((await row()).reclaimable, 6);
});

test('cache cleanup upgrades the old layout and rechecks updater ownership after confirmation', async t => {
  const { paths, inventory: legacy, manifest } = await fixture(t);
  assert.ok(!(await legacy.scan()).some(row => row.group === 'updates'));
  const root = updateCacheRoot(paths.home, 'darwin', 'stable', {})!;
  const pending = path.join(root, 'pending');
  await mkdir(pending, { recursive: true });
  const managed = ['installer.exe', 'update.zip', 'current.blockmap', 'pending/current.blockmap', 'pending/update-info.json',
    'pending/OpenDesign-TV-0.1.2-win-x64-setup.exe', 'pending/0-temp-OpenDesign-TV-0.1.3-test.3-mac-arm64.zip'];
  const other = ['custom.exe', 'pending/movie.zip', 'pending/notes.txt', '../@opentvdesktop-test-updater/installer.exe'];
  await mkdir(path.join(root, '../@opentvdesktop-test-updater'));
  for (const file of [...managed, ...other]) await writeFile(path.join(root, file), 'abc');
  let busy = false;
  let released = 0;
  const inventory = createInventory({ ...paths, updates: { root, canClean: () => !busy, reserve() {
    if (busy) throw new Error('Update busy');
    return () => { released++; };
  } } });
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')).roots.updates, [root]);
  const row = (await inventory.scan()).find(row => row.group === 'updates');
  assert.equal(row?.reclaimable, managed.length * 3);
  await inventory.clean('updates', async () => false);
  await assert.rejects(inventory.clean('updates', async () => { busy = true; return true; }), /busy/);
  for (const file of managed) assert.equal(await readFile(path.join(root, file), 'utf8'), 'abc');
  busy = false;
  await inventory.clean('updates', approve);
  assert.equal(released, 1);
  for (const file of managed) await assert.rejects(lstat(path.join(root, file)), { code: 'ENOENT' });
  for (const file of other) assert.equal(await readFile(path.join(root, file), 'utf8'), 'abc');
});

test('log cleanup reclaims only logger archives while all live streams append during confirmation', async t => {
  const { paths: { logs }, inventory } = await fixture(t);
  const first = new DesktopLogger(logs, 'info');
  for (const stream of streams) first.log(stream, 'info', 'first');
  const logger = new DesktopLogger(logs, 'info');
  for (const stream of streams) logger.log(stream, 'info', 'current');
  for (const name of [...streams.map(stream => stream + '.1.log'), 'sidecar.2.log', 'custom.previous.log', 'sidecar.3.log']) {
    await writeFile(path.join(logs, name), 'abc');
  }
  const active = streams.map(stream => stream + '.log');
  const sizes = (names: string[]) => names.reduce((sum, name) => sum + fs.statSync(path.join(logs, name)).size, 0);
  const reclaimable = sizes(logFiles.filter(name => !active.includes(name)));
  const row = (await inventory.scan()).find(row => row.group === 'logs');
  assert.equal(row?.bytes, sizes(await readdir(logs)));
  assert.equal(row?.reclaimable, reclaimable);
  await inventory.clean('logs', async bytes => {
    assert.equal(bytes, reclaimable);
    for (const stream of streams) logger.log(stream, 'info', 'during');
    return true;
  });
  assert.deepEqual((await readdir(logs)).sort(), [...active, 'custom.previous.log', 'sidecar.3.log'].sort());
  for (const name of active) assert.match(await readFile(path.join(logs, name), 'utf8'), /current\n.*during/);
  await inventory.clean('logs', async () => assert.fail('no remaining archives'));
});

test('repeated cleanup requests while the confirmation is open never queue another prompt', async t => {
  const { paths: { logs }, roots, inventory } = await fixture(t);
  const rotations = async () => (await readdir(logs)).filter(name => /^sidecar\.\d\.log$/.test(name));
  for (const name of ['sidecar.1.log', 'sidecar.2.log']) await writeFile(path.join(logs, name), 'abc');
  // Another group's request is ignored too, not queued behind the open prompt.
  const dump = path.join(roots.crashes[0], '0f0e0d0c-0b0a-4908-8706-050403020100.dmp');
  await writeFile(dump, 'dump');
  const prompts: number[] = [];
  const confirm = (answer: boolean) => async (bytes: number) => {
    prompts.push(bytes);
    await new Promise(resolve => setTimeout(resolve, 150));
    return answer;
  };
  const first = inventory.clean('logs', confirm(true));
  await new Promise(resolve => setTimeout(resolve, 50));
  const repeats = [inventory.clean('logs', confirm(true)), inventory.clean('crashes', confirm(true)),
    inventory.clean('logs', confirm(true))];
  const results = await Promise.allSettled([first, ...repeats]);
  assert.deepEqual(prompts, [6]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(await rotations(), []);
  assert.equal(await readFile(dump, 'utf8'), 'dump');

  // A declined prompt does not block the next request from asking again.
  await writeFile(path.join(logs, 'sidecar.1.log'), 'abc');
  await inventory.clean('logs', confirm(false));
  assert.deepEqual(await rotations(), ['sidecar.1.log']);
  await inventory.clean('logs', confirm(true));
  assert.deepEqual(prompts, [6, 3, 3]);
  assert.deepEqual(await rotations(), []);
});

test('sidecar rotation during confirmation preserves replacement logs and permits other cleanup', async t => {
  const { paths: { logs }, inventory } = await fixture(t);
  const logger = new DesktopLogger(logs, 'info', 48);
  for (const event of ['first', 'second', 'third']) logger.log('sidecar', 'info', event);
  const previous = path.join(logs, 'main.previous.log');
  await writeFile(previous, 'old');
  await inventory.clean('logs', async () => {
    logger.log('sidecar', 'info', 'fourth');
    return true;
  });
  await assert.rejects(lstat(previous), { code: 'ENOENT' });
  assert.match(await readFile(path.join(logs, 'sidecar.2.log'), 'utf8'), /second/);
  assert.match(await readFile(path.join(logs, 'sidecar.1.log'), 'utf8'), /third/);
  assert.match(await readFile(path.join(logs, 'sidecar.log'), 'utf8'), /fourth/);
});

test('editing an archive in place still invalidates cleanup consent', async t => {
  const { paths: { logs }, inventory } = await fixture(t);
  const archive = path.join(logs, 'sidecar.1.log');
  const previous = path.join(logs, 'updater.previous.log');
  await writeFile(archive, 'old');
  await writeFile(previous, 'keep');
  await assert.rejects(inventory.clean('logs', async () => {
    await writeFile(archive, 'changed');
    return true;
  }), /Storage changed/);
  assert.equal(await readFile(archive, 'utf8'), 'changed');
  assert.equal(await readFile(previous, 'utf8'), 'keep');
});

test('owned 0775 storage supports cleanup and pruning while shared and foreign directories stay protected',
  { skip: !process.getuid }, async t => {
    const { paths, roots, inventory } = await fixture(t);
    t.mock.method(os, 'homedir', () => paths.home);
    const nested = path.join(roots.crashes[0], 'completed');
    await mkdir(nested);
    for (const dir of [...Object.values(roots).flat(), nested]) await chmod(dir, 0o775);
    const dump = path.join(nested, 'a'.repeat(36) + '.dmp');
    const cache = roots.templates[0];
    const current = path.join(cache, hash);
    const expired = path.join(cache, 'a'.repeat(64) + '.zip');
    for (const file of [dump, current, expired]) await writeFile(file, 'abc');
    for (const row of await inventory.scan()) {
      assert.equal(row.available, row.group !== 'vision', row.group);
    }
    await inventory.clean('crashes', approve);
    await assert.rejects(lstat(dump), { code: 'ENOENT' });
    await utimes(expired, 0, 0);
    await pruneCache(current, 'templates');
    await assert.rejects(lstat(expired), { code: 'ENOENT' });
    await chmod(cache, 0o777);
    assert.equal(await directorySafe(cache, paths), false);
    await inventory.clean('templates', async () => assert.fail('world writable'));
    await chmod(cache, 0o755);
    const uid = process.getuid!();
    t.mock.method(process as { getuid(): number }, 'getuid', () => uid + 1);
    assert.equal(await directorySafe(cache, paths), false);
  });

test('a custom template cache can be inspected but never cleared', async t => {
  const { paths } = await fixture(t);
  const cache = path.join(paths.home, 'shared');
  const folder = path.join(cache, 'template-bundles');
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, hash);
  await writeFile(file, 'abc');
  const inventory = createInventory({ ...paths, cache });
  assert.equal(await inventory.folder('templates'), folder);
  const row = (await inventory.scan()).find(row => row.group === 'templates');
  assert.equal(row?.bytes, 3);
  assert.equal(row?.reclaimable, 0);
  await inventory.clean('templates', async () => assert.fail('shared cache'));
  assert.equal(await readFile(file, 'utf8'), 'abc');
});

test('an interrupted first manifest write leaves no partial file and can retry without restarting', async t => {
  const { paths, roots, manifest } = await fixture(t);
  const file = path.join(roots.templates[0], hash);
  await writeFile(file, 'abc');
  await rm(manifest);
  const before = await readdir(paths.profile);
  const write = fs.writeFileSync;
  const failure = t.mock.method(fs, 'writeFileSync', (target: string) => {
    write(target, '{');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  const inventory = createInventory(paths);
  try {
    assert.equal((await inventory.scan()).find(row => row.group === 'templates')?.reclaimable, 0);
    await assert.rejects(inventory.clean('templates', approve), /Read-only/);
    assert.deepEqual(await readdir(paths.profile), before);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await inventory.scan()).find(row => row.group === 'templates')?.reclaimable, 3);
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), storageLayout(paths));
  await rm(manifest);
  await inventory.clean('templates', approve);
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), storageLayout(paths));
});

test('H3 retires a dead detached lease before PID reuse and preserves unrelated entries', async t => {
  const { paths } = await fixture(t);
  const root = path.join(paths.home, '.opentv', 'h3-activity');
  await mkdir(root, { mode: 0o700 });
  const pid = 2147483647;
  const name = `use-${pid}-${crypto.randomUUID()}`;
  await writeFile(path.join(root, name), '');
  const unrelated = path.join(root, 'other-' + name);
  await writeFile(unrelated, 'keep');
  const alias = path.join(root, name.replace('use-', 'clean-'));
  await symlink(paths.projects, alias, 'junction');
  let code = 'EPERM';
  t.mock.method(process, 'kill', (owner: number, signal: number) => {
    assert.equal(owner, pid);
    assert.equal(signal, 0);
    throw Object.assign(new Error(code), { code });
  });
  await assert.rejects(reserveH3('clean', paths.home), /busy/);
  code = 'ESRCH';
  await (await reserveH3('clean', paths.home))();
  await assert.rejects(lstat(path.join(root, name)), { code: 'ENOENT' });
  assert.ok((await lstat(alias)).isSymbolicLink());
  await rm(alias);
  code = 'EPERM';
  await (await reserveH3('clean', paths.home))();
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

test('inventory never removes projects, unknown files, hard links, or content changed after the prompt', async t => {
  const { roots, paths, manifest, inventory } = await fixture(t);
  assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), storageLayout(paths));
  const project = path.join(paths.projects, hash);
  const bundle = path.join(roots.templates[0], hash);
  const unknown = path.join(roots.templates[0], 'film.zip');
  await writeFile(project, 'project');
  await writeFile(bundle, 'zip');
  await writeFile(unknown, 'film');
  await link(project, path.join(roots.templates[0], 'a'.repeat(64) + '.zip'));
  const rows = await inventory.scan();
  assert.equal(rows.find(row => row.group === 'projects')?.reclaimable, 0);
  assert.equal(rows.find(row => row.group === 'templates')?.reclaimable, 3);
  await assert.rejects(inventory.clean('projects', approve), /Read-only/);
  await inventory.clean('templates', async () => false);
  assert.equal(await readFile(bundle, 'utf8'), 'zip');
  await assert.rejects(inventory.clean('templates', async () => {
    await writeFile(bundle, 'changed');
    return true;
  }), /changed/);
  await inventory.clean('templates', approve);
  await assert.rejects(readFile(bundle), { code: 'ENOENT' });
  assert.equal(await readFile(unknown, 'utf8'), 'film');
  assert.equal(await readFile(project, 'utf8'), 'project');
});

test('future or broken layouts remain untouched and disable cleanup, even for a running instance', async t => {
  const { roots, manifest, inventory, paths } = await fixture(t);
  const cache = path.join(roots.vision[0], 'aaaaaaaaaaaaaaaa');
  await writeFile(cache, 'vision');
  for (const data of ['', '{', '{"formatVersion":2}']) {
    await writeFile(manifest, data);
    const next = createInventory(paths);
    await assert.rejects(inventory.clean('vision', approve), /Read-only/);
    assert.equal((await next.scan()).find(row => row.group === 'vision')?.reclaimable, 0);
    assert.equal(await readFile(manifest, 'utf8'), data);
    assert.equal(await readFile(cache, 'utf8'), 'vision');
  }
});

test('H3 cleanup requires a completed managed download and idle workers and preserves unrelated assets', async t => {
  const { paths, roots, inventory } = await fixture(t);
  const root = roots.models[0];
  const component = path.join(root, 'FL2VA', 'transformer');
  await mkdir(component, { recursive: true });
  const weight = path.join(component, 'model-00001-of-00013.safetensors');
  const custom = path.join(component, 'custom.safetensors');
  const marker = path.join(root, '.fl2va-complete');
  const log = path.join(roots.logs[1], 'local-h3.log');
  await writeFile(log, 'log');
  await writeFile(weight, 'data');
  await writeFile(custom, 'custom');
  await inventory.clean('models', async () => assert.fail('missing marker'));
  await writeFile(marker, '');
  const done = await reserveH3('use', paths.home);
  await assert.rejects(inventory.clean('models', approve), /busy/);
  await assert.rejects(inventory.clean('logs', approve), /busy/);
  assert.equal(await readFile(weight, 'utf8'), 'data');
  await done();
  await inventory.clean('models', approve);
  await inventory.clean('logs', approve);
  for (const file of [weight, marker, log]) await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal(await readFile(custom, 'utf8'), 'custom');
});

test('H3 receipt cleanup requires current fingerprints in the default model directory', async t => {
  const { paths, roots, inventory } = await fixture(t);
  const install = path.join(paths.home, '.opentv', 'local-h3');
  const root = roots.models[0];
  const item = { path: 'FL2VA/transformer/model.safetensors', size: 4, sha256: 'a'.repeat(64) };
  t.mock.property(manifest, 'files', [item]);
  const file = path.join(root, item.path);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'data');
  const receipt = (directory: string, stamp: string) => writeFile(receiptPath(install), JSON.stringify({
    revision: manifest.revision, directory, files: { [item.path]: stamp },
  }));
  const stamp = fingerprint(file, item);
  await receipt(paths.projects, stamp);
  await inventory.clean('models', async () => assert.fail('external directory'));
  await receipt(root, 'stale');
  await inventory.clean('models', async () => assert.fail('stale receipt'));
  await receipt(root, stamp);
  assert.equal((await inventory.scan()).find(row => row.group === 'models')?.reclaimable, 4);
  await inventory.clean('models', approve);
  await assert.rejects(lstat(file), { code: 'ENOENT' });
});

test('external aliases and overlapping project roots disable destructive actions', async t => {
  const { paths, roots, inventory } = await fixture(t);
  const bundle = path.join(roots.templates[0], hash);
  await writeFile(bundle, 'protected');
  const overlapping = createInventory({ ...paths, projects: paths.cache });
  await overlapping.clean('templates', async () => assert.fail('overlapping project'));
  const parent = path.dirname(roots.models[0]);
  await rm(parent, { recursive: true });
  await symlink(paths.projects, parent, 'junction');
  await mkdir(path.join(paths.projects, 'MiniMax-H3'));
  assert.equal(await inventory.folder('models'), undefined);
  await inventory.clean('models', async () => assert.fail('external model'));
  assert.equal(await readFile(bundle, 'utf8'), 'protected');
});

test('cache retention respects TTL and budget, keeps the current binary, and never recurses', async t => {
  const { roots } = await fixture(t);
  const dir = roots.vision[0];
  const [current, recent, old, expired, unknown] = ['a', 'b', 'c', 'd', 'z'].map(c => path.join(dir, c.repeat(16)));
  for (const file of [current, recent, old, expired, unknown]) await writeFile(file, 'abc');
  const now = Date.now();
  await utimes(old, new Date(now - 10_000), new Date(now - 10_000));
  await utimes(expired, 0, 0);
  await pruneCache(current, 'vision', 100, now);
  await assert.rejects(readFile(expired), { code: 'ENOENT' });
  await pruneCache(current, 'vision', 6, now);
  await assert.rejects(readFile(old), { code: 'ENOENT' });
  for (const file of [current, recent, unknown]) assert.equal(await readFile(file, 'utf8'), 'abc');
});

test('H3 rotates only oversized logs', async t => {
  const { roots } = await fixture(t);
  const file = path.join(roots.logs[1], 'local-h3.log');
  await writeFile(file, 'first');
  await rotateH3Log(file);
  assert.equal(await readFile(file, 'utf8'), 'first');
  await truncate(file, 8 * 1024 ** 2);
  await rotateH3Log(file);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal((await lstat(file + '.1')).size, 8 * 1024 ** 2);
});

test('OpenSkydive storage counts and cleans only recognized idle model files', async t => {
  const { paths, inventory } = await fixture(t);
  const root = path.join(paths.home, '.opentv', 'openskydive');
  const weights = [
    'models/whisper-base-global/ggml-base.bin.part',
    'turn-detector/onnx/model_q8.onnx',
    'mlx-vlm/qwen2.5-vl-7b-4bit/model-00001-of-00002.safetensors',
    'dexter/Dexter-1-0.8B/pretrained_model/model.safetensors',
    'sensevoice/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.int8.onnx',
    'streaming-asr/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/encoder-epoch-99-avg-1.onnx',
  ];
  const preserved = ['mlx-vlm/.venv/bin/python', 'turn-detector/server.py', 'turn-detector/onnx/custom.onnx',
    'custom space/model.safetensors', 'turn-detector/.opendive-manifest.json'];
  for (const relative of [...weights, ...preserved]) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'data');
  }
  const row = (await inventory.scan()).find(row => row.group === 'models');
  assert.equal(row?.bytes, weights.length * 4);
  assert.equal(row?.partial, false);
  assert.equal(row?.reclaimable, weights.length * 4);
  await inventory.clean('models', async () => false);
  const release = await reserveH3('use', paths.home);
  await assert.rejects(inventory.clean('models', approve), /busy/);
  await release();
  await inventory.clean('models', async bytes => {
    assert.equal(bytes, weights.length * 4);
    return true;
  });
  for (const relative of weights) await assert.rejects(readFile(path.join(root, relative)), { code: 'ENOENT' });
  for (const relative of preserved) assert.equal(await readFile(path.join(root, relative), 'utf8'), 'data');
});

test('the inventory and native confirmation name both model families in every language', async () => {
  const { storageText } = await import('../shared/storage.ts');
  for (const language of Object.values(storageText)) {
    assert.match(language.models, /MiniMax H3/);
    assert.match(language.models, /OpenSkydive/);
    assert.match(language.modelWarning, /OpenSkydive/);
    assert.match(language.modelWarning, /H3/);
  }
});

test('active OpenSkydive models block model cleanup but leave archived logs clearable', async t => {
  const { reserveModelUse } = await import('../server/local-model-weights.ts');
  const { paths, inventory } = await fixture(t);
  const archive = path.join(paths.logs, 'sidecar.1.log');
  await writeFile(archive, 'old log');
  const model = path.join(paths.home, '.opentv/openskydive/models/whisper-base-global/ggml-base.bin');
  await mkdir(path.dirname(model), { recursive: true });
  await writeFile(model, 'weights');
  t.mock.method(os, 'homedir', () => paths.home);
  const release = await reserveModelUse();
  assert.ok(release);
  t.after(release);
  await assert.rejects(inventory.clean('models', approve), /busy/);
  await inventory.clean('logs', approve);
  await assert.rejects(readFile(archive), { code: 'ENOENT' });
  assert.equal(await readFile(model, 'utf8'), 'weights');
  await writeFile(archive, 'another log');
  const h3 = await reserveH3('use', paths.home);
  t.after(h3);
  await assert.rejects(inventory.clean('logs', approve), /busy/);
});

test('OpenSkydive inventory reports an incomplete scan and keeps readable siblings after EACCES', async t => {
  const { paths, inventory } = await fixture(t);
  const dir = path.join(paths.home, '.opentv/openskydive/turn-detector');
  await mkdir(dir, { recursive: true });
  const denied = path.join(dir, 'added_tokens.json');
  await writeFile(denied, 'private');
  await writeFile(path.join(dir, 'tokenizer.json'), 'safe');
  const stat = fs.promises.lstat;
  const mock = t.mock.method(fs.promises, 'lstat', async (file: fs.PathLike, options?: fs.StatOptions) => {
    if (file === denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return stat(file, options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const row = (await inventory.scan()).find(row => row.group === 'models');
  assert.equal(row?.partial, true);
  assert.equal(row?.bytes, 4);
  assert.equal(row?.reclaimable, 4);
  await inventory.clean('models', approve);
  assert.equal(await readFile(denied, 'utf8'), 'private');
});

test('storage labels distinguish unknown usage from an empty folder', async () => {
  const { formatStorage } = await import('../shared/storage.ts');
  assert.equal(formatStorage(0, 'en-US', true), '—');
  assert.equal(formatStorage(1024, 'en-US', true), '≥ 1 KiB');
  assert.equal(formatStorage(0, 'en-US'), '0 B');
});

test('confirmed Crashpad cleanup includes only known upload databases and preserves new dumps', async t => {
  const { roots, inventory } = await fixture(t);
  const dump = '00000000-0000-4000-8000-000000000000.dmp';
  const dirs = ['upload-stable/reports', 'upload-candidate-prod/completed', 'upload-candidate-prod'];
  const ignored = ['pending', 'upload-stable/pending', 'upload-candidate-prod/pending',
    'upload-other/reports', 'upload-stable/nested/pending', 'upload-stable/attachments'];
  const expired = new Date(Date.now() - 8 * 86400000);
  const file = (dir: string) => path.join(roots.crashes[0], dir, dump);
  for (const dir of [...dirs, ...ignored]) {
    await mkdir(path.dirname(file(dir)), { recursive: true });
    await writeFile(file(dir), 'old');
    await utimes(file(dir), expired, expired);
  }
  const recent = path.join(roots.crashes[0], 'upload-stable', dump);
  const metadata = path.join(roots.crashes[0], 'upload-stable', 'settings.dat');
  await writeFile(metadata, 'settings');
  assert.equal((await inventory.scan()).find(row => row.group === 'crashes')?.reclaimable, 3 * dirs.length);
  await inventory.clean('crashes', async () => false);
  await inventory.clean('crashes', async bytes => {
    assert.equal(bytes, 3 * dirs.length);
    await writeFile(recent, 'new');
    await utimes(recent, expired, expired);
    return true;
  });
  for (const dir of dirs) await assert.rejects(lstat(file(dir)), { code: 'ENOENT' });
  for (const dir of ignored) assert.equal(await readFile(file(dir), 'utf8'), 'old');
  assert.equal(await readFile(recent, 'utf8'), 'new');
  assert.equal(await readFile(metadata, 'utf8'), 'settings');
});

test('Crashpad cleanup protects recent Windows reports and never touches queued uploads', async t => {
  const { roots, inventory } = await fixture(t);
  const root = roots.crashes[0];
  const dump = '00000000-0000-4000-8000-000000000001.dmp';
  const paths = ['upload-stable/reports', 'upload-candidate-prod', 'upload-stable/completed',
    'upload-candidate-prod/pending', 'upload-stable/pending'].map(dir => path.join(root, dir, dump));
  for (const file of paths) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'new');
    const recent = new Date(Date.now() - 6 * 86400000);
    await utimes(file, recent, recent);
  }
  const row = (await inventory.scan()).find(item => item.group === 'crashes');
  assert.equal(row?.bytes, paths.length * 3);
  assert.equal(row?.reclaimable, 0);
  await inventory.clean('crashes', async () => assert.fail('no expired reports'));
  for (const file of paths) assert.equal(await readFile(file, 'utf8'), 'new');
});

test('concurrent storage IPC requests prompt once and cancellation permits a new confirmation', async t => {
  const { paths } = await fixture(t);
  const storage = initializeStorage(paths);
  const archive = path.join(paths.logs, 'sidecar.1.log');
  await writeFile(archive, 'keep until approved');
  let prompts = 0;
  const clean = () => manageStorage(storage, 'clean', 'logs', {
    trusted: () => true,
    loadFailed: () => assert.fail('storage translations unavailable'),
    currentLocale: () => 'en-US',
    openPath: async () => assert.fail('unexpected reveal'),
    showMessageBox: async () => ({ response: prompts++ === 0 ? 0 : 1 }),
  });
  await Promise.all([clean(), clean()]);
  assert.equal(prompts, 1);
  assert.equal(await readFile(archive, 'utf8'), 'keep until approved');
  await clean();
  assert.equal(prompts, 2);
  await assert.rejects(readFile(archive), { code: 'ENOENT' });
});

test('the projects folder still opens when one project is unreadable', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { paths } = await fixture(t);
  const blocked = path.join(paths.projects, 'blocked');
  await mkdir(blocked, { recursive: true });
  const opened: string[] = [];
  const reveal = () => manageStorage(initializeStorage(paths), 'reveal', 'projects', {
    trusted: () => true,
    loadFailed: () => assert.fail(),
    currentLocale: () => 'en-US',
    openPath: async dir => { opened.push(dir); return ''; },
    showMessageBox: async () => assert.fail(),
  });
  await chmod(blocked, 0);
  try {
    await reveal();
  } finally {
    await chmod(blocked, 0o700);
  }
  assert.deepEqual(opened, [paths.projects]);
  await rm(paths.projects, { recursive: true });
  await assert.rejects(reveal(), /Folder unavailable/);
  assert.deepEqual(opened, [paths.projects]);
});

test('projects reveal uses the effective custom root and never falls back when disconnected', async t => {
  const { paths } = await fixture(t);
  const projects = path.join(paths.home, 'custom library');
  await mkdir(projects);
  const inventory = createInventory({ ...paths, projects });
  assert.equal(await inventory.folder('projects'), projects);
  await rm(projects, { recursive: true });
  assert.equal(await inventory.folder('projects'), undefined);
  await assert.rejects(lstat(projects), { code: 'ENOENT' });
});
