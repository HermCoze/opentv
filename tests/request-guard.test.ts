import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import { startTestViteProxy } from './helpers/vite-loader.ts';

async function fixture(t: TestContext, hosted = false, trustedOrigins?: readonly string[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-guard-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false,
    trustedOrigins, canAccessProject: hosted ? () => false : undefined,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await server.listen(0);
  return server;
}

const json = { 'content-type': 'application/json; charset=utf-8' };
const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
const foreign = 'https://other.example';

test('both API prefixes and separately mounted routes reject foreign writes before dispatch', async t => {
  const { url } = await fixture(t);
  for (const [method, route] of [
    ['POST', '/api/agents/custom'], ['POST', '/api/projects'], ['PUT', '/api/opentv/projects/p'],
    ['PATCH', '/api/settings'], ['DELETE', '/api/projects/p'],
    ['POST', '/api/billing/recharge'], ['POST', '/api/remake/adapt/analyze'],
    ['POST', '/api/skills/import'], ['POST', '/api/agent-models/restore'],
    ['POST', '/api/projects/import'], ['PUT', '/api/projects/p/assets/recovery'],
    ['POST', '/api/opentv/skills/sync'], ['POST', '/api/projects/p/assets'],
  ]) {
    const response = await fetch(url + route, { method, headers: { ...json, origin: foreign }, body: '{}' });
    assert.equal(response.status, 403, route);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
});

test('standalone checks the socket, Host and exact application origin', async t => {
  const { app, url } = await fixture(t);
  const route = url + '/api/projects';
  for (const headers of [
    { 'sec-fetch-site': 'same-site' }, { origin: url.replace('http:', 'https:') },
    { origin: 'null' }, { origin: url + '/' }, { origin: 'http://localhost:1' },
    { 'sec-fetch-site': 'cross-site' }, { origin: foreign, 'x-forwarded-host': 'other.example', 'x-forwarded-proto': 'https' },
  ] as Record<string, string>[]) {
    const result = await fetch(route, { method: 'POST', headers: { ...json, ...headers }, body: '{}' });
    assert.equal(result.status, 403);
  }
  for (const host of ['', 'other.example', 'localhost:1', new URL(url).host]) {
    const req = new Request(route, { method: 'POST', headers: { ...json, host }, body: '{}' });
    const socket = { remoteAddress: host === new URL(url).host ? '192.0.2.1' : '127.0.0.1', localPort: Number(new URL(url).port) };
    assert.equal((await app.fetch(req, { incoming: { socket } })).status, 403);
  }
  for (const origin of [undefined, url, url.replace('127.0.0.1', 'localhost')]) {
    const response = await fetch(route, { method: 'POST', headers: origin ? { ...json, origin } : json, body: '{}' });
    assert.equal(response.status, 201);
  }
});

test('writes check media type before parsing JSON or reading an upload', async t => {
  const { url } = await fixture(t);
  for (const route of ['/api/agents/custom', '/api/projects', '/api/projects/import', '/api/projects/p/assets', '/api/skills/sync', '/mcp']) {
    for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'text/plain; note=application/json', 'application/jsonp']) {
      const response = await fetch(url + route, { method: 'POST', headers: { 'content-type': type }, body: ping });
      assert.equal(response.status, 415, route);
    }
  }
});

test('voice transcription accepts same-origin audio and multipart without widening other routes', async t => {
  const { url } = await fixture(t);
  const endpoint = url + '/api/voice-companion/transcribe';
  // Short samples hit the real handler's empty result without contacting an ASR service.
  const sample = new Uint8Array(44);
  const send = (type: string, origin = url, route = endpoint) => fetch(route, {
    method: 'POST', headers: { origin, 'content-type': type }, body: sample,
  });
  for (const type of ['audio/wav', 'audio/x-wav; rate=16000']) {
    const response = await send(type);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: '', ms: 0 });
  }
  const form = new FormData();
  form.set('file', new Blob([sample], { type: 'audio/wav' }), 'sample.wav');
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { origin: url }, body: form })).status, 200);
  assert.equal((await send('audio/wav', foreign)).status, 403);
  assert.equal((await send('audio/wav', url, url + '/api/voice-companion/turn')).status, 415);
  for (const type of ['text/plain', 'application/octet-stream', 'audio/', 'audio/wav/extra']) {
    assert.equal((await send(type)).status, 415, type);
  }
});

test('MCP only shares sessions and CORS with the application origin', async t => {
  const { url } = await fixture(t);
  for (const method of ['OPTIONS', 'POST', 'DELETE']) {
    const response = await fetch(url + '/mcp', { method, headers: { ...json, origin: 'http://127.0.0.1:1' } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  const crossSite = await fetch(url + '/mcp', {
    method: 'POST', headers: { ...json, 'sec-fetch-site': 'cross-site' }, body: ping,
  });
  assert.equal(crossSite.status, 403);
  const local = await fetch(url + '/mcp', { method: 'POST', headers: json, body: ping });
  assert.equal(local.status, 200);
});

test('hosted writes use the gateway origin and retain project and skills restrictions', async t => {
  const { url } = await fixture(t, true);
  const post = (route: string, origin: string, type = 'application/json') => fetch(url + '/api/opentv' + route, {
    method: 'POST', body: '{}', headers: {
      origin, 'content-type': type, 'x-forwarded-host': 'studio.example', 'x-forwarded-proto': 'https',
    },
  });
  const self = 'https://studio.example';
  assert.equal((await post('/projects', foreign)).status, 403);
  assert.equal((await post('/projects', 'null')).status, 403);
  assert.equal((await post('/projects', self, 'text/plain')).status, 415);
  assert.equal((await post('/projects', self)).status, 201);
  assert.equal((await post('/projects/private/export', self)).status, 404);
  assert.equal((await post('/skills/sync', self)).status, 403);
});

test('uploads and empty actions have narrow media type exceptions', async t => {
  const { url } = await fixture(t);
  const response = await fetch(url + '/api/projects', { method: 'POST', headers: json, body: '{}' });
  const { project } = await response.json() as { project: { id: string } };
  for (const prefix of ['/api', '/api/opentv']) {
    const base = url + prefix + '/projects/' + project.id;
    const form = new FormData();
    form.set('file', new Blob(['fixture']), 'file.bin');
    const upload = (origin: string) => fetch(base + '/assets?wait=1', {
      method: 'POST', headers: { origin }, body: form,
    });
    assert.equal((await upload(foreign)).status, 403);
    assert.equal((await upload(url)).status, 201);
    assert.equal((await fetch(base + '/assets/copy', { method: 'POST', body: form })).status, 415);
    assert.equal((await fetch(base + '/assets/recovery', { method: 'PUT', body: '{}' })).status, 415);
    const missing = await fetch(url + prefix + '/projects', { method: 'POST', body: new Uint8Array([123, 125]) });
    assert.equal(missing.status, 415);
    assert.equal((await fetch(base + '/export?wait=1', { method: 'POST' })).status, 200);
  }
});

test('the Vite proxy translates only its own origin, including a dynamically selected port', async t => {
  const { port } = await fixture(t);
  const previous = process.env.OPENTV_PORT;
  process.env.OPENTV_PORT = String(port);
  t.after(() => {
    if (previous === undefined) delete process.env.OPENTV_PORT;
    else process.env.OPENTV_PORT = previous;
  });
  const vite = await startTestViteProxy(t);
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  assert.equal((await fetch(url + '/api/settings')).status, 200);
  assert.equal((await fetch(url + '/api/projects', {
    method: 'POST', headers: { ...json, referer: url + '/studio' }, body: '{}',
  })).status, 201);
  for (const route of ['/api/projects', '/api/opentv/projects', '/api/agent-models/restore', '/mcp']) {
    const send = (origin: string) => fetch(url + route, {
      method: 'POST', headers: { ...json, origin }, body: route === '/mcp' ? ping : '{}',
    });
    assert.equal((await send(foreign)).status, 403, route);
    const status = route === '/mcp' ? 200 : route.endsWith('/restore') ? 400 : 201;
    assert.equal((await send(url)).status, status, route);
  }
});

test('standalone reads and writes require a loopback peer and the listening authority', async t => {
  const { app, url, port } = await fixture(t);
  for (const [host, remoteAddress, allowed] of [
    ['[::1]', '::1', true], ['LOCALHOST', '::ffff:127.0.0.1', true], ['127.0.0.1', '127.0.0.1', true],
    ['127.0.0.2', '127.0.0.1', false], ['sub.localhost', '127.0.0.1', false],
    ['localhost.', '127.0.0.1', false], ['other.example', '127.0.0.1', false], ['localhost', '192.0.2.1', false],
  ] as const) {
    const authority = host + ':' + port;
    const env = { incoming: { socket: { localPort: port, remoteAddress } } };
    for (const method of ['GET', 'HEAD', 'POST']) {
      const write = method === 'POST';
      const response = await app.request(url + (write ? '/api/projects' : '/api/opentv/settings'), {
        method, headers: write ? { ...json, host: authority, origin: 'http://' + authority.toLowerCase() } : { host: authority },
        body: write ? '{}' : undefined,
      }, env);
      assert.equal(response.status, allowed ? (write ? 201 : 200) : 403, method + ' ' + host);
    }
  }
  assert.equal((await fetch(url + '/api/settings')).status, 200);
  assert.equal((await fetch(url + '/api/providers', { method: 'HEAD' })).status, 200);
  assert.equal((await app.request('/api/settings', { headers: { host: 'localhost:1' } },
    { incoming: { socket: { localPort: port, remoteAddress: '127.0.0.1' } } })).status, 403);
});

test('Referer supplies the origin only when Origin is absent', async t => {
  for (const hosted of [false, true]) {
    const { url } = await fixture(t, hosted);
    for (const [referer, allowed] of [[url + '/studio?x=1', true], [foreign, false], ['malformed', false]] as const) {
      const post = (route: string) => fetch(url + route, { method: 'POST', headers: { ...json, referer },
        body: route === '/mcp' ? ping : '{}' });
      assert.equal((await post('/api/projects')).status, allowed ? 201 : 403);
      assert.equal((await post('/mcp')).status, allowed ? 200 : 403);
    }
    const explicit = await fetch(url + '/api/projects', {
      method: 'POST', headers: { ...json, origin: foreign, referer: url }, body: '{}',
    });
    assert.equal(explicit.status, 403);
  }
});

test('hosted origins normalize gateway authorities and a configured list overrides forwarded headers', async t => {
  const self = 'https://studio.example';
  const { app } = await fixture(t, true);
  for (const [proto, forwarded, origin, status] of [
    ['https', undefined, self, 201], ['HTTPS', 'Studio.EXAMPLE:443', self, 201],
    ['http', 'studio.example:80', 'http://studio.example', 201],
    ...['user@studio.example', 'studio.example/path', 'studio.example?x', 'studio.example#x',
      'studio.example, other.example'].map(host => ['https', host, self, 403] as const),
  ] as const) {
    const response = await app.request('/api/opentv/projects', {
      method: 'POST', body: '{}', headers: { ...json, host: 'studio.example', origin, 'x-forwarded-proto': proto,
        ...(forwarded && { 'x-forwarded-host': forwarded }) },
    });
    assert.equal(response.status, status, forwarded);
  }
  const { url } = await fixture(t, true, [self]);
  for (const [origin, status] of [[self, 201], [foreign, 403]] as const) {
    const response = await fetch(url + '/api/projects', {
      method: 'POST', body: '{}', headers: { ...json, origin, 'x-forwarded-host': 'other.example', 'x-forwarded-proto': 'https' },
    });
    assert.equal(response.status, status);
  }
});

test('untyped DELETE bodies fail before dispatch for both fixed and chunked framing', async t => {
  const { app, url, port } = await fixture(t);
  for (const [name, value] of [['content-length', '2'], ['transfer-encoding', 'chunked']]) {
    const response = await app.request(url + '/api/projects/missing', {
      method: 'DELETE', headers: { host: new URL(url).host, [name]: value }, body: new Uint8Array([123, 125]),
    }, { incoming: { socket: { localPort: port, remoteAddress: '127.0.0.1' } } });
    assert.equal(response.status, 415);
  }
});

test('media health and provider probes accept empty POSTs while sync routes still require JSON', async t => {
  const { store, providers, url } = await fixture(t);
  const { project, canvas } = await store.createProject({ name: 'Empty requests' });
  const probe = t.mock.method(providers, 'testProvider', async () => ({ ok: true, message: 'OK' }));
  for (const prefix of ['/api', '/api/opentv']) {
    const post = (route: string, init: RequestInit = {}) => fetch(url + prefix + route, { method: 'POST', ...init });
    for (const route of ['/providers/test-provider/test', `/projects/${project.id}/canvases/${canvas.id}/media-health`]) {
      assert.equal((await post(route)).status, 200, route);
      assert.equal((await post(route, { body: '{}' })).status, 415, route);
      assert.equal((await post(route, { headers: { origin: foreign } })).status, 403, route);
    }
    for (const route of ['/skills/sync', '/mcp/sync']) assert.equal((await post(route)).status, 415, route);
  }
  assert.equal(probe.mock.callCount(), 2);
  for (const call of probe.mock.calls) {
    assert.equal(call.arguments.length, 3);
    assert.deepEqual(call.arguments.slice(0, 2), ['test-provider', {}]);
    assert.ok(call.arguments[2] instanceof AbortSignal);
  }
});

test('cancelling an in-flight provider probe returns no content', async t => {
  const { app, providers, url, port } = await fixture(t);
  const controller = new AbortController();
  t.mock.method(providers, 'testProvider', async (_id: string, _body: unknown, signal: AbortSignal) => {
    controller.abort();
    signal.throwIfAborted();
  });
  const response = await app.request(url + '/api/providers/test-provider/test', {
    method: 'POST', headers: { host: new URL(url).host }, signal: controller.signal,
  }, { incoming: { socket: { localPort: port, remoteAddress: '127.0.0.1' } } });
  assert.equal(response.status, 204);
});

test('local H3 stop accepts an empty POST while retaining origin and body restrictions', async t => {
  const { url } = await fixture(t);
  const stop = (init: RequestInit = {}) => fetch(url + '/api/local-h3/stop', { method: 'POST', ...init });
  const response = await stop();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { stopped: false });
  assert.equal((await stop({ headers: json })).status, 200);
  assert.equal((await stop({ headers: { origin: foreign } })).status, 403);
  assert.equal((await stop({ body: new Uint8Array([1]) })).status, 415);
});

test('billing routes return billing-specific 403/415 codes with Cache-Control: no-store through full server guard', async t => {
  const { url } = await fixture(t);

  // Cross-origin and cross-site writes on /api/billing/recharge return cross_origin_forbidden + no-store
  for (const extra of [{ origin: foreign }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
    const res = await fetch(url + '/api/billing/recharge', {
      method: 'POST',
      headers: { ...json, ...extra },
      body: JSON.stringify({ workspaceId: 'A', amountUsd: 20 }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { error: 'cross_origin_forbidden' });
  }

  // Non-JSON Content-Type on /api/billing/recharge returns unsupported_media_type + no-store
  const badType = await fetch(url + '/api/billing/recharge', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ workspaceId: 'A', amountUsd: 20 }),
  });
  assert.equal(badType.status, 415);
  assert.equal(badType.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await badType.json(), { error: 'unsupported_media_type' });

  // Non-billing routes keep original guard error messages unchanged
  const nonBilling403 = await fetch(url + '/api/projects', {
    method: 'POST',
    headers: { ...json, origin: foreign },
    body: '{}',
  });
  assert.equal(nonBilling403.status, 403);
  assert.deepEqual(await nonBilling403.json(), { error: 'Forbidden request source' });
  const nonBilling415 = await fetch(url + '/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(nonBilling415.status, 415);
  assert.deepEqual(await nonBilling415.json(), { error: 'Unsupported Content-Type' });
});
