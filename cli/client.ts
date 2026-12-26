import { LibraryError } from '../server/projects/library-lock.ts';
import { BRAND } from '../shared/brand.ts';
import { isStudioEndpoint, liveRuntimeSession } from '../server/mcp/session.ts';
import { loopbackFetch } from '../server/loopback-fetch.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AspectRatio, ModelDescriptor, ProjectMetadata, CanvasDocument } from '../shared/types.ts';
import type { WorkflowScope } from '../shared/workflow-scope.ts';
import type { RunReview } from '../shared/run-review.ts';
import { OPENTV_INSTALLER_APP_VERSION } from '../server/mcp/hosts.ts';
import { readRuntimeState, resolveRuntimeStatePath, type OpenTvRuntimeState } from '../server/mcp/runtime-state.ts';
import {
  callOpenTvMcpTool,
  createDefaultMcpDeps,
  listMcpToolCatalog,
  listMcpToolSchemas,
  listWorkflowTemplates,
  type McpDeps,
  type McpToolCatalogEntry,
} from '../server/mcp/tools.ts';
import { publicSnapshot } from '../server/mcp/tool-failure.ts';
import { ProjectsLocationError, requireProjectsLocation, sameProjectRoot } from '../server/projects/location.ts';
import { REPO_ROOT } from '../server/paths.ts';
import { importProjectZip } from '../server/projects/archive.ts';
import { cancelPendingLogin, getCachedAccountUserId } from '../server/providers/opendesign.ts';
import { getProviderService, loadLocalEnvOnce } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { reviewRun } from '../server/workflows/run-review.ts';
import { CLI_EXIT, CliError, classifyToolErrorExitCode, type CliExitCode } from './args.ts';

export type CliTransportMode = 'http' | 'local';

export interface CliClientOptions {
  forceLocal?: boolean;
  previewOnly?: boolean;
  serverUrl?: string;
  projectsRoot?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HealthProbeResult {
  alive: boolean;
  origin: string;
  runtime: OpenTvRuntimeState | null;
  localProjectsDir?: string;
  projectsDir?: string;
}

function checkLibraryFailure(body: { code?: unknown; error?: unknown } | null) {
  if (typeof body?.code === 'string' && /^library_[a-z0-9_]+$/.test(body.code)) {
    const message = typeof body.error === 'string' ? body.error : `Project library unavailable (${body.code}).`;
    throw new CliError(body.code, message);
  }
}

async function checkLibraryResponse(response: Response) {
  if (!response.ok) {
    checkLibraryFailure(await response.clone().json().catch(() => null));
  }
  return response;
}

async function unhealthyStudio(response: Response): Promise<never> {
  await checkLibraryResponse(response);
  throw new CliError('STUDIO_UNHEALTHY', `Studio health check failed (HTTP ${response.status}).`);
}

// A crashed Studio may leave its port to a different HTTP service. Only
// discovery can treat an unmarked, missing health route as an absent server.
async function checkDiscoveredHealth(response: Response) {
  if (response.status === 404 && !response.headers.has('X-OpenTV-Instance') && !response.headers.has('X-OpenTV-Auth')) {
    await checkLibraryResponse(response);
    return;
  }
  await unhealthyStudio(response);
}

export function ignoreNonLibraryError(error: unknown) {
  if (error instanceof LibraryError || (error instanceof CliError && error.code.startsWith('library_'))) throw error;
  return null;
}

// GET /api/health includes both media probes. Only hosted servers omit
// projectsDir. Authenticated sidecars have a separate, redacted response.
// Desktop startup bundles this file, so keep the check free of schema libraries.
// Newer servers may add fields, but none may name another service.
function studioHealth(body: unknown): { projectsDir?: string; pid?: number } | null {
  if (typeof body !== 'object' || body === null || 'service' in body) return null;
  const h = body as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' && !!value.trim();
  const { projectsDir, pid } = h;
  if (h.ok !== true || !text(h.version)) return null;
  if (typeof h.ffmpegAvailable !== 'boolean' || h.ffmpegAvailable !== text(h.ffmpegPath)) return null;
  if (typeof h.ffprobeAvailable !== 'boolean' || h.ffprobeAvailable !== text(h.ffprobePath)) return null;
  if (projectsDir !== undefined && (typeof projectsDir !== 'string' ||
      !(path.posix.isAbsolute(projectsDir) || path.win32.isAbsolute(projectsDir)))) return null;
  if (pid !== undefined && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) return null;
  return { projectsDir, pid };
}

async function probeJson(response: Response) {
  // A timed-out or truncated body cannot establish Studio identity.
  return response.json().catch(ignoreNonLibraryError);
}

// Requests to this machine never go through an environment proxy, whether the
// address came from runtime.json, a flag or a variable.
function sendTo(url: string, init: RequestInit) {
  return /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(\/|$)/i.test(url)
    ? loopbackFetch(url, init, true) : fetch(url, init);
}

async function readOriginHealth(
  origin: string, timeoutMs = 1_500, projectsRoot?: string,
  onUnhealthy: (response: Response) => Promise<void> = unhealthyStudio,
) {
  const res = await sendTo(`${origin.replace(/\/+$/, '')}/api/health`, {
    signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
  }).catch(() => null);
  if (!res) return null;
  if (!res.ok) {
    await onUnhealthy(res);
    return null;
  }
  if (res.status !== 200 || res.headers.get('X-OpenTV-Auth') === 'required') return null;
  if (res.headers.get('Content-Type')?.toLowerCase().startsWith('text/html')) return null;
  const body = await probeJson(res);
  checkLibraryFailure(body);
  const health = studioHealth(body);
  if (!health || (projectsRoot && !sameProjectRoot(health.projectsDir, projectsRoot))) return null;
  return health;
}

// A live PID can be reused. Confirm the listener without sending credentials,
// a project ID or any archive bytes when health identifies neither process nor library.
async function hasStudioConfig(origin: string) {
  const response = await loopbackFetch(origin + standaloneApiPrefix + '/runtime-config', {
    signal: AbortSignal.timeout(1_500), redirect: 'error',
  }).catch(ignoreNonLibraryError);
  if (!response) return false;
  await checkLibraryResponse(response);
  const config = response.ok && await probeJson(response);
  return Array.isArray(config?.notices) && typeof config.featureFlags?.hostedSkillsCatalogEnabled === 'boolean' &&
    typeof config.featureFlags.pricingPageEnabled === 'boolean';
}

function runtimeAlive(runtime: OpenTvRuntimeState) {
  if (!Number.isSafeInteger(runtime.pid) || runtime.pid <= 0 || runtime.pid > 0x7fffffff) return false;
  try {
    process.kill(runtime.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runtimeHealth(runtime: OpenTvRuntimeState, onUnhealthy: typeof checkDiscoveredHealth) {
  if (runtime.apiToken || runtime.mcpToken) {
    return await liveRuntimeSession(runtime, onUnhealthy) ? { projectsDir: runtime.projectsDir } : null;
  }
  if (!runtimeAlive(runtime)) return null;
  const health = await readOriginHealth(runtime.origin, undefined, undefined, onUnhealthy);
  if (!health || (health.pid !== undefined && health.pid !== runtime.pid)) return null;
  if (!health.pid && !health.projectsDir && !await hasStudioConfig(runtime.origin)) return null;
  if (!runtimeAlive(runtime)) return null;
  if (health.projectsDir && !sameProjectRoot(health.projectsDir, runtime.projectsDir)) return null;
  return { projectsDir: runtime.projectsDir };
}

export async function probeOriginHealth(origin: string, timeoutMs = 1_500, projectsRoot?: string): Promise<boolean> {
  return !!await readOriginHealth(origin, timeoutMs, projectsRoot);
}

function checkOfflineLibrary(reported: string | undefined, local: string) {
  if (!sameProjectRoot(reported, local)) {
    throw new CliError('library_stale',
      'The last Studio library does not match the local library. Restart Studio or use --local to select the local library.');
  }
}

export async function detectLiveRuntime(
  options: CliClientOptions = {},
  purpose: 'probe' | 'connect' = 'probe',
): Promise<HealthProbeResult | null> {
  const env = options.env ?? process.env;
  const explicitUrl = options.serverUrl?.trim() || env.OPENTV_SERVER_URL?.trim();
  const runtime = await readRuntimeState(resolveRuntimeStatePath(env)).catch(() => null);

  if (!explicitUrl && !runtime) return null;
  const origin = (explicitUrl || runtime?.origin || '').replace(/\/+$/, '');
  const offline = () => {
    if (purpose === 'probe') return null;
    if (explicitUrl) {
      throw new CliError('STUDIO_UNAVAILABLE',
        'Cannot connect to the requested Studio. Check the server URL or use --local to select the local library.');
    }
    const localProjectsDir = requireProjectsLocation(env, options).dir;
    checkOfflineLibrary(runtime?.projectsDir, localProjectsDir);
    return { alive: false, origin, runtime: null, localProjectsDir };
  };
  if (!origin || (!explicitUrl && origin !== runtime?.origin)) return offline();

  const matching = runtime?.origin === origin ? runtime : null;
  const location = options.projectsRoot !== undefined || !explicitUrl ? requireProjectsLocation(env, options) : undefined;
  // With no preference, keep discovering servers started with their own workspace.
  const expected = location?.source === 'default' ? undefined : location?.dir;
  if (expected && matching && !sameProjectRoot(matching.projectsDir, expected)) {
    // Embedded previews return a directory mismatch hint without opening a project.
    return options.previewOnly ? null : offline();
  }
  const onUnhealthy = explicitUrl ? unhealthyStudio : checkDiscoveredHealth;
  const selected = explicitUrl && !matching?.apiToken && !matching?.mcpToken ? null : matching;
  const health = selected
    ? await runtimeHealth(selected, onUnhealthy)
    : await readOriginHealth(origin, undefined, expected, onUnhealthy);
  if (!health) return offline();
  const projectsDir = health.projectsDir;
  // A remote server's filesystem is not the CLI's local filesystem.
  const localProjectsDir = isStudioEndpoint(origin + '/mcp') && projectsDir && path.isAbsolute(projectsDir)
    ? projectsDir : undefined;
  return { alive: true, origin, runtime: selected, localProjectsDir, projectsDir };
}

export class CliClient {
  readonly mode: CliTransportMode;
  readonly origin: string | null;
  readonly runtime: OpenTvRuntimeState | null;
  readonly localProjectsDir?: string;

  private readonly reportedDir?: string;
  private readonly options: CliClientOptions;
  private localDeps: McpDeps | null = null;
  private tracker: OpenTvTracker | null = null;
  private mcpSessionId: string | null = null;
  private rpcSeq = 1;

  private constructor(
    mode: CliTransportMode,
    origin: string | null,
    runtime: OpenTvRuntimeState | null,
    options: CliClientOptions,
    localProjectsDir?: string,
    reportedDir?: string,
  ) {
    this.reportedDir = reportedDir;
    this.localProjectsDir = localProjectsDir;
    this.mode = mode;
    this.origin = origin;
    this.runtime = runtime;
    this.options = options;
  }

  static async connect(options: CliClientOptions = {}): Promise<CliClient> {
    const studio = options.forceLocal ? null : await detectLiveRuntime(options, 'connect');
    if (studio?.alive) {
      return new CliClient('http', studio.origin, studio.runtime, options, studio.localProjectsDir, studio.projectsDir);
    }
    return new CliClient('local', null, null, options, studio?.localProjectsDir);
  }

  get projectsDir() {
    return this.origin ? this.reportedDir : this.getLocalDeps().projectStore.projectsRoot;
  }

  // Preferences can change between discovery and the first local tool call.
  checkLocalLibrary(dir: string) {
    if (this.mode === 'local' && this.localProjectsDir) checkOfflineLibrary(this.localProjectsDir, dir);
  }

  private getLocalDeps(): McpDeps {
    if (this.localDeps) return this.localDeps;
    loadLocalEnvOnce(REPO_ROOT);
    const configPath = this.options.configPath ?? getProviderService().configPath;
    this.tracker = new OpenTvTracker({
      configFilePath: configPath,
      configDir: path.dirname(configPath),
      env: this.options.env,
      sdkName: 'tracert-mcp-stdio',
      getUserId: getCachedAccountUserId,
    });
    const deps = createDefaultMcpDeps({
      env: this.options.env,
      projectsRoot: this.options.projectsRoot,
      configPath: this.options.configPath,
      tracker: this.tracker,
      transport: 'stdio',
    });
    this.checkLocalLibrary(deps.projectStore.projectsRoot);
    this.localDeps = deps;
    return deps;
  }

  listToolCatalog(): McpToolCatalogEntry[] {
    return listMcpToolCatalog();
  }

  listToolSchemas(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return listMcpToolSchemas(false) as Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;
  }

  private async request(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    const runtime = this.runtime;
    if (runtime && !await runtimeHealth(runtime, unhealthyStudio)) {
      throw new CliError('STUDIO_INSTANCE_CHANGED', 'Studio instance changed. Reconnect before retrying.');
    }
    if (runtime && runtime.origin === this.origin && runtime.origin === 'http://127.0.0.1:' + runtime.port) {
      if (url === runtime.origin + '/mcp' && runtime.mcpToken) headers.set('Authorization', 'Bearer ' + runtime.mcpToken);
      if (url.startsWith(runtime.origin + standaloneApiPrefix + '/') && runtime.apiToken) headers.set('X-OpenTV-Token', runtime.apiToken);
    }
    return checkLibraryResponse(await sendTo(url, { ...init, headers, redirect: 'error' }));
  }

  private async ensureHttpSession(): Promise<string | null> {
    if (this.mcpSessionId || !this.origin) return this.mcpSessionId;
    const clientVersion =
      this.options.env?.OPENTV_APP_VERSION?.trim() ||
      process.env.OPENTV_APP_VERSION?.trim() ||
      OPENTV_INSTALLER_APP_VERSION;
    const res = await this.request(`${this.origin}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.rpcSeq++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'opentv-cli', version: clientVersion },
        },
      }),
    });
    if (!res.ok) {
      throw new CliError('HTTP_MCP_ERROR', `Failed to initialize HTTP MCP session (HTTP ${res.status}).`);
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.mcpSessionId = sid;
    return this.mcpSessionId;
  }

  async callTool<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.mode === 'http' && this.origin) {
      const sessionId = await this.ensureHttpSession();
      const res = await this.request(`${this.origin}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.rpcSeq++,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new CliError(
          'HTTP_MCP_ERROR',
          `MCP tool "${name}" failed with HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ''}`,
        );
      }
      const rpc = (await res.json()) as {
        error?: { code?: number; message?: string };
        result?: {
          isError?: boolean;
          content?: Array<{ type: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        };
      };
      if (rpc.error) {
        throw new CliError('MCP_RPC_ERROR', rpc.error.message || `Tool "${name}" failed.`);
      }
      const result = rpc.result;
      if (!result) {
        throw new CliError('MCP_EMPTY_RESULT', `Tool "${name}" returned an empty response.`);
      }
      if (result.isError) {
        const structured = result.structuredContent;
        const text = result.content?.[0]?.text || String(structured?.error ?? `Tool "${name}" failed.`);
        const code = typeof structured?.code === 'string' ? structured.code : 'TOOL_ERROR';
        const hint = typeof structured?.hint === 'string' ? structured.hint : undefined;
        throw new CliError(code, text, {
          exitCode: classifyToolErrorExitCode(text, code),
          hint,
          details: structured,
        });
      }
      if (result.structuredContent && typeof result.structuredContent === 'object') {
        return result.structuredContent as T;
      }
      const text = result.content?.[0]?.text ?? '{}';
      try {
        return JSON.parse(text) as T;
      } catch {
        return { text } as unknown as T;
      }
    }

    // Local templates live in the profile. Do not construct a ProjectStore
    // just to inspect the catalog when the projects drive is disconnected.
    if (name === 'opentv_list_templates') {
      loadLocalEnvOnce(REPO_ROOT);
      return JSON.parse(JSON.stringify(await listWorkflowTemplates(args.category), publicSnapshot));
    }
    const deps = this.getLocalDeps();
    const res = await callOpenTvMcpTool(name, args, deps);
    if (res.isError) {
      const structured = res.structuredContent;
      const text = res.content[0]?.text || String(structured?.error ?? `Tool "${name}" failed.`);
      const code = typeof structured?.code === 'string' ? structured.code : 'TOOL_ERROR';
      const hint = typeof structured?.hint === 'string' ? structured.hint : undefined;
      throw new CliError(code, text, {
        exitCode: classifyToolErrorExitCode(text, code),
        hint,
        details: structured,
      });
    }
    return (res.structuredContent ?? {}) as T;
  }

  async getAccountDetails(refresh = false): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/status?refresh=${refresh ? 'true' : 'false'}`);
      if (res.ok) {
        const data = (await res.json()) as { account?: Record<string, unknown> };
        if (data.account) return data.account;
      }
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.getAccountStatus(refresh)) as unknown as Record<string, unknown>;
  }

  async getAccountBalanceUsd(): Promise<number | null> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/balance`);
      if (res.ok) {
        const data = (await res.json()) as { availableUsd?: number | null };
        return typeof data.availableUsd === 'number' ? data.availableUsd : null;
      }
    }
    const deps = this.getLocalDeps();
    return await deps.providers.getAccountBalanceUsd().catch(() => null);
  }

  async logoutAccount(): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/logout`, { method: 'POST' });
      if (!res.ok) {
        throw new CliError('LOGOUT_FAILED', `Failed to sign out (HTTP ${res.status}).`);
      }
      const data = (await res.json()) as { account?: Record<string, unknown> };
      return data.account ?? { signedIn: false };
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.logoutAccount()) as unknown as Record<string, unknown>;
  }

  async switchWorkspace(workspaceId: string): Promise<Record<string, unknown>> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/account/workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId }),
      });
      const payload = (await res.json().catch(() => ({}))) as { account?: Record<string, unknown>; error?: string };
      if (!res.ok) {
        throw new CliError('WORKSPACE_SWITCH_FAILED', payload.error || `Failed to switch workspace (HTTP ${res.status}).`);
      }
      return payload.account ?? {};
    }
    const deps = this.getLocalDeps();
    return (await deps.providers.setActiveOpenDesignWorkspace(workspaceId)) as unknown as Record<string, unknown>;
  }

  async reviewCanvasRun(
    projectId: string,
    canvasId: string,
    scope: WorkflowScope,
    revision: string,
  ): Promise<RunReview> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(
        `${this.origin}/api/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/run-review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...scope, expectedRevision: revision }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as RunReview & { error?: string; code?: string };
      if (!res.ok) {
        throw new CliError(
          payload.code || 'RUN_REVIEW_FAILED',
          payload.error || `Run review failed (HTTP ${res.status}).`,
          { exitCode: classifyToolErrorExitCode(payload.error || '', payload.code) },
        );
      }
      return payload;
    }

    const deps = this.getLocalDeps();
    const models: ModelDescriptor[] = await deps.providers.listModels();
    return deps.projectStore.library.run(() => reviewRun(deps.projectStore, projectId, canvasId, scope, revision, models, () => true, deps.providers));
  }

  async importProjectArchive(
    zipPath: string,
    name?: string,
  ): Promise<{ project: ProjectMetadata; canvas: CanvasDocument; missingAssets?: unknown[] }> {
    const resolved = path.resolve(zipPath);
    const bytes = await readFile(resolved);
    if (this.mode === 'http' && this.origin) {
      const query = new URLSearchParams({ wait: '1' });
      if (name) query.set('name', name);
      const res = await this.request(`${this.origin}/api/projects/import?${query.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: new Uint8Array(bytes),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        project?: ProjectMetadata;
        canvas?: CanvasDocument;
        missingAssets?: unknown[];
        error?: string;
      };
      if (!res.ok || !payload.project || !payload.canvas) {
        throw new CliError('IMPORT_FAILED', payload.error || `Failed to import archive (HTTP ${res.status}).`);
      }
      return {
        project: payload.project,
        canvas: payload.canvas,
        ...(payload.missingAssets ? { missingAssets: payload.missingAssets } : {}),
      };
    }

    const deps = this.getLocalDeps();
    return deps.projectStore.library.run(() => importProjectZip(deps.projectStore, bytes, { name }));
  }

  async resolveProjectRootDir(projectId: string): Promise<string | undefined> {
    if (this.mode === 'http' && this.origin) {
      const res = await this.request(`${this.origin}/api/projects/${encodeURIComponent(projectId)}`).catch(ignoreNonLibraryError);
      if (res?.ok) {
        const data = (await res.json().catch(() => null)) as { project?: { rootDir?: string } } | null;
        if (typeof data?.project?.rootDir === 'string' && data.project.rootDir) {
          return data.project.rootDir;
        }
      }
    }
    const listed = await this.callTool<{ projects?: Array<{ id: string; rootDir?: string }> }>('opentv_list_projects', {
      limit: 200,
    });
    return listed.projects?.find((p) => p.id === projectId)?.rootDir;
  }

  async ensureQuickProject(aspectRatio?: AspectRatio): Promise<{
    projectId: string;
    canvasId: string;
    created: boolean;
  }> {
    const listed = await this.callTool<{
      projects?: Array<{ id: string; name?: string; activeCanvasId?: string; tags?: string[] }>;
    }>('opentv_list_projects', { limit: 200 });
    const existing = listed.projects?.find(
      (p) =>
        (Array.isArray(p.tags) && p.tags.includes('cli-quick')) ||
        p.name === 'Quick Studio',
    );
    if (existing) {
      const canvasesRes = await this.callTool<{
        activeCanvasId?: string;
        canvases?: Array<{ id: string }>;
      }>('opentv_list_canvases', { projectId: existing.id });
      const canvasId = canvasesRes.activeCanvasId || existing.activeCanvasId || canvasesRes.canvases?.[0]?.id;
      if (canvasId) {
        return { projectId: existing.id, canvasId, created: false };
      }
    }
    const created = await this.callTool<{
      project?: { id: string; activeCanvasId?: string };
      canvas?: { id: string };
    }>('opentv_create_project', {
      name: 'Quick Studio',
      kind: 'video',
      aspectRatio: aspectRatio || '9:16',
      description: `Auto-created workspace for ${BRAND.displayName} CLI quick generations.`,
      tags: ['cli-quick'],
    });
    const projectId = created.project?.id;
    const canvasId = created.canvas?.id || created.project?.activeCanvasId;
    if (!projectId || !canvasId) {
      throw new CliError('QUICK_PROJECT_FAILED', 'Failed to initialize Quick Studio project.');
    }
    return { projectId, canvasId, created: true };
  }

  async close(): Promise<void> {
    if (this.mcpSessionId && this.origin) {
      await this.request(`${this.origin}/mcp`, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': this.mcpSessionId },
        signal: AbortSignal.timeout(1_000),
      }).catch(() => undefined);
      this.mcpSessionId = null;
    }
    if (this.localDeps) {
      cancelPendingLogin();
    }
    if (this.tracker) {
      await this.tracker.shutdown(1_500).catch(() => undefined);
      this.tracker = null;
    }
  }
}

export function formatExitError(error: unknown): {
  code: string;
  message: string;
  exitCode: CliExitCode;
  hint?: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: error.message,
      exitCode: error.exitCode,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: error instanceof LibraryError || error instanceof ProjectsLocationError ? error.code : 'INTERNAL_ERROR',
    message,
    exitCode: CLI_EXIT.ERROR,
  };
}
