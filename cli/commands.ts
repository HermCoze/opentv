import { BRAND } from '../shared/brand.ts';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from '../server/projects/project-files.ts';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AspectRatio, CanvasNode } from '../shared/types.ts';
import { installManagedCliShim } from '../server/mcp/cli-shim.ts';
import {
  defaultHostSkillsDir,
  installBundledSkillsToDirectory,
  listBundledSkills,
  normalizeMcpHost,
  OPENTV_INSTALLER_APP_VERSION,
  SUPPORTED_MCP_HOSTS,
} from '../server/mcp/hosts.ts';
import { resolveOpenTvHome } from '../server/mcp/runtime-state.ts';
import { resolveDefaultDimensions } from '../server/mcp/tools.ts';
import { REPO_ROOT } from '../server/paths.ts';
import {
  CLI_EXIT,
  CliError,
  getBoolFlag,
  getNumberFlag,
  getQuickAudioFlags,
  getStringFlag,
  getStringListFlag,
  hasFlag,
  readJsonInput,
  type ParsedArgv,
} from './args.ts';
import { CliClient, ignoreNonLibraryError } from './client.ts';
import { type BindingTarget, clearProjectBinding, readProjectBinding, resolveProjectCanvas, writeProjectBinding } from './context.ts';
import { loginCommand } from './login.ts';
import { openStudioCanvas, type OpenStudioView } from './open.ts';
import { checkClientUpdate } from './update-check.ts';

export interface CommandRuntime {
  cwd: string;
  binding?: BindingTarget;
  env: NodeJS.ProcessEnv;
  client: CliClient;
  stdinReader?: () => Promise<string>;
  writeStderr: (chunk: string) => Promise<void>;
}

const VALID_VIEWS = new Set<OpenStudioView>([
  'canvas',
  'projects',
  'assets',
  'plugins',
  'featured',
  'settings',
  'home',
]);

export function renderMainHelp(): string {
  return [
    `${BRAND.displayName} CLI (opentv) v${OPENTV_INSTALLER_APP_VERSION}`,
    '',
    'Usage:',
    '  opentv <command> [subcommand] [args] [options]',
    '',
    'Quick One-Liner Generation (auto-lands on canvas):',
    '  opentv image <prompt>           Generate an image (supports --ref, --aspect, --model, --out, --open)',
    '  opentv video <prompt>           Generate a video (supports --image, --last-frame, --ref, --duration, --out, --open)',
    '  opentv audio <text>             Generate voiceover/BGM/SFX (supports --kind, --voice, --model, --out, --open)',
    '',
    'Account, Workspace & Studio:',
    '  opentv status                   Show account, workspace, balance, Studio runtime & bound project',
    '  opentv doctor                   Check local readiness (FFmpeg, providers, runtime, local H3/Sculta)',
    '  opentv login [--wait]           Sign in to OpenDesign via browser authorization',
    '  opentv logout                   Sign out of OpenDesign',
    '  opentv workspace list|use <id>  List or switch OpenDesign billing workspace',
    `  opentv open [projectId]         Open or focus ${BRAND.displayName} Studio on a project canvas`,
    `  opentv update check [--refresh] Check if a newer ${BRAND.displayName} Desktop client is available`,
    '',
    'Canvas & Workflow Authoring:',
    '  opentv project list|create|use|unuse|export|import',
    '  opentv canvas list|create|get [--summary]',
    '  opentv workflow build --input <file|-> [--run] [--open]',
    '  opentv node get|add|update|delete',
    '  opentv edge connect|disconnect',
    '  opentv entity extract [--node <id>|--text <str>|--file <path>] [--create-nodes]',
    '',
    'Models, Assets, Execution & Templates:',
    '  opentv model list [--modality ...] [--available-only] [--query ...]',
    '  opentv asset list | import <path> [--create-node] [--attach <nodeId>]',
    '  opentv media inspect <nodeId|path>',
    '  opentv run [nodeId...] [--all] [--dry-run] [--open]',
    '  opentv job list | get <jobId> [--wait] | cancel <jobId>',
    '  opentv stitch --clip <path>... [--input <file|->] [--subtitles <srt>] [--output <name>]',
    '  opentv template list | use <templateId> [--use]',
    '  opentv ref analyze <url|path>',
    '',
    'Universal Escape Hatch & Setup:',
    '  opentv tool list | schema <toolName> | call <toolName> [--json ...|--input -]',
    '  opentv skills list | install [--host codex|claude|cursor|agy|opencode|dsh|workbuddy|auto]',
    '  opentv install-shim [--bin-dir <dir>]',
    '',
    'Global Options:',
    '  -p, --project <id>              Target project ID (overrides .opentv.json)',
    '  -c, --canvas <id>               Target canvas ID (overrides .opentv.json)',
    '  --json                          Output JSON envelope (default)',
    '  --human                         Output concise human-readable text',
    '  --schema                        Print underlying tool JSON schema and exit',
    '  --projects-dir <dir>            Use this projects directory for the command',
    '  --local                         Use the local library even with --server-url or OPENTV_SERVER_URL',
    '  -h, --help                      Show help',
    '  -v, --version                   Show version',
  ].join('\n');
}

function commandToolMapping(cmd: string, sub?: string): string | null {
  const key = sub ? `${cmd} ${sub}` : cmd;
  const map: Record<string, string> = {
    doctor: 'opentv_doctor',
    login: 'opentv_account_login',
    open: 'opentv_open_preview',
    'project list': 'opentv_list_projects',
    'project create': 'opentv_create_project',
    'project use': 'opentv_open_project',
    'project export': 'opentv_export_project',
    'canvas list': 'opentv_list_canvases',
    'canvas create': 'opentv_create_canvas',
    'canvas get': 'opentv_get_canvas',
    'workflow build': 'opentv_batch_build_workflow',
    'node get': 'opentv_get_node',
    'node add': 'opentv_add_node',
    'node update': 'opentv_update_node',
    'node delete': 'opentv_delete_node',
    'edge connect': 'opentv_connect_nodes',
    'edge disconnect': 'opentv_disconnect_nodes',
    'entity extract': 'opentv_extract_entities',
    'model list': 'opentv_list_models',
    'asset list': 'opentv_list_assets',
    'asset import': 'opentv_import_asset',
    'media inspect': 'opentv_inspect_media',
    run: 'opentv_run_workflow',
    'job list': 'opentv_list_jobs',
    'job get': 'opentv_get_job',
    'job cancel': 'opentv_cancel_job',
    stitch: 'opentv_stitch_video',
    'template list': 'opentv_list_templates',
    'template use': 'opentv_instantiate_template',
    'ref analyze': 'opentv_analyze_reference',
    image: 'opentv_add_node',
    video: 'opentv_add_node',
    audio: 'opentv_add_node',
  };
  return map[key] ?? map[cmd] ?? null;
}

function summarizeCanvas(canvas: Record<string, unknown>): Record<string, unknown> {
  const rawNodes = Array.isArray(canvas.nodes) ? (canvas.nodes as CanvasNode[]) : [];
  const rawEdges = Array.isArray(canvas.edges) ? (canvas.edges as Array<Record<string, unknown>>) : [];
  const nodes = rawNodes.map((n) => ({
    id: n.id,
    type: n.type,
    label: n.data?.label ?? '',
    status: n.data?.status ?? 'idle',
    ...(n.data?.model ? { model: n.data.model } : {}),
    ...(n.data?.mode ? { mode: n.data.mode } : {}),
    ...(n.data?.errorMessage ?? n.data?.error ? { error: n.data?.errorMessage ?? n.data?.error } : {}),
    outputCount: Array.isArray(n.data?.outputAssets) ? n.data.outputAssets.length : 0,
    ...(n.data?.outputAssets?.[0]?.relativePath
      ? { primaryOutput: n.data.outputAssets[0].relativePath }
      : {}),
  }));
  const failedNodes = nodes.filter((n) => n.status === 'error');
  return {
    id: canvas.id,
    projectId: canvas.projectId,
    name: canvas.name,
    revision: canvas.revision,
    nodeCount: nodes.length,
    edgeCount: rawEdges.length,
    failedCount: failedNodes.length,
    failedNodes,
    nodes,
    edges: rawEdges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      ...(e.targetHandle ? { targetHandle: e.targetHandle } : {}),
    })),
  };
}

async function copyOutputIfRequested(
  cwd: string,
  outFlag: string | undefined,
  absolutePath: string | undefined,
): Promise<string | undefined> {
  if (!outFlag || !absolutePath || !existsSync(absolutePath)) return undefined;
  const resolvedOut = path.resolve(cwd, outFlag);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await copyFile(absolutePath, resolvedOut);
  return resolvedOut;
}

const MAX_STAGED_LOCAL_MEDIA_BYTES = 500 * 1024 * 1024;

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const target = path.resolve(targetPath);
  const root = path.resolve(rootPath);
  if (process.platform === 'win32') {
    const t = target.toLowerCase();
    const r = root.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return target === root || target.startsWith(root + path.sep);
}

async function resolveRealDirIfExists(dirPath: string): Promise<string | null> {
  const resolved = path.resolve(dirPath);
  if (!existsSync(resolved)) return null;
  try {
    return await realpath(resolved);
  } catch {
    return null;
  }
}

async function resolveMediaDirRoots(paths: string[]): Promise<string[]> {
  const roots: string[] = [];
  for (const candidate of paths) {
    if (!candidate) continue;
    const real = await resolveRealDirIfExists(candidate);
    if (real && !roots.includes(real)) roots.push(real);
  }
  return roots;
}

async function resolveAllowedMediaRoots(env: NodeJS.ProcessEnv): Promise<string[]> {
  const homeDir = os.homedir();
  const extraDirs = [process.env.OPENTV_IMPORT_ALLOWED_DIRS, env.OPENTV_IMPORT_ALLOWED_DIRS]
    .filter((raw): raw is string => Boolean(raw))
    .flatMap((raw) => raw.split(path.delimiter))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return await resolveMediaDirRoots([
    os.tmpdir(),
    ...(process.platform === 'win32' ? [] : ['/tmp']),
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Movies'),
    path.join(homeDir, 'Pictures'),
    ...extraDirs,
  ]);
}

async function resolveDeniedMediaRoots(env: NodeJS.ProcessEnv): Promise<string[]> {
  const homeDir = os.homedir();
  return await resolveMediaDirRoots([
    resolveOpenTvHome(env),
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    '/etc',
    '/private/etc',
    '/proc',
    '/dev',
    '/sys',
  ]);
}

interface StagedLocalMediaContext {
  originalPath: string;
  toolPath: string;
  staged: boolean;
}

async function withStagedLocalMedia<T>(
  rawPath: string,
  rt: CommandRuntime,
  fn: (context: StagedLocalMediaContext) => Promise<T>,
): Promise<T> {
  const originalPath = path.resolve(rawPath);
  let info;
  try {
    info = await lstat(originalPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new CliError('FILE_NOT_FOUND', `Local media file not found: ${originalPath}`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new CliError('INVALID_FILE', `Symbolic links are not supported for local media: ${originalPath}`, {
      exitCode: CLI_EXIT.USAGE,
    });
  }
  if (!info.isFile()) {
    throw new CliError('INVALID_FILE', `Path is not a regular file: ${originalPath}`, {
      exitCode: CLI_EXIT.USAGE,
    });
  }
  if (info.size > MAX_STAGED_LOCAL_MEDIA_BYTES) {
    throw new CliError(
      'FILE_TOO_LARGE',
      `File exceeds max import size (${Math.round(MAX_STAGED_LOCAL_MEDIA_BYTES / (1024 * 1024))} MB): ${originalPath}`,
      { exitCode: CLI_EXIT.USAGE },
    );
  }

  const realFile = await realpath(originalPath);
  const deniedRoots = await resolveDeniedMediaRoots(rt.env);
  if (deniedRoots.some((root) => isPathInsideRoot(realFile, root))) {
    throw new CliError('ACCESS_DENIED', `Access denied for protected directory: ${originalPath}`, {
      exitCode: CLI_EXIT.USAGE,
    });
  }

  const allowedRoots = await resolveAllowedMediaRoots(rt.env);
  if (allowedRoots.some((root) => isPathInsideRoot(realFile, root))) {
    return await fn({ originalPath, toolPath: originalPath, staged: false });
  }

  const stagingBase = process.platform !== 'win32' && existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tempDir = await mkdtemp(path.join(stagingBase, 'opentv-cli-media-'));
  try {
    const stagedPath = path.join(tempDir, path.basename(originalPath));
    await copyFile(originalPath, stagedPath);
    return await fn({ originalPath, toolPath: stagedPath, staged: true });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function extractPrimaryAsset(node: unknown): { relativePath?: string; kind?: string; mimeType?: string } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const data = (node as { data?: { outputAssets?: Array<{ relativePath?: string; kind?: string; mimeType?: string }> } }).data;
  const assets = data?.outputAssets;
  if (!Array.isArray(assets) || assets.length === 0) return undefined;
  return assets[assets.length - 1];
}

async function handleQuickGenerate(
  kind: 'image' | 'video' | 'audio',
  parsed: ParsedArgv,
  rt: CommandRuntime,
): Promise<Record<string, unknown>> {
  const promptArg = parsed.positionals.slice(1).join(' ').trim();
  const prompt = getStringFlag(parsed, 'prompt', 'text') || promptArg;
  if (!prompt) {
    throw new CliError(
      'USAGE_ERROR',
      `Missing prompt/text for \`opentv ${kind}\`. Example: opentv ${kind} "your prompt here"`,
      { exitCode: CLI_EXIT.USAGE },
    );
  }

  const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio') as AspectRatio | undefined;
  const model = getStringFlag(parsed, 'model');
  const providerId = getStringFlag(parsed, 'provider', 'provider-id');
  const resolution = getStringFlag(parsed, 'resolution');
  const durationSec = getNumberFlag(parsed, 'duration', 'duration-sec');
  const explicitMode = getStringFlag(parsed, 'mode');
  const label = getStringFlag(parsed, 'label');
  const { voiceId, audioTrackKind, quickSpeech } = getQuickAudioFlags(parsed, kind);
  const generateAudio = hasFlag(parsed, 'audio', 'no-audio')
    ? getBoolFlag(parsed, 'audio', true)
    : undefined;
  const outFlag = getStringFlag(parsed, 'out', 'output');
  const dryRun = getBoolFlag(parsed, 'dry-run', false);
  const shouldOpen = getBoolFlag(parsed, 'open', false);

  const firstFramePath = getStringFlag(parsed, 'image', 'first-frame');
  const lastFramePath = getStringFlag(parsed, 'last-frame', 'end-frame');
  const refPaths = getStringListFlag(parsed, 'ref', 'reference', 'ref-image');

  let mode = explicitMode;
  if (!mode && kind === 'video') {
    if (firstFramePath && lastFramePath) mode = 'first_last_frame';
    else if (refPaths.length > 0) mode = 'reference_to_video';
    else if (firstFramePath) mode = 'image_to_video';
    else mode = 'text_to_video';
  } else if (!mode && kind === 'image' && refPaths.length > 0) {
    mode = 'image_to_image';
  }

  // Resolve target project/canvas: explicit flag > .opentv.json > auto Quick Studio.
  const bound = await resolveProjectCanvas(parsed, rt.cwd, { required: false, env: rt.env });
  let projectId = bound.projectId;
  let canvasId = bound.canvasId;
  let autoCreatedQuickProject = false;

  if (dryRun) {
    return {
      dryRun: true,
      ...(projectId ? { projectId } : { target: 'Quick Studio (auto)' }),
      ...(canvasId ? { canvasId } : {}),
      nodeType: kind,
      prompt,
      ...(mode ? { mode } : {}),
      ...(model ? { model } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(resolution ? { resolution } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(kind === 'audio' ? { audioTrackKind, ...(voiceId ? { voiceId } : {}) } : {}),
      ...(firstFramePath ? { firstFrame: path.resolve(rt.cwd, firstFramePath) } : {}),
      ...(lastFramePath ? { lastFrame: path.resolve(rt.cwd, lastFramePath) } : {}),
      ...(refPaths.length > 0 ? { refs: refPaths.map((p) => path.resolve(rt.cwd, p)) } : {}),
    };
  }

  if (!projectId) {
    const quick = await rt.client.ensureQuickProject(aspectRatio);
    projectId = quick.projectId;
    canvasId = quick.canvasId;
    autoCreatedQuickProject = quick.created;
  }

  // Import any local frame/reference images as canvas nodes so the canvas DAG is complete and editable.
  const wiredInputs: Array<{ sourceNodeId: string; targetHandle: string; sourcePath: string }> = [];
  const importRefNode = async (
    rawFilePath: string,
    role: 'first_frame' | 'end_frame' | 'reference',
    targetHandle: 'first_frame' | 'last_frame' | 'ref_image',
    nodeLabel: string,
  ) => {
    const abs = path.resolve(rt.cwd, rawFilePath);
    if (!existsSync(abs)) {
      throw new CliError('FILE_NOT_FOUND', `Reference file not found: ${abs}`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }
    await withStagedLocalMedia(abs, rt, async ({ toolPath }) => {
      const imported = await rt.client.callTool<{
        canvasId?: string;
        node?: { id: string };
      }>('opentv_import_asset', {
        projectId,
        ...(canvasId ? { canvasId } : {}),
        sourcePath: toolPath,
        role,
        createNode: true,
        nodeLabel,
      });
      if (imported.canvasId) canvasId = imported.canvasId;
      if (imported.node?.id) {
        wiredInputs.push({ sourceNodeId: imported.node.id, targetHandle, sourcePath: abs });
      }
    });
  };

  if (firstFramePath) {
    await importRefNode(firstFramePath, 'first_frame', 'first_frame', 'First Frame');
  }
  if (lastFramePath) {
    await importRefNode(lastFramePath, 'end_frame', 'last_frame', 'Last Frame');
  }
  for (let i = 0; i < refPaths.length; i++) {
    await importRefNode(refPaths[i]!, 'reference', 'ref_image', `Reference ${i + 1}`);
  }

  // Add the generation node.
  const addArgs: Record<string, unknown> = {
    projectId,
    ...(canvasId ? { canvasId } : {}),
    type: kind,
    label: label || `CLI ${kind.toUpperCase()} · ${prompt.slice(0, 24)}`,
    prompt,
    ...(quickSpeech ? { dialogueText: prompt, autoSelectVoice: true } : {}),
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(mode ? { mode } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(generateAudio !== undefined ? { generateAudio } : {}),
    ...(kind === 'audio' ? { audioTrackKind } : {}),
    ...(voiceId ? { voiceId } : {}),
  };

  const added = await rt.client.callTool<{
    node?: { id: string };
    canvasId?: string;
  }>('opentv_add_node', addArgs);
  const nodeId = added.node?.id;
  if (added.canvasId) canvasId = added.canvasId;
  if (!nodeId) {
    throw new CliError('NODE_CREATE_FAILED', `Failed to create ${kind} node.`);
  }

  for (const input of wiredInputs) {
    await rt.client.callTool('opentv_connect_nodes', {
      projectId,
      ...(canvasId ? { canvasId } : {}),
      source: input.sourceNodeId,
      target: nodeId,
      targetHandle: input.targetHandle,
    });
  }

  // Run the node immediately.
  const runRes = await rt.client.callTool<{
    node?: Record<string, unknown>;
    job?: Record<string, unknown>;
    canvasId?: string;
    studioUrl?: string;
  }>('opentv_run_node', {
    projectId,
    ...(canvasId ? { canvasId } : {}),
    nodeId,
  });
  if (runRes.canvasId) canvasId = runRes.canvasId;

  const primaryAsset = extractPrimaryAsset(runRes.node);
  const rootDir = await rt.client.resolveProjectRootDir(projectId).catch(ignoreNonLibraryError);
  const absolutePath =
    rootDir && primaryAsset?.relativePath
      ? path.resolve(rootDir, primaryAsset.relativePath)
      : undefined;
  const copiedTo = await copyOutputIfRequested(rt.cwd, outFlag, absolutePath);

  let openResult: Record<string, unknown> | undefined;
  if (shouldOpen) {
    openResult = (await openStudioCanvas(rt.client, {
      projectId,
      canvasId,
      env: rt.env,
    })) as unknown as Record<string, unknown>;
  }

  return {
    projectId,
    canvasId,
    nodeId,
    kind,
    ...(autoCreatedQuickProject ? { autoCreatedQuickProject: true } : {}),
    ...(primaryAsset ? { asset: primaryAsset } : {}),
    ...(absolutePath ? { absolutePath } : {}),
    ...(copiedTo ? { copiedTo } : {}),
    ...(wiredInputs.length > 0 ? { wiredInputs: wiredInputs.map((w) => ({ nodeId: w.sourceNodeId, handle: w.targetHandle })) } : {}),
    job: runRes.job,
    studioUrl: (openResult?.studioUrl as string | undefined) || runRes.studioUrl,
    ...(openResult ? { open: openResult } : {}),
  };
}

export async function dispatchCommand(
  parsed: ParsedArgv,
  rt: CommandRuntime,
): Promise<Record<string, unknown>> {
  const [cmd, sub, ...rest] = parsed.positionals;

  if (!cmd) {
    throw new CliError('USAGE_ERROR', 'Missing command. Run `opentv --help` to see available commands.', {
      exitCode: CLI_EXIT.USAGE,
    });
  }

  // --schema introspection for any mapped command
  if (getBoolFlag(parsed, 'schema', false)) {
    const toolName =
      cmd === 'tool' && sub === 'call' && rest[0]
        ? rest[0]
        : commandToolMapping(cmd, sub);
    if (!toolName) {
      throw new CliError('SCHEMA_UNAVAILABLE', `No underlying MCP tool schema for \`opentv ${[cmd, sub].filter(Boolean).join(' ')}\`.`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }
    const found = rt.client.listToolSchemas().find((t) => t.name === toolName);
    if (!found) {
      throw new CliError('UNKNOWN_TOOL', `Unknown tool: ${toolName}`, { exitCode: CLI_EXIT.USAGE });
    }
    return { tool: found.name, description: found.description, inputSchema: found.inputSchema };
  }

  switch (cmd) {
    // ==================== ONE-LINER QUICK GENERATION ====================
    case 'image':
    case 'video':
    case 'audio':
      return await handleQuickGenerate(cmd, parsed, rt);

    // ==================== STATUS / DOCTOR / AUTH / WORKSPACE / UPDATE ====================
    case 'update': {
      if (sub && sub !== 'check') {
        throw new CliError('USAGE_ERROR', `Unknown update subcommand "${sub}". Use: check`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const checked = await checkClientUpdate({
        env: rt.env,
        refresh: getBoolFlag(parsed, 'refresh', false),
        currentVersion: rt.client.runtime?.version,
      });
      return checked as unknown as Record<string, unknown>;
    }

    case 'status': {
      const checkUpdate = getBoolFlag(parsed, 'update-check', true);
      const refresh = getBoolFlag(parsed, 'refresh', false);
      const [accountStatus, accountDetails, binding, clientUpdate] = await Promise.all([
        rt.client.callTool('opentv_account_status', {}),
        rt.client.getAccountDetails(refresh).catch(ignoreNonLibraryError),
        readProjectBinding(rt.cwd),
        checkUpdate
          ? checkClientUpdate({
              env: rt.env,
              refresh,
              currentVersion: rt.client.runtime?.version,
            })
          : Promise.resolve(null),
      ]);
      const signedIn = Boolean(accountStatus.signedIn);
      const balanceUsd = signedIn ? await rt.client.getAccountBalanceUsd().catch(ignoreNonLibraryError) : null;
      return {
        transport: rt.client.mode,
        ...(clientUpdate ? { client: clientUpdate } : {}),
        studio: {
          running: rt.client.mode === 'http',
          ...(rt.client.origin ? { origin: rt.client.origin } : {}),
          ...(rt.client.runtime?.managedBy ? { managedBy: rt.client.runtime.managedBy } : {}),
          ...(rt.client.runtime?.version ? { version: rt.client.runtime.version } : {}),
        },
        account: {
          ...accountStatus,
          ...(accountDetails && typeof accountDetails.email === 'string' ? { email: accountDetails.email } : {}),
          ...(accountDetails && typeof accountDetails.userId === 'string' ? { userId: accountDetails.userId } : {}),
          ...(accountDetails && typeof accountDetails.displayName === 'string'
            ? { displayName: accountDetails.displayName }
            : {}),
          ...(accountDetails && typeof accountDetails.workspaceId === 'string'
            ? { workspaceId: accountDetails.workspaceId }
            : {}),
          ...(accountDetails && typeof accountDetails.workspaceName === 'string'
            ? { workspaceName: accountDetails.workspaceName }
            : {}),
          ...(accountDetails && typeof accountDetails.workspaceType === 'string'
            ? { workspaceType: accountDetails.workspaceType }
            : {}),
          ...(accountDetails && accountDetails.activeWorkspace
            ? { activeWorkspace: accountDetails.activeWorkspace }
            : {}),
          ...(accountDetails && Array.isArray(accountDetails.workspaces)
            ? { workspaces: accountDetails.workspaces }
            : {}),
          ...(balanceUsd !== null ? { balanceUsd } : {}),
        },
        binding: binding ? { filePath: binding.filePath, ...binding.binding } : null,
      };
    }

    case 'doctor': {
      return await rt.client.callTool('opentv_doctor', {
        includeModelsSummary: getBoolFlag(parsed, 'include-models', true),
      });
    }

    case 'login': return loginCommand(parsed, rt);

    case 'logout': {
      const account = await rt.client.logoutAccount();
      return { ok: true, account };
    }

    case 'workspace': {
      if (sub === 'list' || !sub) {
        const details = await rt.client.getAccountDetails(getBoolFlag(parsed, 'refresh', true));
        return {
          signedIn: Boolean(details.signedIn),
          workspaceId: typeof details.workspaceId === 'string' ? details.workspaceId : null,
          ...(typeof details.workspaceName === 'string' ? { workspaceName: details.workspaceName } : {}),
          ...(typeof details.workspaceType === 'string' ? { workspaceType: details.workspaceType } : {}),
          ...(details.activeWorkspace ? { activeWorkspace: details.activeWorkspace } : {}),
          workspaces: Array.isArray(details.workspaces) ? details.workspaces : [],
        };
      }
      if (sub === 'use') {
        const workspaceId = rest[0]?.trim();
        if (!workspaceId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv workspace use <workspaceId>', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const account = await rt.client.switchWorkspace(workspaceId);
        return { ok: true, activeWorkspaceId: workspaceId, account };
      }
      throw new CliError('USAGE_ERROR', `Unknown workspace subcommand "${sub}". Use: list | use`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== OPEN STUDIO CANVAS ====================
    case 'open': {
      const explicitProject = sub && !sub.startsWith('-') ? sub : undefined;
      const viewRaw = getStringFlag(parsed, 'view') as OpenStudioView | undefined;
      if (viewRaw && !VALID_VIEWS.has(viewRaw)) {
        throw new CliError(
          'USAGE_ERROR',
          `Invalid --view "${viewRaw}". Expected one of: ${[...VALID_VIEWS].join(', ')}`,
          { exitCode: CLI_EXIT.USAGE },
        );
      }
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, {
        required: false,
        explicitProjectId: explicitProject,
        env: rt.env,
      });
      return (await openStudioCanvas(rt.client, {
        projectId: viewRaw && !explicitProject && !hasFlag(parsed, 'project', 'project-id') ? undefined : ctx.projectId,
        canvasId: ctx.canvasId,
        view: viewRaw,
        web: getBoolFlag(parsed, 'web', false),
        openBrowser: getBoolFlag(parsed, 'open', true),
        launch: getBoolFlag(parsed, 'launch', true),
        env: rt.env,
      })) as unknown as Record<string, unknown>;
    }

    // ==================== PROJECT ====================
    case 'project': {
      if (sub === 'list') {
        const limit = getNumberFlag(parsed, 'limit');
        return await rt.client.callTool('opentv_list_projects', {
          ...(limit !== undefined ? { limit } : {}),
        });
      }
      if (sub === 'create') {
        const name = rest.join(' ').trim() || getStringFlag(parsed, 'name');
        if (!name) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv project create <name> [--kind ...] [--aspect 9:16] [--use]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const kind = getStringFlag(parsed, 'kind');
        const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio');
        const description = getStringFlag(parsed, 'description');
        const rootDir = getStringFlag(parsed, 'dir', 'root-dir');
        const tags = getStringListFlag(parsed, 'tags', 'tag');
        const created = await rt.client.callTool<{
          project?: { id: string; name?: string; activeCanvasId?: string; rootDir?: string };
          canvas?: { id: string };
          studioUrl?: string;
        }>('opentv_create_project', {
          name,
          ...(kind ? { kind } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(description ? { description } : {}),
          ...(rootDir ? { rootDir: path.resolve(rt.cwd, rootDir) } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        });
        let binding: Record<string, unknown> | undefined;
        if (getBoolFlag(parsed, 'use', false) && created.project?.id) {
          const saved = await writeProjectBinding(rt.binding, {
            projectId: created.project.id,
            canvasId: created.canvas?.id || created.project.activeCanvasId,
            projectName: created.project.name,
            rootDir: created.project.rootDir,
          });
          binding = { filePath: saved.filePath, ...saved.binding };
        }
        return { ...created, ...(binding ? { binding } : {}) };
      }
      if (sub === 'use') {
        const target = rest[0]?.trim() || getStringFlag(parsed, 'project', 'project-id', 'dir');
        if (!target) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv project use <projectId|folderPath> [--canvas <canvasId>]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const canvasId = getStringFlag(parsed, 'canvas', 'canvas-id');
        const resolvedDir = path.resolve(rt.cwd, target);
        const isDir = existsSync(resolvedDir);
        const opened = await rt.client.callTool<{
          project?: { id: string; name?: string; activeCanvasId?: string; rootDir?: string };
          canvas?: { id: string };
          studioUrl?: string;
        }>(
          'opentv_open_project',
          isDir
            ? { rootDir: resolvedDir, ...(canvasId ? { canvasId } : {}) }
            : { projectId: target, ...(canvasId ? { canvasId } : {}) },
        );
        const projectId = opened.project?.id;
        if (!projectId) {
          throw new CliError('PROJECT_NOT_FOUND', `Could not open project "${target}".`);
        }
        const saved = await writeProjectBinding(rt.binding, {
          projectId,
          canvasId: canvasId || opened.canvas?.id || opened.project?.activeCanvasId,
          projectName: opened.project?.name,
          rootDir: opened.project?.rootDir,
        });
        return {
          ...opened,
          binding: { filePath: saved.filePath, ...saved.binding },
        };
      }
      if (sub === 'unuse') {
        return await clearProjectBinding(rt.binding);
      }
      if (sub === 'export') {
        const ctx = await resolveProjectCanvas(parsed, rt.cwd, {
          required: true,
          explicitProjectId: rest[0]?.trim(),
          env: rt.env,
        });
        const outputPath = getStringFlag(parsed, 'output', 'out');
        const archive = await rt.client.callTool('opentv_export_project', {
          projectId: ctx.projectId,
          ...(outputPath ? { outputPath: path.resolve(rt.cwd, outputPath) } : {}),
        });
        return { ...archive, projectsDir: rt.client.projectsDir };
      }
      if (sub === 'import') {
        const zipPath = rest[0]?.trim();
        if (!zipPath) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv project import <archive.opentv.zip> [--name <name>] [--use]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const resolvedZip = path.resolve(rt.cwd, zipPath);
        if (!existsSync(resolvedZip)) {
          throw new CliError('FILE_NOT_FOUND', `Archive file not found: ${resolvedZip}`, {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const name = getStringFlag(parsed, 'name');
        const imported = await rt.client.importProjectArchive(resolvedZip, name);
        let binding: Record<string, unknown> | undefined;
        if (getBoolFlag(parsed, 'use', false)) {
          const saved = await writeProjectBinding(rt.binding, {
            projectId: imported.project.id,
            canvasId: imported.canvas.id,
            projectName: imported.project.name,
            rootDir: imported.project.rootDir,
          });
          binding = { filePath: saved.filePath, ...saved.binding };
        }
        return { ...imported, ...(binding ? { binding } : {}) };
      }
      throw new CliError('USAGE_ERROR', `Unknown project subcommand "${sub ?? ''}". Use: list | create | use | unuse | export | import`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== CANVAS ====================
    case 'canvas': {
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      if (sub === 'list') {
        return await rt.client.callTool('opentv_list_canvases', { projectId: ctx.projectId });
      }
      if (sub === 'create') {
        const name = rest.join(' ').trim() || getStringFlag(parsed, 'name');
        if (!name) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv canvas create <name> [--activate]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const created = await rt.client.callTool<{ canvas?: { id: string } }>('opentv_create_canvas', {
          projectId: ctx.projectId,
          name,
          activate: getBoolFlag(parsed, 'activate', true),
        });
        if (getBoolFlag(parsed, 'use', false) && created.canvas?.id && ctx.projectId) {
          const existing = await readProjectBinding(rt.cwd);
          await writeProjectBinding(rt.binding, {
            projectId: ctx.projectId,
            canvasId: created.canvas.id,
            projectName: existing?.binding.projectName,
            rootDir: existing?.binding.rootDir,
          });
        }
        return created;
      }
      if (sub === 'get' || !sub) {
        const res = await rt.client.callTool<{ canvas?: Record<string, unknown> }>('opentv_get_canvas', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
        });
        if (getBoolFlag(parsed, 'summary', false) && res.canvas) {
          return {
            ...res,
            canvas: summarizeCanvas(res.canvas),
          };
        }
        return res;
      }
      throw new CliError('USAGE_ERROR', `Unknown canvas subcommand "${sub}". Use: list | create | get`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== WORKFLOW ====================
    case 'workflow': {
      if (sub !== 'build') {
        throw new CliError('USAGE_ERROR', `Unknown workflow subcommand "${sub ?? ''}". Use: build`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const payload = (await readJsonInput(parsed, rt.cwd, {
        required: true,
        stdinReader: rt.stdinReader,
      }))!;
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, {
        required: !payload.projectId,
        explicitProjectId: typeof payload.projectId === 'string' ? payload.projectId : undefined,
        env: rt.env,
      });
      const rawNodes = Array.isArray(payload.nodes)
        ? payload.nodes.map((node) => {
            if (node && typeof node === 'object' && !Array.isArray(node)) {
              const rec = node as Record<string, unknown>;
              if (typeof rec.alias === 'string' && !rec.key && !rec.id && !rec.refId) {
                const { alias, ...restNode } = rec;
                return { ...restNode, key: alias };
              }
            }
            return node;
          })
        : payload.nodes;
      const built = await rt.client.callTool<{
        canvas?: { id?: string };
        canvasId?: string;
        addedNodes?: Array<{ id: string }>;
        idMap?: Record<string, string>;
      }>('opentv_batch_build_workflow', {
        ...payload,
        ...(rawNodes !== undefined ? { nodes: rawNodes } : {}),
        projectId: (payload.projectId as string | undefined) || ctx.projectId,
        ...((payload.canvasId || ctx.canvasId) ? { canvasId: payload.canvasId || ctx.canvasId } : {}),
      });
      const builtCanvasId = built.canvas?.id || built.canvasId || (payload.canvasId as string | undefined) || ctx.canvasId;
      let runResult: Record<string, unknown> | undefined;
      if (getBoolFlag(parsed, 'run', false)) {
        const rawIds = Array.isArray(built.addedNodes)
          ? built.addedNodes.map((n) => n.id)
          : built.idMap
            ? Object.values(built.idMap)
            : [];
        const nodeIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
        if (nodeIds.length > 0) {
          runResult = await rt.client.callTool('opentv_run_workflow', {
            projectId: (payload.projectId as string | undefined) || ctx.projectId,
            ...(builtCanvasId ? { canvasId: builtCanvasId } : {}),
            nodeIds,
          });
        }
      }
      let openResult: Record<string, unknown> | undefined;
      if (getBoolFlag(parsed, 'open', false)) {
        openResult = (await openStudioCanvas(rt.client, {
          projectId: (payload.projectId as string | undefined) || ctx.projectId,
          canvasId: builtCanvasId,
          env: rt.env,
        })) as unknown as Record<string, unknown>;
      }
      return {
        ...built,
        ...(runResult ? { run: runResult } : {}),
        ...(openResult ? { open: openResult } : {}),
      };
    }

    // ==================== NODE ====================
    case 'node': {
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      if (sub === 'get') {
        const nodeId = rest[0]?.trim();
        if (!nodeId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv node get <nodeId>', { exitCode: CLI_EXIT.USAGE });
        }
        return await rt.client.callTool('opentv_get_node', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          nodeId,
        });
      }
      if (sub === 'add') {
        const extra = (await readJsonInput(parsed, rt.cwd, { stdinReader: rt.stdinReader })) ?? {};
        const type = getStringFlag(parsed, 'type') ?? (typeof extra.type === 'string' ? extra.type : undefined);
        if (!type) {
          throw new CliError(
            'USAGE_ERROR',
            'Usage: opentv node add --type <text|script|director|image|video|audio|editor|stage3d> [options]',
            { exitCode: CLI_EXIT.USAGE },
          );
        }
        const x = getNumberFlag(parsed, 'x');
        const y = getNumberFlag(parsed, 'y');
        const position = x !== undefined || y !== undefined ? { x: x ?? 0, y: y ?? 0 } : extra.position;
        const label = getStringFlag(parsed, 'label');
        const prompt = getStringFlag(parsed, 'prompt');
        const dialogueText = getStringFlag(parsed, 'dialogue', 'dialogue-text');
        const model = getStringFlag(parsed, 'model');
        const providerId = getStringFlag(parsed, 'provider', 'provider-id');
        const mode = getStringFlag(parsed, 'mode');
        const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio');
        const resolution = getStringFlag(parsed, 'resolution');
        const durationSec = getNumberFlag(parsed, 'duration', 'duration-sec');
        const voiceId = getStringFlag(parsed, 'voice', 'voice-id');
        const audioTrackKind = getStringFlag(parsed, 'track-kind', 'audio-track-kind');
        const id = getStringFlag(parsed, 'id');
        const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');

        return await rt.client.callTool('opentv_add_node', {
          ...extra,
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          type,
          ...(id ? { id } : {}),
          ...(position ? { position } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(dialogueText !== undefined ? { dialogueText } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(providerId !== undefined ? { providerId } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(aspectRatio !== undefined ? { aspectRatio } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(voiceId !== undefined ? { voiceId } : {}),
          ...(audioTrackKind !== undefined ? { audioTrackKind } : {}),
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      }
      if (sub === 'update') {
        const nodeId = rest[0]?.trim() || getStringFlag(parsed, 'node', 'node-id');
        if (!nodeId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv node update <nodeId> [--prompt ...] [--model ...] [--x N --y N]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const extra = (await readJsonInput(parsed, rt.cwd, { stdinReader: rt.stdinReader })) ?? {};
        const x = getNumberFlag(parsed, 'x');
        const y = getNumberFlag(parsed, 'y');
        const position = x !== undefined || y !== undefined ? { x: x ?? 0, y: y ?? 0 } : extra.position;
        const label = getStringFlag(parsed, 'label');
        const prompt = getStringFlag(parsed, 'prompt');
        const dialogueText = getStringFlag(parsed, 'dialogue', 'dialogue-text');
        const model = getStringFlag(parsed, 'model');
        const mode = getStringFlag(parsed, 'mode');
        const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio');
        const resolution = getStringFlag(parsed, 'resolution');
        const durationSec = getNumberFlag(parsed, 'duration', 'duration-sec');
        const activeTakeIndex = getNumberFlag(parsed, 'take', 'active-take');
        const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');

        return await rt.client.callTool('opentv_update_node', {
          ...extra,
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          nodeId,
          ...(position ? { position } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(dialogueText !== undefined ? { dialogueText } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(aspectRatio !== undefined ? { aspectRatio } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(activeTakeIndex !== undefined ? { activeTakeIndex } : {}),
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      }
      if (sub === 'delete') {
        const nodeId = rest[0]?.trim();
        if (!nodeId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv node delete <nodeId>', { exitCode: CLI_EXIT.USAGE });
        }
        const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');
        return await rt.client.callTool('opentv_delete_node', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          nodeId,
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      }
      throw new CliError('USAGE_ERROR', `Unknown node subcommand "${sub ?? ''}". Use: get | add | update | delete`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== EDGE ====================
    case 'edge': {
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      if (sub === 'connect') {
        const [source, target] = rest;
        if (!source || !target) {
          throw new CliError(
            'USAGE_ERROR',
            'Usage: opentv edge connect <sourceNodeId> <targetNodeId> [--handle first_frame|last_frame|ref_image|prompt|video|audio]',
            { exitCode: CLI_EXIT.USAGE },
          );
        }
        const targetHandle = getStringFlag(parsed, 'handle', 'target-handle');
        const sourceHandle = getStringFlag(parsed, 'source-handle');
        const label = getStringFlag(parsed, 'label');
        const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');
        return await rt.client.callTool('opentv_connect_nodes', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          source,
          target,
          ...(sourceHandle ? { sourceHandle } : {}),
          ...(targetHandle ? { targetHandle } : {}),
          ...(label ? { label } : {}),
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      }
      if (sub === 'disconnect') {
        const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');
        if (rest.length === 1) {
          return await rt.client.callTool('opentv_disconnect_nodes', {
            projectId: ctx.projectId,
            ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
            edgeId: rest[0],
            ...(expectedRevision ? { expectedRevision } : {}),
          });
        }
        if (rest.length >= 2) {
          return await rt.client.callTool('opentv_disconnect_nodes', {
            projectId: ctx.projectId,
            ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
            source: rest[0],
            target: rest[1],
            ...(expectedRevision ? { expectedRevision } : {}),
          });
        }
        throw new CliError('USAGE_ERROR', 'Usage: opentv edge disconnect <edgeId> OR <sourceNodeId> <targetNodeId>', {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      throw new CliError('USAGE_ERROR', `Unknown edge subcommand "${sub ?? ''}". Use: connect | disconnect`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== ENTITY ====================
    case 'entity': {
      if (sub !== 'extract') {
        throw new CliError('USAGE_ERROR', `Unknown entity subcommand "${sub ?? ''}". Use: extract`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      const nodeId = getStringFlag(parsed, 'node', 'node-id');
      let text = getStringFlag(parsed, 'text');
      const filePath = getStringFlag(parsed, 'file', 'input');
      if (!text && filePath) {
        const resolved = path.resolve(rt.cwd, filePath);
        if (!existsSync(resolved)) {
          throw new CliError('FILE_NOT_FOUND', `Script file not found: ${resolved}`, { exitCode: CLI_EXIT.USAGE });
        }
        text = await readFile(resolved, 'utf8');
      }
      const model = getStringFlag(parsed, 'model');
      return await rt.client.callTool('opentv_extract_entities', {
        projectId: ctx.projectId,
        ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(text ? { text } : {}),
        createCharacterNodes: getBoolFlag(parsed, 'create-nodes', false),
        createMaterialPresets: getBoolFlag(parsed, 'create-presets', false),
        ...(model ? { model } : {}),
      });
    }

    // ==================== MODELS ====================
    case 'model': {
      if (sub && sub !== 'list' && sub !== 'search') {
        throw new CliError('USAGE_ERROR', `Unknown model subcommand "${sub}". Use: list | search`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const modality = getStringFlag(parsed, 'modality');
      const providerId = getStringFlag(parsed, 'provider', 'provider-id');
      const query = getStringFlag(parsed, 'query') || (sub === 'search' ? rest.join(' ').trim() || undefined : undefined);
      const costTier = getStringFlag(parsed, 'cost-tier');
      const limit = getNumberFlag(parsed, 'limit');
      const res = await rt.client.callTool<{
        models?: Array<{ available?: boolean; [key: string]: unknown }>;
        [key: string]: unknown;
      }>('opentv_list_models', {
        ...(modality ? { modality } : {}),
        ...(providerId ? { providerId } : {}),
        ...(query ? { query } : {}),
        ...(costTier ? { costTier } : {}),
        ...(hasFlag(parsed, 'first-last-frame') ? { supportsFirstLastFrame: true } : {}),
        ...(hasFlag(parsed, 'ref-images') ? { supportsReferenceImages: true } : {}),
        ...(hasFlag(parsed, 'audio-output') ? { supportsAudioOutput: true } : {}),
        ...(hasFlag(parsed, 'refresh') ? { refresh: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      if (getBoolFlag(parsed, 'available-only', false) && Array.isArray(res.models)) {
        const filtered = res.models.filter((m) => m.available === true);
        return { ...res, models: filtered, total: filtered.length };
      }
      return res;
    }

    // ==================== ASSETS & MEDIA ====================
    case 'asset': {
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      if (sub === 'list') {
        const kind = getStringFlag(parsed, 'kind');
        const category = getStringFlag(parsed, 'category');
        return await rt.client.callTool('opentv_list_assets', {
          projectId: ctx.projectId,
          ...(kind ? { kind } : {}),
          ...(category ? { category } : {}),
        });
      }
      if (sub === 'import') {
        const localPath = rest[0]?.trim() || getStringFlag(parsed, 'file', 'source');
        if (!localPath) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv asset import <localPath> [--role ...] [--create-node] [--attach <nodeId>]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const resolved = path.resolve(rt.cwd, localPath);
        if (!existsSync(resolved)) {
          throw new CliError('FILE_NOT_FOUND', `Local asset file not found: ${resolved}`, {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const category = getStringFlag(parsed, 'category');
        const role = getStringFlag(parsed, 'role');
        const attachToNodeId = getStringFlag(parsed, 'attach', 'attach-node');
        const attachTarget = getStringFlag(parsed, 'attach-target');
        const nodeLabel = getStringFlag(parsed, 'label');
        const createNode = getBoolFlag(parsed, 'create-node', false);
        return await withStagedLocalMedia(resolved, rt, async ({ toolPath }) =>
          rt.client.callTool('opentv_import_asset', {
            projectId: ctx.projectId,
            ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
            sourcePath: toolPath,
            ...(category ? { category } : {}),
            ...(role ? { role } : {}),
            ...(attachToNodeId ? { attachToNodeId } : {}),
            ...(attachTarget ? { attachTarget } : {}),
            ...(createNode ? { createNode: true } : {}),
            ...(nodeLabel ? { nodeLabel } : {}),
          }),
        );
      }
      throw new CliError('USAGE_ERROR', `Unknown asset subcommand "${sub ?? ''}". Use: list | import`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    case 'media': {
      if (sub !== 'inspect') {
        throw new CliError('USAGE_ERROR', `Unknown media subcommand "${sub ?? ''}". Use: inspect`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const target = rest[0]?.trim() || getStringFlag(parsed, 'file');
      if (!target) {
        throw new CliError('USAGE_ERROR', 'Usage: opentv media inspect <filePath|relativePath|nodeId>', {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const resolvedFile = path.resolve(rt.cwd, target);
      if (existsSync(resolvedFile)) {
        return await withStagedLocalMedia(resolvedFile, rt, async ({ toolPath, originalPath, staged }) => {
          const inspected = await rt.client.callTool<Record<string, unknown>>('opentv_inspect_media', {
            filePath: toolPath,
          });
          if (staged && typeof inspected.filePath === 'string') {
            return { ...inspected, filePath: originalPath };
          }
          return inspected;
        });
      }
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      const looksLikePath = target.includes('/') || target.includes('\\') || /\.[a-z0-9]{2,5}$/i.test(target);
      return await rt.client.callTool('opentv_inspect_media', {
        projectId: ctx.projectId,
        ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
        ...(looksLikePath ? { relativePath: target } : { nodeId: target }),
      });
    }

    // ==================== RUN / JOB / STITCH ====================
    case 'run': {
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      const nodeIds = parsed.positionals.slice(1).filter((id) => id.trim().length > 0);
      const runAll = getBoolFlag(parsed, 'all', false);
      if (nodeIds.length === 0 && !runAll) {
        throw new CliError(
          'USAGE_ERROR',
          'Specify one or more <nodeId> arguments, or pass --all to run the entire canvas.',
          { exitCode: CLI_EXIT.USAGE },
        );
      }
      if (nodeIds.length > 0 && runAll) {
        throw new CliError('USAGE_ERROR', 'Pass either specific <nodeId>s or --all, not both.', {
          exitCode: CLI_EXIT.USAGE,
        });
      }

      if (getBoolFlag(parsed, 'dry-run', false)) {
        const canvasRes = await rt.client.callTool<{
          canvas?: { id?: string; revision?: string };
        }>('opentv_get_canvas', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
        });
        const targetCanvasId = canvasRes.canvas?.id || ctx.canvasId;
        const revision = canvasRes.canvas?.revision || '';
        if (!targetCanvasId || !ctx.projectId) {
          throw new CliError('CANVAS_NOT_FOUND', 'Could not resolve target canvas for dry-run review.');
        }
        const review = await rt.client.reviewCanvasRun(
          ctx.projectId,
          targetCanvasId,
          runAll ? { all: true } : { nodeIds },
          revision,
        );
        return {
          dryRun: true,
          projectId: ctx.projectId,
          canvasId: targetCanvasId,
          revision,
          review,
        };
      }

      const expectedRevision = getStringFlag(parsed, 'revision', 'expected-revision');
      const requiredProviderId = getStringFlag(parsed, 'provider', 'provider-id');
      let result: Record<string, unknown>;

      if (!runAll && nodeIds.length === 1) {
        const model = getStringFlag(parsed, 'model');
        const prompt = getStringFlag(parsed, 'prompt');
        const mode = getStringFlag(parsed, 'mode');
        const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio');
        const resolution = getStringFlag(parsed, 'resolution');
        const durationSec = getNumberFlag(parsed, 'duration', 'duration-sec');
        const overrides = {
          ...(model ? { model } : {}),
          ...(prompt ? { prompt } : {}),
          ...(mode ? { mode } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(resolution ? { resolution } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
        };
        result = await rt.client.callTool('opentv_run_node', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          nodeId: nodeIds[0],
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
          ...(requiredProviderId ? { requiredProviderId } : {}),
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      } else {
        const concurrency = getNumberFlag(parsed, 'concurrency');
        const stopOnError = hasFlag(parsed, 'stop-on-error')
          ? getBoolFlag(parsed, 'stop-on-error', false)
          : undefined;
        result = await rt.client.callTool('opentv_run_workflow', {
          projectId: ctx.projectId,
          ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
          ...(runAll ? { all: true } : { nodeIds }),
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(stopOnError !== undefined ? { stopOnError } : {}),
          ...(requiredProviderId ? { requiredProviderId } : {}),
          ...(expectedRevision ? { expectedRevision } : {}),
        });
      }

      if (getBoolFlag(parsed, 'open', false)) {
        const resultCanvas = result.canvas as { id?: string } | undefined;
        const openRes = await openStudioCanvas(rt.client, {
          projectId: ctx.projectId,
          canvasId: resultCanvas?.id || (result.canvasId as string | undefined) || ctx.canvasId,
          env: rt.env,
        });
        return { ...result, open: openRes };
      }
      return result;
    }

    case 'job': {
      if (sub === 'list') {
        const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: false, env: rt.env });
        const status = getStringFlag(parsed, 'status');
        const limit = getNumberFlag(parsed, 'limit');
        return await rt.client.callTool('opentv_list_jobs', {
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
          ...(status ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }
      if (sub === 'get') {
        const jobId = rest[0]?.trim();
        if (!jobId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv job get <jobId> [--wait] [--timeout <sec>]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const wait = getBoolFlag(parsed, 'wait', false);
        const timeoutSec = getNumberFlag(parsed, 'timeout') ?? 600;
        const deadline = Date.now() + Math.max(5, timeoutSec) * 1000;
        while (true) {
          const res = await rt.client.callTool<{
            job?: { status?: string };
          }>('opentv_get_job', { jobId });
          const st = res.job?.status;
          if (!wait || !st || !['queued', 'running', 'waiting'].includes(st)) {
            return res;
          }
          if (Date.now() >= deadline) {
            return { ...res, timedOut: true };
          }
          await delay(2_000);
        }
      }
      if (sub === 'cancel') {
        const jobId = rest[0]?.trim();
        if (!jobId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv job cancel <jobId>', { exitCode: CLI_EXIT.USAGE });
        }
        return await rt.client.callTool('opentv_cancel_job', { jobId });
      }
      throw new CliError('USAGE_ERROR', `Unknown job subcommand "${sub ?? ''}". Use: list | get | cancel`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    case 'stitch': {
      const payload = (await readJsonInput(parsed, rt.cwd, { stdinReader: rt.stdinReader })) ?? {};
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, {
        required: !payload.projectId,
        explicitProjectId: typeof payload.projectId === 'string' ? payload.projectId : undefined,
        env: rt.env,
      });
      const clipFlags = getStringListFlag(parsed, 'clip', 'clips');
      const outputFilename = getStringFlag(parsed, 'output', 'out', 'output-filename');
      const aspectRatio = getStringFlag(parsed, 'aspect', 'aspect-ratio') as AspectRatio | undefined;
      const explicitWidth = getNumberFlag(parsed, 'width');
      const explicitHeight = getNumberFlag(parsed, 'height');
      const inferredDims = aspectRatio ? resolveDefaultDimensions(aspectRatio) : undefined;
      const width = explicitWidth ?? (typeof payload.width === 'number' ? payload.width : inferredDims?.width);
      const height = explicitHeight ?? (typeof payload.height === 'number' ? payload.height : inferredDims?.height);
      const srtPath = getStringFlag(parsed, 'subtitles', 'srt');
      let subtitlesSrt = typeof payload.subtitlesSrt === 'string' ? payload.subtitlesSrt : undefined;
      if (srtPath) {
        const resolvedSrt = path.resolve(rt.cwd, srtPath);
        if (!existsSync(resolvedSrt)) {
          throw new CliError('FILE_NOT_FOUND', `Subtitle file not found: ${resolvedSrt}`, {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        subtitlesSrt = await readFile(resolvedSrt, 'utf8');
      }
      const clipPaths =
        clipFlags.length > 0
          ? clipFlags
          : Array.isArray(payload.clipPaths)
            ? payload.clipPaths
            : undefined;
      return await rt.client.callTool('opentv_stitch_video', {
        ...payload,
        projectId: (payload.projectId as string | undefined) || ctx.projectId,
        ...(clipPaths ? { clipPaths } : {}),
        ...(outputFilename ? { outputFilename } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(subtitlesSrt ? { subtitlesSrt } : {}),
      });
    }
    // ==================== TEMPLATES & REF ANALYZE ====================
    case 'template': {
      if (sub === 'list') {
        const category = getStringFlag(parsed, 'category');
        return await rt.client.callTool('opentv_list_templates', {
          ...(category ? { category } : {}),
        });
      }
      if (sub === 'use') {
        const templateId = rest[0]?.trim();
        if (!templateId) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv template use <templateId> [--name <name>] [--into <projectId>] [--use]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const name = getStringFlag(parsed, 'name');
        const intoProjectId = getStringFlag(parsed, 'into', 'project', 'project-id');
        const res = await rt.client.callTool<{
          project?: { id: string; name?: string; activeCanvasId?: string; rootDir?: string };
          canvas?: { id: string };
        }>('opentv_instantiate_template', {
          templateId,
          ...(name ? { name } : {}),
          ...(intoProjectId ? { projectId: intoProjectId } : {}),
        });
        let binding: Record<string, unknown> | undefined;
        if (getBoolFlag(parsed, 'use', false) && res.project?.id) {
          const saved = await writeProjectBinding(rt.binding, {
            projectId: res.project.id,
            canvasId: res.canvas?.id || res.project.activeCanvasId,
            projectName: res.project.name,
            rootDir: res.project.rootDir,
          });
          binding = { filePath: saved.filePath, ...saved.binding };
        }
        return { ...res, ...(binding ? { binding } : {}) };
      }
      throw new CliError('USAGE_ERROR', `Unknown template subcommand "${sub ?? ''}". Use: list | use`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    case 'ref': {
      if (sub !== 'analyze') {
        throw new CliError('USAGE_ERROR', `Unknown ref subcommand "${sub ?? ''}". Use: analyze`, {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const target = rest[0]?.trim() || getStringFlag(parsed, 'file');
      if (!target) {
        throw new CliError('USAGE_ERROR', 'Usage: opentv ref analyze <videoUrl|filePath> [--start N --end N --max-shots N]', {
          exitCode: CLI_EXIT.USAGE,
        });
      }
      const ctx = await resolveProjectCanvas(parsed, rt.cwd, { required: true, env: rt.env });
      const isUrl = /^https?:\/\//i.test(target);
      const startSec = getNumberFlag(parsed, 'start', 'start-sec');
      const endSec = getNumberFlag(parsed, 'end', 'end-sec');
      const maxDurationSec = getNumberFlag(parsed, 'max-duration');
      const maxShots = getNumberFlag(parsed, 'max-shots');
      const baseArgs = {
        projectId: ctx.projectId,
        ...(ctx.canvasId ? { canvasId: ctx.canvasId } : {}),
        ...(startSec !== undefined ? { startSec } : {}),
        ...(endSec !== undefined ? { endSec } : {}),
        ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
        ...(maxShots !== undefined ? { maxShots } : {}),
      };
      if (isUrl) {
        return await rt.client.callTool('opentv_analyze_reference', {
          ...baseArgs,
          videoUrl: target,
        });
      }
      const resolvedFile = path.resolve(rt.cwd, target);
      return await withStagedLocalMedia(resolvedFile, rt, async ({ toolPath }) =>
        rt.client.callTool('opentv_analyze_reference', {
          ...baseArgs,
          filePath: toolPath,
        }),
      );
    }

    // ==================== UNIVERSAL TOOL ESCAPE HATCH ====================
    case 'tool': {
      if (sub === 'list') {
        const query = getStringFlag(parsed, 'query')?.toLowerCase();
        const catalog = rt.client.listToolCatalog();
        const tools = query
          ? catalog.filter(
              (t) =>
                t.name.toLowerCase().includes(query) ||
                t.title.toLowerCase().includes(query) ||
                t.description.toLowerCase().includes(query),
            )
          : catalog;
        return { total: tools.length, tools };
      }
      if (sub === 'schema') {
        const toolName = rest[0]?.trim();
        if (!toolName) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv tool schema <toolName>', { exitCode: CLI_EXIT.USAGE });
        }
        const found = rt.client.listToolSchemas().find((t) => t.name === toolName);
        if (!found) {
          throw new CliError('UNKNOWN_TOOL', `Unknown MCP tool: ${toolName}`, {
            exitCode: CLI_EXIT.USAGE,
            hint: 'Run `opentv tool list` to see all available tools.',
          });
        }
        return found;
      }
      if (sub === 'call') {
        const toolName = rest[0]?.trim();
        if (!toolName) {
          throw new CliError('USAGE_ERROR', 'Usage: opentv tool call <toolName> [--json \'{...}\' | --input <file|->]', {
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const args = (await readJsonInput(parsed, rt.cwd, { stdinReader: rt.stdinReader })) ?? {};
        return await rt.client.callTool(toolName, args);
      }
      throw new CliError('USAGE_ERROR', `Unknown tool subcommand "${sub ?? ''}". Use: list | schema | call`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    // ==================== SKILLS & SHIM INSTALLATION ====================
    case 'skills': {
      if (sub === 'list' || !sub) {
        const skills = await listBundledSkills(REPO_ROOT);
        return { total: skills.length, skills };
      }
      if (sub === 'install') {
        const host = getStringFlag(parsed, 'host') || (getBoolFlag(parsed, 'auto', false) ? 'auto' : 'codex');
        const skillsDirectory = getStringFlag(parsed, 'skills-dir');
        const force = getBoolFlag(parsed, 'force', false);
        const home = getStringFlag(parsed, 'home');
        const targetHosts =
          host === 'auto'
            ? [...SUPPORTED_MCP_HOSTS]
            : host
                .split(',')
                .map((h) => h.trim())
                .filter(Boolean);
        const results: Array<Record<string, unknown>> = [];
        const seenSkillDirs = new Set<string>();
        for (const h of targetHosts) {
          const normalized = normalizeMcpHost(h);
          const resolvedDir = path.resolve(skillsDirectory ?? defaultHostSkillsDir(normalized, rt.env));
          const dirKey = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
          if (seenSkillDirs.has(dirKey)) continue;
          seenSkillDirs.add(dirKey);
          const res = await installBundledSkillsToDirectory({
            host: normalized,
            skillsDirectory: resolvedDir,
            ...(home ? { home } : {}),
            force,
            env: rt.env,
          });
          results.push(res);
        }
        return { installed: results };
      }
      throw new CliError('USAGE_ERROR', `Unknown skills subcommand "${sub}". Use: list | install`, {
        exitCode: CLI_EXIT.USAGE,
      });
    }

    case 'install-shim': {
      const home = getStringFlag(parsed, 'home');
      const binDir = getStringFlag(parsed, 'bin-dir');
      const envOpenTvHome = rt.env.OPENTV_HOME?.trim();
      const userHome = rt.env.HOME || rt.env.USERPROFILE || os.homedir();
      const defaultLinkDir =
        binDir ||
        (!home && !envOpenTvHome && process.platform !== 'win32' && existsSync(path.join(userHome, '.local', 'bin'))
          ? path.join(userHome, '.local', 'bin')
          : undefined);
      const installed = await installManagedCliShim({
        ...(home ? { home } : {}),
        ...(defaultLinkDir ? { linkToBinDir: defaultLinkDir } : {}),
        env: rt.env,
      });
      return installed as unknown as Record<string, unknown>;
    }

    default:
      throw new CliError('UNKNOWN_COMMAND', `Unknown command "${cmd}".`, {
        exitCode: CLI_EXIT.USAGE,
        hint: 'Run `opentv --help` to see all supported commands, or `opentv tool list` for raw MCP tools.',
      });
  }
}
