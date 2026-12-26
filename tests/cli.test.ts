import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import childProcess, { execFile, type SpawnOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { CLI_EXIT, getBoolFlag, getNumberFlag, getStringFlag, getStringListFlag, parseArgv } from '../cli/args.ts';
import { CliClient } from '../cli/client.ts';
import { PROJECT_BINDING_FILENAME, readProjectBinding } from '../cli/context.ts';
import { isDirectCliEntry, runCli, writeAll } from '../cli/index.ts';
import { buildStudioUrl, discoverDesktopAppPath, spawnDesktopDetached } from '../cli/open.ts';
import { checkClientUpdate, compareSemver, getDesktopDownloadUrl, parseUpdateManifestYaml } from '../cli/update-check.ts';
import { createServer } from '../server/index.ts';
import { selectQuickVoice } from '../server/projects/account-models.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { eventBus } from '../server/events.ts';
import {
  buildManagedCliPosixShim,
  buildManagedCliWindowsCmdShim,
  installManagedCliShim,
  shouldSyncCliShimOnStartup,
} from '../server/mcp/cli-shim.ts';
import { symlink } from 'node:fs/promises';
import { writeRuntimeState } from '../server/mcp/runtime-state.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import { rawProcessEnv } from '../server/providers/store.ts';

const execFileAsync = promisify(execFile);
const cliEntry = path.resolve(import.meta.dirname, '../cli/index.ts');

function cliProcess(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return execFileAsync(process.execPath, ['--experimental-strip-types', cliEntry, ...args], {
    cwd, maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
    env: {
      HOME: cwd, USERPROFILE: cwd,
      AMR_HOME: path.join(cwd, 'amr'), OPENTV_VELA_BIN: path.join(cwd, 'no-vela'),
      OPENTV_TELEMETRY: '0', OPENTV_PRISM_ENV: 'off', ...env,
    },
  });
}

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
  'base64',
);

describe('OpenDesign TV CLI (opentv)', () => {
  it('OPEND-7549: prefers the model default, respects custom BYOK IDs and never replaces a prior voice', () => {
    const model: ModelDescriptor = {
      id: 'custom-tts', providerId: 'byok', providerKind: 'openai-compatible',
      modality: 'audio', name: 'Speech', displayName: 'Speech', costTier: 'standard',
      categories: ['TEXT-TO-SPEECH'], capabilities: { voices: ['first', 'preferred'], defaultVoice: 'preferred' },
    };
    assert.equal(selectQuickVoice(model, {}), 'preferred');
    assert.equal(selectQuickVoice(model, { voiceId: 'first' }), 'first');
    assert.throws(() => selectQuickVoice(model, { voiceId: 'other' }), /other.*first.*preferred/);
    assert.equal(selectQuickVoice(model, { voiceSource: 'unconfirmed' }), undefined);
    const custom = { ...model, capabilities: {} };
    assert.equal(selectQuickVoice(custom, { voiceId: 'custom-id' }), 'custom-id');
    assert.equal(selectQuickVoice(custom, {}), undefined);
  });

  for (const command of ['model', 'template']) {
    it(`OPEND-7538: pipes the full ${command} list JSON through the CLI process`, async t => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'opentv-pipe-'));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const templatesPath = path.join(cwd, 'templates.json');
      const configPath = path.join(cwd, 'config.json');
      const prompt = '大画布🎬'.repeat(100_000);
      if (command === 'template') {
        await writeFile(templatesPath, JSON.stringify([{ id: 'large', nodes: [{ data: { prompt } }], edges: [] }]));
      } else {
        const catalog = createHttpServer((_req, res) => {
          res.end(JSON.stringify({ data: [{ model: 'large-image', type: 'image', displayName: prompt }] }));
        });
        await new Promise<void>(resolve => catalog.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise<void>(resolve => catalog.close(() => resolve())));
        const addr = catalog.address();
        assert.ok(addr && typeof addr === 'object');
        await writeFile(configPath, JSON.stringify({ providers: [
          { id: 'atlascloud', kind: 'atlascloud', enabled: true, baseUrl: `http://127.0.0.1:${addr.port}` },
          { id: 'opendesign-account', kind: 'opendesign-account', enabled: false },
        ] }));
      }
      const args = command === 'model' ? ['model', 'list', '--modality', 'image'] : ['template', 'list'];
      const { stdout } = await cliProcess(cwd, [...args, '--local'], {
        OPENTV_TEMPLATES_PATH: templatesPath, OPENTV_CONFIG_PATH: configPath,
      });
      t.diagnostic(`${command} list stdout: ${Buffer.byteLength(stdout)} bytes`);
      const { ok, data } = JSON.parse(stdout);
      assert.equal(ok, true);
      assert.ok(Buffer.byteLength(stdout) > 200 * 1024);
      if (command === 'template') {
        assert.equal(data.templates[0].nodes[0].data.prompt, prompt);
        assert.equal(data.templates.length, data.totalCount);
      } else {
        assert.equal(data.models.find((model: ModelDescriptor) => model.id === 'large-image')?.displayName, prompt);
      }
      assert.ok(stdout.endsWith('\n'));
    });
  }

  it('OPEND-7538: waits for backpressure and tolerates only broken pipes', async () => {
    const stream = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { setImmediate(done); } });
    let drained = false;
    stream.once('drain', () => { drained = true; });
    await writeAll(stream, 'large');
    assert.equal(drained, true);
    for (const code of ['EPIPE', 'ENOSPC']) {
      const broken = new Writable({
        highWaterMark: 1,
        write(_chunk, _encoding, done) { done(Object.assign(new Error(code), { code })); },
      });
      if (code === 'EPIPE') await writeAll(broken, 'early close');
      else await assert.rejects(writeAll(broken, 'no space'), { code });
    }
  });

  it('prefers the current install and discovers historical macOS and Linux locations', async () => {
    const current = BRAND.internal.macBundleBaseName + '.app';
    const find = (platform: NodeJS.Platform, paths: string[]) =>
      discoverDesktopAppPath({ platform, env: {}, exists: candidate => paths.includes(candidate) });
    for (const bundle of BRAND.legacy.macBundleNames) {
      const previous = path.join('/Applications', bundle);
      const user = path.join(os.homedir(), 'Applications', current);
      assert.equal(await find('darwin', [previous]), previous);
      if (bundle !== current) assert.equal(await find('darwin', [previous, user]), user);
    }
    for (const name of BRAND.legacy.displayNames) {
      const previous = path.join('/opt', name, 'opentv');
      const preferred = path.join('/opt', BRAND.displayName, 'opentv');
      assert.equal(await find('linux', [previous]), previous);
      assert.equal(await find('linux', [previous, preferred]), preferred);
    }
  });

  it('launches the desktop GUI without inheriting the CLI shim Node mode', (t) => {
    const parent = t.mock.property(process, 'env');
    parent.env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', OPENTV_LAUNCH_MARKER: 'keep' };
    const calls: Array<{ command: string; env?: NodeJS.ProcessEnv }> = [];
    const mock = t.mock.method(childProcess, 'spawn', (command: string, _args: string[], options: SpawnOptions) => {
      calls.push({ command, env: options.env });
      return { on() {}, unref() {} };
    });
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

    assert.ok(spawnDesktopDetached('OpenTV.exe', [], 'win32'));
    assert.ok(spawnDesktopDetached('opentv', [], 'linux'));
    assert.ok(spawnDesktopDetached('OpenTV.app', [], 'darwin'));
    assert.deepEqual(calls.map(call => call.command), ['OpenTV.exe', 'opentv', 'open']);
    for (const { env } of calls) {
      assert.equal(env?.OPENTV_LAUNCH_MARKER, 'keep');
      assert.equal(env?.ELECTRON_RUN_AS_NODE, undefined);
    }
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
  });

  it('parses flags, short aliases, repeatable refs, inline --json payload, and rejects invalid short flags', () => {
    const parsed = parseArgv([
      'video',
      'Neon alley',
      '-a',
      '9:16',
      '-d',
      '5',
      '-r',
      './a.png,./b.png',
      '--ref',
      './c.png',
      '--no-open',
      '--json',
      '{"extra":true}',
    ]);
    assert.deepEqual(parsed.positionals, ['video', 'Neon alley']);
    assert.equal(getStringFlag(parsed, 'aspect'), '9:16');
    assert.equal(getStringFlag(parsed, 'duration'), '5');
    assert.deepEqual(getStringListFlag(parsed, 'ref'), ['./a.png', './b.png', './c.png']);
    assert.equal(getBoolFlag(parsed, 'open', true), false);
    assert.equal(getStringFlag(parsed, 'json'), '{"extra":true}');

    const boolJson = parseArgv(['status', '--json']);
    assert.equal(getBoolFlag(boolJson, 'json', false), true);

    const negCoords = parseArgv(['node', 'update', 'n1', '--x', '-120', '--y', '-5']);
    assert.equal(getNumberFlag(negCoords, 'x'), -120);
    assert.equal(getNumberFlag(negCoords, 'y'), -5);

    assert.equal(
      buildStudioUrl('http://127.0.0.1:41730', { projectId: 'p1', canvasId: 'c2' }),
      'http://127.0.0.1:41730/projects/p1/canvas/c2',
    );
    assert.equal(
      buildStudioUrl('http://127.0.0.1:41730', { view: 'featured' }),
      'http://127.0.0.1:41730/featured',
    );

    assert.throws(() => parseArgv(['status', '-z']), /Unknown short option/);
  });

  it('supports project binding, canvas DAG authoring, workflow build via stdin, export/import, dry-run review, and tool escape hatch', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-dag-'));
    const projectsRoot = path.join(tmpRoot, 'projects');
    const configPath = path.join(tmpRoot, 'config.json');
    const workDir = path.join(tmpRoot, 'workspace');
    const nestedDir = path.join(workDir, 'sub', 'dir');
    await mkdir(nestedDir, { recursive: true });
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));

    const run = (argv: string[], extra: { cwd?: string; stdinReader?: () => Promise<string> } = {}) =>
      runCli(argv, {
        cwd: extra.cwd ?? workDir,
        forceLocal: true,
        projectsRoot,
        configPath,
        stdinReader: extra.stdinReader,
      });

    // 1. Help & version
    const versionRes = await run(['--version']);
    assert.equal(versionRes.exitCode, CLI_EXIT.OK);
    assert.equal(versionRes.payload?.ok, true);
    assert.equal(typeof versionRes.payload?.version, 'string');

    // 2. Missing project fails cleanly with USAGE exit code
    const noProjRes = await run(['canvas', 'get']);
    assert.equal(noProjRes.exitCode, CLI_EXIT.USAGE);
    assert.equal((noProjRes.payload?.error as { code?: string })?.code, 'PROJECT_REQUIRED');

    // 3. Create project with --use writes .opentv.json
    const created = await run(['project', 'create', 'CLI Drama Test', '--kind', 'short-drama', '--aspect', '9:16', '--use']);
    assert.equal(created.exitCode, CLI_EXIT.OK);
    const createdData = created.payload?.data as {
      project: { id: string; name: string };
      canvas: { id: string };
      binding: { filePath: string; projectId: string };
    };
    const projectId = createdData.project.id;
    assert.ok(projectId);
    assert.equal(existsSync(path.join(workDir, PROJECT_BINDING_FILENAME)), true);

    // 4. Nested subdirectory inherits binding automatically
    const inherited = await readProjectBinding(nestedDir);
    assert.equal(inherited?.binding.projectId, projectId);

    // 5. Batch build workflow from stdin
    const built = await run(['workflow', 'build', '--input', '-'], {
      cwd: nestedDir,
      stdinReader: async () =>
        JSON.stringify({
          nodes: [
            { key: 'premise', type: 'text', label: 'Premise', prompt: 'Rainy cyber street' },
            { key: 'kf1', type: 'image', label: 'Shot 1', prompt: 'Detective under neon rain', aspectRatio: '9:16' },
            { key: 'vid1', type: 'video', label: 'Shot 1 Video', prompt: 'Slow push in', durationSec: 5 },
          ],
          edges: [
            { source: 'premise', target: 'kf1' },
            { source: 'kf1', target: 'vid1', targetHandle: 'first_frame' },
          ],
        }),
    });
    assert.equal(built.exitCode, CLI_EXIT.OK);
    const builtData = built.payload?.data as { idMap: Record<string, string> };
    assert.ok(builtData.idMap.premise);
    assert.ok(builtData.idMap.kf1);
    assert.ok(builtData.idMap.vid1);

    // 6. Canvas summary view is compact and accurate
    const summaryRes = await run(['canvas', 'get', '--summary'], { cwd: nestedDir });
    assert.equal(summaryRes.exitCode, CLI_EXIT.OK);
    const summaryCanvas = (summaryRes.payload?.data as { canvas: { nodeCount: number; edgeCount: number; nodes: unknown[] } }).canvas;
    assert.equal(summaryCanvas.nodeCount, 3);
    assert.equal(summaryCanvas.edgeCount, 2);
    assert.equal(summaryCanvas.nodes.length, 3);

    // 7. Node add, update, edge connect/disconnect, delete
    const addedNode = await run(['node', 'add', '--type', 'text', '--label', 'Extra Note', '--prompt', 'Hello']);
    assert.equal(addedNode.exitCode, CLI_EXIT.OK);
    const extraNodeId = (addedNode.payload?.data as { node: { id: string } }).node.id;

    const updatedNode = await run(['node', 'update', extraNodeId, '--prompt', 'Updated Hello', '--x', '120', '--y', '240']);
    assert.equal(updatedNode.exitCode, CLI_EXIT.OK);

    const connRes = await run(['edge', 'connect', extraNodeId, builtData.idMap.kf1!, '--handle', 'prompt']);
    assert.equal(connRes.exitCode, CLI_EXIT.OK);
    const disconnRes = await run(['edge', 'disconnect', extraNodeId, builtData.idMap.kf1!]);
    assert.equal(disconnRes.exitCode, CLI_EXIT.OK);

    const delRes = await run(['node', 'delete', extraNodeId]);
    assert.equal(delRes.exitCode, CLI_EXIT.OK);

    // 8. Run --dry-run produces cost/readiness review without executing providers
    const dryRunRes = await run(['run', '--all', '--dry-run']);
    assert.equal(dryRunRes.exitCode, CLI_EXIT.OK);
    const dryData = dryRunRes.payload?.data as { dryRun: boolean; review: { rows: unknown[] } };
    assert.equal(dryData.dryRun, true);
    assert.equal(dryData.review.rows.length, 3);

    // 9. Export & import .opentv.zip
    const exportPath = path.join(tmpRoot, 'exported.opentv.zip');
    const expRes = await run(['project', 'export', '--output', exportPath]);
    assert.equal(expRes.exitCode, CLI_EXIT.OK);
    assert.equal(existsSync(exportPath), true);

    const impRes = await run(['project', 'import', exportPath, '--name', 'Imported Drama']);
    assert.equal(impRes.exitCode, CLI_EXIT.OK);
    assert.equal((impRes.payload?.data as { project: { name: string } }).project.name, 'Imported Drama');

    // 10. Universal tool escape hatch & --schema introspection
    const toolList = await run(['tool', 'list', '--query', 'doctor']);
    assert.equal(toolList.exitCode, CLI_EXIT.OK);
    assert.ok(((toolList.payload?.data as { total: number }).total) >= 1);

    const toolSchema = await run(['tool', 'schema', 'opentv_batch_build_workflow']);
    assert.equal(toolSchema.exitCode, CLI_EXIT.OK);
    assert.equal((toolSchema.payload?.data as { name: string }).name, 'opentv_batch_build_workflow');

    const cmdSchema = await run(['workflow', 'build', '--schema']);
    assert.equal(cmdSchema.exitCode, CLI_EXIT.OK);
    assert.equal((cmdSchema.payload?.data as { tool: string }).tool, 'opentv_batch_build_workflow');

    const rawCall = await run(['tool', 'call', 'opentv_list_projects', '--json', '{"limit":5}']);
    assert.equal(rawCall.exitCode, CLI_EXIT.OK);
    assert.ok(Array.isArray((rawCall.payload?.data as { projects: unknown[] }).projects));

    // 11. project unuse removes .opentv.json
    const unuseRes = await run(['project', 'unuse']);
    assert.equal(unuseRes.exitCode, CLI_EXIT.OK);
    assert.equal((unuseRes.payload?.data as { removed: boolean }).removed, true);
    assert.equal(existsSync(path.join(workDir, PROJECT_BINDING_FILENAME)), false);
  });

  it('executes one-liner image, video (first+last frame), and audio generation onto Quick Studio canvas and routes over live HTTP', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-oneliner-'));
    const projectsDir = path.join(tmpRoot, 'projects');
    const cfgDir = path.join(tmpRoot, 'cfg');
    const amrDir = path.join(tmpRoot, 'amr');
    const workDir = path.join(tmpRoot, 'work');
    const runtimePath = path.join(tmpRoot, 'runtime.json');
    await Promise.all([
      mkdir(projectsDir, { recursive: true }),
      mkdir(cfgDir, { recursive: true }),
      mkdir(amrDir, { recursive: true }),
      mkdir(workDir, { recursive: true }),
    ]);
    // Created while HOME is still the real user home so it sits outside Desktop/Downloads/Documents/...
    const externalRoot = await mkdtemp(path.join(os.homedir(), 'opentv-cli-http-outside-'));
    const externalFrame = path.join(externalRoot, 'external-frame.png');
    await writeFile(externalFrame, TINY_PNG_BYTES);

    const prevEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      AMR_HOME: process.env.AMR_HOME,
      OPENTV_VELA_BIN: process.env.OPENTV_VELA_BIN,
      OPENTV_RUNTIME_PATH: process.env.OPENTV_RUNTIME_PATH,
      ATLASCLOUD_API_KEY: process.env.ATLASCLOUD_API_KEY,
      FAL_API_KEY: process.env.FAL_API_KEY,
      WAVESPEED_API_KEY: process.env.WAVESPEED_API_KEY, IMAGINE_API_KEY: rawProcessEnv().IMAGINE_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    t.after(async () => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      clearOpenDesignCaches();
      await rm(tmpRoot, { recursive: true, force: true });
      await rm(externalRoot, { recursive: true, force: true });
    });

    process.env.HOME = tmpRoot;
    process.env.USERPROFILE = tmpRoot;
    process.env.AMR_HOME = amrDir;
    process.env.OPENTV_VELA_BIN = path.join(tmpRoot, 'nonexistent-vela');
    process.env.OPENTV_RUNTIME_PATH = runtimePath;
    delete process.env.ATLASCLOUD_API_KEY;
    delete process.env.FAL_API_KEY;
    delete process.env.WAVESPEED_API_KEY; delete rawProcessEnv().IMAGINE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    clearOpenDesignCaches();

    let apiBaseUrl = '';
    let videoSeq = 0;
    const audioRequests: Array<{ model: string; voice?: string; parameters: { text?: string } }> = [];
    const mockOdServer = createHttpServer(async (req, res) => {
      const urlPath = req.url ?? '';
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (urlPath === '/api/v1/media/models?include_audio=true&expand=schema') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                model: 'nano-banana-3',
                kind: 'image',
                display_name: 'Nano Banana 3',
                enabled: true,
                capabilities: {
                  edits: true,
                  sizes: { values: ['1K'], default: '1K' },
                  profiles: {
                    generations: {
                      profiles: [{ aspect_ratio: '9:16', resolution: '1K' }],
                      default: { aspect_ratio: '9:16', resolution: '1K' },
                    },
                  },
                },
              },
              {
                model: 'magi-2',
                kind: 'video',
                display_name: 'Magi-2',
                enabled: true,
                capabilities: {
                  durations: { values: [5], default: 5 },
                  resolutions: { values: ['1080p'], default: '1080p' },
                  ratios: { values: ['9:16', '16:9'], default: '9:16' },
                  max_input_images: 2,
                },
              },
              {
                model: 'byteplus-tts-2',
                kind: 'audio_speech',
                display_name: 'BytePlus Seed Speech',
                enabled: true,
                capabilities: {},
                input_schema: { required: ['voice'], properties: { voice: { enum: ['bp1', 'bp2'] } } },
              },
              { model: 'test-music', kind: 'audio_music', enabled: true },
              { model: 'test-sound-effects', kind: 'audio_sound_effects', enabled: true },
            ],
          }),
        );
        return;
      }
      if (urlPath === '/api/v1/workspaces') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ workspaces: [{ id: 'ws-personal', name: 'Personal', type: 'personal' }] }));
        return;
      }
      if (urlPath === '/api/v1/billing/summary') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ balance_credits: 50000 }));
        return;
      }
      if (urlPath === '/api/v1/media/uploads') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ asset_id: 'upload-1', upload_url: `${apiBaseUrl}/upload-put` }));
        return;
      }
      if (urlPath === '/upload-put') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (urlPath === '/api/v1/media/uploads/upload-1/commit') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (urlPath === '/api/v1/media/images/generations' || urlPath === '/api/v1/media/images/edits') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: 'img-1' }));
        return;
      }
      if (urlPath === '/api/v1/media/images/tasks/img-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'succeeded', assets: [{ url: `${apiBaseUrl}/files/out.png` }] }));
        return;
      }
      if (urlPath === '/api/v1/media/videos/tasks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: `vid-${++videoSeq}` }));
        return;
      }
      if (urlPath === `/api/v1/media/videos/tasks/vid-${videoSeq}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'succeeded' }));
        return;
      }
      if (urlPath === `/api/v1/media/videos/tasks/vid-${videoSeq}/content`) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(Buffer.from('fake-mp4-video-bytes'));
        return;
      }
      if (['speech', 'music', 'sound-effects'].some(name => urlPath === '/api/v1/media/audio/' + name)) {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        audioRequests.push(body);
        if (urlPath.endsWith('/speech') ? !['bp1', 'bp2'].includes(body.voice) : 'voice' in body) {
          res.writeHead(400);
          res.end('invalid voice');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: 'aud-1' }));
        return;
      }
      if (urlPath === '/api/v1/media/audio/tasks/aud-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'succeeded', assets: [{ url: `${apiBaseUrl}/files/out.mp3` }] }));
        return;
      }
      if (urlPath === '/files/out.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(TINY_PNG_BYTES);
        return;
      }
      if (urlPath === '/files/out.mp3') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3fake-mp3-audio'));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockOdServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => mockOdServer.close(() => resolve())));
    const odAddr = mockOdServer.address();
    assert.ok(odAddr && typeof odAddr === 'object');
    apiBaseUrl = `http://127.0.0.1:${odAddr.port}`;

    await writeFile(
      path.join(amrDir, 'config.json'),
      JSON.stringify({
        profiles: {
          prod: {
            apiUrl: apiBaseUrl,
            controlKey: 'od-control-key',
            runtimeKey: 'od-runtime-key',
            linkBaseUrl: `${apiBaseUrl}/link`,
            user: { id: 'u-cli', email: 'cli@example.com' },
          },
        },
      }),
    );

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: false,
      writeRuntimeState: false,
    });
    t.after(() => handle.close());
    const { url, port } = await handle.listen(0, '127.0.0.1');

    // Write live runtime.json pointing to ephemeral server so CLI auto-selects HTTP mode
    await writeRuntimeState(
      {
        pid: process.pid,
        port,
        host: '127.0.0.1',
        origin: url,
        mcpUrl: `${url}/mcp`,
        projectsDir,
        version: '0.1.1',
        startedAt: new Date().toISOString(),
        managedBy: 'server',
      },
      runtimePath,
    );

    // 1. status detects live Studio HTTP transport and real AccountStatus fields
    const statusRes = await runCli(['status'], { cwd: workDir, env: process.env });
    assert.equal(statusRes.exitCode, CLI_EXIT.OK);
    const statusData = statusRes.payload?.data as {
      transport: string;
      studio: { running: boolean; origin: string };
      account: { signedIn: boolean; email?: string; workspaceId?: string };
    };
    assert.equal(statusData.transport, 'http');
    assert.equal(statusData.studio.running, true);
    assert.equal(statusData.studio.origin, url);
    assert.equal(statusData.account.signedIn, true);
    assert.equal(statusData.account.email, 'cli@example.com');

    // 2. One-liner --dry-run infers mode with zero side effects
    const dryVid = await runCli(
      ['video', 'Hero dolly', '--image', './first.png', '--last-frame', './end.png', '--dry-run'],
      { cwd: workDir, env: process.env },
    );
    assert.equal(dryVid.exitCode, CLI_EXIT.OK);
    assert.equal((dryVid.payload?.data as { dryRun: boolean; mode?: string }).dryRun, true);
    assert.equal((dryVid.payload?.data as { mode?: string }).mode, 'first_last_frame');
    const listedAfterDry = await runCli(['project', 'list'], { cwd: workDir, env: process.env });
    assert.equal(((listedAfterDry.payload?.data as { projects: unknown[] }).projects).length, 0);

    // 3. One-liner `opentv image` creates Quick Studio, generates PNG, copies to --out
    const outPng = path.join(workDir, 'hero.png');
    const imgRes = await runCli(
      ['image', 'Cyberpunk neon rain alley', '--aspect', '9:16', '--out', outPng],
      { cwd: workDir, env: process.env },
    );
    assert.equal(imgRes.exitCode, CLI_EXIT.OK, imgRes.stdout + imgRes.stderr);
    const imgData = imgRes.payload?.data as {
      projectId: string;
      canvasId: string;
      nodeId: string;
      autoCreatedQuickProject: boolean;
      copiedTo: string;
      studioUrl: string;
    };
    assert.equal(imgData.autoCreatedQuickProject, true);
    assert.equal(imgData.copiedTo, outPng);
    assert.equal(existsSync(outPng), true);
    assert.ok(imgData.studioUrl.includes(`/projects/${imgData.projectId}/canvas`));

    // 4. One-liner `opentv video --image --last-frame` reuses Quick Studio, wires 2 frame nodes, outputs MP4
    const endPng = path.join(workDir, 'end.png');
    await writeFile(endPng, TINY_PNG_BYTES);
    const outMp4 = path.join(workDir, 'shot.mp4');
    const vidRes = await runCli(
      ['video', 'Camera pushes in smoothly', '--image', externalFrame, '--last-frame', endPng, '--duration', '5', '--out', outMp4],
      { cwd: workDir, env: process.env },
    );
    assert.equal(vidRes.exitCode, CLI_EXIT.OK, vidRes.stdout + vidRes.stderr);
    const vidData = vidRes.payload?.data as {
      projectId: string;
      autoCreatedQuickProject?: boolean;
      wiredInputs: Array<{ handle: string }>;
      copiedTo: string;
    };
    assert.equal(vidData.projectId, imgData.projectId);
    assert.equal(vidData.autoCreatedQuickProject, undefined);
    assert.deepEqual(vidData.wiredInputs.map((w) => w.handle), ['first_frame', 'last_frame']);
    assert.equal(existsSync(outMp4), true);

    // 5. One-liner `opentv audio` reuses Quick Studio and outputs MP3
    const outMp3 = path.join(workDir, 'explicit.mp3');
    const audRes = await runCli(
      ['audio', 'The rain has stopped, but the story begins.', '--kind', 'voiceover', '--voice', 'bp2', '--out', outMp3],
      { cwd: workDir, env: process.env },
    );
    assert.equal(audRes.exitCode, CLI_EXIT.OK, audRes.stdout + audRes.stderr);
    assert.equal((audRes.payload?.data as { projectId: string }).projectId, imgData.projectId);
    assert.equal(existsSync(outMp3), true);
    assert.equal(audioRequests[0].voice, 'bp2');

    await t.test('OPEND-7549: the documented CLI voiceover selects a catalog voice and copies the asset', async () => {
      const line = '山门初启，少年踏雾而来。';
      const { stdout } = await cliProcess(workDir, ['audio', line, '--kind', 'voiceover', '--out', './vo.mp3'],
        { OPENTV_SERVER_URL: url });
      const { data } = JSON.parse(stdout);
      assert.equal(data.projectId, imgData.projectId);
      assert.equal(audioRequests.at(-1)?.model, 'byteplus-tts-2');
      assert.equal(audioRequests.at(-1)?.voice, 'bp1');
      assert.equal(audioRequests.at(-1)?.parameters.text, line);
      assert.equal(await readFile(path.join(workDir, 'vo.mp3'), 'utf8'), 'ID3fake-mp3-audio');
      const saved = await runCli(['node', 'get', data.nodeId, '--project', data.projectId, '--canvas', data.canvasId], { cwd: workDir });
      assert.equal(JSON.parse(saved.stdout).data.node.data.takeHistory.at(-1).voiceId, 'bp1');
      assert.equal(audioRequests.length, 2);
    });

    await t.test('OPEND-7549: rejects an invalid explicit voice before dispatch and lists choices', async () => {
      const count = audioRequests.length;
      const invalid = await runCli(['audio', 'Bad voice', '--voice-id', 'wrong'], { cwd: workDir });
      assert.equal(invalid.exitCode, CLI_EXIT.ERROR);
      assert.match(JSON.parse(invalid.stdout).error.message, /wrong.*bp1.*bp2/);
      const blank = await runCli(['audio', 'Empty voice', '--voice', '  '], { cwd: workDir });
      assert.equal(blank.exitCode, CLI_EXIT.USAGE);
      assert.equal(audioRequests.length, count);
    });

    for (const [track, model] of [['sfx', 'test-sound-effects'], ['bgm', 'test-music']]) {
      await t.test(`OPEND-7549: ${track} does not send a voice`, async () => {
        const res = await runCli(['audio', 'Rain', '--kind', track], { cwd: workDir });
        assert.equal(res.exitCode, CLI_EXIT.OK, res.stdout);
        assert.equal(audioRequests.at(-1)?.model, model);
        assert.equal(audioRequests.at(-1)?.voice, undefined);
      });
    }

    // 5b. Live-HTTP `opentv run --all --dry-run` validates expectedRevision cleanly over HTTP
    const httpDryRun = await runCli(
      ['run', '--all', '--dry-run', '--project', imgData.projectId, '--canvas', imgData.canvasId],
      { cwd: workDir, env: process.env },
    );
    assert.equal(httpDryRun.exitCode, CLI_EXIT.OK, httpDryRun.stdout + httpDryRun.stderr);
    assert.equal((httpDryRun.payload?.data as { dryRun: boolean }).dryRun, true);

    // 5c. Local-mode `opentv login --no-wait` fails fast with LOGIN_WAIT_REQUIRED
    const noWaitLocalLogin = await runCli(['login', '--no-wait', '--local'], { cwd: workDir, env: process.env });
    assert.equal(noWaitLocalLogin.exitCode, CLI_EXIT.USAGE);
    assert.equal((noWaitLocalLogin.payload?.error as { code?: string })?.code, 'LOGIN_WAIT_REQUIRED');

    // 6. `opentv open` over live HTTP emits studio:open SSE event
    let receivedOpenEvent: { projectId?: string; canvasId?: string } | null = null;
    const unsubscribe = eventBus.subscribe((evt) => {
      if (evt.type === 'studio:open') {
        receivedOpenEvent = { projectId: evt.projectId, canvasId: evt.canvasId };
      }
    });
    t.after(unsubscribe);

    const openRes = await runCli(['open', imgData.projectId, '--canvas', imgData.canvasId], {
      cwd: workDir,
      env: process.env,
    });
    assert.equal(openRes.exitCode, CLI_EXIT.OK);
    assert.equal((openRes.payload?.data as { mode: string }).mode, 'in-place-sse');
    assert.deepEqual(receivedOpenEvent, { projectId: imgData.projectId, canvasId: imgData.canvasId });

    // 7. DSH host returns dsh-panel mode without external browser pop
    const dshRes = await runCli(['open', imgData.projectId], {
      cwd: workDir,
      env: { ...process.env, OPENTV_HOST: 'dsh' },
    });
    assert.equal(dshRes.exitCode, CLI_EXIT.OK);
    assert.equal((dshRes.payload?.data as { mode: string }).mode, 'dsh-panel');
  });

  it('stages CLI-referenced local media outside default allowlisted roots for asset import and media inspect', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-staging-'));
    const workDir = path.join(tmpRoot, 'work');
    const projectsRoot = path.join(tmpRoot, 'projects');
    const configPath = path.join(tmpRoot, 'config.json');
    await Promise.all([
      mkdir(workDir, { recursive: true }),
      mkdir(projectsRoot, { recursive: true }),
    ]);
    const externalRoot = await mkdtemp(path.join(os.homedir(), 'opentv-cli-outside-'));
    t.after(async () => {
      await rm(tmpRoot, { recursive: true, force: true });
      await rm(externalRoot, { recursive: true, force: true });
    });

    const repoRoot = path.resolve(import.meta.dirname, '..');
    const externalMedia = path.join(externalRoot, 'cover.webp');
    await copyFile(path.join(repoRoot, 'skills', 'opentv-cli', 'assets', 'cover.webp'), externalMedia);

    const run = (argv: string[]) =>
      runCli(argv, { cwd: workDir, forceLocal: true, projectsRoot, configPath });

    const created = await run(['project', 'create', 'CLI Staging Test', '--use']);
    assert.equal(created.exitCode, CLI_EXIT.OK, created.stdout + created.stderr);

    const imported = await run(['asset', 'import', externalMedia, '--role', 'reference']);
    assert.equal(imported.exitCode, CLI_EXIT.OK, imported.stdout + imported.stderr);
    const importData = imported.payload?.data as { asset?: { name?: string; relativePath?: string } };
    assert.equal(importData.asset?.name, 'cover.webp');
    assert.ok(importData.asset?.relativePath?.endsWith('.webp'));

    const inspected = await run(['media', 'inspect', '--file', externalMedia]);
    assert.equal(inspected.exitCode, CLI_EXIT.OK, inspected.stdout + inspected.stderr);
    const inspectData = inspected.payload?.data as { filePath?: string };
    assert.equal(inspectData.filePath, externalMedia);

    // Directories are rejected cleanly instead of being staged/copied.
    const dirImport = await run(['asset', 'import', externalRoot]);
    assert.notEqual(dirImport.exitCode, CLI_EXIT.OK);
    assert.equal((dirImport.payload?.error as { code?: string })?.code, 'INVALID_FILE');
  });

  it('installs managed ~/.opentv/bin/opentv shim and installs opentv-cli skill without altering host MCP configs', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-shim-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const opentvHome = path.join(fakeHome, '.opentv');
    const localBin = path.join(fakeHome, '.local', 'bin');
    const codexConfig = path.join(fakeHome, '.codex', 'config.toml');
    await mkdir(path.dirname(codexConfig), { recursive: true });
    await writeFile(codexConfig, '# untouched user config\n', 'utf8');
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));

    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      OPENTV_HOME: opentvHome,
      CODEX_HOME: path.join(fakeHome, '.codex'),
    };

    const fakeDesktopApp = path.join(tmpRoot, BRAND.internal.macBundleBaseName + '.app');
    await mkdir(fakeDesktopApp, { recursive: true });

    // Pre-create a dangling symlink in localBin to verify safe replacement (no EEXIST crash)
    if (process.platform !== 'win32') {
      await mkdir(localBin, { recursive: true });
      await symlink(path.join(tmpRoot, 'does-not-exist'), path.join(localBin, 'opentv'));
    }

    const shim = await installManagedCliShim({
      home: opentvHome,
      projectsDir: path.join(tmpRoot, 'projects'),
      linkToBinDir: localBin,
      desktopAppPath: fakeDesktopApp,
      env: testEnv,
    });

    assert.equal(existsSync(shim.shimPath), true);
    const cliState = JSON.parse(await readFile(path.join(opentvHome, 'cli-state.json'), 'utf8')) as {
      desktopAppPath?: string;
    };
    assert.equal(cliState.desktopAppPath, fakeDesktopApp);

    // Re-syncing without desktopAppPath preserves existing valid desktopAppPath
    await installManagedCliShim({
      home: opentvHome,
      projectsDir: path.join(tmpRoot, 'projects'),
      env: testEnv,
    });
    const preservedState = JSON.parse(await readFile(path.join(opentvHome, 'cli-state.json'), 'utf8')) as {
      desktopAppPath?: string;
    };
    assert.equal(preservedState.desktopAppPath, fakeDesktopApp);

    // Verify POSIX and Windows shims safely quote metacharacters without injection
    const posixSpecial = buildManagedCliPosixShim({
      repoRoot: '/tmp/repo',
      projectsDir: '/tmp/proj $(touch /tmp/pwn) `id` $HOME',
      nodeCommand: '/usr/bin/node',
    });
    assert.ok(posixSpecial.includes(`if [ -z "\${OPENTV_PROJECTS_DIR:-}" ]; then export OPENTV_PROJECTS_DIR='/tmp/proj $(touch /tmp/pwn) \`id\` $HOME'; fi`));

    const winSpecial = buildManagedCliWindowsCmdShim({
      repoRoot: 'C:\\OpenTV',
      projectsDir: 'C:\\Users\\a&b\\%TEMP%\\projects',
      nodeCommand: 'C:\\Program Files\\OpenTV\\OpenTV.exe',
      nodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
    assert.ok(winSpecial.includes('if not defined OPENTV_PROJECTS_DIR set "OPENTV_PROJECTS_DIR='));
    assert.ok(winSpecial.includes('%%TEMP%%'));
    assert.equal(shouldSyncCliShimOnStartup({ env: { OPENTV_DEV_MODE: '1' } }), false);
    assert.equal(shouldSyncCliShimOnStartup({ env: { OPENTV_APP_TRANSLOCATED: '1' }, platform: 'darwin' }), false);
    assert.equal(shouldSyncCliShimOnStartup({ platform: 'win32', env: {} }), true);
    assert.equal(
      shouldSyncCliShimOnStartup({
        platform: 'win32',
        env: { PORTABLE_EXECUTABLE_DIR: 'C:\\Users\\a\\AppData\\Local\\Temp\\portable' },
      }),
      false,
    );
    assert.equal(
      shouldSyncCliShimOnStartup({
        platform: 'win32',
        env: { PORTABLE_EXECUTABLE_FILE: 'C:\\Temp\\OpenDesign-TV-portable.exe' },
      }),
      false,
    );

    if (process.platform !== 'win32') {
      assert.equal(shim.linkedPath, path.join(localBin, 'opentv'));
      assert.equal(existsSync(shim.linkedPath!), true);
      const mode = (await stat(shim.shimPath)).mode & 0o111;
      assert.ok(mode !== 0, 'POSIX shim should be executable');
      const { stdout } = await execFileAsync(shim.shimPath, ['--version'], { env: testEnv });
      const parsed = JSON.parse(stdout) as { ok: boolean; version: string };
      assert.equal(parsed.ok, true);
      assert.equal(typeof parsed.version, 'string');
    }

    // `opentv skills install --host dsh` & `--host auto` install opentv-cli without touching MCP launcher or configs
    const skillRes = await runCli(['skills', 'install', '--host', 'dsh', '--home', opentvHome], {
      cwd: tmpRoot,
      env: testEnv,
      forceLocal: true,
    });
    assert.equal(skillRes.exitCode, CLI_EXIT.OK, skillRes.stdout + skillRes.stderr);
    const installedSkillMd = path.join(fakeHome, '.agents', 'skills', 'opentv-cli', 'SKILL.md');
    assert.equal(existsSync(installedSkillMd), true);
    assert.equal(existsSync(path.join(opentvHome, 'run-mcp.mjs')), false);
    assert.equal(existsSync(path.join(opentvHome, 'install-state.json')), false);
    assert.equal(await readFile(codexConfig, 'utf8'), '# untouched user config\n');
  });

  it('propagates packaged app version into POSIX/Windows CLI shims and offline update checks', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-packaged-shim-'));
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));
    const packagedRoot = path.join(tmpRoot, 'resources', 'app-server');
    await mkdir(packagedRoot, { recursive: true });
    assert.equal(existsSync(path.join(packagedRoot, 'package.json')), false);

    const homePosix = path.join(tmpRoot, 'home-posix');
    const homeWin = path.join(tmpRoot, 'home-win');
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
    };
    delete baseEnv.OPENTV_APP_VERSION;

    const posixShim = await installManagedCliShim({
      repoRoot: packagedRoot,
      home: homePosix,
      projectsDir: path.join(tmpRoot, 'projects'),
      nodeBinary: process.execPath,
      appVersion: '0.1.5',
      platform: 'darwin',
      env: baseEnv,
    });
    const posixSource = await readFile(posixShim.shimPath, 'utf8');
    assert.ok(posixSource.includes("OPENTV_APP_VERSION='0.1.5'"));
    const posixState = JSON.parse(
      await readFile(path.join(homePosix, 'cli-state.json'), 'utf8'),
    ) as { appVersion?: string };
    assert.equal(posixState.appVersion, '0.1.5');

    const winShim = await installManagedCliShim({
      repoRoot: packagedRoot,
      home: homeWin,
      projectsDir: path.join(tmpRoot, 'projects'),
      nodeBinary: process.execPath,
      appVersion: '0.1.5',
      platform: 'win32',
      env: baseEnv,
    });
    const winCmdSource = await readFile(winShim.cmdShimPath!, 'utf8');
    assert.ok(winCmdSource.includes('OPENTV_APP_VERSION=0.1.5'));
    const winPosixSource = await readFile(path.join(homeWin, 'bin', 'opentv'), 'utf8');
    assert.ok(winPosixSource.includes("OPENTV_APP_VERSION='0.1.5'"));
    const winState = JSON.parse(
      await readFile(path.join(homeWin, 'cli-state.json'), 'utf8'),
    ) as { appVersion?: string };
    assert.equal(winState.appVersion, '0.1.5');

    // Re-syncing without explicit appVersion/env preserves the stored non-fallback version.
    await installManagedCliShim({
      repoRoot: packagedRoot,
      home: homePosix,
      projectsDir: path.join(tmpRoot, 'projects'),
      nodeBinary: process.execPath,
      platform: 'darwin',
      env: baseEnv,
    });
    const preservedSource = await readFile(posixShim.shimPath, 'utf8');
    assert.ok(preservedSource.includes("OPENTV_APP_VERSION='0.1.5'"));

    const update = await checkClientUpdate({
      env: { ...baseEnv, OPENTV_HOME: homePosix, OPENTV_UPDATE_FEED_URL: 'http://127.0.0.1:1' },
    });
    assert.equal(update.currentVersion, '0.1.5');
  });

  it('checks Desktop client updates via release manifest, caches 24h, surfaces in status, and fails open offline', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-update-'));
    const opentvHome = path.join(tmpRoot, '.opentv');
    await mkdir(opentvHome, { recursive: true });
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));

    assert.ok(compareSemver('0.2.0', '0.1.1') > 0);
    assert.ok(compareSemver('0.1.1', '0.1.1-beta.1') > 0);
    assert.equal(compareSemver('v0.1.1', '0.1.1'), 0);
    assert.ok(getDesktopDownloadUrl('darwin', 'arm64').endsWith(BRAND.artifactPrefix + '-mac-arm64.dmg'));
    assert.ok(getDesktopDownloadUrl('darwin', 'x64').endsWith(BRAND.artifactPrefix + '-mac-x64.dmg'));
    assert.ok(getDesktopDownloadUrl('win32', 'x64').endsWith(BRAND.artifactPrefix + '-win-x64-setup.exe'));
    assert.deepEqual(parseUpdateManifestYaml("version: 0.2.0\nreleaseDate: '2026-12-20T00:00:00Z'\n"), {
      version: '0.2.0',
      releaseDate: '2026-12-20T00:00:00Z',
    });

    let hits = 0;
    const feedServer = createHttpServer((req, res) => {
      hits += 1;
      if (req.url === '/latest-mac.yml' || req.url === '/latest.yml' || req.url === '/latest-linux.yml') {
        res.writeHead(200, { 'Content-Type': 'text/yaml' });
        res.end("version: 9.9.9\nreleaseDate: '2026-12-20T00:00:00.000Z'\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => feedServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => feedServer.close(() => resolve())));
    const addr = feedServer.address();
    assert.ok(addr && typeof addr === 'object');
    const feedUrl = `http://127.0.0.1:${addr.port}`;

    const envWithFeed: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      OPENTV_HOME: opentvHome,
      OPENTV_UPDATE_FEED_URL: feedUrl,
    };

    // 1. `opentv update check` detects 9.9.9 > current version
    const updateRes = await runCli(['update', 'check'], {
      cwd: tmpRoot,
      env: envWithFeed,
      forceLocal: true,
    });
    assert.equal(updateRes.exitCode, CLI_EXIT.OK);
    const updateData = updateRes.payload?.data as {
      latestVersion: string;
      updateAvailable: boolean;
      cached: boolean;
      updateHint?: string;
    };
    assert.equal(updateData.latestVersion, '9.9.9');
    assert.equal(updateData.updateAvailable, true);
    assert.equal(updateData.cached, false);
    assert.ok(updateData.updateHint?.includes('9.9.9'));
    assert.equal(hits, 1);

    // 1b. Bare `opentv update check` honors the 24h cache by default
    const cachedUpdateRes = await runCli(['update', 'check'], {
      cwd: tmpRoot,
      env: envWithFeed,
      forceLocal: true,
    });
    assert.equal(cachedUpdateRes.exitCode, CLI_EXIT.OK);
    const cachedUpdateData = cachedUpdateRes.payload?.data as { latestVersion: string; cached: boolean };
    assert.equal(cachedUpdateData.latestVersion, '9.9.9');
    assert.equal(cachedUpdateData.cached, true);
    assert.equal(hits, 1);

    // 2. Subsequent `opentv status` reuses 24h cache without hitting network again
    const statusRes = await runCli(['status'], {
      cwd: tmpRoot,
      env: envWithFeed,
      forceLocal: true,
      projectsRoot: path.join(tmpRoot, 'projects'),
      configPath: path.join(tmpRoot, 'config.json'),
    });
    assert.equal(statusRes.exitCode, CLI_EXIT.OK);
    const statusClient = (statusRes.payload?.data as { client?: { latestVersion: string; updateAvailable: boolean; cached: boolean } }).client;
    assert.equal(statusClient?.latestVersion, '9.9.9');
    assert.equal(statusClient?.updateAvailable, true);
    assert.equal(statusClient?.cached, true);
    assert.equal(hits, 1);

    // 3. `--refresh` bypasses the cache and hits the feed again
    const refreshedRes = await runCli(['update', 'check', '--refresh'], {
      cwd: tmpRoot,
      env: envWithFeed,
      forceLocal: true,
    });
    assert.equal(refreshedRes.exitCode, CLI_EXIT.OK);
    const refreshedData = refreshedRes.payload?.data as { latestVersion: string; cached: boolean };
    assert.equal(refreshedData.latestVersion, '9.9.9');
    assert.equal(refreshedData.cached, false);
    assert.equal(hits, 2);

    // 4. Unreachable feed fails open gracefully without throwing
    const offline = await checkClientUpdate({
      env: { ...envWithFeed, OPENTV_UPDATE_FEED_URL: 'http://127.0.0.1:1' },
      refresh: true,
    });
    assert.equal(offline.updateAvailable, false);
    assert.equal(offline.latestVersion, null);
    assert.equal(offline.offlineOrSkipped, true);
  });

  it('executes CLI when invoked via symlinked path, keeps OPENTV_HOME install-shim isolated, and propagates HTTP MCP clientInfo.version', async (t) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-cli-qa-reg-'));
    t.after(async () => {
      await rm(tmpRoot, { recursive: true, force: true });
    });

    // 1. Symlinked entry path must NOT exit silently (macOS /var/folders or symlinked CLI dir/file)
    const repoCliDir = path.resolve(process.cwd(), 'cli');
    const repoCliEntry = path.join(repoCliDir, 'index.ts');
    const linkedCliDir = path.join(tmpRoot, 'linked-cli-dir');
    await symlink(repoCliDir, linkedCliDir, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedEntryInDir = path.join(linkedCliDir, 'index.ts');
    assert.equal(isDirectCliEntry(linkedEntryInDir, repoCliEntry), true);

    const { stdout: dirLinkOut } = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', linkedEntryInDir, '--version'],
      {
        env: { ...process.env, OPENTV_APP_VERSION: '0.3.4' },
        timeout: 15_000,
      },
    );
    const dirLinkParsed = JSON.parse(dirLinkOut) as { ok: boolean; version: string };
    assert.equal(dirLinkParsed.ok, true);
    assert.equal(dirLinkParsed.version, '0.3.4');

    if (process.platform !== 'win32') {
      const linkedCliFile = path.join(tmpRoot, 'opentv-entry-link.ts');
      await symlink(repoCliEntry, linkedCliFile);
      assert.equal(isDirectCliEntry(linkedCliFile, repoCliEntry), true);
      const { stdout: fileLinkOut } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', linkedCliFile, '--version'],
        {
          env: { ...process.env, OPENTV_APP_VERSION: '0.3.5' },
          timeout: 15_000,
        },
      );
      const fileLinkParsed = JSON.parse(fileLinkOut) as { ok: boolean; version: string };
      assert.equal(fileLinkParsed.ok, true);
      assert.equal(fileLinkParsed.version, '0.3.5');
    }

    // 2. OPENTV_HOME=<temp> install-shim must not touch real HOME/.local/bin/opentv or HOME/.opentv
    const fakeHome = path.join(tmpRoot, 'fake-home');
    const fakeLocalBin = path.join(fakeHome, '.local', 'bin');
    const isolatedOpenTvHome = path.join(tmpRoot, 'isolated-opentv-home');
    await mkdir(fakeLocalBin, { recursive: true });

    const isolatedInstall = await runCli(['install-shim'], {
      cwd: tmpRoot,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        OPENTV_HOME: isolatedOpenTvHome,
      },
      forceLocal: true,
    });
    assert.equal(isolatedInstall.exitCode, CLI_EXIT.OK);
    const isolatedData = isolatedInstall.payload?.data as { shimPath: string; linkedPath?: string };
    assert.ok(isolatedData.shimPath.startsWith(isolatedOpenTvHome));
    assert.equal(existsSync(isolatedData.shimPath), true);
    assert.equal(isolatedData.linkedPath, undefined);
    assert.equal(existsSync(path.join(fakeLocalBin, 'opentv')), false);
    assert.equal(existsSync(path.join(fakeHome, '.opentv')), false);

    // 3. HTTP MCP initialize sends OPENTV_APP_VERSION in clientInfo.version
    let seenClientInfo: { name?: string; version?: string } | null = null;
    const mcpServer = createHttpServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '0.1.13', ffmpegAvailable: false, ffprobeAvailable: false }));
        return;
      }
      if (req.url === '/mcp' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id: number;
            method: string;
            params?: { clientInfo?: { name?: string; version?: string } };
          };
          if (body.method === 'initialize') {
            seenClientInfo = body.params?.clientInfo ?? null;
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'mcp-session-id': 'test-session-1',
            });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { structuredContent: { ok: true } },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => mcpServer.close(() => resolve())));
    const mcpAddr = mcpServer.address();
    assert.ok(mcpAddr && typeof mcpAddr === 'object');

    const client = await CliClient.connect({
      serverUrl: `http://127.0.0.1:${mcpAddr.port}`,
      env: { ...process.env, OPENTV_APP_VERSION: '0.4.2' },
    });
    assert.equal(client.mode, 'http');
    await client.callTool('opentv_doctor', {});
    assert.deepEqual(seenClientInfo, { name: 'opentv-cli', version: '0.4.2' });
  });
});
