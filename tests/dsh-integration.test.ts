import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPlugin } from '../integrations/dsh/build.ts';
import {
  integrationConfig,
  integrationPatch,
  studioOrigin,
} from '../integrations/dsh/config.ts';
import {
  buildDshHeadlessArgs,
  parseDshOutputLine,
  recoverDshToolArguments,
} from '../server/agents/dsh-recovery.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

describe('DSH Recovery Helper (server/agents/dsh-recovery.ts)', () => {
  it('recovers valid JSON objects directly', () => {
    const parsed = recoverDshToolArguments('{"projectId":"proj-1","durationSec":5,"nested":{"ok":true}}');
    assert.deepEqual(parsed, {
      projectId: 'proj-1',
      durationSec: 5,
      nested: { ok: true },
    });
  });

  it('recovers JSON with trailing commas while preserving commas in strings', () => {
    const raw = `{
      "prompt": "Rainy neon alley, wet asphalt, 35mm lens",
      "tags": ["短剧", "悬疑",],
      "durationSec": 5,
    }`;
    const parsed = recoverDshToolArguments(raw);
    assert.deepEqual(parsed, {
      prompt: 'Rainy neon alley, wet asphalt, 35mm lens',
      tags: ['短剧', '悬疑'],
      durationSec: 5,
    });
  });

  it('recovers JSON wrapped in markdown fences and with unescaped newlines inside strings', () => {
    const raw = [
      'Here are the tool arguments:',
      '```json',
      '{',
      '  "type": "image",',
      '  "prompt": "Line one of storyboard',
      'Line two in neon rain",',
      '  "aspectRatio": "9:16",',
      '}',
      '```',
    ].join('\n');

    const parsed = recoverDshToolArguments(raw);
    assert.deepEqual(parsed, {
      type: 'image',
      prompt: 'Line one of storyboard\nLine two in neon rain',
      aspectRatio: '9:16',
    });
  });

  it('recovers partial key=value outputs and double-encoded JSON strings', () => {
    const kv = recoverDshToolArguments(
      'projectId="drama-01", aspectRatio="9:16", durationSec=6, autoRun=true',
    );
    assert.deepEqual(kv, {
      projectId: 'drama-01',
      aspectRatio: '9:16',
      durationSec: 6,
      autoRun: true,
    });

    const doubleEncoded = recoverDshToolArguments('"{\\"nodeId\\":\\"n-1\\",\\"fps\\":24}"');
    assert.deepEqual(doubleEncoded, { nodeId: 'n-1', fps: 24 });
  });

  it('returns null safely for malformed or non-object inputs', () => {
    assert.equal(recoverDshToolArguments(''), null);
    assert.equal(recoverDshToolArguments('   '), null);
    assert.equal(recoverDshToolArguments('[1, 2, 3]'), null);
    assert.equal(recoverDshToolArguments('"just a string"'), null);
    assert.equal(recoverDshToolArguments('totally malformed output without structure'), null);
    assert.equal(recoverDshToolArguments('{broken: [json'), null);
  });

  it('preserves bare JSON spelling and keeps protocol events and bare errors separate', () => {
    const body = '{"canvasId": "canvas-2-2474", "nodeIds":["image","video","editor"]}';
    assert.deepEqual(parseDshOutputLine(body), { kind: 'delta', text: body + '\n', snapshot: true });
    assert.equal(parseDshOutputLine('{"event":"heartbeat"}').kind, 'ignore');
    assert.equal(parseDshOutputLine('{"type":"unknown","text":"internal"}').kind, 'ignore');
    assert.deepEqual(parseDshOutputLine('{"error":{"message":"failed"}}'), { kind: 'error', text: 'failed' });
  });

  it('parses plain text deltas, JSON delta/tool/error events, and ignores noise', () => {
    assert.deepEqual(parseDshOutputLine('   '), { kind: 'ignore' });
    assert.deepEqual(parseDshOutputLine('[dsh] boot profile web ready'), { kind: 'ignore' });
    assert.deepEqual(parseDshOutputLine('{"type":"heartbeat"}'), { kind: 'ignore' });

    const plainDelta = parseDshOutputLine('Generating 3-shot cyberpunk storyboard...');
    assert.deepEqual(plainDelta, {
      kind: 'delta',
      text: 'Generating 3-shot cyberpunk storyboard...\n',
    });

    const jsonDelta = parseDshOutputLine(
      JSON.stringify({ type: 'assistant.delta', delta: '分镜拆解完成' }),
    );
    assert.deepEqual(jsonDelta, { kind: 'delta', text: '分镜拆解完成' });

    const toolStart = parseDshOutputLine(
      JSON.stringify({
        type: 'tool.call',
        callId: 'call-1',
        toolName: 'mcp__opentv__opentv_add_node',
        arguments: '{"type":"video","durationSec":5,}',
      }),
    );
    assert.equal(toolStart.kind, 'tool');
    assert.deepEqual(toolStart.toolCall, {
      id: 'call-1',
      name: 'mcp__opentv__opentv_add_node',
      arguments: { type: 'video', durationSec: 5 },
      status: 'running',
    });

    const toolResult = parseDshOutputLine(
      JSON.stringify({
        type: 'tool.result',
        callId: 'call-1',
        toolName: 'mcp__opentv__opentv_add_node',
        output: { nodeId: 'node-42' },
      }),
    );
    assert.equal(toolResult.kind, 'tool');
    assert.equal(toolResult.toolCall?.status, 'completed');
    assert.ok(toolResult.toolCall?.resultSummary?.includes('node-42'));

    const errEv = parseDshOutputLine(
      JSON.stringify({ type: 'turn.failed', error: { message: 'Model quota exceeded' } }),
    );
    assert.deepEqual(errEv, { kind: 'error', text: 'Model quota exceeded' });

    const plainTool = parseDshOutputLine(
      'Calling tool mcp__opentv__opentv_run_workflow(projectId="p1", concurrency=2)',
    );
    assert.equal(plainTool.kind, 'tool');
    assert.equal(plainTool.toolCall?.name, 'mcp__opentv__opentv_run_workflow');
    assert.deepEqual(plainTool.toolCall?.arguments, { projectId: 'p1', concurrency: 2 });
  });

  it('builds real dsh headless args with optional OPENTV_DSH_PROFILE and patch overrides', () => {
    const basic = buildDshHeadlessArgs({
      prompt: 'Create a 3-shot short drama',
      env: {},
    });
    assert.deepEqual(basic, ['--profile', 'headless', 'Create a 3-shot short drama']);

    const overridden = buildDshHeadlessArgs({
      prompt: 'Build motion comic',
      mode: 'plan',
      model: 'deepseek-v4.1-flash',
      mcpUrl: 'http://127.0.0.1:41730/mcp',
      env: {
        OPENTV_DSH_PROFILE: 'opentv-custom',
        OPENTV_DSH_PATCH: '/tmp/custom.patch.yml',
      },
    });
    assert.deepEqual(overridden.slice(0, 4), [
      '--profile',
      'opentv-custom',
      '--patch',
      '/tmp/custom.patch.yml',
    ]);
    assert.ok(overridden[4]?.includes('mode=plan'));
    assert.ok(overridden[4]?.includes('model=deepseek-v4.1-flash'));
    assert.ok(overridden[4]?.includes('Build motion comic'));
  });
});

describe('DSH Integration Config & Patch (integrations/dsh/config.ts)', () => {
  it('validates loopback-only studioOrigin strictly', () => {
    assert.equal(studioOrigin('http://127.0.0.1:41730'), 'http://127.0.0.1:41730');
    assert.equal(studioOrigin('http://localhost:41730'), 'http://localhost:41730');
    assert.equal(studioOrigin('http://[::1]:41730'), 'http://[::1]:41730');

    const rejected = [
      '',
      'https://127.0.0.1:41730',
      'http://example.com:41730',
      'http://192.168.1.10:41730',
      'http://user:pass@127.0.0.1:41730',
      'http://127.0.0.1:41730/api',
      'http://127.0.0.1:41730/',
      'http://127.0.0.1:41730?hostChrome=1',
      'http://127.0.0.1:41730#hash',
      'javascript:alert(1)',
    ];
    for (const bad of rejected) {
      assert.throws(() => studioOrigin(bad), /studioOrigin/i, `Expected rejection for "${bad}"`);
    }
  });

  it('computes default integrationConfig paths and ports', () => {
    const cfg = integrationConfig(REPO_ROOT, { HOME: '/tmp/fake-home' });
    assert.equal(cfg.home, path.resolve('/tmp/fake-home', '.opentv-dsh'));
    assert.equal(cfg.port, 41730);
    assert.equal(cfg.dshPort, 3085);
    assert.equal(cfg.projectsDir, path.resolve('/tmp/fake-home', 'OpenTVProjects'));
    assert.equal(cfg.studioOrigin, 'http://127.0.0.1:41730');
    assert.equal(cfg.plugin, path.join(REPO_ROOT, 'integrations', 'dsh', 'dist', 'plugin'));
    assert.equal(cfg.patch, path.resolve('/tmp/fake-home', '.opentv-dsh', 'opentv.patch.yml'));
  });

  it('emits valid patch YAML and deduplicates existing action-card modules', () => {
    const cfg = integrationConfig(REPO_ROOT, { HOME: '/tmp/fake-home' });

    const fullYaml = integrationPatch(cfg, '/usr/local/bin/node');
    assert.ok(fullYaml.includes('- insert:'));
    assert.ok(fullYaml.includes('id: opentv-workspace'));
    assert.ok(fullYaml.includes('id: action-cards'));
    assert.ok(fullYaml.includes('id: client-ui-action-cards'));
    assert.ok(fullYaml.includes('studioOrigin: "http://127.0.0.1:41730"'));

    const partialDedup = integrationPatch(cfg, '/usr/local/bin/node', ['action-cards']);
    assert.ok(!partialDedup.includes('id: action-cards'));
    assert.ok(partialDedup.includes('id: client-ui-action-cards'));
    assert.ok(partialDedup.includes('id: opentv-workspace'));

    const fullDedup = integrationPatch(cfg, '/usr/local/bin/node', [
      '@deepseek-ai/dsh-action-cards',
      '@deepseek-ai/dsh-client-ui-action-cards',
    ]);
    assert.ok(!fullDedup.includes('id: action-cards'));
    assert.ok(!fullDedup.includes('id: client-ui-action-cards'));
    assert.ok(fullDedup.includes('id: opentv-workspace'));
  });
});

describe('DSH Cordis Plugin Build (integrations/dsh/build.ts)', () => {
  const tempDirs: string[] = [];

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('compiles server and client bundles cleanly with window.__ModuleLoader__ wrapper', async () => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-build-'));
    tempDirs.push(tempOut);

    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });

    assert.ok(existsSync(result.serverEntry), 'dist/plugin/lib/index.js should exist');
    assert.ok(existsSync(result.clientEntry), 'dist/plugin/lib/client.js should exist');
    assert.ok(existsSync(path.join(tempOut, 'package.json')), 'package.json should be copied');
    assert.ok(existsSync(path.join(tempOut, 'style.css')), 'style.css should be copied');
    assert.ok(existsSync(path.join(tempOut, 'README.md')), 'README.md should be copied');
    assert.ok(existsSync(path.join(tempOut, 'LICENSE')), 'LICENSE should be copied');

    const serverCode = await readFile(result.serverEntry, 'utf8');
    assert.ok(serverCode.includes('@deepseek-ai/dsh-mcp-client'), 'server bundle keeps mcp-client external');
    assert.ok(serverCode.includes('/opentv-dsh/status'), 'server bundle registers status endpoint');
    assert.ok(serverCode.includes('/opentv-dsh/projects'), 'server bundle registers projects proxy endpoint');
    assert.ok(serverCode.includes('/opentv-dsh/templates'), 'server bundle registers templates endpoint');
    assert.ok(serverCode.includes('/opentv-dsh/ui-events'), 'server bundle registers ui-events SSE endpoint');
    assert.ok(serverCode.includes('opentv_dsh_open_panel'), 'server bundle registers DSH-native panel control tool');
    assert.ok(serverCode.includes('opentv_dsh_quick_brief'), 'server bundle registers 10s quick brief card tool');
    assert.ok(serverCode.includes('opentv_dsh_storyboard_review'), 'server bundle registers storyboard approval card tool');
    assert.ok(serverCode.includes('opentv_dsh_pick_take'), 'server bundle registers 2x2 take/camera picker card tool');
    assert.ok(serverCode.includes('/opentv-dsh/card-submit'), 'server bundle registers card-submit route');
    assert.ok(serverCode.includes('/opentv-dsh/live-progress'), 'server bundle registers live-progress proxy route');
    assert.ok(serverCode.includes('ui:opentv-dsh-studio-cards'), 'server bundle registers DSH systemPrompt guidance');
    assert.ok(serverCode.includes('OPENTV_HOST'), 'server bundle marks MCP stdio child with OPENTV_HOST=dsh');
    assert.ok(serverCode.includes('opentv'), 'server bundle wires opentv mcp serverName');

    const clientCode = await readFile(result.clientEntry, 'utf8');
    assert.ok(
      clientCode.startsWith(
        'window.__ModuleLoader__.load({id:"opentv-dsh",factory:(require)=>{var module={exports:{}};var exports=module.exports;',
      ),
      'client bundle starts with __ModuleLoader__ CJS wrapper',
    );
    assert.ok(
      clientCode.trimEnd().endsWith('return module.exports;}});'),
      'client bundle closes __ModuleLoader__ wrapper cleanly',
    );
    assert.ok(clientCode.includes('hostChrome'), 'client bundle opens OpenDesign TV iframe with hostChrome=1');
    assert.ok(clientCode.includes('sidebar.panellist'), 'client bundle wires sidebar.panellist slot');
    assert.ok(clientCode.includes('sidebar.right.pane.tab'), 'client bundle wires sidebar.right.pane.tab slot');
    assert.ok(
      clientCode.includes('conversation.session.header.actions'),
      'client bundle wires conversation.session.header.actions slot',
    );
    assert.ok(
      clientCode.includes('opentv:studio-ready'),
      'client bundle dispatches opentv:studio-ready event on iframe load',
    );
    assert.ok(
      clientCode.includes('/opentv-dsh/ui-events'),
      'client bundle subscribes to /opentv-dsh/ui-events for agent panel control',
    );
    assert.ok(
      clientCode.includes('一键复刻并在右屏打开画布'),
      'client bundle includes polished TemplateRecommendationCard CTA',
    );
  });

  it('starts a separate embedded Studio when desktop authentication protects the selected port', async t => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-auth-'));
    tempDirs.push(tempOut);
    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });
    const plugin = await import(pathToFileURL(result.serverEntry).href);
    t.mock.method(globalThis, 'fetch', async () => Response.json(
      { ok: true, pid: 1234, version: '0.1.4' }, { headers: { 'X-OpenTV-Auth': 'required' } },
    ));
    // Stop before launching the child or connecting to a real MCP client.
    const ctx = { logger: () => ({ info(message: string) { throw new Error(message); } }) };
    await assert.rejects(plugin.apply(ctx, { root: REPO_ROOT, port: 41730 }),
      /Starting OpenTV server at http:\/\/127\.0\.0\.1:0 /);
  });

  it('isolates DSH when the listener serves another project directory', async t => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-root-'));
    tempDirs.push(tempOut);
    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });
    const plugin = await import(pathToFileURL(result.serverEntry).href);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, projectsDir: path.join(tempOut, 'other') }));
    const ctx = { logger: () => ({ info(message: string) { throw new Error(message); } }) };
    const open = () => plugin.apply(ctx, { root: REPO_ROOT, projectsDir: path.join(tempOut, '本地 projects') });
    await assert.rejects(open(), /Starting OpenTV server at http:\/\/127\.0\.0\.1:0 /);
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    await assert.rejects(open(), /Starting OpenTV server at http:\/\/127\.0\.0\.1:0 /);
  });

  it('registers all 5 native DSH Cordis UI slots and right-pane workflows on a mock ctx', async () => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-slots-'));
    tempDirs.push(tempOut);

    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });
    const clientCode = await readFile(result.clientEntry, 'utf8');

    let loadedModule: {
      name: string;
      inject: string[];
      OPENTV_TEMPLATE_ACTION: string;
      apply: (ctx: Record<string, unknown>) => void;
      buildStudioIframeUrl: (
        origin: string,
        theme: 'dark' | 'light',
        deepLink?: { projectId?: string; templateId?: string; page?: string; clone?: boolean } | null,
      ) => string;
    } | null = null;

    const messages: string[] = [];
    const frame = { contentWindow: { postMessage: (data: { type: string }) => messages.push(data.type) } };
    const fakeWindow = {
      dispatchEvent: (event: Event) => messages.push(event.type),
      __ModuleLoader__: {
        load: ({
          id,
          factory,
        }: {
          id: string;
          factory: (req: (spec: string) => unknown) => unknown;
        }) => {
          assert.equal(id, 'opentv-dsh');
          loadedModule = factory((spec: string) => {
            if (spec === 'react') {
              return {
                default: { Fragment: Symbol('Fragment') },
                Fragment: Symbol('Fragment'),
                useEffect: () => undefined,
                useRef: () => ({ current: null }),
                useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
              };
            }
            if (spec === 'react/jsx-runtime') {
              return {
                Fragment: Symbol('Fragment'),
                jsx(type: string, props: { ref: { current: typeof frame }; onLoad: () => void }) {
                  if (type === 'iframe') {
                    props.ref.current = frame;
                    props.onLoad();
                  }
                  return null;
                },
                jsxs: () => null,
              };
            }
            if (spec === '@deepseek-ai/dsh-client-ui-sidebar-right') {
              return {
                useTabInfo: () => ({
                  tab: {
                    visible: true,
                    navigation: { params: { projectId: 'proj-tab-1' } },
                  },
                }),
              };
            }
            throw new Error(`Unexpected require: ${spec}`);
          }) as typeof loadedModule;
        },
      },
    };

    const evaluateClient = new Function('window', clientCode);
    evaluateClient(fakeWindow);
    assert.ok(loadedModule, 'client bundle should register exports via __ModuleLoader__');
    const clientExports = loadedModule as Record<string, any>;

    for (const visible of [false, true]) {
      clientExports.OpenTvStudioPane({ useTabInfo: () => ({ tab: { visible } }) });
      assert.deepEqual(messages.splice(0), visible
        ? ['opentv:visibility', 'opentv:theme', 'opentv:studio-ready']
        : ['opentv:visibility', 'opentv:studio-ready']);
    }

    // Verify buildStudioIframeUrl supports projectId, canvasId, templateId, page, clone & loopback guard.
    assert.equal(
      clientExports.buildStudioIframeUrl('http://127.0.0.1:41730', 'dark', {
        projectId: 'proj-1',
        canvasId: 'canvas-2',
        page: 'storyboard',
      }),
      'http://127.0.0.1:41730/?hostChrome=1&theme=dark&projectId=proj-1&canvasId=canvas-2&page=storyboard',
    );
    assert.equal(
      clientExports.buildStudioIframeUrl('http://evil.example.com:9999', 'light', {
        templateId: 'tpl-short-drama-9x16',
        clone: true,
      }),
      'http://127.0.0.1:41730/?hostChrome=1&theme=light&templateId=tpl-short-drama-9x16&clone=1',
    );

    const slotInjected: string[] = [];
    const registeredSlots: Array<{
      descriptor: {
        name: string;
        id?: string;
        key?: string;
        order?: number;
        label?: string;
        inject?: (...args: unknown[]) => Record<string, unknown>;
      };
      component: unknown;
    }> = [];
    const registeredRightTabs: Array<{
      id: string;
      kind: string;
      title: () => string;
      guide?: Array<{ id: string; order?: number; title: () => string; description: () => string }>;
    }> = [];
    const registeredActionCards: Array<{
      action: string;
      locale: string;
      Body: unknown;
    }> = [];
    const openTabCalls: Array<{ kind: string; options?: Record<string, unknown> }> = [];
    const startSessionCalls: Array<Record<string, unknown> | undefined> = [];
    const disposeListeners: Array<() => void> = [];
    let effectCalls = 0;
    let disposedCount = 0;

    const mockCtx = {
      effect: (cb: () => (() => void) | void) => {
        effectCalls += 1;
        const cleanup = cb();
        return () => {
          if (typeof cleanup === 'function') cleanup();
        };
      },
      slots: {
        inject: (slotName: string, cb: () => (() => void) | void) => {
          slotInjected.push(slotName);
          const cleanup = cb();
          return () => {
            if (typeof cleanup === 'function') cleanup();
          };
        },
        register: (
          descriptor: (typeof registeredSlots)[number]['descriptor'],
          component: unknown,
        ) => {
          registeredSlots.push({ descriptor, component });
          return () => {
            disposedCount += 1;
          };
        },
      },
      sidebarRightTabs: {
        register: (tab: (typeof registeredRightTabs)[number]) => {
          registeredRightTabs.push(tab);
          return () => {
            disposedCount += 1;
          };
        },
      },
      sidebarRight: {
        openTab: async (kind: string, options?: Record<string, unknown>) => {
          openTabCalls.push({ kind, options });
        },
      },
      uiWorkspace: {
        startSession: async (options?: Record<string, unknown>) => {
          startSessionCalls.push(options);
          return 'session-fresh-1';
        },
      },
      actionCards: {
        register: (entry: (typeof registeredActionCards)[number]) => {
          registeredActionCards.push(entry);
          return () => {
            disposedCount += 1;
          };
        },
      },
      on: (event: string, listener: () => void) => {
        if (event === 'dispose') disposeListeners.push(listener);
      },
    };

    clientExports.apply(mockCtx);

    // 1. sidebar.panellist
    assert.ok(slotInjected.includes('sidebar.panellist'));
    const panelEntry = registeredSlots.find((s) => s.descriptor.name === 'sidebar.panellist');
    assert.ok(panelEntry);
    assert.equal(panelEntry.descriptor.id, 'opentv');
    assert.equal(panelEntry.descriptor.order, -90);
    assert.equal(panelEntry.descriptor.label, BRAND.displayName);

    // 2. main dashboard
    assert.ok(slotInjected.includes('main'));
    const mainEntry = registeredSlots.find((s) => s.descriptor.name === 'main');
    assert.ok(mainEntry);
    assert.equal(mainEntry.descriptor.key, 'opentv');
    assert.equal(typeof mainEntry.descriptor.inject, 'function');

    // 3. sidebarRightTabs + sidebar.right.pane.tab
    assert.ok(effectCalls >= 1, 'should register sidebarRightTabs via ctx.effect');
    assert.equal(registeredRightTabs.length, 1);
    assert.equal(registeredRightTabs[0]?.id, 'opentv.studio');
    assert.equal(registeredRightTabs[0]?.kind, 'opentv-studio');
    assert.equal(registeredRightTabs[0]?.title(), BRAND.displayName);
    assert.equal(registeredRightTabs[0]?.guide?.[0]?.id, 'studio');

    assert.ok(slotInjected.includes('sidebar.right.pane.tab'));
    const paneEntry = registeredSlots.find((s) => s.descriptor.name === 'sidebar.right.pane.tab');
    assert.ok(paneEntry);
    assert.equal(paneEntry.descriptor.key, 'opentv.studio');
    assert.deepEqual(paneEntry.descriptor.inject?.('sess-42'), { sessionId: 'sess-42' });

    // 4. conversation.session.header.actions
    assert.ok(slotInjected.includes('conversation.session.header.actions'));
    const headerEntry = registeredSlots.find(
      (s) => s.descriptor.name === 'conversation.session.header.actions',
    );
    assert.ok(headerEntry);
    assert.equal(headerEntry.descriptor.id, 'opentv.studio.toggle');

    // 5. actionCards
    assert.equal(registeredActionCards.length, 1);
    assert.equal(registeredActionCards[0]?.action, clientExports.OPENTV_TEMPLATE_ACTION);
    assert.equal(registeredActionCards[0]?.locale, 'opentvTemplateRecommendations');
    assert.equal(typeof registeredActionCards[0]?.Body, 'function');

    // 6. Native inline chat tool.call.toolview renderers (10 OpenTV & DSH tools)
    const toolViewKeys = new Set(
      registeredSlots
        .filter((s) => s.descriptor.name === 'tool.call.toolview')
        .map((s) => s.descriptor.key),
    );
    for (const expectedKey of [
      'mcp__opentv__opentv_run_node',
      'mcp__opentv__opentv_stitch_video',
      'mcp__opentv__opentv_run_workflow',
      'mcp__opentv__opentv_local_h3_status',
      'mcp__opentv__opentv_build_3d_sculta',
      'mcp__opentv__opentv_render_3d_views',
      'opentv_dsh_quick_brief',
      'opentv_dsh_storyboard_review',
      'opentv_dsh_pick_take',
      'opentv_dsh_open_panel',
    ]) {
      assert.ok(toolViewKeys.has(expectedKey), `Expected tool.call.toolview renderer for ${expectedKey}`);
    }

    // Registers standby fallback shell.overlay (renders null unless native sidebarRight is absent).
    assert.equal(
      registeredSlots.some((s) => s.descriptor.name === 'shell.overlay'),
      true,
    );

    // Test dashboard injected actions: openProject, openTemplate, begin
    const injected = mainEntry.descriptor.inject!() as {
      begin: (prompt: string, extra?: { templateId?: string; clone?: boolean }) => Promise<void>;
      openConversation: (sessionId?: string) => Promise<void>;
      openProject: (projectId: string) => Promise<void>;
      openTemplate: (templateId: string, clone?: boolean) => Promise<void>;
    };

    await injected.openProject('proj-99');
    assert.equal(startSessionCalls.length, 1);
    assert.deepEqual(openTabCalls[0], {
      kind: 'opentv-studio',
      options: {
        params: { projectId: 'proj-99' },
        focus: true,
        sessionId: 'session-fresh-1',
      },
    });

    await injected.openTemplate('tpl-short-drama-9x16', true);
    assert.deepEqual(openTabCalls[1], {
      kind: 'opentv-studio',
      options: {
        params: { templateId: 'tpl-short-drama-9x16', clone: true },
        focus: true,
        sessionId: 'session-fresh-1',
      },
    });

    await injected.begin('雨夜便利店悬疑短剧', { templateId: 'tpl-short-drama-9x16', clone: true });
    assert.equal(startSessionCalls[2]?.prompt, '雨夜便利店悬疑短剧');
    assert.deepEqual(openTabCalls[2], {
      kind: 'opentv-studio',
      options: {
        params: { templateId: 'tpl-short-drama-9x16', clone: true },
        focus: true,
        sessionId: 'session-fresh-1',
      },
    });

    // Trigger dispose cleanup
    for (const fn of disposeListeners) fn();
    assert.ok(disposedCount >= 5, `Expected all slot/tab/card disposers to run, got ${disposedCount}`);
  });
});
