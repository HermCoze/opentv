import assert from 'node:assert/strict';
import { openStudioCanvas } from '../cli/open.ts';
import { syncBuiltinESMExports } from 'node:module';
import childProcess, { fork, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runtimeSession } from '../server/mcp/session.ts';
import { setupMcpHost } from '../server/mcp/hosts.ts';
import { embeddedOrigin } from '../integrations/dsh/plugin/src/studio-health.ts';
import { createServer } from 'node:http';
import { CliClient, detectLiveRuntime } from '../cli/client.ts';
import { DesktopSidecarManager } from '../desktop/src/sidecar.ts';

test('managed desktop asks the kernel for an ephemeral port', () => {
  assert.equal(new DesktopSidecarManager({ appRoot: '.', projectsDir: '.', packaged: true }).preferredPort, 0);
});

test('desktop binds separate REST and MCP credentials to each launch and supports the CLI', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'studio 本地 '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROJECTS_DIR: path.join(dir, 'projects'),
    OPENTV_CONFIG_PATH: path.join(dir, 'config.json'), OPENTV_DESKTOP_APP: '1',
    OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
  };
  const configFile = path.join(dir, 'legacy.json');
  await setupMcpHost({ home: env.OPENTV_HOME, projectsDir: env.OPENTV_PROJECTS_DIR, env,
    host: 'cursor', transport: 'http', configFile, appVersion: '0.1.2' });
  let previous: string | undefined;
  for (let i = 0; i < 2; i++) {
    const child = fork(new URL('./fixtures/desktop-sidecar.ts', import.meta.url), [], { env, timeout: 30000 });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const [{ url }] = await once(child, 'message');
    assert.equal(await detectLiveRuntime({ serverUrl: url, env: { OPENTV_HOME: path.join(dir, 'other-profile') } }), null);
    const file = path.join(env.OPENTV_HOME, 'runtime.json');
    const runtime = JSON.parse(await readFile(file, 'utf8'));
    const request = (route: string, headers = {}, method = 'GET') => fetch(url + route, { headers, method });
    assert.equal((await request('/api/settings')).status, 401);
    assert.equal((await request('/api/opentv/settings')).status, 401);
    assert.equal((await request('/api/health', {}, 'POST')).status, 401);
    const response = await request('/api/health');
    assert.equal(response.headers.get('X-OpenTV-Auth'), 'required');
    const health = await response.json();
    assert.deepEqual(Object.keys(health).sort(), ['ok', 'pid', 'version']);
    const { apiToken, mcpToken } = runtime;
    assert.equal(runtimeSession(runtime)?.profile, 'stable');
    assert.equal(runtimeSession({ ...runtime, mcpProfile: 'development' })?.profile, 'development');
    assert.ok(apiToken?.length >= 43 && mcpToken?.length >= 43 && apiToken !== mcpToken && apiToken !== previous);
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(env.OPENTV_HOME)).mode & 0o777, 0o700);
    }
    assert.equal((await request('/api/settings', { 'X-OpenTV-Token': previous || mcpToken })).status, 401);
    assert.equal((await request('/api/settings', { 'X-OpenTV-Token': apiToken })).status, 200);
    for (const method of ['GET', 'DELETE', 'POST']) {
      assert.equal((await request('/mcp', { Authorization: 'Bearer ' + apiToken }, method)).status, 401);
      assert.equal((await request('/mcp', {}, method)).status, 401);
    }
    const api = { 'X-OpenTV-Token': apiToken };
    const config = await (await request('/api/mcp/config', api)).json();
    for (const client of config.clients) {
      assert.ok(client.httpConfigText.includes(mcpToken), client.id);
      assert.ok(!JSON.stringify(client.httpDeeplinkUrl ?? '').includes(mcpToken));
    }
    const installed = JSON.parse(await readFile(configFile, 'utf8')).mcpServers.opentv;
    assert.equal(installed.url, url + '/mcp');
    assert.ok(installed.headers.Authorization === 'Bearer ' + mcpToken);
    if (i === 0) {
      const session = { endpoint: url + '/mcp', token: 'expired' };
      await setupMcpHost({ home: env.OPENTV_HOME, projectsDir: env.OPENTV_PROJECTS_DIR, env,
        host: 'cursor', transport: 'http', configFile, session });
      const status = async () => (await (await request('/api/mcp/config', api)).json()).hostStatuses.cursor.status;
      assert.equal(await status(), 'outdated');
      assert.equal((await request('/api/mcp/sync', { ...api, 'Content-Type': 'application/json' }, 'POST')).status, 200);
      assert.equal(await status(), 'connected');
    }
    const cli = await CliClient.connect({ env });
    assert.equal(cli.mode, 'http');
    assert.equal((await cli.getAccountDetails()).signedIn, false);
    await cli.callTool('opentv_account_status');
    const opened = await openStudioCanvas(cli, { env, projectId: 'test-project', openBrowser: false });
    assert.equal(opened.mode, 'desktop-focus');
    assert.equal(opened.studioUrl, 'opendesign-tv://open?project=test-project');
    const offline = await openStudioCanvas({ mode: 'local' } as CliClient, { env, launch: false, projectId: 'test-project' });
    assert.equal(offline.studioUrl, opened.studioUrl);
    const { studioPreview } = await import('../server/mcp/preview.ts');
    const target = { projectId: 'test-project' };
    const explicit = { OPENTV_HOME: env.OPENTV_HOME, OPENTV_SERVER_URL: url + '/' };
    assert.equal(await studioPreview(explicit, target), opened.studioUrl);
    explicit.OPENTV_SERVER_URL = 'http://127.0.0.1:1';
    assert.equal(await studioPreview(explicit, target), explicit.OPENTV_SERVER_URL + '/projects/test-project/canvas');
    const noTarget = await openStudioCanvas({ mode: 'local' } as CliClient, { env, launch: false });
    assert.equal(noTarget.studioUrl, undefined);
    assert.match(noTarget.hint ?? '', /desktop/i);
    const preview = await cli.callTool('opentv_open_preview', { projectId: 'test-project', openBrowser: false });
    assert.equal(preview.studioUrl, opened.studioUrl);
    const specific = { projectId: 'test-project', canvasId: 'another', openBrowser: false };
    const exact = await cli.callTool('opentv_open_preview', specific);
    assert.equal(exact.canvasId, specific.canvasId);
    assert.equal(exact.studioUrl, undefined);
    assert.equal((await openStudioCanvas(cli, { ...specific, env })).studioUrl, undefined);
    assert.equal((await cli.callTool('opentv_open_preview', { openBrowser: false })).studioUrl, undefined);
    if (!i) {
      const mock = t.mock.method(childProcess, 'spawn', () => ({ on() {}, unref() {} }));
      syncBuiltinESMExports();
      try {
        const launched = await openStudioCanvas({ mode: 'local' } as CliClient, {
          env: { ...env, OPENTV_DESKTOP_APP_PATH: process.execPath }, projectId: 'test-project',
        });
        assert.equal(launched.mode, 'desktop-launch');
        assert.equal(launched.studioUrl, opened.studioUrl);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }
    await cli.close();
    if (!i) await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import { CliClient } from './cli/client.ts';
      import { checkHttpMcpEndpoint } from './server/mcp/doctor.ts';
      import { runtimeSession } from './server/mcp/session.ts';
      const client = await CliClient.connect();
      if (client.mode !== 'http') throw new Error('CLI discovery used the proxy');
      await client.getAccountDetails();
      await client.callTool('opentv_account_status');
      const session = runtimeSession(client.runtime);
      if (!(await checkHttpMcpEndpoint(session.endpoint, { session })).ok) throw new Error('MCP probe used the proxy');
      await client.close();
    `], { env: { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' }, timeout: 15000 });
    previous = apiToken;
    child.send('close');
    await once(child, 'exit');
  }
});

test('an embedded Studio child announces the actual ephemeral port to its host', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'studio dsh '));
  const child = fork(new URL('../server/index.ts', import.meta.url), [], { timeout: 15000, env: {
    HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROJECTS_DIR: path.join(dir, 'projects'),
    OPENTV_CONFIG_PATH: path.join(dir, 'config.json'), OPENTV_PORT: '0', OPENTV_HOST: 'dsh',
    OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
  } });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'exit');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const origin = await embeddedOrigin(child, 12000);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  const response = await fetch(origin + '/api/health?media=0');
  assert.equal(response.headers.get('X-OpenTV-Auth'), null);
  assert.equal(response.ok, true);
});

test('DSH stdio preview and panel use the embedded process alongside an authenticated desktop', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'studio shared '));
  const env = {
    HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROJECTS_DIR: path.join(dir, 'projects'),
    OPENTV_CONFIG_PATH: path.join(dir, 'config.json'), OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off',
    OPENTV_AUTO_CONNECT_MCP: '0', OPENTV_PORT: '0',
  };
  const launch = (entry: string, flags: Record<string, string>) => {
    const child = fork(new URL(entry, import.meta.url), [], { env: { ...env, ...flags }, timeout: 30000 });
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill();
        await once(child, 'exit');
      }
    });
    return child;
  };
  const desktop = launch('./fixtures/desktop-sidecar.ts', { OPENTV_DESKTOP_APP: '1', OPENTV_SAFE_STORAGE: '1' });
  const [{ url }] = await once(desktop, 'message');
  const embedded = launch('../server/index.ts', { OPENTV_HOST: 'dsh' });
  const origin = await embeddedOrigin(embedded, 12000);
  assert.notEqual(origin, url);
  const client = new Client({ name: 'dsh-embedded', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--experimental-strip-types', 'mcp/index.ts'],
    env: { ...env, OPENTV_HOST: 'dsh', OPENTV_SERVER_URL: origin },
  }));
  t.after(() => client.close());
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = await fetch(origin + '/api/events', { signal: AbortSignal.timeout(5000) });
  const stream = events.body!.getReader();
  await stream.read();
  const preview = await client.callTool({ name: 'opentv_open_preview', arguments: { openBrowser: false } });
  const result = preview.structuredContent;
  assert.ok(result && typeof result === 'object' && 'studioUrl' in result && 'mode' in result && 'hint' in result);
  assert.equal(result.studioUrl, origin + '/');
  assert.equal(result.mode, 'in-place-sse');
  assert.match(new TextDecoder().decode((await stream.read()).value), /event: studio:open/);
  await stream.cancel();
  assert.match(String(result.hint), /opentv_dsh_open_panel/);
});

test('DSH uses panel previews when reusing a standalone Studio listener', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'studio reuse '));
  const env = {
    HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROJECTS_DIR: path.join(dir, 'projects'),
    OPENTV_CONFIG_PATH: path.join(dir, 'config.json'), OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off',
    OPENTV_AUTO_CONNECT_MCP: '0', CI: '1',
  };
  const studio = fork(new URL('./fixtures/desktop-sidecar.ts', import.meta.url), [], { env, timeout: 30000 });
  const client = new Client({ name: 'dsh-reuse', version: '1' });
  const direct = new Client({ name: 'web-reuse', version: '1' });
  t.after(async () => {
    await direct.close();
    await client.close();
    if (studio.exitCode === null && !studio.signalCode) {
      studio.send('close');
      await once(studio, 'exit');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const [{ url }] = await once(studio, 'message');
  const file = path.join(env.OPENTV_HOME, 'runtime.json');
  const unrelated = { origin: 'http://127.0.0.1:1', mcpUrl: 'http://127.0.0.1:1/mcp', port: 1, apiToken: 'fixture' };
  await writeFile(file, JSON.stringify(unrelated));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--experimental-strip-types', 'mcp/index.ts'],
    env: { ...env, OPENTV_HOST: 'dsh', OPENTV_SERVER_URL: url },
  }));
  const { structuredContent } = await client.callTool({ name: 'opentv_open_preview', arguments: {} });
  assert.ok(structuredContent && typeof structuredContent === 'object' && 'hint' in structuredContent);
  assert.match(String(structuredContent.hint), /opentv_dsh_open_panel/);
  assert.ok('mode' in structuredContent && structuredContent.mode === 'url-only');
  assert.ok('studioUrl' in structuredContent && structuredContent.studioUrl === url + '/');
  const doctor = await client.callTool({ name: 'opentv_doctor', arguments: {} });
  const info = doctor.structuredContent;
  assert.ok(info && typeof info === 'object' && 'runtime' in info);
  assert.ok(info.runtime && typeof info.runtime === 'object' && 'origin' in info.runtime);
  assert.equal(info.runtime.origin, url);
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  await direct.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp')));
  const diagnostics = (await direct.callTool({ name: 'opentv_doctor', arguments: {} })).structuredContent;
  assert.ok(diagnostics && typeof diagnostics === 'object' && 'runtime' in diagnostics);
  assert.ok(diagnostics.runtime && typeof diagnostics.runtime === 'object' && 'origin' in diagnostics.runtime);
  assert.equal(diagnostics.runtime.origin, url);
  const web = await direct.callTool({ name: 'opentv_open_preview', arguments: { openBrowser: false } });
  const data = web.structuredContent;
  assert.ok(data && typeof data === 'object' && 'studioUrl' in data && data.studioUrl === url + '/');
  assert.ok(!('hint' in data));
});

test('does not invent a desktop URL when runtime publication is late', async t => {
  const mock = t.mock.method(childProcess, 'spawn', () => ({ on() {}, unref() {} }));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = await openStudioCanvas({ mode: 'local' } as CliClient, {
    waitMs: 0, env: { OPENTV_DESKTOP_APP_PATH: process.execPath },
  });
  assert.equal(result.mode, 'desktop-launch');
  assert.equal(result.studioUrl, undefined);
  assert.match(result.hint ?? '', /not yet available/i);
});

test('CLI checks the published instance at discovery and before sending credentials', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-cli-'));
  const env = { OPENTV_HOME: home };
  let instance = 'original';
  const health = { ok: true, pid: process.pid, version: '0.1.13', service: 'image-resizer' as string | undefined };
  const unexpected: string[] = [];
  const server = createServer((request, response) => {
    if (request.headers.authorization || request.headers['x-opentv-token'] || request.url !== '/api/health') {
      unexpected.push(request.url ?? '');
    }
    response.setHeader('X-OpenTV-Instance', instance);
    response.setHeader('X-OpenTV-Auth', 'required');
    response.end(JSON.stringify(health));
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const runtime = {
    origin, port: address.port, pid: process.pid, mcpUrl: origin + '/mcp', host: '127.0.0.1',
    managedBy: 'desktop-sidecar', desktop: { instance, profile: 'profile' }, apiToken: 'rest', mcpToken: 'mcp',
  };
  await writeFile(path.join(home, 'runtime.json'), JSON.stringify(runtime));
  assert.equal(await detectLiveRuntime({ env }), null);
  assert.equal(await detectLiveRuntime({ env, serverUrl: origin }), null);
  health.service = undefined;
  const cli = await CliClient.connect({ env });
  assert.equal(cli.mode, 'http');
  instance = 'replacement';
  assert.equal(await detectLiveRuntime({ env }), null);
  assert.equal(await detectLiveRuntime({ env, serverUrl: origin }), null);
  await assert.rejects(cli.getAccountDetails(), /instance/i);
  await assert.rejects(cli.callTool('opentv_account_status'), /instance/i);
  assert.deepEqual(unexpected, []);
});

test('a web listener respects the configured preview URL while DSH stays on the serving origin', async () => {
  const { studioPreview } = await import('../server/mcp/preview.ts');
  const env = { OPENTV_SERVER_URL: 'https://studio.example.test/team/' };
  const local = 'http://127.0.0.1:45876';
  assert.equal(await studioPreview(env, {}, local), env.OPENTV_SERVER_URL);
  assert.equal(await studioPreview(env, {}, local, true), local + '/');
});

test('HTTP MCP diagnostics use a bracketed IPv6 listener even without runtime publication', async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'studio ipv6 '));
  const studio = fork(new URL('./fixtures/desktop-sidecar.ts', import.meta.url), ['--ipv6'], {
    env: { HOME: dir, USERPROFILE: dir, OPENTV_HOME: dir, OPENTV_PROJECTS_DIR: path.join(dir, 'projects'),
      OPENTV_CONFIG_PATH: path.join(dir, 'config.json'), OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', CI: '1' },
    timeout: 30000,
  });
  const client = new Client({ name: 'ipv6', version: '1' });
  t.after(async () => {
    await client.close();
    if (studio.connected) {
      studio.send('close');
      await once(studio, 'exit');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const [{ port, url }] = await once(studio, 'message');
  const origin = 'http://[::1]:' + port;
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  const info = (await client.callTool({ name: 'opentv_doctor', arguments: {} })).structuredContent;
  assert.ok(info && typeof info === 'object' && 'runtime' in info);
  assert.ok(info.runtime && typeof info.runtime === 'object' && 'origin' in info.runtime);
  assert.equal(info.runtime.origin, origin);
  assert.equal(url, origin);
});

test('CLI web fallback bypasses proxies and declines protected desktop health responses', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-web-'));
  let protectedApi = true;
  const server = createServer((_request, response) => {
    if (protectedApi) response.setHeader('X-OpenTV-Auth', 'required');
    response.end(JSON.stringify({ ok: true, version: '0.1.13', projectsDir: home, ffmpegAvailable: false, ffprobeAvailable: false }));
  });
  const mock = t.mock.method(childProcess, 'spawn', () => ({ on() {}, unref() {} }));
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = { OPENTV_HOME: home, OPENTV_PORT: String(address.port) };
  const open = () => openStudioCanvas({ mode: 'local' } as CliClient, { web: true, openBrowser: false, waitMs: 300, env });
  await assert.rejects(open(), /did not become healthy/);
  const proxy = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected global fetch'); });
  protectedApi = false;
  assert.equal((await open()).mode, 'local-web');
  assert.equal(proxy.mock.callCount(), 0);
});
