import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { installManagedCliShim } from '../server/mcp/cli-shim.ts';
import { bootstrapDetectedMcpHosts, setupMcpHost, syncInstalledMcpHosts } from '../server/mcp/hosts.ts';
import { syncLibraryTools } from '../server/mcp/library-tools.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'library tools '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, '.opentv');
  const env = { HOME: root, USERPROFILE: root, OPENTV_HOME: home };
  const opts = { home, env, nodeBinary: process.execPath, projectsDir: path.join(root, 'previous') };
  const cli = await installManagedCliShim({ ...opts, platform: 'win32' });
  const { launcherPath } = await setupMcpHost({ ...opts, host: 'cursor', installSkills: false });
  const scripts = [path.join(cli.binDir, 'opentv'), cli.shimPath, launcherPath];
  const states = ['cli-state.json', 'install-state.json'].map(name => path.join(home, name));
  const target = path.join(root, 'next');
  const sync = () => syncLibraryTools(home, target, env);
  const snapshot = () => Promise.all([...scripts, ...states].map(file => readFile(file, 'utf8')));
  async function legacy() {
    for (const file of states) {
      const state = JSON.parse(await readFile(file, 'utf8'));
      delete state.projectsDirMode;
      delete state.launcherHash;
      await writeFile(file, JSON.stringify(state));
    }
  }
  return { opts, scripts, states, target, sync, snapshot, legacy };
}

test('receipts distinguish pinned installs from verified upgrades of both shims and the shared launcher', async t => {
  const { scripts, states, target, sync, snapshot, legacy } = await fixture(t);
  const pinned = await snapshot();
  assert.deepEqual(await sync(), { ok: true, cli: 'explicit', mcp: 'explicit' });
  assert.deepEqual(await snapshot(), pinned);
  await legacy();
  assert.deepEqual(await sync(), { ok: true, cli: 'updated', mcp: 'updated' });
  for (const file of scripts) assert.doesNotMatch(await readFile(file, 'utf8'), /OPENTV_PROJECTS_DIR/);
  for (const file of states) {
    const state = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(state.projectsDir, target);
    assert.equal(state.projectsDirMode, 'dynamic');
  }
  assert.deepEqual(await sync(), { ok: true, cli: 'current', mcp: 'current' });
});

test('disabled tools stay disabled and unchanged', async t => {
  const { opts, states, legacy, sync, snapshot } = await fixture(t);
  await legacy();
  await writeFile(path.join(opts.home, 'cli-auto-install-disabled'), '1');
  const state = JSON.parse(await readFile(states[1], 'utf8'));
  await writeFile(states[1], JSON.stringify({ ...state, autoConnectDisabled: true }));
  const before = await snapshot();
  assert.deepEqual(await sync(), { ok: true, cli: 'disabled', mcp: 'disabled' });
  await assert.rejects(installManagedCliShim({ ...opts, startup: true }), /disabled/);
  await syncInstalledMcpHosts({ ...opts, automatic: true });
  assert.deepEqual(await snapshot(), before);
});

for (const [i, name] of ['posix', 'cmd', 'mcp'].entries()) {
  test('automatic sync preserves edits and can retry after repair of ' + name, async t => {
    const { opts, scripts, legacy, sync, snapshot } = await fixture(t);
    await legacy();
    const original = await readFile(scripts[i]);
    await writeFile(scripts[i], 'custom');
    const before = await snapshot();
    assert.equal((await sync()).ok, false);
    if (name === 'mcp') await syncInstalledMcpHosts({ ...opts, automatic: true });
    else await assert.rejects(installManagedCliShim({ ...opts, startup: true }), /modified/);
    assert.deepEqual(await snapshot(), before);
    await writeFile(scripts[i], original);
    assert.equal((await sync()).ok, true);
  });
}

const session = { endpoint: 'http://127.0.0.1:49202/mcp', token: 'test-session' };

test('automatic sync rejects disabled or edited legacy HTTP entries even on the default port', async t => {
  const { opts, states } = await fixture(t);
  const { configFile } = await setupMcpHost({ ...opts, host: 'opencode', transport: 'http', installSkills: false });
  const config = JSON.parse(await readFile(configFile!, 'utf8'));
  const state = JSON.parse(await readFile(states[1], 'utf8'));
  delete state.hosts.opencode.entryHash;
  delete state.hosts.opencode.desktopEndpoint;
  delete state.launcherHash;
  delete state.projectsDirMode;
  await writeFile(states[1], JSON.stringify(state));
  for (const edit of [{ enabled: false, timeout: 999 }, { timeout: 999 }, { enabled: false }]) {
    const text = JSON.stringify({ mcp: { opentv: { ...config.mcp.opentv, ...edit } } });
    await writeFile(configFile!, text);
    const result = await syncInstalledMcpHosts({ ...opts, session, automatic: true });
    assert.equal(await readFile(configFile!, 'utf8'), text);
    assert.ok(result.failedHosts?.includes('opencode'));
  }
});

for (const modified of [true, false]) {
  test('owned HTTP registration rotates independently of a ' + (modified ? 'modified' : 'missing') + ' launcher', async t => {
    const { opts, states } = await fixture(t);
    const { configFile, launcherPath } = await setupMcpHost({ ...opts, host: 'opencode', transport: 'http', installSkills: false });
    const state = JSON.parse(await readFile(states[1], 'utf8'));
    if (modified) await writeFile(launcherPath, 'custom');
    else await rm(launcherPath);
    const result = await syncInstalledMcpHosts({ ...opts, session, automatic: true });
    assert.deepEqual(result.updatedHosts, ['opencode']);
    assert.equal(JSON.parse(await readFile(configFile!, 'utf8')).mcp.opentv.url, session.endpoint);
    assert.equal(JSON.parse(await readFile(states[1], 'utf8')).launcherHash, state.launcherHash);
    if (modified) assert.equal(await readFile(launcherPath, 'utf8'), 'custom');
    else await assert.rejects(readFile(launcherPath), { code: 'ENOENT' });
  });
}

test('legacy stdio repair cannot claim an edited command or disabled entry', async t => {
  const { opts, states } = await fixture(t);
  const { configFile } = await setupMcpHost({ ...opts, host: 'opencode', transport: 'stdio', installSkills: false });
  const state = JSON.parse(await readFile(states[1], 'utf8'));
  delete state.hosts.opencode.entryHash;
  await writeFile(states[1], JSON.stringify(state));
  const config = JSON.parse(await readFile(configFile!, 'utf8'));
  config.mcp.opentv.enabled = false;
  config.mcp.opentv.command[0] = path.join(opts.home, 'custom-runtime');
  const before = JSON.stringify(config);
  await writeFile(configFile!, before);
  const result = await syncInstalledMcpHosts({ ...opts, automatic: true });
  assert.ok(result.failedHosts?.includes('opencode'));
  assert.equal(await readFile(configFile!, 'utf8'), before);
});

test('bootstrap adopts only an exact stdio entry for a verified launcher when its host record is lost', async t => {
  const { opts, states } = await fixture(t);
  const { configFile, launcherPath } = await setupMcpHost({ ...opts, host: 'opencode', transport: 'stdio', installSkills: false });
  const state = JSON.parse(await readFile(states[1], 'utf8'));
  const original = await readFile(configFile!, 'utf8');
  const entry = JSON.parse(original).mcp.opentv;
  const launcher = await readFile(launcherPath);
  const expected = state.hosts.opencode.entryHash;
  delete state.hosts.opencode;
  await writeFile(states[1], JSON.stringify(state));
  const bootstrap = () => bootstrapDetectedMcpHosts({
    ...opts, env: { ...opts.env, PATH: '' }, applicationsDirs: [], installSkills: false,
  });
  for (const edit of [{ enabled: false }, { timeout: 999 }, { command: ['custom', launcherPath] }, { environment: { CUSTOM: '1' } }]) {
    const text = JSON.stringify({ mcp: { opentv: { ...entry, ...edit } } });
    await writeFile(configFile!, text);
    assert.ok((await bootstrap()).skippedConflictHosts.includes('opencode'));
    assert.equal(await readFile(configFile!, 'utf8'), text);
  }
  await writeFile(configFile!, original);
  await rm(launcherPath);
  assert.ok((await bootstrap()).skippedConflictHosts.includes('opencode'));
  await assert.rejects(readFile(launcherPath), { code: 'ENOENT' });
  await writeFile(launcherPath, 'custom');
  assert.ok((await bootstrap()).skippedDismissedHosts.includes('opencode'));
  assert.equal(await readFile(launcherPath, 'utf8'), 'custom');
  await writeFile(launcherPath, launcher);
  assert.ok((await bootstrap()).connectedHosts.includes('opencode'));
  assert.equal(await readFile(configFile!, 'utf8'), original);
  assert.equal(JSON.parse(await readFile(states[1], 'utf8')).hosts.opencode.entryHash, expected);
});
