import JSZip from 'jszip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CliClient, detectLiveRuntime } from '../cli/client.ts';
import { runCli } from '../cli/index.ts';
import { integrationConfig, integrationPatch } from '../integrations/dsh/config.ts';
import { resolveIsolatedDesktopHome } from '../server/config-path.ts';
import { installManagedCliShim } from '../server/mcp/cli-shim.ts';
import { setupMcpHost, syncInstalledMcpHosts } from '../server/mcp/hosts.ts';
import { createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { protectedProjectRoots, requireProjectsLocation, resolveProjectsLocation, sameProjectRoot } from '../server/projects/location.ts';
import { identifyLibrary, withLibraryMaintenance } from '../server/projects/library-lock.ts';
import { exportProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import { directorySafe, pruneCache } from '../server/storage-maintenance.ts';
import { cleanupServerHome, createServer } from './fixtures/server.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'projects location ')));
  const beforeRemove = cleanupServerHome(t, home, 3);
  const profile = path.join(home, '.opentv');
  await mkdir(profile);
  const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    OPENTV_HOME: profile, OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), OPENTV_TELEMETRY: '0',
    OPENTV_PROJECTS_DIR: '', OPENTV_PROJECTS_DIR_SOURCE: '', OPENTV_PRISM_ENV: 'off' };
  const file = path.join(profile, 'projects-location.json');
  const active = path.join(home, 'new library');
  const old = path.join(home, 'previous');
  const config = { schemaVersion: 1, revision: 12, active: { path: active, id: 'current', volumeId: 'volume' },
    knownRoots: [{ path: old, id: 'old', label: 'Previous' }], lastStatus: { ok: true } };
  return { home, profile, env, file, active, old, config, beforeRemove };
}

function useEnvironment(t: TestContext, env: NodeJS.ProcessEnv) {
  const runtime = rawProcessEnv();
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, runtime[key]]));
  Object.assign(runtime, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete runtime[key];
      else runtime[key] = value;
    }
  });
}

test('missing preference keeps the legacy default and ignores runtime and layout manifests', async t => {
  const { env, profile, file, home } = await fixture(t);
  for (const name of ['layout.json', 'runtime.json']) {
    await writeFile(path.join(profile, name), JSON.stringify({ projectsDir: profile }));
  }
  assert.deepEqual(resolveProjectsLocation(env, { homeDir: home }), {
    ok: true, source: 'default', dir: path.join(home, 'OpenTVProjects'), configPath: file,
    revision: 0, knownRoots: [], overriddenByEnv: false,
  });
  assert.equal(new ProjectStore(undefined, {}, env).projectsRoot, path.join(os.homedir(), 'OpenTVProjects'));
  assert.equal(existsSync(file), false);
});

test('an injected home isolates preferences and resolves the default to an absolute path', async t => {
  const { home, profile, file, active, config } = await fixture(t);
  await writeFile(file, JSON.stringify(config));
  t.mock.method(os, 'homedir', () => home);
  const homeDir = path.relative(process.cwd(), path.join(home, 'injected'));
  const location = resolveProjectsLocation({}, { homeDir });
  assert.ok(location.ok);
  assert.equal(location.source, 'default');
  assert.equal(location.dir, path.resolve(homeDir, 'OpenTVProjects'));
  assert.equal(location.configPath, path.resolve(homeDir, '.opentv', 'projects-location.json'));
  assert.equal(requireProjectsLocation({ OPENTV_HOME: profile }, { homeDir }).dir, active);
});

test('project roots follow Windows and POSIX case rules', () => {
  assert.equal(sameProjectRoot('C:\\Projects', 'c:\\projects', path.win32), true);
  assert.equal(sameProjectRoot('C:\\Projects', 'D:\\Projects', path.win32), false);
  assert.equal(sameProjectRoot('/Projects', '/projects', path.posix), false);
  assert.equal(sameProjectRoot('/projects/', '/projects', path.posix), true);
});

test('profiles, revisions and retained roots stay separate across stable, candidate and test channel', async t => {
  const { env, home, config, file, active, old } = await fixture(t);
  await writeFile(file, JSON.stringify(config));
  const stable = requireProjectsLocation({ ...env, OPENTV_PROJECTS_DIR: '  ' });
  assert.deepEqual(stable, { ok: true, dir: active, source: 'config', configPath: file, revision: 12,
    activeId: 'current', volumeId: 'volume', knownRoots: config.knownRoots, overriddenByEnv: false });
  assert.deepEqual(protectedProjectRoots(active, file), [active, old]);
  for (const desktop of [{ candidate: { home: path.join(home, '.opentv', 'desktop-candidate', 'test') } }, { testChannel: true }]) {
    const configHome = resolveIsolatedDesktopHome(desktop, home)!;
    const location = requireProjectsLocation(env, { configHome });
    assert.equal(location.source, 'default');
    assert.equal(location.configPath, path.join(configHome, 'projects-location.json'));
    await mkdir(configHome, { recursive: true });
    await writeFile(location.configPath, JSON.stringify({ ...config, active: { path: old } }));
    assert.equal(requireProjectsLocation(env, { configHome }).dir, old);
    assert.equal(requireProjectsLocation(env).dir, active);
  }
});

test('explicit roots, user overrides, relative bases and injected origins preserve precedence', async t => {
  const { env, home, profile, file, config, active, old } = await fixture(t);
  await writeFile(file, JSON.stringify(config));
  const user = { ...env, OPENTV_PROJECTS_DIR: '  previous  ' };
  const actual = requireProjectsLocation(user, { baseDir: home });
  assert.equal(actual.dir, old);
  assert.equal(actual.source, 'env');
  assert.equal(actual.overriddenByEnv, true);
  assert.equal(new ProjectStore(undefined, {}, user).projectsRoot, path.resolve('previous'));
  assert.equal(new ProjectStore(profile, { hosted: true }, user).projectsRoot, profile);
  assert.equal(requireProjectsLocation(user, { projectsRoot: profile }).source, 'explicit');
  for (const source of ['config', 'default', 'explicit', 'env']) {
    const child = requireProjectsLocation({ ...env, OPENTV_PROJECTS_DIR: active, OPENTV_PROJECTS_DIR_SOURCE: source });
    assert.equal(child.source, source);
    assert.equal(child.dir, active);
    assert.equal(child.overriddenByEnv, source === 'env');
    if (source === 'config') assert.equal(child.revision, config.revision);
  }
  const invalid = resolveProjectsLocation({ ...env, OPENTV_PROJECTS_DIR: 'bad\0directory' });
  assert.ok(!invalid.ok && invalid.source === 'env' && invalid.errorCode === 'invalid_env');
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(config));
});

test('invalid preferences stop startup before creating the legacy directory while explicit callers stay independent', async t => {
  const { env, home, file, config, active } = await fixture(t);
  useEnvironment(t, env);
  for (const [value, code] of [
    ['{', 'corrupt_config'], [null, 'invalid_config'], [{ ...config, schemaVersion: 2 }, 'unsupported_version'],
    ...[{ revision: -1 }, { revision: 0.1 }, { active: {} }, { active: { path: '' } }, { active: { path: 'relative' } },
      { knownRoots: null }, { knownRoots: [{ path: 'relative' }] }, { knownRoots: [{ path: active, id: 9 }] }]
      .map(fields => [{ ...config, ...fields }, 'invalid_config']),
  ]) {
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    const result = resolveProjectsLocation(env);
    assert.ok(!result.ok);
    assert.equal(result.errorCode, code);
    assert.equal(result.configPath, file);
    assert.equal(result.source, 'config');
    assert.throws(() => new ProjectStore(undefined, {}, env), /projects-location.json/);
    assert.equal(new ProjectStore(active, { hosted: true }, env).projectsRoot, active);
    assert.equal(requireProjectsLocation({ ...env, OPENTV_PROJECTS_DIR: active }).dir, active);
    assert.equal(protectedProjectRoots(active, file), null);
  }
  await assert.rejects(createServer({ configPath: env.OPENTV_CONFIG_PATH }), /invalid_config/);
  await rm(file);
  await mkdir(file);
  const result = resolveProjectsLocation(env);
  assert.ok(!result.ok && result.errorCode === 'read_error');
  assert.equal(existsSync(path.join(home, 'OpenTVProjects')), false);
});

test('server, standalone MCP, CLI, managed installations and DSH use the same saved library', async t => {
  const { env, home, profile, file, active, old, config, beforeRemove } = await fixture(t);
  await mkdir(active);
  config.active = identifyLibrary(active);
  await writeFile(file, JSON.stringify(config));
  const configPath = env.OPENTV_CONFIG_PATH;
  const options = { env, configPath, cwd: home, forceLocal: true };
  const created = await runCli(['project', 'create', 'Saved project'], options);
  assert.equal(created.exitCode, 0, created.stderr);
  const { projectStore } = createDefaultMcpDeps({ env, configPath });
  assert.equal(projectStore.projectsRoot, active);
  assert.equal(projectStore.projectsSource, 'config');
  assert.deepEqual((await projectStore.listProjects()).map(p => p.name), ['Saved project']);
  assert.equal(integrationConfig(home, env).projectsDir, active);
  const separate = await runCli(['project', 'create', 'Independent', '--projects-dir', path.relative(home, old)], options);
  assert.equal(separate.exitCode, 0, separate.stderr);
  assert.deepEqual((await new ProjectStore(old).listProjects()).map(p => p.name), ['Independent']);
  await installManagedCliShim({ env, nodeBinary: process.execPath });
  await setupMcpHost({ env, host: 'custom', installSkills: false, nodeBinary: process.execPath });
  for (const state of ['cli-state.json', 'install-state.json']) {
    const snapshot = JSON.parse(await readFile(path.join(profile, state), 'utf8'));
    assert.equal(snapshot.projectsDir, active);
    assert.equal(snapshot.projectsDirMode, 'dynamic');
  }
  const install = await runCli(['install-shim', '--projects-dir', old], options);
  assert.equal(install.exitCode, 0, install.stderr);
  const installed = JSON.parse(await readFile(path.join(profile, 'cli-state.json'), 'utf8'));
  assert.equal(installed.projectsDir, old);
  assert.equal(installed.projectsDirMode, 'explicit');
  useEnvironment(t, env);
  const server = await createServer({ configPath, enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  assert.equal(server.store.projectsRoot, active);
  const { url, port } = await server.listen(0, '127.0.0.1');
  const runtime = { port, origin: url, mcpUrl: url + '/mcp', projectsDir: old };
  await writeFile(path.join(profile, 'runtime.json'), JSON.stringify(runtime));
  assert.equal(await detectLiveRuntime({ env }), null);
  assert.equal(await detectLiveRuntime({ env, serverUrl: url, projectsRoot: active }), null);
  assert.equal(await detectLiveRuntime({ env, projectsRoot: old }), null);
  await rm(path.join(profile, 'runtime.json'));
  assert.equal((await detectLiveRuntime({ env, serverUrl: url, projectsRoot: active }))?.origin, url);
  assert.equal(await detectLiveRuntime({ env, serverUrl: url, projectsRoot: old }), null);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(config));
});

test('manual safety checks and automatic pruning protect active, saved and retained libraries under an override', async t => {
  const { home, file, config, env, active, old } = await fixture(t);
  const override = path.join(home, 'override');
  useEnvironment(t, { ...env, OPENTV_PROJECTS_DIR: override });
  const paths = { home, temp: os.tmpdir(), projects: override, projectsConfigPath: file };
  await writeFile(file, JSON.stringify(config));
  const cache = path.join(home, 'cache');
  for (const root of [active, old, override, cache]) {
    const dir = path.join(root, 'nested');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    assert.equal(await directorySafe(dir, paths), root === cache);
    const obsolete = path.join(dir, 'a'.repeat(64) + '.zip');
    await writeFile(obsolete, 'fixture');
    await pruneCache(path.join(dir, 'current'), 'templates', 0);
    assert.equal(existsSync(obsolete), root !== cache);
  }
  assert.equal(await directorySafe(home, paths), false);
  await writeFile(file, '{');
  assert.equal(await directorySafe(cache, paths), false);
});

async function projectNames(root: string) {
  return (await new ProjectStore(root).listProjects()).map(project => project.name);
}

test('installed CLI resolves the library on each invocation and preserves explicit installs on refresh', async t => {
  const { home, env, file, active, old, config } = await fixture(t);
  useEnvironment(t, env);
  const legacy = path.join(home, 'OpenTVProjects');
  const options = { env, nodeBinary: process.execPath };
  const shim = await installManagedCliShim(options);
  function create(name: string, override = '') {
    const args = ['project', 'create', name, '--local'];
    const opts = { cwd: shim.binDir, env: { ...env, OPENTV_PROJECTS_DIR: override }, timeout: 20_000 };
    const result = process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', 'opentv.cmd', ...args], opts)
      : spawnSync(shim.shimPath, args, opts);
    assert.ifError(result.error);
    return result;
  }
  await writeFile(file, '{');
  const broken = create('Blocked');
  assert.equal(broken.status, 1);
  const error = JSON.parse(broken.stdout.toString());
  assert.equal(error.ok, false);
  assert.match(error.error.message, /corrupt_config/);
  assert.equal(existsSync(legacy), false);
  await mkdir(active);
  config.active = identifyLibrary(active);
  await writeFile(file, JSON.stringify(config));
  assert.equal(create('Saved').status, 0);
  assert.deepEqual(await projectNames(active), ['Saved']);
  assert.equal(create('Override', old).status, 0);
  assert.deepEqual(await projectNames(old), ['Override']);
  assert.equal(existsSync(legacy), false);

  const pinned = path.join(home, 'explicit');
  await installManagedCliShim({ ...options, projectsDir: pinned });
  assert.equal(create('Explicit').status, 0);
  assert.deepEqual(await projectNames(pinned), ['Explicit']);
  await installManagedCliShim({ ...options, startup: true });
  assert.equal(create('Refreshed').status, 0);
  assert.deepEqual((await projectNames(pinned)).sort(), ['Explicit', 'Refreshed']);
  const win = await installManagedCliShim({ ...options, platform: 'win32' });
  assert.doesNotMatch(await readFile(win.shimPath, 'utf8'), /OPENTV_PROJECTS_DIR/);
});

test('managed MCP starts against the latest preference, rejects corruption and honors overrides', async t => {
  const { home, env, file, active, old, config } = await fixture(t);
  useEnvironment(t, env);
  const legacy = path.join(home, 'OpenTVProjects');
  const options = { env, host: 'cursor', launcherOnly: true, installSkills: false, nodeBinary: process.execPath };
  const { launcherPath } = await setupMcpHost(options);
  const args = [launcherPath];
  await writeFile(file, '{');
  const broken = spawnSync(process.execPath, args, { env, timeout: 20_000, encoding: 'utf8' });
  assert.ifError(broken.error);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /corrupt_config/);
  assert.equal(broken.stdout, '');
  assert.equal(existsSync(legacy), false);
  assert.doesNotMatch(await readFile(launcherPath, 'utf8'), /OPENTV_PROJECTS_DIR/);
  async function create(name: string, override = '') {
    const client = new Client({ name: 'projects-location', version: '1' });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args, env: { ...env, OPENTV_PROJECTS_DIR: override },
      }));
      const result = await client.callTool({ name: 'opentv_create_project', arguments: { name } });
      assert.ok(!result.isError);
    } finally {
      await client.close();
    }
  }
  await mkdir(active);
  config.active = identifyLibrary(active);
  await writeFile(file, JSON.stringify(config));
  await create('Saved');
  assert.deepEqual(await projectNames(active), ['Saved']);
  await create('Override', old);
  assert.deepEqual(await projectNames(old), ['Override']);
  assert.equal(existsSync(legacy), false);
  assert.equal((await syncInstalledMcpHosts(options)).launcherUpdated, false);
  const pinned = path.join(home, 'explicit');
  await setupMcpHost({ ...options, projectsDir: pinned });
  await syncInstalledMcpHosts(options);
  await create('Explicit');
  assert.deepEqual(await projectNames(pinned), ['Explicit']);
});

test('DSH omits implicit paths from generated patches and accepts explicit plugin settings', async t => {
  const { home, env, file, config, old } = await fixture(t);
  assert.doesNotMatch(integrationPatch(integrationConfig(home, env)), /projectsDir:/);
  await writeFile(file, JSON.stringify(config));
  assert.doesNotMatch(integrationPatch(integrationConfig(home, env)), /projectsDir:/);
  assert.doesNotMatch(integrationPatch(integrationConfig(home, { ...env, OPENTV_PROJECTS_DIR: old })), /projectsDir:/);
  const explicit = integrationConfig(home, { ...env, OPENTV_PROJECTS_DIR: old, OPENTV_PROJECTS_DIR_SOURCE: 'explicit' });
  assert.ok(integrationPatch(explicit).includes('projectsDir: ' + JSON.stringify(old)));
});

test('headless open does not link to a runtime serving another requested library', async t => {
  const { home, env, profile, active, old } = await fixture(t);
  const origin = 'http://127.0.0.1:43187';
  const runtime = { port: 43187, origin, mcpUrl: origin + '/mcp', projectsDir: old };
  await writeFile(path.join(profile, 'runtime.json'), JSON.stringify(runtime));
  const open = (dir: string) => runCli(['open', '--no-launch', '--projects-dir', dir], { env, cwd: home, forceLocal: true });
  const mismatch = await open(active);
  assert.doesNotMatch(mismatch.stdout, /studioUrl/);
  assert.match(mismatch.stdout, /different projects directory/);
  assert.match((await open(old)).stdout, /43187/);
});

test('DSH open only links to the running server for the requested library', async t => {
  const { home, env, profile, active, old, beforeRemove } = await fixture(t);
  useEnvironment(t, { ...env, OPENTV_PROJECTS_DIR: old });
  const server = await createServer({ configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  assert.equal(server.store.projectsRoot, old);
  const { url, port } = await server.listen(0, '127.0.0.1');
  const runtime = { port, origin: url, mcpUrl: url + '/mcp', projectsDir: old };
  await writeFile(path.join(profile, 'runtime.json'), JSON.stringify(runtime));
  const dsh = { ...env, OPENTV_HOST: 'dsh', OPENTV_SERVER_URL: url, PORT: String(port), OPENTV_PORT: String(port) };
  const open = (dir: string) => runCli(['open', '--no-launch', '--projects-dir', dir], { env: dsh, cwd: home });

  const mismatch = await open(active);
  assert.equal(mismatch.exitCode, 0, mismatch.stderr);
  const result = JSON.parse(mismatch.stdout).data;
  assert.equal(result.mode, 'url-only');
  assert.equal(result.studioUrl, undefined);
  assert.match(result.hint, /different projects directory/);

  const match = await open(old);
  assert.equal(match.exitCode, 0, match.stderr);
  const panel = JSON.parse(match.stdout).data;
  assert.equal(panel.mode, 'dsh-panel');
  assert.equal(new URL(panel.studioUrl).origin, url);
});

test('refresh retires unmarked install-time paths and server setup keeps a forwarded preference dynamic', async t => {
  const { env, profile, file, active, config, old, beforeRemove } = await fixture(t);
  await mkdir(active);
  config.active = identifyLibrary(active);
  await writeFile(file, JSON.stringify(config));
  const options = { env, nodeBinary: process.execPath };
  const shim = await installManagedCliShim({ ...options, projectsDir: old });
  const { launcherPath } = await setupMcpHost({ ...options, host: 'cursor', launcherOnly: true, projectsDir: old });
  for (const name of ['cli-state.json', 'install-state.json']) {
    const statePath = path.join(profile, name);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    delete state.projectsDirMode;
    await writeFile(statePath, JSON.stringify(state));
  }
  await installManagedCliShim({ ...options, startup: true });
  assert.equal((await syncInstalledMcpHosts(options)).launcherUpdated, true);
  for (const script of [shim.shimPath, launcherPath]) {
    assert.doesNotMatch(await readFile(script, 'utf8'), /OPENTV_PROJECTS_DIR/);
  }

  useEnvironment(t, { ...env, OPENTV_PROJECTS_DIR: active, OPENTV_PROJECTS_DIR_SOURCE: 'config' });
  const server = await createServer({ configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  const result = await server.app.request('/api/mcp/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'cursor', launcherOnly: true, installSkills: false, verify: false }),
  });
  assert.equal(result.status, 200);
  assert.doesNotMatch(await readFile(launcherPath, 'utf8'), /OPENTV_PROJECTS_DIR/);
});

test('headless open verifies a standalone PORT even without runtime.json', async t => {
  const { home, env, active, old, beforeRemove } = await fixture(t);
  useEnvironment(t, env);
  const server = await createServer({ projectsDir: old, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false });
  beforeRemove(() => server.close());
  const { url, port } = await server.listen(0, '127.0.0.1');
  const open = async (dir: string) => {
    const result = await runCli(['open', '--no-launch', '--projects-dir', dir], {
      cwd: home, env: { ...env, PORT: String(port) },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout).data;
  };
  const mismatch = await open(active);
  assert.equal(mismatch.studioUrl, undefined);
  assert.match(mismatch.hint, /different projects directory/);
  assert.equal(new URL((await open(old)).studioUrl).origin, url);
});

function local(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'cli/index.ts', 'project', ...args, '--local'],
    { env: { ...env, SystemRoot: rawProcessEnv().SystemRoot }, timeout: 30_000, encoding: 'utf8' });
}

for (const override of ['env', 'argument', 'alias']) {
  test('saved identity survives CLI override by ' + override, async t => {
    const { env, file, active, old, config } = await fixture(t);
    await mkdir(active);
    config.active = identifyLibrary(active);
    await writeFile(file, JSON.stringify(config));
    await rename(active, old);
    let dir = active;
    if (override === 'alias') {
      await mkdir(active);
      dir = active + '-link';
      await symlink(active, dir, 'junction');
    }
    const result = override === 'env' ? local({ ...env, OPENTV_PROJECTS_DIR: dir }, 'create', 'New')
      : local(env, 'create', 'New', '--projects-dir', dir);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, override === 'alias' ? 'library_replaced' : 'library_missing');
    if (override !== 'alias') assert.equal(existsSync(active), false);
    else assert.deepEqual(await readdir(active), []);
  });
}

test('schema 1 without identity opens an existing library but refuses a missing or mismatched root', async t => {
  const { env, file, active, old } = await fixture(t);
  const created = local(env, 'create', 'Legacy', '--projects-dir', active);
  assert.equal(created.status, 0, created.stderr);
  const config = { schemaVersion: 1, revision: 2, active: { path: active }, knownRoots: [] };
  await writeFile(file, JSON.stringify(config));
  const result = local(env, 'list');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Legacy/);
  for (const mismatch of [
    { active: { path: active, id: 'wrong' } },
    { active: { path: active, volumeId: 'wrong' } },
    { knownRoots: [{ path: active, id: 'wrong' }] },
  ]) {
    await writeFile(file, JSON.stringify({ ...config, ...mismatch }));
    assert.equal(JSON.parse(local(env, 'list').stdout).error.code, 'library_replaced');
  }
  await writeFile(file, JSON.stringify(config));
  await rename(active, old);
  assert.equal(JSON.parse(local(env, 'list').stdout).error.code, 'library_missing');
  assert.equal(existsSync(active), false);
});

test('a surviving previous preference requires recovery and never resets to revision zero', async t => {
  const { env, file, config, home } = await fixture(t);
  await writeFile(file + '.previous', JSON.stringify(config));
  const result = local(env, 'create', 'New');
  assert.equal(result.status, 1, result.stdout);
  assert.equal(JSON.parse(result.stdout).error.code, 'recovery_required');
  assert.equal(existsSync(path.join(home, 'OpenTVProjects')), false);
  const location = resolveProjectsLocation(env);
  assert.ok(!location.ok && location.errorCode === 'recovery_required');
});

for (const state of ['first run', 'disconnected']) {
  test('CLI previews leave the library untouched: ' + state, async t => {
    const { env, home, file, config, old } = await fixture(t);
    useEnvironment(t, env);
    const dir = path.join(home, 'OpenTVProjects');
    if (state === 'disconnected') {
      await mkdir(dir);
      config.active = identifyLibrary(dir);
      await writeFile(file, JSON.stringify(config));
      await rename(dir, old);
    }
    for (const args of [
      ['image', 'test', '--dry-run', '--out', path.join(dir, 'final.png')],
      ['project', 'use', 'example', '--schema'],
      ['tool', 'list', '--use'],
      ['template', 'list'],
    ]) {
      const result = await runCli([...args, '--local'], { env, cwd: dir });
      assert.equal(result.exitCode, 0, result.stdout);
      assert.equal(existsSync(dir), false);
    }
  });
}

for (const command of ['image', 'project use']) {
  for (const state of ['missing', 'replaced', 'healthy', 'outside', 'remote']) {
    test('CLI --server-url without runtime.json protects ' + command + ' (' + state + ')', async t => {
      const { home, env, profile, active, old, beforeRemove } = await fixture(t);
      useEnvironment(t, env);
      const server = await createServer({
        projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false,
      });
      beforeRemove(() => server.close());
      const { url } = await server.listen(0, '127.0.0.1');
      assert.equal(existsSync(path.join(profile, 'runtime.json')), false);
      const { project, canvas } = await server.store.linkFolder(path.join(home, 'external'));
      const relativePath = 'assets/images/output.png';
      await writeFile(path.join(project.rootDir, relativePath), VALID_PNG_BUFFER);
      t.mock.method(server.executor, 'runNode', async (_p: string, _c: string, id: string) => ({
        node: { id, type: 'image', data: { status: 'completed', outputAssets: [{ kind: 'image', relativePath }] } },
        canvas, job: { id: 'offline', status: 'completed' },
      }));
      const binding = command === 'project use';
      const cwd = state === 'outside' ? home : active;
      const dest = path.join(cwd, binding ? '.opentv.json' : 'final.png');
      const args = binding ? ['project', 'use', project.id]
        : ['image', 'test', '--project', project.id, '--canvas', canvas.id, '--out', dest];
      // Swap synchronously after the server finishes the last successful response,
      // before the CLI can consume it. The source asset stays available outside the library.
      let finished = false;
      server.server.prependListener('request', (req, res) => {
        res.once('finish', () => {
          if (res.statusCode !== 200 || (binding ? req.method !== 'POST' || !req.headers['mcp-session-id']
            : req.url !== '/api/projects/' + project.id)) return;
          finished = true;
          if (state === 'healthy') return;
          renameSync(active, old);
          if (state === 'replaced' || state === 'remote') {
            mkdirSync(active);
            writeFileSync(dest, 'replacement');
          }
        });
      });
      const origin = state === 'remote' ? 'https://studio.example.invalid' : url;
      if (state === 'remote') {
        // Route an off-machine URL to the fixture. Its advertised path happens
        // to equal a local output directory, but must not bind that directory.
        const send = fetch;
        t.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) =>
          send(input.replace(origin, url), init));
      }
      const result = await runCli([...args, '--server-url', origin], { env, cwd });
      assert.ok(finished, result.stdout);
      if (state === 'missing' || state === 'replaced') {
        assert.equal(result.exitCode, 1, result.stdout);
        assert.equal(JSON.parse(result.stdout).error.code, 'library_' + state);
        if (state === 'missing') assert.equal(existsSync(active), false);
        else assert.equal(await readFile(dest, 'utf8'), 'replacement');
      } else {
        assert.equal(result.exitCode, 0, result.stdout);
        if (binding) assert.equal(JSON.parse(await readFile(dest, 'utf8')).projectId, project.id);
        else assert.deepEqual(await readFile(dest), VALID_PNG_BUFFER);
      }
    });
  }
}

const hostedHealth = { ok: true, version: '0.1.13', ffmpegAvailable: false, ffprobeAvailable: false };

test('CLI keeps HTTP transport for hosted servers without projectsDir', async t => {
  const { env, home } = await fixture(t);
  const origin = 'https://legacy.example.invalid';
  for (const response of [Response.json(hostedHealth), Response.json({ ...hostedHealth, mediaBatches: true })]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => response.clone());
    const server = await detectLiveRuntime({ serverUrl: origin, env });
    assert.equal(server?.origin, origin);
    assert.equal(server?.localProjectsDir, undefined);
    assert.equal(await detectLiveRuntime({ serverUrl: origin, env, projectsRoot: home }), null);
    mock.mock.restore();
  }
  assert.equal(existsSync(path.join(home, 'OpenTVProjects')), false);
});

function cliChild(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return new Promise<{ exit: number; code?: string; message?: string; data?: { projects: { name: string }[] } }>((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', path.resolve('cli/index.ts'), ...args], {
      cwd, env: { ...env, SystemRoot: rawProcessEnv().SystemRoot }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      try {
        const result = JSON.parse(stdout);
        resolve({
          exit: Number(error?.code ?? 0), code: result.error?.code, message: result.error?.message, data: result.data,
        });
      } catch {
        reject(error ?? new Error(stderr));
      }
    });
  });
}

for (const state of ['missing', 'replaced', 'busy']) {
  test('CLI never falls back to a stale project on health failure: ' + state, async t => {
    const { home, env, profile, active, old, beforeRemove } = await fixture(t);
    useEnvironment(t, env);
    const local = new ProjectStore(path.join(home, 'OpenTVProjects'));
    await local.createProject({ id: 'same', name: 'Earlier cut' });
    const server = await createServer({
      projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false,
    });
    beforeRemove(() => server.close());
    const { url, port } = await server.listen(0, '127.0.0.1');
    await server.store.createProject({ id: 'same', name: 'Current cut' });
    const out = path.join(home, 'final.opendesign-tv.zip');
    const { buffer } = await exportProjectZip(server.store, 'same');
    await writeFile(out, buffer);
    const binding = path.join(home, '.opentv.json');
    const original = JSON.stringify({ projectId: 'same', canvasId: 'original' });
    await writeFile(binding, original);
    const child = path.join(home, 'nested');
    await mkdir(child);
    const healthy = await cliChild(home, env, 'project', 'list', '--server-url', url);
    assert.equal(healthy.exit, 0);
    assert.equal(healthy.data?.projects[0].name, 'Current cut');

    if (state === 'busy') {
      const controller = new AbortController();
      const pending = withLibraryMaintenance([identifyLibrary(active)], {
        signal: controller.signal, timeoutMs: 120_000,
      }, async () => assert.fail('server is still listening'));
      beforeRemove(async () => {
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
      });
    } else {
      await rename(active, old);
      if (state === 'replaced') await mkdir(active);
    }

    async function failed(result: Awaited<ReturnType<typeof cliChild>>) {
      assert.equal(result.exit, 1);
      assert.equal(result.code, 'library_' + state);
      assert.deepEqual(await readFile(out), buffer);
      assert.equal(await readFile(binding, 'utf8'), original);
      assert.equal(existsSync(path.join(child, '.opentv.json')), false);
      assert.equal(existsSync(active), state !== 'missing');
      if (state === 'replaced') assert.deepEqual(await readdir(active), []);
      assert.deepEqual((await local.listProjects()).map(p => p.name), ['Earlier cut']);
    }
    for (const source of ['flag', 'environment', 'runtime']) {
      if (source === 'runtime') {
        await writeFile(path.join(profile, 'runtime.json'), JSON.stringify({
          pid: process.pid, port, origin: url, mcpUrl: url + '/mcp', projectsDir: active,
        }));
      }
      const environment = source === 'environment' ? { ...env, OPENTV_SERVER_URL: url } : env;
      const selected = source === 'flag' ? ['--server-url', url] : [];
      const invoke = (...args: string[]) => cliChild(home, environment, 'project', ...args, ...selected);
      await failed(await invoke('export', 'same', '--out', out));
      await failed(await invoke('list'));
      await failed(await invoke('create', 'Unexpected', '--use'));
      await failed(await invoke('use', 'same'));
      await failed(await cliChild(child, environment, 'project', 'unuse', ...selected));
    }
  });
}

test('desktop session health preserves library errors and skips offline commands', async t => {
  const { env, home, active, old, beforeRemove } = await fixture(t);
  useEnvironment(t, { ...env, OPENTV_DESKTOP_APP: '1', OPENTV_AUTO_CONNECT_MCP: '0' });
  const server = await createServer({
    projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: true,
  });
  beforeRemove(() => server.close());
  await server.listen(0, '127.0.0.1');
  await server.store.createProject({ name: 'Desktop project' });
  const list = () => cliChild(home, env, 'project', 'list');
  assert.equal((await list()).data?.projects[0].name, 'Desktop project');
  await rename(active, old);
  const failure = await list();
  assert.equal(failure.exit, 1);
  assert.equal(failure.code, 'library_missing');
  assert.equal(failure.data, undefined);
  let requests = 0;
  server.server.on('request', () => requests++);
  for (const args of [
    ...['image', 'video', 'audio'].map(kind => [kind, 'Preview', '--dry-run']),
    ['project', 'use', '--schema'], ['tool', 'list'], ['tool', 'schema', 'opentv_list_projects'], ['skills', 'list'],
  ]) {
    const result = await cliChild(home, env, ...args);
    assert.equal(result.exit, 0, args.join(' '));
    assert.ok(result.data);
  }
  assert.equal(requests, 0);
  assert.equal(existsSync(active), false);
  assert.equal(existsSync(path.join(home, 'OpenTVProjects')), false);
});

for (const source of ['flag', 'environment', 'runtime']) {
  test('CLI preserves the current archive when Studio stops: ' + source, async t => {
    const { home, env, profile, active } = await fixture(t);
    useEnvironment(t, env);
    const local = new ProjectStore(path.join(home, 'OpenTVProjects'));
    await local.createProject({ id: 'same', name: 'Earlier cut' });
    const server = await createServer({
      projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false,
    });
    const { url, port } = await server.listen(0, '127.0.0.1');
    const runtime = path.join(profile, 'runtime.json');
    const environment = source === 'environment' ? { ...env, OPENTV_SERVER_URL: url } : env;
    const selected = source === 'flag' ? ['--server-url', url] : [];
    const out = path.join(home, 'final.opendesign-tv.zip');
    const run = (...args: string[]) => cliChild(home, environment, 'project', ...args, ...selected);
    const save = () => run('export', 'same', '--out', out);
    try {
      await server.store.createProject({ id: 'same', name: 'Current cut' });
      if (source === 'runtime') {
        await writeFile(runtime, JSON.stringify({ pid: process.pid, port, origin: url, mcpUrl: url + '/mcp', projectsDir: active }));
      }
      assert.equal((await save()).exit, 0);
    } finally {
      await server.close();
    }
    const good = await readFile(out);
    const zip = await JSZip.loadAsync(good);
    assert.equal(JSON.parse(await zip.file('current-cut/project.json')!.async('string')).name, 'Current cut');
    const failed = await save();
    assert.ok(good.equals(await readFile(out)), 'the older local project overwrote the archive');
    assert.equal(failed.exit, 1);
    assert.equal(failed.code, source === 'runtime' ? 'library_stale' : 'STUDIO_UNAVAILABLE');
    assert.match(failed.message ?? '', /--local/);
    assert.equal((await run('list', '--local')).data?.projects[0].name, 'Earlier cut');
    if (source === 'runtime') {
      assert.equal((await run('list', '--projects-dir', active)).data?.projects[0].name, 'Current cut');
    }
  });
}

test('offline execution rechecks the library when opening the local store', async t => {
  const { home, profile, env, file, active, config } = await fixture(t);
  useEnvironment(t, env);
  const projectsDir = path.join(home, 'OpenTVProjects');
  await new ProjectStore(projectsDir).createProject({ id: 'same', name: 'Current cut' });
  await new ProjectStore(active).createProject({ id: 'same', name: 'Earlier cut' });
  const origin = 'http://127.0.0.1:1';
  await writeFile(path.join(profile, 'runtime.json'), JSON.stringify({ port: 1, origin, mcpUrl: origin + '/mcp', projectsDir }));
  const client = await CliClient.connect({ env });
  t.after(() => client.close());
  assert.equal(client.mode, 'local');
  config.active = identifyLibrary(active);
  await writeFile(file, JSON.stringify(config));
  const outputPath = path.join(home, 'final.opendesign-tv.zip');
  await assert.rejects(client.callTool('opentv_export_project', { projectId: 'same', outputPath }), { code: 'library_stale' });
  assert.equal(existsSync(outputPath), false);
});

test('CLI distinguishes a reused runtime port from Studio health failures', async t => {
  const { env, home, profile, beforeRemove } = await fixture(t);
  useEnvironment(t, env);
  const projectsDir = path.join(home, 'OpenTVProjects');
  await new ProjectStore(projectsDir).createProject({ name: 'Local copy' });
  let status = 404;
  let marked = false;
  const server = createHttpServer((req, res) => {
    req.resume();
    if (!status) return;
    if (marked) res.setHeader('X-OpenTV-Instance', 'studio');
    res.writeHead(status).end('Not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  beforeRemove(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const list = () => cliChild(home, env, 'project', 'list');
  for (const session of [{}, {
    managedBy: 'desktop-sidecar', host: '127.0.0.1', pid: process.pid, instance: 'studio', mcpToken: 'fixture',
  }]) {
    await writeFile(path.join(profile, 'runtime.json'), JSON.stringify({
      pid: process.pid, port: address.port, origin, mcpUrl: origin + '/mcp', projectsDir, ...session,
    }));
    marked = false;
    status = 404;
    assert.equal((await list()).data?.projects[0].name, 'Local copy');
    marked = true;
    assert.equal((await list()).code, 'STUDIO_UNHEALTHY');
    marked = false;
    status = 503;
    assert.equal((await list()).code, 'STUDIO_UNHEALTHY');
  }
  status = 0;
  const timeout = await cliChild(home, env, 'project', 'list', '--server-url', origin);
  assert.equal(timeout.exit, 1);
  assert.match(timeout.message ?? '', /--local/);
});

test('CLI uses the local library when no server has been selected', async t => {
  const { env, home } = await fixture(t);
  const result = await cliChild(home, env, 'project', 'list');
  assert.equal(result.exit, 0);
  assert.deepEqual(result.data?.projects, []);
  assert.ok(existsSync(path.join(home, 'OpenTVProjects')));
});

for (const args of [['project', 'use', 'same'], ['project', 'create', 'New', '--use'], ['project', 'unuse']]) {
  test('CLI pins the binding before probing health: ' + args.join(' '), async t => {
    const { home, env, active, beforeRemove } = await fixture(t);
    useEnvironment(t, env);
    const server = await createServer({
      projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false,
    });
    beforeRemove(() => server.close());
    const { url } = await server.listen(0, '127.0.0.1');
    await server.store.createProject({ id: 'same', name: 'Current cut' });
    const work = path.join(active, 'work');
    await mkdir(work);
    const file = path.join(args[1] === 'unuse' ? active : work, '.opentv.json');
    const replacement = JSON.stringify({ projectId: 'other' });
    await writeFile(file, JSON.stringify({ projectId: 'same' }));
    // Replace just the selected file while discovery is in flight. This also
    // works on Windows, where the child holds its current directory open.
    server.server.prependOnceListener('request', () => {
      renameSync(file, path.join(home, 'original'));
      writeFileSync(file, replacement);
    });
    const result = await cliChild(work, env, ...args, '--server-url', url);
    assert.equal(result.exit, 1);
    assert.equal(result.code, 'library_replaced');
    assert.equal(await readFile(file, 'utf8'), replacement);
    assert.deepEqual((await server.store.listProjects()).map(p => p.id), ['same']);
  });
}

test('CLI calls servers with the original and desktop health responses', async t => {
  const { env, home, beforeRemove } = await fixture(t);
  let health = '';
  const server = createHttpServer((req, res) => {
    req.resume();
    if (req.url === '/api/health') return res.end(health);
    res.end(JSON.stringify({ result: { structuredContent: { projects: [{ name: 'Legacy' }] } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  beforeRemove(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const original = { ...hostedHealth, version: '0.1.0', projectsDir: path.join(home, 'studio') };
  for (health of [JSON.stringify(original), JSON.stringify({ ...original, version: '0.1.3', pid: process.pid })]) {
    const result = await cliChild(home, env, 'project', 'list', '--server-url', 'http://127.0.0.1:' + address.port);
    assert.equal(result.exit, 0);
    assert.equal(result.data?.projects[0].name, 'Legacy');
    assert.equal(existsSync(path.join(home, 'OpenTVProjects')), false);
  }
});

test('unuse cannot rediscover a binding on another volume after a successful health response', async t => {
  const { env, active, old, beforeRemove } = await fixture(t);
  useEnvironment(t, env);
  const server = await createServer({
    projectsDir: active, configPath: env.OPENTV_CONFIG_PATH, enableWatcher: false, writeRuntimeState: false,
  });
  beforeRemove(() => server.close());
  const { url } = await server.listen(0, '127.0.0.1');
  const cwd = path.join(active, 'nested');
  const file = path.join(active, '.opentv.json');
  await mkdir(cwd);
  await writeFile(file, 'original');
  server.server.prependOnceListener('request', (_req, res) => {
    res.once('finish', () => {
      assert.equal(res.statusCode, 200);
      renameSync(active, old);
      mkdirSync(cwd, { recursive: true });
      writeFileSync(file, 'replacement');
    });
  });
  const result = await runCli(['project', 'unuse', '--server-url', url], { env, cwd });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'library_replaced');
  assert.equal(await readFile(file, 'utf8'), 'replacement');
  assert.equal(await readFile(path.join(old, '.opentv.json'), 'utf8'), 'original');
});
