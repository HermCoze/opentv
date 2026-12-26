import { turnLanguage } from '../server/agents/turn-language.ts';
import { creationCases, mockSystemLanguage } from './helpers/creation-locales.ts';
import { answerAppConfirmation } from './helpers/app-confirmation.ts';
import { launchBrowser } from './helpers/browser.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildLocalCliInvocation, SessionProviderMismatchError } from '../server/agents/runtime.ts';
import { createOpenTvAgentTools } from '../server/agents/pi-tools.ts';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../server/projects/templates.ts';
import { TurnGuard } from '../server/agents/turn-guard.ts';
import { workflowPreflight } from '../server/agents/turn-policy.ts';
import { createServer } from './fixtures/server.ts';
import { eventBus } from '../server/events.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { ApiError, pollJob } from '../web/src/api/job-poll.ts';
import { loadLocalEnvOnce, type TextGenerationRequest } from '../server/providers/store.ts';
import type { AgentExecutionMode, AgentExplicitSettings, AgentMessage } from '../shared/types.ts';

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-guard-'));
  loadLocalEnvOnce(home);
  const env = process.env;
  process.env = { HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0', OPENTV_PI_AGENT: '0', PATH: home };
  const server = await createServer({
    projectsDir: home, configPath: path.join(home, 'config.json'), enableWatcher: false, writeRuntimeState: false,
    templatesPath: path.join(home, 'templates.json'),
  });
  t.after(async () => {
    await server.close();
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  const { store, app, agentRuntime, providers, executor, templateStore } = server;
  const { project } = await store.createProject({ name: 'Rain' });
  const projectId = project.id, canvasId = project.activeCanvasId;
  for (const id of ['one', 'two']) await store.addNode(projectId, canvasId, { id, type: 'text', data: { prompt: id } });
  const canvas = await store.getCanvas(projectId, canvasId);
  const session = await agentRuntime.createSession(projectId, { agentId: 'opentv-native', modelId: 'test' });
  const url = '/api/projects/' + projectId;
  const post = (route: string, body: object) => app.request(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const send = (body: object, sessionId = session.id) => post('/agent/sessions/' + sessionId + '/messages?wait=1', {
    content: '改这个镜头', canvasId, selectedNodeIds: ['two'], ...body,
  });
  const bind = (mode: AgentExecutionMode, executionScope?: AgentExplicitSettings['executionScope']) =>
    new TurnGuard({
      projectId, canvasId, revision: canvas.revision!, mode, executionScope,
      selectedNodeIds: ['two'], initialNodeIds: ['one', 'two'], requiredProviderIds: { video: 'atlascloud' },
    }, '<user_query>改这个镜头</user_query>');
  const mcp = async (turn: TurnGuard | undefined, name: string, args: object) =>
    callOpenTvMcpTool('opentv_' + name, { projectId, ...args }, { projectStore: store, providers, executor, templateStore, turn });
  t.mock.method(providers, 'listModels', async () => []);
  return { server, store, providers, projectId, session, canvasId, canvas, post, send, bind, mcp };
}

async function templateFixture(t: TestContext) {
  const context = await fixture(t);
  t.mock.method(context.server.templateStore, 'getTemplate', async (id: string) =>
    BUILTIN_WORKFLOW_TEMPLATES.find(template => template.id === id));
  return context;
}

test('OPEND-7254: signed-out native sessions and legacy drafts stay local across sign-in', async t => {
  const { server, providers, projectId, canvasId, session, send } = await fixture(t);
  const runtime = server.agentRuntime;
  assert.equal(await providers.getAgentSessionIdentity(), undefined);
  const draft = { content: 'private draft' };
  session.messages.push({ id: 'local', role: 'user', content: 'private message', createdAt: session.createdAt });
  await runtime.saveSession(session);
  await runtime.updateSession(projectId, session.id, { localDraft: draft });
  // An older installation wrote native conversations without an owner.
  const legacy = { ...session, id: 'legacy', accountOwner: undefined, localDraft: draft };
  await runtime.saveSession(legacy);
  const cli = await runtime.createSession(projectId, { agentId: 'codex', canvasId });
  const amr = path.join(process.env.HOME!, '.amr');
  await mkdir(amr, { recursive: true });
  const profile = { user: { id: 'A' }, controlKey: 'fixture', runtimeKey: 'fixture', apiUrl: 'https://mock.invalid' };
  await writeFile(path.join(amr, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  let unavailable = true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }, { status: unavailable ? 503 : 200 }));
  assert.equal(await runtime.getSession(projectId, session.id), null);
  unavailable = false;
  assert.ok(await providers.getAgentSessionIdentity());
  assert.deepEqual((await runtime.listSessions(projectId, { canvasId })).map(s => s.id), [cli.id]);
  for (const { id } of [session, legacy]) {
    assert.equal(await runtime.getSession(projectId, id), null);
    assert.equal((await server.app.request('/api/projects/' + projectId + '/agent/sessions/' + id)).status, 404);
    assert.equal(await runtime.updateSession(projectId, id, { localDraft: null }), null);
    assert.ok(!(await send({ content: 'private' }, id)).ok);
    assert.equal(await runtime.deleteSession(projectId, id), false);
    await assert.rejects(runtime.createSession(projectId, { id, canvasId }), SessionProviderMismatchError);
  }
  const signedIn = await runtime.createSession(projectId, { canvasId });
  await rm(path.join(amr, 'config.json'));
  assert.equal(await runtime.getSession(projectId, signedIn.id), null);
  assert.ok(session.accountOwner);
  for (const { id } of [session, legacy]) {
    const local = await runtime.getSession(projectId, id);
    assert.equal(local?.accountOwner, session.accountOwner);
    assert.deepEqual(local?.localDraft, draft);
    assert.deepEqual(local?.messages, session.messages);
    assert.ok((await runtime.listSessions(projectId)).some(s => s.id === id));
  }
});

test('OPEND-7254: signing out revokes a running turn and old cards stay with their original workspace', async t => {
  const { server, providers, projectId, canvasId, send } = await fixture(t);
  const runtime = server.agentRuntime;
  let identity: { owner: string; login: string } | undefined = { owner: 'A/one', login: 'initial' };
  t.mock.method(providers, 'getAgentSessionIdentity', async () => identity);
  t.mock.method(providers, 'logoutAccount', async () => {
    identity = undefined;
    return { signedIn: false, mode: 'byok' };
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let count = 0;
  let signal: AbortSignal | undefined;
  t.mock.method(providers, 'generateText', async (req: TextGenerationRequest) => {
    await req.beforeDispatch?.();
    count++;
    if (count === 2) {
      signal = req.signal;
      started.resolve();
      await release.promise;
      return { content: 'late private result', modelId: 'test' };
    }
    return { content: 'accepted', modelId: 'test' };
  });
  const old = await runtime.createSession(projectId, { canvasId, modelId: 'test' });
  const turn = () => runtime.sendMessage(projectId, old.id, { content: 'manual', canvasId });
  assert.equal((await turn()).messages.at(-1)?.content, 'accepted');
  const inFlight = turn();
  await started.promise;
  const owner = identity;
  identity = { owner: 'B/one', login: 'other' };
  assert.equal(await runtime.stopSession(projectId, old.id), null);
  assert.equal(signal?.aborted, false, 'another account cannot stop an active turn');
  identity = owner;
  const logout = await server.app.request('/api/account/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(logout.status, 200);
  assert.equal(signal?.aborted, true);
  release.resolve();
  await inFlight.catch(() => undefined);
  for (identity of [undefined, { owner: 'B/one', login: 'other' }, { owner: 'A/two', login: 'workspace' }]) {
    assert.equal(await runtime.getSession(projectId, old.id), null);
    assert.ok(!(await runtime.listSessions(projectId)).some(s => s.id === old.id));
    assert.ok(!(await send({ content: 'old card' }, old.id)).ok);
    assert.equal(count, 2);
  }
  identity = { owner: 'A/one', login: 'reauthorized' };
  const restored = await runtime.getSession(projectId, old.id);
  assert.ok(restored);
  assert.doesNotMatch(JSON.stringify(restored), /late private result/);
  assert.equal(count, 2);
  assert.equal((await turn()).messages.at(-1)?.content, 'accepted');
  assert.equal(count, 3);
});

test('changing workspace after model resolution blocks dispatch without another account request', async t => {
  const { server, providers, projectId, canvasId } = await fixture(t);
  let owner = 'A/one';
  t.mock.method(providers, 'getAgentSessionIdentity', async () => ({ owner, login: 'same-login' }));
  const session = await server.agentRuntime.createSession(projectId, { canvasId, modelId: 'test' });
  let sent = false;
  t.mock.method(providers, 'generateText', async (req: TextGenerationRequest) => {
    owner = 'A/two';
    await req.beforeDispatch?.();
    sent = true;
    return { content: 'must not send', modelId: 'test' };
  });
  await server.agentRuntime.sendMessage(projectId, session.id, { content: 'first' }).catch(() => undefined);
  assert.equal(owner, 'A/two');
  assert.equal(sent, false);
});

test('OPEND-7137 native template edits default to the new canvas without rebinding the conversation', async t => {
  const { server, session, canvasId, store, projectId, canvas } = await templateFixture(t);
  const call = (name: string, args: Record<string, unknown>) =>
    server.agentRuntime.executeNativeTool(session, name, args);
  const created = await call('instantiate_template', { templateId: 'tpl-short-drama-9x16' }) as { canvasId: string };
  assert.notEqual(created.canvasId, canvasId);
  const graph = await call('get_canvas', { canvasId: created.canvasId }) as typeof canvas;
  const [edge] = graph.edges;
  const nodeId = edge.source;
  for (const name of ['update_node', 'update_canvas_node']) {
    const result = await call(name, { nodeId, prompt: name }) as { canvasId: string };
    assert.equal(result.canvasId, created.canvasId);
    const saved = await store.getCanvas(projectId, created.canvasId);
    assert.equal(saved.nodes.find(node => node.id === nodeId)?.data.prompt, name);
  }
  const disconnected = await call('disconnect_nodes', { edgeId: edge.id }) as { canvasId: string };
  assert.equal(disconnected.canvasId, created.canvasId);
  assert.ok(!(await store.getCanvas(projectId, created.canvasId)).edges.some(e => e.id === edge.id));
  const deleted = await call('delete_node', { nodeId }) as { canvasId: string };
  assert.equal(deleted.canvasId, created.canvasId);
  assert.ok(!(await store.getCanvas(projectId, created.canvasId)).nodes.some(n => n.id === nodeId));
  assert.equal(session.canvasId, canvasId);
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
});

test('OPEND-7137 missing nodes and edges fail without committing a canvas write', async t => {
  const { server, session, canvasId, store, projectId, canvas, mcp } = await fixture(t);
  for (const [name, args] of [
    ['delete_node', { nodeId: 'missing' }],
    ['disconnect_nodes', { edgeId: 'missing' }],
    ['disconnect_nodes', { source: 'one', target: 'two' }],
  ] as const) {
    await assert.rejects(server.agentRuntime.executeNativeTool(session, name, args), /not found/i);
    assert.equal((await mcp(undefined, name, { canvasId, ...args })).isError, true);
  }
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
});

test('OPEND-7137 a bound Studio turn explains how to switch and cannot implicitly edit the original canvas', async t => {
  const { server, session, canvasId, store, projectId, canvas, bind, mcp } = await templateFixture(t);
  const guard = bind('auto');
  const created = await mcp(guard, 'instantiate_template', { templateId: 'tpl-short-drama-9x16' });
  assert.equal(created.isError, undefined);
  const project = await store.getProject(projectId);
  assert.equal(project.activeCanvasId, canvasId);
  const target = project.canvases.find(ref => ref.agentSourceCanvasId === canvasId)!.id;
  assert.notEqual(target, canvasId);
  assert.match(String(created.structuredContent?.canvasGuidance), /switch/i);
  assert.ok(String(created.structuredContent?.canvasGuidance).includes(target));
  assert.equal((await mcp(guard, 'delete_node', { nodeId: 'one' })).isError, true);
  const tools = createOpenTvAgentTools({
    projectStore: store, providers: server.providers, executor: server.executor, turn: guard,
  });
  const remove = tools.find(tool => tool.name === 'opentv_delete_node')!;
  const result = await remove.execute({ nodeId: 'one' }, { projectId, canvasId, mode: 'auto', confirm: async () => true });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /switch/i);
  await assert.rejects(server.agentRuntime.executeNativeTool(session, 'update_canvas_node',
    { nodeId: 'one', prompt: 'wrong' }, guard), /switch/i);
  await assert.rejects(server.agentRuntime.executeNativeTool(session, 'get_canvas', { canvasId: target }, guard), /switch/i);
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
});

test('OPEND-7137 creating B freezes every write in A, even an explicit target and full run', async t => {
  const { server, session, canvasId, store, projectId, canvas, bind, mcp } = await fixture(t);
  const turnA = bind('auto', 'all');
  const created = await mcp(turnA, 'create_canvas', { name: 'B', activate: true });
  assert.ok(!created.isError);
  const b = (await store.getProject(projectId)).canvases.find(ref => ref.name === 'B')!;
  assert.equal(b.agentSourceCanvasId, canvasId);
  assert.equal((await store.getProject(projectId)).activeCanvasId, canvasId);
  for (const [tool, args] of [
    ['delete_node', { nodeId: 'one' }], ['run_workflow', { all: true }], ['create_canvas', {}],
    ['add_node', { type: 'text', prompt: 'wrong' }], ['update_node', { nodeId: 'two', prompt: 'wrong' }],
  ] as const) {
    assert.ok((await mcp(turnA, tool, args)).isError);
    assert.ok((await mcp(turnA, tool, { ...args, canvasId })).isError);
  }
  await assert.rejects(server.agentRuntime.executeNativeTool(session, 'create_story_entity', {
    name: 'wrong', kind: 'character', canvasId,
  }, turnA), /switch/i);
  assert.equal(server.executor.listJobs(projectId).length, 0);
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
  assert.equal((await store.getCanvas(projectId, b.id)).nodes.length, 0);
  assert.ok(!(await mcp(bind('canvas-only'), 'update_node', { nodeId: 'one', prompt: 'next turn' })).isError);
});

test('OPEND-7137 creating B closes writes on A even while login verification is pending', async t => {
  const { bind, canvas, canvasId, mcp, projectId, store } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let checks = 0;
  const turn = new TurnGuard(bind('auto').binding, 'create B', async () => {
    if (++checks !== 1) return;
    started.resolve();
    await resume.promise;
  });
  const edit = mcp(turn, 'delete_node', { nodeId: 'one', canvasId });
  await started.promise;
  const created = await mcp(turn, 'create_canvas', { name: 'B' });
  resume.resolve();
  assert.ok(!created.isError);
  assert.equal((await edit).isError, true);
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
});

test('OPEND-7137 standalone stage writes cannot infer a target from the last active canvas', async t => {
  const { server, store, projectId, canvasId } = await fixture(t);
  const state = { currentProjectId: projectId, currentCanvasId: canvasId };
  const stage = (args: object) => callOpenTvMcpTool('opentv_stage_update', args, {
    projectStore: store, providers: server.providers, executor: server.executor, templateStore: server.templateStore, state,
  });
  assert.ok(!(await stage({ label: 'initial' })).isError);
  const first = await store.getCanvas(projectId, canvasId);
  const nodeId = first.nodes.find(n => n.type === 'stage3d')!.id;
  const second = await store.createCanvas(projectId, { name: 'B', nodes: first.nodes });
  for (const id of [first.id, second.id]) {
    state.currentCanvasId = id;
    const refused = await stage({ nodeId, label: 'ambiguous' });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /Specify canvasId/);
  }
  assert.deepEqual(await store.getCanvas(projectId, first.id), first);
  assert.deepEqual(await store.getCanvas(projectId, second.id), second);
  assert.ok(!(await stage({ canvasId: second.id, nodeId, label: 'chosen' })).isError);
  assert.deepEqual(await store.getCanvas(projectId, first.id), first);
  assert.notEqual((await store.getCanvas(projectId, second.id)).revision, second.revision);
});

test('OPEND-7137 on B only the bound revision and matching edge are editable, no runs', async t => {
  const { server, session, canvasId, store, projectId, canvas, bind, mcp, send } = await fixture(t);
  const b = await store.createCanvas(projectId, { name: 'B', agentSource: bind('auto').binding, nodes: canvas.nodes,
    edges: [{ id: 'e1', source: 'one', target: 'two' }, { id: 'e2', source: 'two', target: 'one' }] });
  const fresh = await server.agentRuntime.createSession(projectId, { canvasId: b.id, mode: 'auto' });
  assert.equal(fresh.mode, 'canvas-only');
  assert.equal((await send({ canvasId: b.id, mode: 'auto' }, fresh.id)).status, 409);
  const writes: string[] = [];
  t.after(eventBus.subscribe(event => {
    if (event.projectId === projectId && (event.type === 'canvas:updated' || event.type === 'node:updated')) {
      writes.push(event.canvasId!);
    }
  }));
  assert.ok((await mcp(undefined, 'update_node', { nodeId: 'one', prompt: 'unbound' })).isError);
  const receipts: AgentMessage['canvasReceipt'][] = [];
  const turn = new TurnGuard({ ...bind('canvas-only').binding, canvasId: b.id, revision: b.revision! },
    'edit B', undefined, receipt => receipts.push(receipt));
  const result = await mcp(turn, 'update_node', { nodeId: 'one', prompt: 'B only' });
  assert.ok(!result.isError);
  assert.deepEqual(receipts[0]?.changes?.updated, ['one']);
  assert.equal(receipts[0]?.canvasId, b.id);
  const before = await store.getCanvas(projectId, b.id);
  assert.equal(before.nodes[0].data.prompt, 'B only');
  assert.ok((await mcp(turn, 'update_node', { canvasId, nodeId: 'one', prompt: 'wrong' })).isError);
  assert.ok((await mcp(turn, 'run_node', { nodeId: 'one' })).isError);
  assert.ok((await mcp(turn, 'disconnect_nodes', { edgeId: 'e1', source: 'two', target: 'one' })).isError);
  assert.deepEqual(await store.getCanvas(projectId, b.id), before);
  assert.equal(receipts.length, 1);
  const disconnect = await mcp(turn, 'disconnect_nodes', { edgeId: 'e1', source: 'one', target: 'two' });
  assert.ok(!disconnect.isError);
  assert.deepEqual(receipts.at(-1)?.changes?.disconnected, ['e1']);
  await store.updateNode(projectId, b.id, 'two', { data: { prompt: 'outside' } });
  assert.ok((await mcp(turn, 'delete_node', { nodeId: 'two' })).isError);
  await store.deleteCanvas(projectId, b.id);
  assert.ok((await mcp(turn, 'delete_node', { nodeId: 'one' })).isError);
  await assert.rejects(server.agentRuntime.executeNativeTool({ ...session, canvasId: undefined },
    'update_node', { nodeId: 'one', prompt: 'unbound' }), /choose a canvas/i);
  assert.equal(receipts.length, 2);
  assert.deepEqual(writes, [b.id, b.id, b.id]);
  assert.equal(server.executor.listJobs(projectId).length, 0);
  assert.deepEqual(await store.getCanvas(projectId, canvasId), canvas);
});

test('OPEND-7137 Studio shows a creation receipt and previews only text, preserving A and B drafts', async t => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  // The isolated agent fixture hides all host commands. Linux Chrome's launcher needs coreutils.
  const browserPath = process.env.PATH;
  const { server, providers, send, projectId, canvasId, store } = await templateFixture(t);
  // Bind the original conversation to a configured local recipient, not a legacy unbound session.
  const modelId = 'byok:mock:test';
  await providers.upsertProvider({
    id: 'mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'mock', defaultTextModel: 'test',
  });
  t.mock.method(providers, 'listModelsWithWarnings', async () => ({
    models: [{ id: modelId, name: 'Test', modality: 'text', providerId: 'mock', providerKind: 'openai-compatible' }],
    warnings: [],
  }));
  const session = await server.agentRuntime.createSession(projectId, { agentId: 'opentv-native', modelId });
  let requests = 0;
  t.mock.method(providers, 'generateText', async () => ({
    modelId, content: requests ? 'ok' : '',
    toolCalls: requests++ ? [] : [{ id: 'create', type: 'function', function: {
      name: 'instantiate_template', arguments: JSON.stringify({ templateId: 'tpl-short-drama-9x16', name: 'B' }),
    } }],
  }));
  const response = await send({ content: '调整镜头 @node:one', selectedNodeIds: [],
    explicitSettings: { executionScope: 'all' } }, session.id);
  assert.equal(response.status, 200);
  const saved = await server.agentRuntime.getSession(projectId, session.id);
  const receipt = saved?.messages[0].canvasReceipt;
  assert.equal(receipt?.kind, 'created');
  assert.equal(receipt.name, 'B');
  assert.equal((await store.getProject(projectId)).activeCanvasId, canvasId);
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires build and local Chrome');
  const browser = await launchBrowser(t, {
    executablePath, args: ['--no-sandbox', '--disable-gpu'], env: { ...process.env, PATH: browserPath },
  });
  {
    const { url } = await server.listen(0, '127.0.0.1');
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(10000);
    await page.setRequestInterception(true);
    const sent: string[] = [];
    page.on('request', request => {
      const target = new URL(request.url());
      if (target.origin !== url) return request.abort();
      if (request.method() === 'POST' && /\/(turn|messages|run)$/.test(target.pathname)) sent.push(target.pathname);
      if (target.pathname === '/api/agents') return request.respond({ contentType: 'application/json', body: '{"agents":[]}' });
      return request.continue();
    });
    await page.goto(url + '/projects/' + projectId + '/canvas/' + canvasId + '?lang=zh-CN', { waitUntil: 'networkidle2' });
    const input = '.otv-agent-composer textarea';
    const draft = () => page.$eval(input, item => (item as HTMLTextAreaElement).value);
    await page.waitForSelector('[data-testid="enter-created-canvas"]');
    await page.type(input, 'draft A');
    await store.addNode(projectId, receipt.canvasId, { type: 'text', data: { prompt: 'new' } });
    await page.click('[data-testid="enter-created-canvas"]');
    await page.waitForSelector('[data-testid="canvas-continuation"] [role="status"]');
    assert.equal(await draft(), 'draft A');
    await page.click('[data-testid="canvas-continuation"] button:last-child');
    await page.waitForSelector('[data-testid="enter-created-canvas"]');
    await page.click('[data-testid="enter-created-canvas"]');
    await page.waitForSelector('[data-testid="preview-task"]');
    assert.equal(await draft(), '');
    await page.click('.otv-composer-settings-btn');
    await page.waitForSelector('[data-testid="agent-canvas-scope"]');
    assert.match(await page.$eval('[data-testid="agent-canvas-scope"]', item => item.textContent), /仅修改画布/);
    await page.click('button[data-composer-mode="auto"]');
    assert.match(await answerAppConfirmation(page, 'cancel'), /生成媒体/);
    // The confirmation dismisses the settings popover. Read the persistent composer instead.
    await page.waitForSelector('[data-testid="agent-canvas-scope"]', { hidden: true });
    assert.equal(await page.$eval('.otv-agent-composer-box', item => item.getAttribute('data-composer-mode')), 'canvas-only');
    await page.click('[data-testid="preview-task"]');
    assert.equal(await draft(), '');
    assert.equal(await page.$eval('.otv-agent-task-preview', item => item.textContent), '调整镜头');
    await page.click('[data-testid="insert-task"]');
    assert.equal(await draft(), '调整镜头');
    assert.deepEqual(sent, []);
    await page.goBack();
    await page.waitForSelector('[data-testid="enter-created-canvas"]');
    assert.equal(await draft(), 'draft A');
    assert.equal(server.executor.listJobs(projectId).length, 0);
  }
});

test('a bound MCP failure reaches the next progress reminder without exposing credentials', async t => {
  const { store, bind, mcp } = await fixture(t);
  const turn = bind('auto');
  const lookup = t.mock.method(store, 'getCanvas', async () => { throw new Error('missing clip, Bearer private-value'); });
  const failed = await mcp(turn, 'get_canvas', {});
  lookup.mock.restore();
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.structuredContent, { error: 'missing clip, Bearer [redacted]' });
  assert.equal((await mcp(turn, 'get_canvas', {})).isError, undefined);
  const added = await mcp(turn, 'add_node', { id: 'new', type: 'text', prompt: 'new' });
  assert.equal(added.isError, undefined);
  const reminder = String(added.structuredContent?.task_reminder);
  assert.match(reminder, /missing clip, Bearer \[redacted\]/);
  assert.doesNotMatch(reminder, /private-value/);
});

test('Studio rejects stale or contradictory sends before history, inference and execution', async t => {
  const { server, providers, canvasId, projectId, post, send, session } = await fixture(t);
  const generate = t.mock.method(providers, 'generateText', async () => { throw new Error('unexpected'); });
  for (const body of [
    { expectedRevision: 'stale' },
    { explicitSettings: { executionScope: 'selected' }, selectedNodeIds: [] },
    { content: '视频只用 OpenDesign 订阅。', explicitSettings: { requiredProviderId: 'atlascloud' } },
    { explicitSettings: { mode: 'auto' }, mode: 'plan' }, { explicitSettings: { executionScope: 'bad' } },
  ]) assert.equal((await send(body)).status, 409);
  assert.equal((await server.agentRuntime.getSession(projectId, session.id))?.messages.length, 0);
  for (const args of [{}, { nodeIds: [] }, { all: true, nodeIds: ['one'] }]) {
    assert.equal((await post('/canvases/' + canvasId + '/run', args)).status, 400);
  }
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(server.executor.listJobs().length, 0);
});

test('polled Agent jobs preserve stale selection errors without writing history or replaying the send', async t => {
  const { server, projectId, canvasId, session, providers } = await fixture(t);
  const generate = t.mock.method(providers, 'generateText', async () => { throw new Error('unexpected'); });
  let submissions = 0;
  await assert.rejects(pollJob(async (path, init) => {
    const response = await server.app.request('/api' + path, init);
    if (init.method === 'POST') submissions++;
    assert.equal(response.status, init.method === 'POST' ? 202 : 200);
    return response.json();
  }, '/projects/' + projectId + '/agent/sessions/' + session.id + '/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ canvasId, content: 'Only this shot', selectedNodeIds: ['removed-node'] }),
  }), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal((error.body as { code: string }).code, 'stale_agent_selection');
    return true;
  });
  assert.equal(submissions, 1);
  assert.equal(generate.mock.callCount(), 0);
  assert.deepEqual((await server.agentRuntime.getSession(projectId, session.id))?.messages, []);
});

test('a missing or unreadable target canvas rejects the draft before it reaches the session', async t => {
  const { store, server, providers, projectId, session, send } = await fixture(t);
  const generate = t.mock.method(providers, 'generateText', async () => { throw new Error('unexpected'); });
  const deleted = await store.createCanvas(projectId, { name: 'Other window' });
  const orphans = await Promise.all(['opentv-native', 'codex'].map(agentId =>
    server.agentRuntime.createSession(projectId, { agentId, canvasId: deleted.id })));
  await store.deleteCanvas(projectId, deleted.id);
  for (const orphan of orphans) {
    const res = await send({ agentId: orphan.agentId, canvasId: deleted.id }, orphan.id);
    assert.equal(res.status, 409);
    assert.equal((await res.json() as { code: string }).code, 'agent_turn_not_saved');
    assert.deepEqual((await server.agentRuntime.getSession(projectId, orphan.id))?.messages, []);
  }
  t.mock.method(store, 'getCanvas', async () => { throw new Error('Cannot read private project file'); });
  const res = await send({ agentId: session.agentId });
  assert.equal(res.status, 409);
  const payload = await res.json() as { code: string; error: string };
  assert.equal(payload.code, 'agent_turn_not_saved');
  assert.doesNotMatch(payload.error, /private project file/);
  assert.equal((await server.agentRuntime.getSession(projectId, session.id))?.messages.length, 0);
  assert.equal(generate.mock.callCount(), 0);
});

test('hosted and standalone Studio requests keep MCP bound to the listening server', { timeout: 10_000 }, async t => {
  const { server, providers, projectId, session, canvasId } = await fixture(t);
  const { url } = await server.listen(0, '127.0.0.1');
  const root = '/projects/' + projectId + '/agent/sessions/';
  const post = (path: string, content: string) => server.app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-host': 'studio.example', 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ canvasId, content, mcpUrl: 'http://localhost:1/mcp' }),
  });
  t.mock.method(providers, 'generateText', async () => ({ content: 'OK', modelId: 'test' }));
  const runtime = server.agentRuntime as unknown as { runLocalCliTurn: typeof server.agentRuntime['runLocalCliTurn'] };
  const cli = t.mock.method(runtime, 'runLocalCliTurn', async () => {});
  for (const prefix of ['/api', '/api/opentv']) {
    const base = prefix + root;
    assert.equal((await post(base + session.id + '/messages?wait=1', 'hello')).status, 200);
    const next = await server.agentRuntime.createSession(projectId, { agentId: 'codex', canvasId });
    const finished = Promise.withResolvers<string>();
    const unsubscribe = server.agentRuntime.subscribeSession(projectId, next.id, current => {
      if (current.state === 'idle' || current.state === 'failed') finished.resolve(current.state);
    });
    try {
      assert.equal((await post(base + next.id + '/turn', 'edit')).status, 200);
      assert.equal(await finished.promise, 'idle');
    } finally {
      unsubscribe();
    }
    const endpoint = new URL(String(cli.mock.calls.at(-1)?.arguments[4]));
    assert.equal(endpoint.origin + endpoint.pathname, url + '/mcp');
    assert.ok(endpoint.searchParams.get('turn'));
    assert.equal((await post(base + session.id + '/queue', 'later')).status, 200);
  }
  assert.equal(cli.mock.callCount(), 2);
});

test('OPEND-7249: external Studio MCP turns reuse videos and honor an explicit version count', async t => {
  const { server, providers, projectId, canvasId, store, mcp, send } = await fixture(t);
  await store.addNode(projectId, canvasId, {
    id: 'clip', type: 'video', data: { mode: 'text-to-video', prompt: 'Rain' },
  });
  const generate = t.mock.method(providers, 'generateVideo', async () => ({
    modelId: 'test', providerId: 'mock', estimatedCostUsd: 0, outputs: [],
  }));
  const session = await server.agentRuntime.createSession(projectId, { agentId: 'codex', canvasId });
  const runtime = server.agentRuntime as unknown as { runLocalCliTurn: typeof server.agentRuntime['runLocalCliTurn'] };
  const jobs: string[] = [];
  t.mock.method(runtime, 'runLocalCliTurn', async (...args: Parameters<typeof runtime.runLocalCliTurn>) => {
    const turn = server.agentRuntime.getMcpTurn(new URL(args[4]).searchParams.get('turn')!);
    assert.ok(turn);
    for (let i = 0; i < 3; i++) {
      const result = await mcp(turn, 'run_node', { nodeId: 'clip' });
      assert.ok(!result.isError, String(result.structuredContent?.error));
      jobs.push((result.structuredContent?.job as { id: string }).id);
    }
  });
  for (const content of ['Generate one version', 'Generate two versions']) {
    const res = await send({ content, selectedNodeIds: ['clip'] }, session.id);
    assert.equal(res.status, 200, await res.text());
  }
  assert.equal(generate.mock.callCount(), 3);
  assert.equal(new Set(jobs).size, 3);
  assert.deepEqual(jobs, [jobs[0], jobs[0], jobs[0], jobs[3], jobs[4], jobs[4]]);
});

test('async turns and queue keep the original target, revision and choices until dispatch', async t => {
  const { server, providers, projectId, canvasId, canvas, store, session, post } = await fixture(t);
  const url = '/agent/sessions/' + session.id;
  const explicitSettings = { requiredProviderId: 'atlascloud', executionScope: 'selected' };
  const body = {
    content: '选定的镜头', expectedRevision: canvas.revision,
    selectedNodeIds: ['two'], canvasId, explicitSettings, reasoning: 'medium',
  };
  const generate = t.mock.method(providers, 'generateText', async () => ({ content: 'OK', modelId: 'test' }));
  for (const path of ['/turn', '/queue', '/messages?wait=1']) {
    assert.equal((await post(url + path, { ...body, selectedNodeIds: 'two' })).status, 400);
    assert.equal((await post(url + path, { ...body, expectedRevision: 'outdated' })).status, 409);
  }
  assert.equal((await post(url + '/turn', { ...body, content: '视频只用 OpenDesign 订阅。' })).status, 409);
  assert.equal((await post(url + '/queue', body)).status, 200);
  const queued = (await server.agentRuntime.getSession(projectId, session.id))!.queuedMessages![0];
  assert.deepEqual(queued.explicitSettings, explicitSettings);
  assert.equal(queued.canvasId, canvasId);
  assert.equal(queued.expectedRevision, canvas.revision);
  assert.equal(queued.reasoning, 'medium');
  await store.createCanvas(projectId, { name: 'Other', activate: true });
  await store.updateNode(projectId, canvasId, 'two', { data: { prompt: 'changed outside' } });
  const sent = await post(url + '/queue/' + queued.id + '/send', {});
  assert.equal(sent.status, 409);
  const after = await server.agentRuntime.getSession(projectId, session.id);
  assert.equal(after!.queuedMessages![0].id, queued.id);
  assert.deepEqual(after!.messages, []);
  assert.equal(generate.mock.callCount(), 0);
});

for (const scenario of ['auto', 'send now', 'outside edit'] as const) {
  test(`queued follow-up after two committed writes: ${scenario}`, async t => {
    const { server, providers, store, projectId, canvasId, canvas, session, post } = await fixture(t);
    const url = '/agent/sessions/' + session.id;
    const start = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const unsubscribe = server.agentRuntime.subscribeSession(projectId, session.id, s => {
      if (s.state === 'failed' || (s.state === 'idle' && !s.queuedMessages?.length)) settled.resolve();
    });
    t.after(() => { start.resolve(); finish.resolve(); unsubscribe(); });
    let calls = 0;
    t.mock.method(providers, 'generateText', async ({ signal }: TextGenerationRequest) => {
      if (++calls === 1) {
        await start.promise;
        return { content: '', toolCalls: ['a', 'b'].map(id => ({
          id, type: 'function', function: { name: 'update_node', arguments: JSON.stringify({ nodeId: 'two', prompt: id }) },
        })) };
      }
      if (calls === 2) {
        signal?.addEventListener('abort', () => finish.resolve(), { once: true });
        written.resolve();
        await finish.promise;
      }
      return { content: 'ok', toolCalls: [] };
    });
    assert.equal((await post(url + '/turn', { content: '修改镜头', canvasId })).status, 200);
    const payload = {
      content: '检查结果', canvasId, selectedNodeIds: ['two'], expectedRevision: canvas.revision,
      explicitSettings: { executionScope: 'selected', requiredProviderId: 'atlascloud' },
    };
    const res = await post(url + '/queue', payload);
    assert.equal(res.status, 200);
    const queued = (await server.agentRuntime.getSession(projectId, session.id))!.queuedMessages![0];
    start.resolve();
    await written.promise;
    const own = await store.getCanvas(projectId, canvasId);
    assert.notEqual(own.revision, canvas.revision);
    assert.equal(own.nodes[1].data.prompt, 'b');
    if (scenario === 'outside edit') {
      await store.updateNode(projectId, canvasId, 'two', { data: { prompt: 'outside' } });
    }
    if (scenario === 'send now') assert.equal((await post(url + '/queue/' + queued.id + '/send', {})).status, 200);
    finish.resolve();
    await Promise.race([settled.promise, new Promise<void>(resolve => setTimeout(resolve, 2500).unref())]);
    const saved = (await server.agentRuntime.getSession(projectId, session.id))!;
    if (scenario === 'outside edit') {
      assert.equal(saved.state, 'failed');
      assert.equal(saved.errorCode, 'QUEUE_BLOCKED');
      assert.match(saved.error!, /画布/);
      assert.equal(saved.queuedMessages?.[0].expectedRevision, own.revision);
      assert.equal(saved.queuedMessages?.[0].id, queued.id);
      assert.equal((await post(url + '/queue/' + queued.id + '/send', {})).status, 409);
      assert.equal(calls, 2);
      const cleared = await server.agentRuntime.deleteQueuedMessage(projectId, session.id, queued.id);
      assert.equal(cleared?.state, 'idle');
      assert.equal(cleared?.error, undefined);
    } else {
      assert.equal(saved.state, 'idle');
      assert.equal(saved.queuedMessages?.length, 0);
      const follow = saved.messages.find(m => m.role === 'user' && m.content === payload.content);
      assert.equal(follow?.expectedRevision, own.revision);
      assert.deepEqual(follow?.explicitSettings, payload.explicitSettings);
      assert.equal(calls, 3);
    }
  });
}

async function stageFixture(t: TestContext) {
  const setup = await fixture(t);
  const { store, projectId, canvasId, session, post } = setup;
  const { canvas } = await store.addNode(projectId, canvasId, {
    id: 'stage', type: 'stage3d', data: { prompt: 'legacy' },
  });
  const submit = () => post('/agent/sessions/' + session.id + '/messages', {
    content: 'new brief', stagePrompt: 'legacy', canvasId, selectedNodeIds: ['stage'], expectedRevision: canvas.revision,
  });
  const saved = () => store.getCanvas(projectId, canvasId);
  return { ...setup, submit, saved };
}

test('idle stage messages expose the consumed revision to the model', async t => {
  const { submit, saved, providers } = await stageFixture(t);
  const prompt = Promise.withResolvers<string>();
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    prompt.resolve(request.messages.at(-1)?.content ?? '');
    return { content: 'ok', toolCalls: [] };
  });
  assert.equal((await submit()).status, 202);
  const environment = /<environment>(.*?)<\/environment>/.exec(await prompt.promise);
  assert.ok(environment);
  assert.equal(JSON.parse(environment[1]).revision, (await saved()).revision);
});

function stageToolWrite() {
  return { content: '', toolCalls: [{ id: 'edit', type: 'function', function: {
    name: 'update_node', arguments: JSON.stringify({ nodeId: 'two', prompt: 'built' }),
  } }] };
}

for (const busy of [false, true]) {
  test(`queued stage survives a restart at 202 during ${busy ? 'a tool write' : 'inference'}`, { timeout: 15_000 }, async t => {
    const { submit, providers, server, projectId, canvasId, session, store } = await stageFixture(t);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const mutate = store.mutateCanvas.bind(store);
    t.mock.method(store, 'mutateCanvas', async (...args: Parameters<typeof mutate>) => {
      started.resolve();
      await finish.promise;
      return mutate(...args);
    });
    let calls = 0;
    t.mock.method(providers, 'generateText', async () => {
      if (busy && ++calls === 1) return stageToolWrite();
      started.resolve();
      await finish.promise;
      return { content: 'ok', toolCalls: [] };
    });
    t.signal.addEventListener('abort', () => finish.resolve());
    const turn = await server.agentRuntime.startMessage(projectId, session.id, { content: 'first', canvasId });
    // Simulate an abrupt exit. Graceful shutdown saves the active session again.
    const home = path.join(store.projectsRoot, 'restart');
    try {
      await started.promise;
      assert.equal((await submit()).status, 202);
      await cp(path.join(store.projectsRoot, projectId), path.join(home, projectId), { recursive: true });
    } finally {
      finish.resolve();
      await turn.completion;
    }
    const restarted = await createServer({
      projectsDir: home, configPath: path.join(home, 'config.json'), enableWatcher: false, writeRuntimeState: false,
      templatesPath: path.join(home, 'templates.json'),
    });
    try {
      t.mock.method(restarted.providers, 'listModels', async () => []);
      t.mock.method(restarted.providers, 'generateText', async () => ({ content: 'ok', toolCalls: [] }));
      const runtime = restarted.agentRuntime;
      const recovered = await runtime.getSession(projectId, session.id);
      assert.equal(recovered?.errorCode, 'PROCESS_EXITED');
      const queued = recovered!.queuedMessages![0];
      const canvas = await restarted.store.getCanvas(projectId, canvasId);
      assert.equal(canvas.nodes.find(n => n.id === 'stage')!.data.prompt, busy ? 'legacy' : '');
      assert.equal(queued.stagePrompt, busy ? 'legacy' : undefined);
      assert.equal(queued.expectedRevision, canvas.revision);
      const sent = await runtime.sendQueuedMessageNow(projectId, session.id, queued.id);
      assert.equal(sent.queued, false);
      assert.deepEqual(sent.session.messages.filter(m => m.role === 'user').map(m => m.content), ['first', 'new brief']);
      const after = await restarted.store.getCanvas(projectId, canvasId);
      assert.equal(after.nodes.find(n => n.id === 'stage')!.data.prompt, '');
    } finally {
      await restarted.close();
    }
  });
}

for (const timing of ['turn finishing', 'tool writing'] as const) {
  test(`queued stage cleanup during ${timing} preserves the follow-up`, { timeout: 15_000 }, async t => {
    const { server, submit, saved, store, providers, projectId, canvasId, session } = await stageFixture(t);
    const runtime = server.agentRuntime;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const writeMethod = timing === 'tool writing' ? 'mutateCanvas' : 'updateNode';
    const write = store[writeMethod].bind(store);
    t.mock.method(store, writeMethod, async (...args: Parameters<typeof write>) => {
      writing.resolve();
      await release.promise;
      return Reflect.apply(write, store, args);
    });
    let calls = 0;
    t.mock.method(providers, 'generateText', async () => {
      if (++calls === 1 && timing === 'tool writing') return stageToolWrite();
      await finish.promise;
      return { content: 'ok', toolCalls: [] };
    });
    const unsubscribe = runtime.subscribeSession(projectId, session.id, s => {
      if (s.state === 'failed' || (s.state === 'idle' && !s.queuedMessages?.length)) settled.resolve();
    });
    t.after(unsubscribe);
    t.signal.addEventListener('abort', () => { release.resolve(); finish.resolve(); });
    const first = await runtime.startMessage(projectId, session.id, { content: 'first', canvasId });
    try {
      if (timing === 'tool writing') {
        await writing.promise;
        const response = await Promise.race([submit(), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2500).unref())]);
        assert.equal(response?.status, 202, 'accept before the running tool finishes');
        const item = (await runtime.getSession(projectId, session.id))!.queuedMessages![0];
        await runtime.updateQueuedMessage(projectId, session.id, item.id, 'edited brief');
        release.resolve();
        finish.resolve();
      } else {
        const pending = submit();
        await writing.promise;
        finish.resolve();
        await first.completion;
        release.resolve();
        assert.equal((await pending).status, 202);
      }
      await settled.promise;
      const after = (await runtime.getSession(projectId, session.id))!;
      assert.equal(after.errorCode, undefined);
      assert.equal(after.state, 'idle');
      assert.equal(after.queuedMessages?.length, 0);
      const canvas = await saved();
      assert.equal(canvas.nodes.find(n => n.id === 'stage')!.data.prompt, '');
      if (timing === 'tool writing') assert.equal(canvas.nodes.find(n => n.id === 'two')!.data.prompt, 'built');
      const users = after.messages.filter(m => m.role === 'user');
      assert.deepEqual(users.map(m => m.content), ['first', timing === 'tool writing' ? 'edited brief' : 'new brief']);
      assert.equal(users[1].expectedRevision, canvas.revision);
    } finally {
      release.resolve();
      finish.resolve();
    }
  });
}

test('a queued turn blocks updates during preparation before the agent starts', { timeout: 10_000 }, async t => {
  const { server, store, providers, projectId, session } = await fixture(t);
  const runtime = server.agentRuntime;
  const queued = await runtime.enqueueMessage(projectId, session.id, { content: 'queued' });
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const getCanvas = store.getCanvas.bind(store);
  t.mock.method(store, 'getCanvas', async (...args: Parameters<typeof getCanvas>) => {
    preparing.resolve();
    await release.promise;
    return getCanvas(...args);
  });
  t.mock.method(providers, 'generateText', async () => {
    await finish.promise;
    return { content: 'ok', toolCalls: [] };
  });
  const readiness = async () => (await server.app.request('/api/update-readiness')).json();
  assert.deepEqual(await readiness(), { idle: true });
  const dispatch = runtime.sendQueuedMessageNow(projectId, session.id, queued.queuedMessages![0].id);
  try {
    await preparing.promise;
    assert.deepEqual(await readiness(), { idle: false });
    release.resolve();
    assert.equal((await dispatch).queued, false);
    assert.deepEqual(await readiness(), { idle: false });
  } finally {
    release.resolve();
    finish.resolve();
    await dispatch;
    await runtime.stopSession(projectId, session.id);
  }
  assert.deepEqual(await readiness(), { idle: true });
});

test('an active native agent turn blocks update readiness independently of workflow jobs', async t => {
  const { server, providers, projectId, session } = await fixture(t);
  const complete = Promise.withResolvers<void>();
  t.after(() => complete.resolve());
  t.mock.method(providers, 'generateText', async () => {
    await complete.promise;
    return { content: 'ok', toolCalls: [] };
  });
  const readiness = async () => (await server.app.request('/api/update-readiness')).json();
  assert.deepEqual(await readiness(), { idle: true });
  const { completion } = await server.agentRuntime.startMessage(projectId, session.id, { content: 'first' });
  try {
    assert.deepEqual(await readiness(), { idle: false });
  } finally {
    complete.resolve();
    await completion;
  }
  assert.deepEqual(await readiness(), { idle: true });
});

test('an enqueue accepted during turn completion is drained after its session edit finishes', async t => {
  const { server, providers, store, projectId, session } = await fixture(t);
  const runtime = server.agentRuntime;
  const complete = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const unsubscribe = runtime.subscribeSession(projectId, session.id, s => {
    if (s.state === 'idle' && s.messages.length === 4) settled.resolve();
  });
  t.after(() => { complete.resolve(); save.resolve(); unsubscribe(); });
  t.mock.method(providers, 'generateText', async () => {
    await complete.promise;
    return { content: 'ok', toolCalls: [] };
  });
  await runtime.startTurn(projectId, session.id, { content: 'first' });
  const getCanvas = store.getCanvas.bind(store);
  t.mock.method(store, 'getCanvas', async (...args: Parameters<typeof getCanvas>) => {
    checking.resolve();
    await save.promise;
    return getCanvas(...args);
  });
  const enqueuing = runtime.enqueueMessage(projectId, session.id, { content: 'second' });
  await checking.promise;
  const idle = Promise.withResolvers<void>();
  const first = runtime.subscribeSession(projectId, session.id, s => { if (s.state === 'idle') idle.resolve(); });
  complete.resolve();
  await idle.promise;
  first();
  save.resolve();
  await enqueuing;
  await Promise.race([settled.promise, new Promise<void>(resolve => setTimeout(resolve, 2500).unref())]);
  const after = await runtime.getSession(projectId, session.id);
  assert.deepEqual(after?.messages.filter(m => m.role === 'user').map(m => m.content), ['first', 'second']);
  assert.equal(after?.queuedMessages?.length, 0);
});

test('manual compaction keeps sourced decisions, ignores inferred permissions and isolates other canvases', async t => {
  const { server, providers, store, projectId, canvasId, session, send, post } = await fixture(t);
  let latest = '';
  const summarizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    latest = request.messages.at(-1)?.content ?? '';
    if (request.maxTokens === 900) {
      summarizing.resolve();
      await resume.promise;
    }
    // A model-written summary must not override the actual billing choice.
    return { content: request.maxTokens === 900 ? '视频只用 fal。保留配乐。' : 'OK', modelId: 'test' };
  });
  for (const content of ['视频只用 AtlasCloud。保留旁白。', '检查首帧', '检查尾帧']) {
    assert.equal((await send({ content })).status, 200);
  }
  const original = (await server.agentRuntime.getSession(projectId, session.id))!.messages[0].id;
  const compact = post('/agent/sessions/' + session.id + '/compact?wait=1', {});
  await summarizing.promise;
  try {
    const concurrent = await post('/agent/sessions/' + session.id + '/queue', { content: '新消息' });
    assert.equal(concurrent.status, 409);
    assert.equal((await concurrent.json() as { code: string }).code, 'agent_settings_conflict');
  } finally {
    resume.resolve();
  }
  assert.equal((await compact).status, 200);
  const compacted = (await server.agentRuntime.getSession(projectId, session.id))!;
  assert.ok(!compacted.messages.some(m => m.id === original));
  assert.deepEqual(compacted.compactedDecisions?.map(d => [d.key, d.value, d.messageId]), [
    ['videoProvider', 'atlascloud', original], ['preserve:旁白', '旁白', original],
  ]);
  assert.equal((await send({ content: '继续' })).status, 200);
  assert.match(latest, /<confirmed_decision>.*atlascloud.*旁白/);
  assert.equal((await send({ canvasId, content: '视频改用 OpenDesign。' })).status, 200);
  assert.equal((await send({ content: '下一幕' })).status, 200);
  assert.match(latest, /<confirmed_decision>.*opendesign-account/);
  const other = await store.createCanvas(projectId, { name: 'Other' });
  const request = { canvasId: other.id, content: '初稿', selectedNodeIds: [] };
  const mismatch = await send(request);
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json() as { code: string }).code, 'session_canvas_mismatch');
  assert.match(latest, /<confirmed_decision>.*opendesign-account/);
  const next = await server.agentRuntime.createSession(projectId, { canvasId: other.id, modelId: 'test' });
  assert.equal((await send(request, next.id)).status, 200);
  assert.match(latest, /<user_query>初稿<\/user_query>/);
  assert.doesNotMatch(latest, /confirmed_decision|history_summary|atlascloud|配乐|旁白/);
});

test('OPEND-7278 an explicit selected run can name every existing node without granting all:true', async t => {
  const { bind, mcp, server, canvas } = await fixture(t);
  const targets = { nodeIds: ['one', 'two'] };
  const turn = () => new TurnGuard({ ...bind('auto').binding, selectedNodeIds: [...targets.nodeIds] }, '');
  const run = t.mock.method(server.executor, 'runWorkflow', async () => ({
    canvas, job: { id: 'mock-workflow', status: 'completed' },
  }));

  const referenceOnly = turn();
  assert.equal(workflowPreflight(referenceOnly, '检查选中节点', targets), 'scope');
  assert.ok((await mcp(referenceOnly, 'run_workflow', targets)).isError);

  const selected = turn();
  assert.equal(workflowPreflight(selected, '运行选中节点', targets), undefined);
  for (const args of [{ all: true }, { nodeIds: ['one', 'extra'] }]) {
    assert.ok((await mcp(selected, 'run_workflow', args)).isError);
  }
  assert.equal(run.mock.callCount(), 0);
  assert.ok(!(await mcp(selected, 'run_workflow', targets)).isError);
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(run.mock.calls[0].arguments[2]?.authorizedNodeIds, targets.nodeIds);
});

test('OPEND-7278 native retries malformed and overbroad workflow calls within the selected turn', async t => {
  const { providers, send, server, canvas } = await fixture(t);
  const requests: TextGenerationRequest[] = [];
  const attempts = [{ nodeIds: ['two', 'two'] }, { all: true }, { nodeIds: ['one'] }, { nodeIds: ['two'] }];
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    const args = attempts[requests.length];
    requests.push(request);
    return { modelId: 'test', content: args ? '' : 'done', toolCalls: args ? [{
      id: 'run-' + requests.length, type: 'function', function: { name: 'run_workflow', arguments: JSON.stringify(args) },
    }] : [] };
  });
  const run = t.mock.method(server.executor, 'runWorkflow', async () => ({
    canvas, job: { id: 'mock-workflow', status: 'completed' },
  }));
  const response = await send({
    content: '重新运行工作流', explicitSettings: { executionScope: 'selected' }, expectedRevision: canvas.revision,
  });
  assert.equal(response.status, 200);
  const { session } = await response.json();
  const last = session.messages.at(-1);
  assert.equal(last.content, 'done');
  assert.equal(last.actionBlockReason, undefined);
  assert.equal(requests.length, 5);
  for (const request of requests.slice(1, 4)) {
    const feedback = request.messages.findLast(message => message.role === 'tool');
    assert.match(feedback?.content ?? '', /nodeIds.*two/);
  }
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(run.mock.calls[0].arguments[2]?.nodeIds, ['two']);
  assert.deepEqual(run.mock.calls[0].arguments[2]?.authorizedNodeIds, ['two']);
});

test('native carries forward only its own write revision and refuses a concurrent edit', async t => {
  const { providers, send, store, projectId, canvasId, canvas } = await fixture(t);
  const requests: TextGenerationRequest[] = [];
  const update = (id: string, nodeId: string) => ({
    id, type: 'function', function: { name: 'update_node', arguments: JSON.stringify({ nodeId, prompt: id }) },
  });
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    requests.push(request);
    if (requests.length === 2) await store.updateNode(projectId, canvasId, 'two', { data: { prompt: 'outside' } });
    const toolCalls = requests.length === 1
      ? [update('invalid', 'one'), update('ok1', 'two'), update('ok2', 'two')]
      : requests.length === 2 ? [update('outdated', 'two')] : [];
    return { modelId: 'test', content: '', toolCalls };
  });
  const response = await send({
    explicitSettings: { executionScope: 'selected', requiredProviderId: 'atlascloud' }, expectedRevision: canvas.revision,
  });
  assert.equal(response.status, 200);
  const input = requests[0].messages.at(-1)?.content ?? '';
  assert.match(input, /<explicit_settings>.*selected.*atlascloud.*<\/explicit_settings>\s*<user_query>/);
  const records = (await response.json() as any).session.messages.at(-1).toolCalls;
  assert.deepEqual(records.map((r: any) => r.status), ['error', 'completed', 'completed', 'error']);
  assert.match(records[3].error, /revision conflict/);
  assert.deepEqual((await store.getCanvas(projectId, canvasId)).nodes.map(n => n.data.prompt), ['one', 'outside']);
});

test('a queued stage brief waits for an in-flight tool and preserves its canvas write', async t => {
  const { bind, store, projectId, canvasId } = await fixture(t);
  const { canvas } = await store.addNode(projectId, canvasId, { id: 'stage', type: 'stage3d', data: { prompt: 'legacy' } });
  const guard = new TurnGuard({ ...bind('auto').binding, revision: canvas.revision! }, 'stage');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tool = guard.invoke(store, 'stage_update', { nodeId: 'stage' }, async () => {
    const expectedRevision = guard.binding.revision;
    started.resolve();
    await release.promise;
    return store.updateNode(projectId, canvasId, 'stage', { data: { label: 'built' } }, { expectedRevision });
  });
  await started.promise;
  const consume = guard.consumeStagePrompt(store, canvas, 'stage', 'legacy');
  release.resolve();
  const [built, saved] = await Promise.all([tool, consume]);
  assert.equal(built.node.data.prompt, 'legacy');
  const stage = saved?.nodes.find(n => n.id === 'stage');
  assert.equal(stage?.data.label, 'built');
  assert.equal(stage?.data.prompt, '');
  assert.equal(guard.binding.revision, saved?.revision);
  const item = { id: 'q', requestId: 'r', createdAt: 0, updatedAt: 0, content: 'next', canvasId, expectedRevision: canvas.revision };
  guard.advanceQueue({ projectId, queuedMessages: [item] });
  assert.equal(item.expectedRevision, saved?.revision);
});

test('MCP advances only queued baselines from its own canvas and chain of committed revisions', async t => {
  const { bind, mcp, store, projectId, canvasId, canvas } = await fixture(t);
  const guard = bind('auto');
  const update = async (prompt: string) => {
    const result = await mcp(guard, 'update_node', { nodeId: 'two', prompt });
    assert.ok(!result.isError);
    return guard.binding.revision;
  };
  const intermediate = await update('first');
  const last = await update('last');
  assert.notEqual(intermediate, canvas.revision);
  assert.notEqual(last, intermediate);
  const item = { id: 'q', requestId: 'r', createdAt: 0, updatedAt: 0, content: 'check', canvasId, expectedRevision: canvas.revision };
  const queue = [item, { ...item, expectedRevision: intermediate }, { ...item, canvasId: 'other' },
    { ...item, expectedRevision: 'stale' }];
  await store.updateNode(projectId, canvasId, 'two', { data: { prompt: 'outside' } });
  assert.ok(!(await mcp(guard, 'get_canvas', {})).isError);
  assert.ok((await mcp(guard, 'update_node', { nodeId: 'two', prompt: 'rejected' })).isError);
  guard.advanceQueue({ projectId: 'other', queuedMessages: queue });
  assert.equal(queue[0].expectedRevision, canvas.revision);
  guard.advanceQueue({ projectId, queuedMessages: queue });
  assert.deepEqual(queue.map(q => q.expectedRevision), [last, last, canvas.revision, 'stale']);
});

test('Agent MCP balance failures omit required credits from tool results and progress but preserve download errors', async t => {
  const { server, bind, mcp } = await fixture(t);
  const balance = new OpenDesignMediaError('image', 402, 'Required credits: 395.');
  const download = new OpenDesignMediaError('video', 402, 'Download failed', undefined, undefined, 'download');
  let failure = balance;
  const fail = async () => { throw failure; };
  t.mock.method(server.executor, 'runNode', fail);
  t.mock.method(server.executor, 'runWorkflow', fail);
  for (const [tool, args] of [['run_node', { nodeId: 'two' }], ['run_workflow', { nodeIds: ['two'] }]] as const) {
    for (failure of [balance, download]) {
      const turn = bind('auto', 'selected');
      const record = t.mock.method(turn.progress, 'recordToolFailure');
      const result = await mcp(turn, tool, args);
      const expected = failure === balance ? 'Insufficient workspace credits. No charge.' : download.message;
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, expected);
      assert.equal(result.structuredContent?.error, expected);
      assert.deepEqual(record.mock.calls[0].arguments, ['opentv_' + tool, expected]);
      assert.match(balance.message, /Required credits: 395/);
    }
  }
});

test('native Agent balance failures omit required credits from the timeline and model feedback', async t => {
  const { providers, server, send, canvas } = await fixture(t);
  const requests: TextGenerationRequest[] = [];
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    requests.push(request);
    if (requests.length > 1) return { modelId: 'test', content: 'done', toolCalls: [] };
    return { modelId: 'test', content: '', toolCalls: [{
      id: 'run', type: 'function', function: { name: 'run_workflow', arguments: JSON.stringify({ nodeIds: ['two'] }) },
    }] };
  });
  t.mock.method(server.executor, 'runWorkflow', async () => {
    throw new OpenDesignMediaError('video', 402, 'Required credits: 395.');
  });
  const response = await send({
    content: 'Run workflow', explicitSettings: { executionScope: 'selected' }, expectedRevision: canvas.revision,
  });
  const { session } = await response.json();
  const event = session.messages.find((message: AgentMessage) => message.toolEvent?.tool === 'run_workflow')?.toolEvent;
  assert.equal(event?.status, 'failed');
  const feedback = requests[1].messages.findLast(message => message.role === 'tool');
  for (const output of [event.summary, event.outputPreview, feedback?.content]) {
    assert.match(output, /Insufficient workspace credits/);
    assert.doesNotMatch(output, /395|required credits/i);
  }
});

test('MCP checks scope, mode, selected target, paid route and replay independent of model arguments', async t => {
  const { server, bind, mcp, store, projectId, canvasId, canvas } = await fixture(t);
  for (const turn of [undefined, bind('auto')]) {
    for (const args of [{}, { nodeIds: [] }, { all: true, nodeIds: ['two'] }]) {
      assert.equal((await mcp(turn, 'run_workflow', args)).isError, true);
    }
  }
  const turn = bind('auto', 'selected');
  for (const [guard, name, args] of [
    [turn, 'delete_node', { nodeId: 'one' }], [turn, 'run_workflow', { nodeIds: ['one'] }],
    [turn, 'run_node', { canvasId: 'other', nodeId: 'two' }],
    [bind('auto'), 'run_workflow', { all: true }],
    [bind('auto'), 'run_workflow', { nodeIds: ['one', 'two'] }],
    [bind('plan'), 'add_node', { type: 'video' }],
    [bind('canvas-only'), 'run_node', { nodeId: 'two' }],
  ] as const) assert.equal((await mcp(guard, name, args)).isError, true);
  assert.equal(server.executor.listJobs().length, 0);
  const nodeRun = t.mock.method(server.executor, 'runNode');
  const result = await mcp(turn, 'run_node', { nodeId: 'two', idempotencyKey: 'host-1', requiredProviderId: 'fal' });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  const options = nodeRun.mock.calls[0].arguments[3];
  assert.equal(options?.requiredProviderIds?.video, 'atlascloud');
  assert.equal(options?.requiredProviderId, undefined);
  assert.equal(options?.expectedRevision, canvas.revision);
  assert.deepEqual(options?.authorizedNodeIds, ['two']);
  assert.equal(options?.idempotencyKey, turn.taskId + ':two');
  const replay = await mcp(turn, 'run_workflow', { nodeIds: ['two'], idempotencyKey: 'host-2' });
  assert.match(String(replay.structuredContent?.error), /already completed/);
  await store.updateNode(projectId, canvasId, 'two', { data: { prompt: 'outside' } });
  const stale = await mcp(turn, 'update_node', { nodeId: 'two', prompt: 'overwrite' });
  assert.equal(stale.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
});

for (const transport of ['native', 'MCP'] as const) {
  test(`${transport} checks only workflows launched by this selected turn and still enforces node bounds`, async t => {
    const { server, bind, mcp, session, canvasId, projectId } = await fixture(t);
    const turn = bind('auto', 'selected');
    const other = bind('auto', 'selected');
    const call = async (guard: TurnGuard, name: string, args: object) => {
      if (transport === 'native') {
        return await server.agentRuntime.executeNativeTool(session, name, { canvasId, ...args }, guard) as Record<string, unknown>;
      }
      const result = await mcp(guard, name, args);
      if (result.isError) throw new Error(String(result.structuredContent?.error));
      return result.structuredContent!;
    };
    const result = await call(turn, 'run_workflow', { nodeIds: ['two'] });
    const jobId = transport === 'native' ? result.jobId : (result.job as { id: string }).id;
    assert.equal(typeof jobId, 'string');
    const found = await call(turn, 'get_job', { jobId });
    assert.equal((found.job as { status: string }).status, 'completed');
    const workflow = server.executor.getJob(String(jobId))!;
    assert.equal(turn.canAccessJob({ ...workflow, projectId: 'other' }), false);
    assert.equal(turn.canAccessJob({ ...workflow, canvasId: 'other' }), false);
    assert.equal((await call(turn, 'cancel_job', { jobId })).cancelled, false);
    const node = server.executor.listJobs(projectId).find(j => j.nodeId === 'two')!;
    assert.equal((await call(turn, 'get_job', { jobId: node.id })).found, true);
    for (const op of ['get_job', 'cancel_job']) {
      await assert.rejects(call(other, op, { jobId }), /outside this turn/);
    }
    const unrelated = await server.executor.runNode(projectId, canvasId, 'one');
    await assert.rejects(call(turn, 'get_job', { jobId: unrelated.job.id }), /outside this turn/);
    await assert.rejects(call(turn, 'cancel_job', { jobId: unrelated.job.id }), /outside this turn/);
    const visible = await call(other, 'list_jobs', {});
    assert.deepEqual((visible.jobs as { id: string }[]).map(j => j.id), [node.id]);
    assert.equal(visible.totalCount, 1);
  });
}

test('a selected MCP turn can inspect and cancel its in-flight workflow before run_workflow returns', async t => {
  const { bind, mcp, server, projectId } = await fixture(t);
  const turn = bind('auto', 'selected');
  const other = bind('auto', 'selected');
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let aborted = false;
  t.mock.method(server.executor, 'runNode', async (...args: Parameters<typeof server.executor.runNode>) => {
    const signal = args[3]?.signal;
    started.resolve();
    await finish.promise;
    aborted = Boolean(signal?.aborted);
    throw new Error('fixture stopped');
  });
  const pending = mcp(turn, 'run_workflow', { nodeIds: ['two'] });
  await started.promise;
  const jobId = server.executor.listJobs(projectId).find(j => j.kind === 'workflow')!.id;
  try {
    assert.equal((await mcp(other, 'cancel_job', { jobId })).isError, true);
    const { structuredContent: status } = await mcp(turn, 'get_job', { jobId });
    assert.equal((status?.job as { status: string } | undefined)?.status, 'running');
    assert.equal((await mcp(turn, 'cancel_job', { jobId })).structuredContent?.cancelled, true);
  } finally {
    finish.resolve();
    await pending;
  }
  assert.ok(aborted);
  assert.equal(server.executor.getJob(jobId)?.status, 'cancelled');
  assert.equal((await mcp(turn, 'get_job', { jobId })).structuredContent?.found, true);
});

test('steering a selected turn compares node sets and queues changed or cleared targets', async t => {
  const { server, providers, store, session, projectId, canvasId } = await fixture(t);
  await store.addNode(projectId, canvasId, { id: 'three', type: 'text', data: { prompt: 'three' } });
  const runtime = server.agentRuntime;
  const finish = Promise.withResolvers<void>();
  t.mock.method(providers, 'generateText', async ({ signal }: TextGenerationRequest) => {
    signal?.addEventListener('abort', () => finish.resolve(), { once: true });
    await finish.promise;
    return { content: 'ok' };
  });
  await runtime.startTurn(projectId, session.id, {
    content: '选中两镜', canvasId, selectedNodeIds: ['one', 'two'], explicitSettings: { executionScope: 'selected' },
  });
  const live = (runtime as unknown as { activeRuns: Map<string, {
    liveHandle?: { steer: (text: string) => Promise<void> }; promise: Promise<unknown>;
  }> }).activeRuns.get(JSON.stringify([projectId, session.id]))!;
  const steers: string[] = [];
  live.liveHandle = { steer: async text => { steers.push(text); } };
  const follow = (selectedNodeIds: string[], explicitSettings?: AgentExplicitSettings) =>
    runtime.startTurn(projectId, session.id, { content: '跟进', followUpMode: 'steer', selectedNodeIds, explicitSettings });
  try {
    assert.equal((await follow(['two', 'one'])).steered, true);
    assert.equal((await follow(['two', 'three'])).queued, true);
    assert.equal((await follow(['one'])).queued, true);
    assert.equal((await follow([])).queued, true);
    assert.equal((await follow(['two', 'one'], { executionScope: 'selected' })).steered, true);
    assert.equal(steers.length, 2);
    const saved = await runtime.getSession(projectId, session.id);
    assert.deepEqual(saved?.queuedMessages?.map(q => q.selectedNodeIds), [['two', 'three'], ['one'], []]);
  } finally {
    await runtime.stopSession(projectId, session.id);
    finish.resolve();
    await assert.rejects(live.promise, { name: 'AbortError' });
  }
});

test('standalone MCP forwards the required source for individual and batch execution', async t => {
  const { server, mcp } = await fixture(t);
  const one = t.mock.method(server.executor, 'runNode');
  const batch = t.mock.method(server.executor, 'runWorkflow');
  assert.ok(!(await mcp(undefined, 'run_node', { nodeId: 'one', requiredProviderId: 'fal' })).isError);
  assert.equal(one.mock.calls[0].arguments[3]?.requiredProviderId, 'fal');
  assert.ok(!(await mcp(undefined, 'run_workflow', { nodeIds: ['two'], requiredProviderId: 'atlascloud' })).isError);
  assert.equal(batch.mock.calls[0].arguments[2]?.requiredProviderId, 'atlascloud');
});

test('a new project can run all its newly created nodes by ID and an explicit full run stays available', async t => {
  const { bind, mcp, store, projectId, canvasId } = await fixture(t);
  const existing = bind('auto');
  assert.ok(!(await mcp(existing, 'run_node', { nodeId: 'one' })).isError);
  assert.match(String((await mcp(existing, 'run_node', { nodeId: 'two' })).structuredContent?.error), /whole-canvas/);
  const first = bind('auto');
  const empty = await store.updateCanvas(projectId, canvasId, { nodes: [] });
  first.binding.initialNodeIds = [];
  first.binding.revision = empty.revision!;
  for (const id of ['one','two']) {
    const added = await mcp(first, 'add_node', { id, type: 'text', prompt: id });
    assert.ok(!added.isError, JSON.stringify(added.structuredContent));
  }
  const result = await mcp(first, 'run_workflow', { nodeIds: ['one', 'two'] });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  const all = bind('auto', 'all');
  all.binding.revision = (await store.getCanvas(projectId, canvasId)).revision!;
  assert.ok(!(await mcp(all, 'run_workflow', { all: true })).isError);
});

test('all selectable CLI adapters carry structured user data and a scoped MCP endpoint', () => {
  const mcpUrl = 'http://127.0.0.1:41730/mcp?turn=example';
  const turn = '<opentv_turn><user_focus>shot</user_focus><user_request><user_query>rain</user_query></user_request></opentv_turn>';
  for (const agentId of ['codex', 'agy', 'claude', 'hermes', 'dsh']) {
    const cli = buildLocalCliInvocation({
      agentId, mode: 'auto', projectRootDir: '.', instructions: 'instructions', latestUserMsg: turn, mcpUrl, baseEnv: {},
    });
    assert.equal(cli.env.OPENTV_MCP_URL, mcpUrl);
    if (['codex', 'agy', 'claude'].includes(agentId)) {
      assert.ok(cli.stdinPayload?.includes(turn));
      assert.ok(!cli.args.join(' ').includes(turn));
    } else assert.ok(cli.args.at(-1)?.includes(turn));
  }
});

test('native fallback creation tools use the active turn locale', async t => {
  const { server, providers, send, store, projectId, canvasId, session } = await fixture(t);
  const runtime = server.agentRuntime;
  t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
    if (request.responseFormat) return { modelId: 'test', content: JSON.stringify({
      entities: [{ name: 'Kai', kind: 'character' }], shots: [{ scene: 'Rain' }],
    }) };
    await runtime.executeNativeTool(session, 'add_node', { type: 'director', prompt: 'Rain' });
    await runtime.executeNativeTool(session, 'extract_entities', { text: 'Kai', createCharacterNodes: true });
    for (const id of ['single', 'batch']) {
      await store.addNode(projectId, canvasId, { id, type: 'script', data: { prompt: 'Rain' } });
    }
    await runtime.executeNativeTool(session, 'run_node', { nodeId: 'single' });
    await runtime.executeNativeTool(session, 'run_workflow', { nodeIds: ['batch'] });
    return { modelId: 'test', content: 'ok' };
  });
  const response = await send({ content: 'Add a director and character views', locale: 'ja-JP', selectedNodeIds: [] });
  assert.equal(response.status, 200);
  const { nodes } = await store.getCanvas(projectId, canvasId);
  assert.deepEqual(nodes.slice(2, 4).map(n => n.data.label), ['AI監督', 'キャラクター三面図 · Kai']);
  assert.deepEqual(nodes.slice(4).map(n => n.data.scriptShots?.[0].title), ['カット 1', 'カット 1']);
});

for (const { id, preference, system, locale, director, shot, views } of creationCases) {
  test('scoped CLI Agent MCP prefers the turn over the request header ' + id, async t => {
    mockSystemLanguage(t, system);
    const { server, providers, send, projectId, canvasId, store } = await fixture(t);
    if (preference) await providers.updateUserSettings({ locale: preference });
    const runtime = server.agentRuntime;
    const session = await runtime.createSession(projectId, { agentId: 'codex', canvasId });
    const cli = runtime as unknown as { runLocalCliTurn: typeof runtime['runLocalCliTurn'] };
    let result;
    t.mock.method(cli, 'runLocalCliTurn', async (...args: Parameters<typeof cli.runLocalCliTurn>) => {
      const url = new URL(args[4]);
      const response = await server.app.request(url.pathname + url.search, {
        method: 'POST', headers: { 'content-type': 'application/json', 'accept-language': 'ja-JP' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'opentv_add_node', arguments: { projectId, canvasId, type: 'director' } } }),
      });
      result = await response.json();
    });
    assert.equal((await send({ content: 'Add a director', locale, selectedNodeIds: [] }, session.id)).status, 200);
    assert.equal((await store.getCanvas(projectId, canvasId)).nodes.at(-1)?.data.label, director, JSON.stringify(result));
  });

  test('native creation tools ' + id, async t => {
    mockSystemLanguage(t, system);
    const { server, providers, send, store, projectId, canvasId, session } = await templateFixture(t);
    if (preference) await providers.updateUserSettings({ locale: preference });
    const call = (tool: string, args: Record<string, unknown>) => server.agentRuntime.executeNativeTool(session, tool, args);
    let templateId = '';
    t.mock.method(providers, 'generateText', async (request: TextGenerationRequest) => {
      if (request.responseFormat) return { modelId: 'test', content: JSON.stringify({
        entities: [{ name: 'Kai', kind: 'character' }], shots: [{ scene: 'Rain' }],
      }) };
      await call('create_canvas_node', { type: 'director' });
      await call('create_canvas_node', { type: 'director', title: 'Night train' });
      await call('add_node', { type: 'director' });
      await call('extract_entities', { text: 'Kai', createCharacterNodes: true });
      for (const id of ['single', 'batch']) {
        await store.addNode(projectId, canvasId, { id, type: 'script', data: { prompt: 'Rain' } });
      }
      await call('run_node', { nodeId: 'single' });
      await call('run_workflow', { nodeIds: ['batch'] });
      await call('batch_build_workflow', { nodes: [{ type: 'director' }, { type: 'director', label: 'Night train' }] });
      await call('create_story_entity', { kind: 'prop', name: '', description: 'Train' });
      const created = await call('instantiate_template', { templateId: 'tpl-short-drama-9x16' }) as { canvasId: string };
      templateId = created.canvasId;
      return { modelId: 'test', content: 'ok' };
    });
    assert.equal((await send({ selectedNodeIds: [] })).status, 200);
    const { nodes } = await store.getCanvas(projectId, canvasId);
    await t.test('create_canvas_node', () => assert.deepEqual(nodes.slice(2, 4).map(n => n.data.label), [director, 'Night train']));
    await t.test('add_node', () => assert.equal(nodes[4].data.label, director));
    await t.test('extract_entities', () => assert.equal(nodes[5].data.label, views + ' · Kai'));
    await t.test('run_node', () => assert.equal(nodes[6].data.scriptShots?.[0].title, shot + ' 1'));
    await t.test('run_workflow', () => assert.equal(nodes[7].data.scriptShots?.[0].title, shot + ' 1'));
    await t.test('batch_build_workflow', () => assert.deepEqual(nodes.slice(8).map(n => n.data.label), [director, 'Night train']));
    await t.test('create_story_entity', async () => {
      assert.equal((await store.getProject(projectId)).entities?.at(-1)?.name, turnLanguage(locale).copy.untitled);
    });
    await t.test('instantiate_template', async () => {
      const graph = await store.getCanvas(projectId, templateId);
      assert.equal(graph.nodes.find(n => n.type === 'director')?.data.label, director);
    });
  });
}
