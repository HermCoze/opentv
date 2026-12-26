import { normalizeProjectList, type ProjectListResponse } from '@shared/project-list';
import type { CreateSessionInput, UpdateAgentSessionPatch } from '@shared/agent-session-utils';
import type { Locale } from '../i18n/locale';
import type { StitchOptions } from './stitch-options';
import { BRAND } from '../../../shared/brand.ts';
import type { RunConfirmation, RunReview } from '@shared/run-review';
import { apiFetch, apiUrl } from './transport';
import { ApiError, pollJob } from './job-poll';
export { ApiError, JobCancelledError } from './job-poll';
import { buildAssetUrl } from '@shared/asset-urls';
import { canUsePersonalSummary } from '@shared/workspace-billing';
import type { ExpectedVideoSpecs, WorkflowScope } from '@shared/workflow-scope';
import type {
  AccountStatus,
  AgentChoiceCardResponse,
  AgentExecutionMode,
  AgentExplicitSettings,
  AgentFollowUpMode,
  AgentPermissionMode,
  AgentSession,
  AgentTaskSummary,
  AgentTurnFeedback,
  AspectRatio,
  AssetItem,
  AssetKind,
  AssetRef,
  AssetRecoveryStatus,
  CanvasDocument,
  CanvasEdge,
  CanvasNode,
  ImportedBlockedNode,
  LocalAgentInfo,
  LocalH3DoctorReport,
  MentionItem,
  MissingArchiveAsset,
  ModelCatalogWarning,
  ModelDescriptor,
  ModelModality,
  ProjectExportOptions,
  ProjectMetadata,
  ProviderConfig,
  ProviderSaveInput,
  ProviderTestInput,
  ProviderTestResult,
  ScultaBuildResult,
  ScultaPreset,
  ScultaStatus,
  StoryEntity,
  UsageAnalyticsSummary,
  UserSettingsConfig,
  WorkflowJob,
  WorkflowTemplate,
} from '@shared/types';
import type { OpenTvHookId } from '@shared/tracking-config';
import type { UiPreferenceWriteSource } from '@shared/ui-preferences';
import type {
  AgentId,
  AgentModelsStatus,
  AgentStatus,
  PreviewResult,
  RestoreResult,
} from '@shared/agent-models';
import {
  detectClientSurface,
  getTrackingRequestHeaders,
  shouldCollectNow,
  shouldSuppressServerTracking,
} from '../tracking/tracert';
import { recordClientDiagnosticError, type ClientDiagnosticsPayload } from '../diagnostics/clientDiagnostics';

declare const __OPENTV_MOUNTED__: boolean;

export interface AgentTurnInput {
  singleReference?: string;
  stagePrompt?: string;
  canvasId: string;
  content: string;
  agentId?: string;
  modelId?: string;
  reasoning?: string;
  mode?: AgentExecutionMode;
  permissionMode?: AgentPermissionMode;
  followUpMode?: AgentFollowUpMode;
  mentions?: MentionItem[];
  skillIds?: string[];
  attachments?: AssetRef[];
  selectedNodeIds?: string[];
  choiceCardResponse?: AgentChoiceCardResponse;
  explicitSettings?: AgentExplicitSettings;
}

type AgentTurnRequest = AgentTurnInput & { locale?: Locale; expectedRevision: string; expectedAccountScope?: string };

export interface AgentModel {
  id: string;
  name: string;
  recommended?: boolean;
}

export interface HealthResponse {
  mediaBatches?: boolean;
  ok: boolean;
  version?: string;
  projectsDir?: string;
  ffmpegAvailable?: boolean;
  ffprobeAvailable?: boolean;
}

export type McpHostConnectionStatus =
  | 'connected'
  | 'outdated'
  | 'not_installed'
  | 'external_conflict'
  | 'handoff_ready';

export interface McpHostStatusSummary {
  host: string;
  status: McpHostConnectionStatus;
  transport?: 'stdio' | 'http';
  configFile?: string;
  configExists: boolean;
  skillsDirectory?: string;
  installedSkills: string[];
  availableSkills: string[];
  skillsUpToDate: boolean;
  launcherUpToDate: boolean;
  autoConnected?: boolean;
  dismissed?: boolean;
  updatedAt?: string;
  reason?: string;
}

export interface McpClientNativePlugin {
  pathHint: string;
  startCommand: string;
  configText: string;
}

export interface McpClientConfig {
  id: string;
  hostId?: string;
  name: string;
  format: 'json' | 'toml' | 'yaml';
  configText: string;
  stdioConfigText?: string;
  httpConfigText?: string;
  pathHint?: string;
  setupCommand?: string;
  stdioSetupCommand?: string;
  httpSetupCommand?: string;
  deeplinkUrl?: string;
  stdioDeeplinkUrl?: string;
  httpDeeplinkUrl?: string;
  pluginInstallCommand?: string;
  supportsOneClickSetup?: boolean;
  nativePlugin?: McpClientNativePlugin;
  connection?: McpHostStatusSummary;
}

export type McpToolCategory = 'project' | 'canvas' | 'asset' | 'execution' | 'export';

export interface McpToolCatalogItem {
  name: string;
  title?: string;
  description?: string;
  category?: McpToolCategory;
  readOnly?: boolean;
  destructive?: boolean;
  params?: string[];
}

export interface McpResourceCatalogItem {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpConfigResponse {
  endpoint: string;
  stdioCommand: string;
  managedLauncherPath?: string;
  recommendedTimeoutSec?: number;
  translocated?: boolean;
  appVersion?: string;
  availableSkills?: string[];
  lastSyncedAt?: string;
  lastAutoConnectAt?: string;
  autoConnectedHosts?: string[];
  failedHosts?: string[];
  newHosts?: string[];
  dismissedHosts?: string[];
  hostStatuses?: Record<string, McpHostStatusSummary>;
  clients: McpClientConfig[];
  tools?: McpToolCatalogItem[];
  resources?: McpResourceCatalogItem[];
}

export interface McpProbeResult {
  ok: boolean;
  transport: 'stdio' | 'http';
  target: string;
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  toolCount?: number;
  resourceCount?: number;
  projectCount?: number;
  latencyMs: number;
  code?: string;
  error?: string;
}

export interface McpCheckResponse {
  ok: boolean;
  endpoint: string;
  http: McpProbeResult | null;
  stdio: McpProbeResult | null;
  checkedAt: string;
}

export interface McpSetupResponse {
  setup: {
    ok: boolean;
    host: string;
    adapter: string;
    transport: 'stdio' | 'http';
    dryRun: boolean;
    serverName: string;
    launcherPath: string;
    endpoint: string;
    configFile?: string;
    skillsDirectory?: string;
    installedSkills: string[];
    registrationMode: string;
    notes: string[];
  };
  verification: McpProbeResult | null;
}

export interface McpUninstallResponse {
  ok: boolean;
  uninstall: {
    ok: boolean;
    host: string;
    configFile?: string;
    removedConfig: boolean;
    removedSkills: string[];
    keptSharedSkills: boolean;
    removedLauncher: boolean;
  };
}

export interface McpSyncResponse {
  ok: boolean;
  sync: {
    synced: boolean;
    skippedTranslocated?: boolean;
    reason?: string;
    launcherUpdated: boolean;
    updatedHosts: string[];
    failedHosts?: string[];
    updatedSkills: string[];
    skippedSkills: string[];
  };
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return request<T>(path, init);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const surface = detectClientSurface();
  const suppressTracking = shouldSuppressServerTracking();
  const trackingHeaders = suppressTracking ? {} : getTrackingRequestHeaders();
  const res = await apiFetch(path, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(surface === 'desktop' ? { 'X-OpenTV-Surface': 'desktop' } : {}),
      ...(suppressTracking ? { 'X-OpenTV-DNT': '1' } : {}),
      ...trackingHeaders,
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const error = parsed && typeof parsed === 'object' && 'error' in parsed ? parsed.error : undefined;
    const topCode = parsed && typeof parsed === 'object' && 'code' in parsed ? (parsed as { code?: unknown }).code : undefined;
    const detail = error && typeof error === 'object' ? error as { message?: unknown; code?: unknown } : undefined;
    const msg = [error, detail?.message, detail?.code].find(
      (item): item is string => typeof item === 'string' && !!item.trim(),
    ) ?? `HTTP ${res.status}`;
    recordClientDiagnosticError({
      kind: 'api_error',
      status: res.status,
      code: topCode ?? detail?.code,
    });
    throw new ApiError(msg, res.status, parsed);
  }

  return parsed as T;
}

let reportJob: ((job: WorkflowJob, expired?: boolean) => void) | undefined;
export function observeJobs(observer: typeof reportJob) {
  reportJob = observer;
}

function requestJob<T>(url: string, init?: RequestInit, onSubmitted?: (job: WorkflowJob) => void): Promise<T> {
  return pollJob<T>(request, url, init, reportJob, undefined, onSubmitted);
}

function unwrap<T>(data: unknown, key: string): T {
  if (data && typeof data === 'object' && key in data) {
    return (data as Record<string, T>)[key];
  }
  return data as T;
}

async function readAccount(data: unknown, recheck = true): Promise<AccountStatus> {
  const account = unwrap<AccountStatus>(data, 'account');
  if (!account.signedIn || account.billing || !account.connectorInstalled || !account.accountScope) return account;
  if (!canUsePersonalSummary(account)) return account;
  const balance = await request<{ availableUsd: number | null }>('/account/balance', {
    headers: { 'X-OpenTV-Account-Scope': account.accountScope },
  }).catch(() => null);
  if (balance?.availableUsd == null) {
    const current = unwrap<AccountStatus>(await request('/account/status?refresh=true'), 'account');
    if (current.accountScope === account.accountScope || !current.signedIn) return current;
    if (!recheck) throw new Error('OpenDesign account changed during refresh.');
    return readAccount(current, false);
  }
  return { ...account, billing: { balanceUsd: balance.availableUsd, source: 'profile' } };
}

const draftScopeHeaders = { 'X-OpenTV-Draft-Scope': '1' };

export const api = {
  async getHealth(): Promise<HealthResponse> {
    return request<HealthResponse>('/health');
  },

  async listProjects() {
    return normalizeProjectList(await request<ProjectListResponse>('/projects'));
  },

  async createProject(input: {
    locale?: Locale;
    name: string;
    kind?: ProjectMetadata['kind'];
    aspectRatio?: AspectRatio;
    description?: string;
    rootDir?: string;
    initialPrompt?: string; draftId?: string; source?: 'seedance_banner'; entryId?: string;
  }, includeDraftScope = false): Promise<{ project: ProjectMetadata; canvas?: CanvasDocument; draftScope?: string }> {
    const { draftId, source, entryId, ...projectInput } = input;
    const data = await request<{ project?: ProjectMetadata; canvas?: CanvasDocument; draftScope?: string }>('/projects', {
      method: 'POST', headers: includeDraftScope ? draftScopeHeaders : undefined,
      body: JSON.stringify(shouldCollectNow() ? { ...projectInput, draftId, source, entryId } : projectInput),
    });
    return { project: unwrap<ProjectMetadata>(data, 'project'), canvas: data.canvas, draftScope: data.draftScope };
  },

  async getProject(projectId: string, includeDraftScope = false) {
    const data = await request<{
      project: ProjectMetadata;
      canvases?: CanvasDocument[];
      activeCanvas?: CanvasDocument;
      draftScope?: string;
    } | ProjectMetadata>(`/projects/${encodeURIComponent(projectId)}`,
      includeDraftScope ? { headers: draftScopeHeaders, cache: 'no-store' } : undefined);
    return 'project' in data ? data : { project: data };
  },

  async updateProject(
    projectId: string,
    patch: Partial<Pick<ProjectMetadata, 'name' | 'description' | 'aspectRatio' | 'activeCanvasId' | 'tags'>>,
  ): Promise<ProjectMetadata> {
    const data = await request<unknown>(`/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return unwrap<ProjectMetadata>(data, 'project');
  },

  async deleteProject(projectId: string): Promise<void> {
    await request(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
  },

  async linkLocalFolder(rootDir: string, name?: string, locale?: Locale): Promise<{ project: ProjectMetadata; canvas?: CanvasDocument }> {
    const data = await request<Record<string, unknown>>('/projects/link', {
      method: 'POST',
      body: JSON.stringify({ rootDir, name, locale }),
    });
    const project = unwrap<ProjectMetadata>(data, 'project');
    const canvas = 'canvas' in data ? (data.canvas as CanvasDocument) : undefined;
    return { project, canvas };
  },

  async importProjectZip(
    file: File, locale?: Locale,
  ): Promise<{ project: ProjectMetadata; blockedNodes?: ImportedBlockedNode[]; missingAssets?: MissingArchiveAsset[] }> {
    const form = new FormData();
    form.append('file', file);
    const data = await requestJob<Record<string, unknown>>(`/projects/import${locale ? '?locale=' + locale : ''}`, {
      method: 'POST',
      body: form,
    });
    const blockedNodes = Array.isArray(data.blockedNodes)
      ? (data.blockedNodes as ImportedBlockedNode[])
      : undefined;
    return {
      project: unwrap<ProjectMetadata>(data, 'project'),
      blockedNodes,
      missingAssets: Array.isArray(data.missingAssets)
        ? (data.missingAssets as MissingArchiveAsset[])
        : undefined,
    };
  },

  async exportProject(
    projectId: string,
    signal?: AbortSignal,
    options?: ProjectExportOptions,
    onSubmitted?: (job: WorkflowJob) => void,
  ): Promise<{ downloadUrl: string; filename: string }> {
    const init: RequestInit = { signal, method: 'POST', cache: 'no-store' };
    if (options) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(options);
    }
    return requestJob(`/projects/${encodeURIComponent(projectId)}/export`, init, onSubmitted);
  },

  async listCanvases(projectId: string): Promise<CanvasDocument[]> {
    const data = await request<unknown>(`/projects/${encodeURIComponent(projectId)}/canvases`);
    return unwrap<CanvasDocument[]>(data, 'canvases');
  },

  async createCanvas(projectId: string, name?: string, locale?: Locale): Promise<CanvasDocument> {
    const data = await request<unknown>(`/projects/${encodeURIComponent(projectId)}/canvases`, {
      method: 'POST',
      body: JSON.stringify({ name, locale }),
    });
    return unwrap<CanvasDocument>(data, 'canvas');
  },

  async getCanvas(projectId: string, canvasId: string, signal?: AbortSignal): Promise<CanvasDocument> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}`,
      { signal },
    );
    return unwrap<CanvasDocument>(data, 'canvas');
  },

  async checkCanvasMediaHealth(
    projectId: string,
    canvasId: string,
    payload?:
      | ReadonlyArray<{ kind: 'image' | 'video' | 'audio'; relativePath: string; label?: string }>
      | { canvas: CanvasDocument },
    signal?: AbortSignal,
  ): Promise<import('@shared/node-validation').MediaHealthMap> {
    const pathUrl = `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/media-health`;
    const body = Array.isArray(payload) ? { assets: payload } : payload;
    const data = await request<unknown>(
      pathUrl,
      body
        ? { method: 'POST', cache: 'no-store', signal, body: JSON.stringify(body) }
        : { cache: 'no-store', signal },
    );
    return unwrap<import('@shared/node-validation').MediaHealthMap>(data, 'mediaHealth');
  },

  async renameCanvas(projectId: string, canvasId: string, name: string, expectedRevision: string): Promise<CanvasDocument> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}`,
      { method: 'PUT', signal: AbortSignal.timeout(6000), body: JSON.stringify({ name, expectedRevision }) },
    );
    return unwrap<CanvasDocument>(data, 'canvas');
  },

  async saveCanvas(projectId: string, canvas: CanvasDocument, clientSaveId?: string): Promise<CanvasDocument> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvas.id)}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ ...canvas, expectedRevision: canvas.revision, clientSaveId, preserveLipsyncConflicts: true }),
      },
    );
    return unwrap<CanvasDocument>(data, 'canvas');
  },

  async deleteCanvas(projectId: string, canvasId: string): Promise<{ project?: ProjectMetadata }> {
    return request(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}`, {
      method: 'DELETE',
    });
  },

  async listAssets(projectId?: string, kind?: AssetItem['kind']): Promise<AssetItem[]> {
    const url = projectId ? `/projects/${encodeURIComponent(projectId)}/assets` : '/assets';
    const data = await request<unknown>(kind ? `${url}?kind=${kind}` : url);
    return unwrap<AssetItem[]>(data, 'assets');
  },

  async uploadAsset(
    projectId: string,
    file: File,
    opts?: { category?: AssetRef['category']; role?: AssetRef['role']; transcodeToMp4?: boolean },
  ): Promise<AssetItem & { transcodeFailed?: boolean }> {
    const form = new FormData();
    form.append('file', file);
    if (opts?.category) form.append('category', opts.category);
    if (opts?.role) form.append('role', opts.role);
    if (opts?.transcodeToMp4) form.append('transcodeToMp4', '1');
    const data = await requestJob<{ transcodeFailed?: boolean }>(`/projects/${encodeURIComponent(projectId)}/assets`, {
      method: 'POST', body: form,
    });
    const asset = unwrap<AssetItem>(data, 'asset');
    return data.transcodeFailed ? { ...asset, transcodeFailed: true } : asset;
  },

  async copyAsset(projectId: string, sourceProjectId: string, relativePath: string): Promise<AssetItem> {
    const data = await requestJob<unknown>(`/projects/${encodeURIComponent(projectId)}/assets/copy`, {
      method: 'POST',
      body: JSON.stringify({ sourceProjectId, relativePath }),
    });
    return unwrap<AssetItem>(data, 'asset');
  },

  async recoverAsset(projectId: string, asset: AssetRef, file?: File, signal?: AbortSignal): Promise<AssetRecoveryStatus> {
    const query = new URLSearchParams({ path: asset.relativePath, assetId: asset.id });
    const data = await request<{ status: AssetRecoveryStatus }>(
      `/projects/${encodeURIComponent(projectId)}/assets/recovery?${query}`,
      {
        method: file ? 'PUT' : 'GET', cache: 'no-store', signal,
        ...(file ? { body: file, headers: { 'Content-Type': 'application/octet-stream' } } : {}),
      },
    );
    return data.status;
  },

  async deleteAsset(projectId: string, relativePath: string): Promise<void> {
    await request(
      `/projects/${encodeURIComponent(projectId)}/assets?path=${encodeURIComponent(relativePath)}`,
      { method: 'DELETE' },
    );
  },

  getAssetFileUrl(projectId: string | null | undefined, asset: Parameters<typeof buildAssetUrl>[1]) {
    return buildAssetUrl(projectId, asset, apiUrl());
  },

  async assetFileExists(projectId: string, relativePath: string, signal?: AbortSignal): Promise<boolean> {
    const url = buildAssetUrl(projectId, { relativePath }, apiUrl());
    if (!url) return false;
    const response = await apiFetch(url, { method: 'HEAD', cache: 'no-store', signal });
    if (response.status === 403 || response.status === 404) return false;
    if (!response.ok) throw new ApiError('Could not check media', response.status);
    return true;
  },

  async reviewRun(projectId: string, canvasId: string, scope: WorkflowScope, expectedRevision: string): Promise<RunReview> {
    return request(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/run-review`, {
      method: 'POST', body: JSON.stringify({ ...scope, expectedRevision }),
    });
  },

  async runNode(
    projectId: string, canvasId: string, nodeId: string, overrides: Record<string, unknown> | undefined,
    expectedRevision: string, accountScope = 'local', expectedVideoSpecs?: ExpectedVideoSpecs, confirmation?: RunConfirmation,
    confirmedVideoOrderId?: string, locale?: Locale, mediaChoice?: import('@shared/media-retry').MediaChoice,
  ): Promise<{ job?: WorkflowJob; canvas?: CanvasDocument }> {
    return requestJob(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/nodes/${encodeURIComponent(nodeId)}/${mediaChoice ? 'run-media' : 'run'}`, {
      method: 'POST',
      headers: { 'X-OpenTV-Account-Scope': accountScope },
      body: JSON.stringify({ ...overrides, expectedRevision, expectedVideoSpecs, confirmation, confirmedVideoOrderId, locale, mediaChoice }),
    });
  },

  async runWorkflow(
    projectId: string, canvasId: string, scope: WorkflowScope, expectedRevision: string, accountScope = 'local', expectedVideoSpecs?: ExpectedVideoSpecs, confirmation?: RunConfirmation, locale?: Locale,
  ): Promise<{ job?: WorkflowJob; canvas?: CanvasDocument }> {
    return requestJob(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/run`, {
      method: 'POST',
      headers: { 'X-OpenTV-Account-Scope': accountScope },
      body: JSON.stringify({ ...scope, expectedRevision, expectedVideoSpecs, confirmation, locale }),
    });
  },

  async probeMedia(
    projectId: string,
    relativePath: string,
  ): Promise<{
    durationSec: number;
    width: number;
    height: number;
    hasAudio: boolean;
    hasVideo: boolean;
    fps?: number;
  }> {
    return request(
      `/api/projects/${encodeURIComponent(projectId)}/media/probe?path=${encodeURIComponent(relativePath)}`,
    );
  },

  async stitchCanvas(
    projectId: string, canvasId: string, opts?: StitchOptions,
    onSubmitted?: (job: WorkflowJob) => void, locale?: Locale,
  ): Promise<{ job?: WorkflowJob; asset?: AssetItem; canvas?: CanvasDocument }> {
    return requestJob(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/stitch`, {
      method: 'POST',
      headers: locale ? { 'Accept-Language': locale } : undefined,
      body: JSON.stringify(opts ?? {}),
    }, onSubmitted);
  },

  exportJobResult<T>(job: Pick<WorkflowJob, 'id' | 'projectId'>) {
    return request<{ result?: T }>(`/jobs/${encodeURIComponent(job.id)}?projectId=${encodeURIComponent(job.projectId)}`, { cache: 'no-store' });
  },

  async listJobs(projectId: string): Promise<WorkflowJob[]> {
    const data = await request<unknown>(`/jobs?projectId=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
    return unwrap<WorkflowJob[]>(data, 'jobs');
  },

  async recoverVideoOrder(projectId: string, orderId: string): Promise<{ status: string; code?: 'input_image_rejected'; waitTimedOut?: boolean | 'needs_reconciliation'; canvas?: CanvasDocument }> {
    return request(`/projects/${encodeURIComponent(projectId)}/video-orders/${encodeURIComponent(orderId)}/recover`, {
      method: 'POST', body: '{}',
    });
  },

  async cancelJob(jobId: string, projectId: string): Promise<{ ok?: boolean; job?: WorkflowJob }> {
    return request(`/jobs/${encodeURIComponent(jobId)}/cancel?projectId=${encodeURIComponent(projectId)}`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async selectNodeTake(
    projectId: string,
    canvasId: string,
    nodeId: string,
    index: number,
    expectedRevision: string,
    selectionSeq?: number,
  ): Promise<{ canvas?: CanvasDocument; node?: CanvasNode; ignored?: boolean }> {
    return request(
      `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/nodes/${encodeURIComponent(nodeId)}/takes/${index}`,
      {
        method: 'POST',
        body: JSON.stringify({
          expectedRevision,
          ...(selectionSeq !== undefined ? { selectionSeq } : {}),
        }),
      },
    );
  },

  async extractEntities(
    projectId: string,
    input: { text: string; locale?: Locale; canvasId?: string; createCharacterNodes?: boolean },
  ): Promise<{ entities: StoryEntity[]; project?: ProjectMetadata; canvas?: CanvasDocument }> {
    return requestJob(`/projects/${encodeURIComponent(projectId)}/extract-entities`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async optimizePrompt(input: {
    prompt: string;
    nodeType: CanvasNode['type'];
    mode?: string;
    aspectRatio?: AspectRatio;
    locale?: string;
    styleHints?: string[];
  }): Promise<{ optimizedPrompt: string; source: 'llm' | 'local'; model?: string }> {
    return request('/prompt/optimize', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async translatePrompt(input: {
    prompt: string;
    nodeType?: CanvasNode['type'];
    targetLang?: 'zh' | 'en';
  }): Promise<{
    translatedPrompt: string;
    source: 'llm' | 'unavailable';
    targetLang: 'zh' | 'en';
    model?: string;
  }> {
    return request('/prompt/translate', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async listTemplatesWithStatus(opts?: {
    locale?: string;
    refresh?: boolean;
  }): Promise<{ templates: WorkflowTemplate[]; syncError?: string }> {
    const params = new URLSearchParams();
    if (opts?.locale) params.set('locale', opts.locale);
    if (opts?.refresh) params.set('refresh', '1');
    const qs = params.toString();
    const data = await request<unknown>(
      qs ? `/templates?${qs}` : '/templates',
      opts?.refresh ? { cache: 'no-store' } : undefined,
    );
    const templates = unwrap<WorkflowTemplate[]>(data, 'templates');
    const syncError =
      data &&
      typeof data === 'object' &&
      'syncError' in data &&
      typeof data.syncError === 'string' &&
      data.syncError.trim()
        ? data.syncError.trim()
        : undefined;
    return { templates, syncError };
  },

  async listTemplates(opts?: { locale?: string; refresh?: boolean }): Promise<WorkflowTemplate[]> {
    const { templates } = await this.listTemplatesWithStatus(opts);
    return templates;
  },

  async saveTemplate(input: {
    name: string;
    description?: string;
    category?: WorkflowTemplate['category'];
    aspectRatio?: AspectRatio;
    tags?: string[];
    nodes: CanvasNode[];
    edges: CanvasEdge[];
  }): Promise<WorkflowTemplate> {
    const data = await request<unknown>('/templates', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return unwrap<WorkflowTemplate>(data, 'template');
  },

  async deleteTemplate(templateId: string): Promise<void> {
    await request(`/templates/${encodeURIComponent(templateId)}`, { method: 'DELETE' });
  },

  async createProjectFromTemplate(input: {
    templateId: string; name?: string; locale?: Locale;
  }): Promise<{ project: ProjectMetadata; canvas?: CanvasDocument }> {
    const data = await requestJob<Record<string, unknown>>('/projects/from-template', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const project = unwrap<ProjectMetadata>(data, 'project');
    const canvas = 'canvas' in data ? (data.canvas as CanvasDocument) : undefined;
    return { project, canvas };
  },

  async createCanvasFromTemplate(
    projectId: string,
    input: { templateId: string; name?: string; locale?: Locale },
  ): Promise<CanvasDocument> {
    const data = await requestJob<unknown>(
      `/projects/${encodeURIComponent(projectId)}/canvases/from-template`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return unwrap<CanvasDocument>(data, 'canvas');
  },

  async getUsageAnalytics(): Promise<UsageAnalyticsSummary> {
    const data = await request<unknown>('/analytics/usage');
    return unwrap<UsageAnalyticsSummary>(data, 'summary');
  },

  async listProviders(signal?: AbortSignal): Promise<ProviderConfig[]> {
    const data = await request<unknown>('/providers', { signal });
    return unwrap<ProviderConfig[]>(data, 'providers');
  },

  async upsertProvider(provider: ProviderSaveInput): Promise<ProviderConfig> {
    const data = await request<unknown>('/providers', {
      method: 'POST',
      body: JSON.stringify(provider),
    });
    return unwrap<ProviderConfig>(data, 'provider');
  },

  async deleteProvider(providerId: string): Promise<void> {
    await request(`/providers/${encodeURIComponent(providerId)}`, { method: 'DELETE' });
  },

  async testProvider(providerId: string, input: ProviderTestInput = {}): Promise<ProviderTestResult> {
    return request(`/providers/${encodeURIComponent(providerId)}/test`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async listModelsWithWarnings(opts?: {
    modality?: ModelModality; providerId?: string; q?: string; refresh?: boolean; manual?: true | string;
  }): Promise<{ models: ModelDescriptor[]; warnings: ModelCatalogWarning[] }> {
    const params = new URLSearchParams();
    if (opts?.modality) params.set('modality', opts.modality);
    if (opts?.providerId) params.set('providerId', opts.providerId);
    if (opts?.q) params.set('q', opts.q);
    if (opts?.refresh) params.set('refresh', 'true');
    // The mounted product uses the shell's model catalog, without sidecar retry controls.
    const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
    const manual = mounted ? undefined : opts?.manual;
    if (typeof manual === 'string') params.set('retryProvider', manual);
    const data = await request<{ warnings?: ModelCatalogWarning[] }>(`/models${params.size ? `?${params}` : ''}`, mounted ? undefined : {
      headers: { 'X-OpenTV-Catalog-Retry': globalThis.document?.hidden ? 'background' : manual ? 'manual' : 'automatic' },
    });
    const models = unwrap<ModelDescriptor[]>(data, 'models');
    return { models: Array.isArray(models) ? models : [], warnings: Array.isArray(data?.warnings) ? data.warnings : [] };
  },

  async listModels(opts?: { modality?: ModelModality; providerId?: string; q?: string; refresh?: boolean }): Promise<ModelDescriptor[]> {
    const { models } = await this.listModelsWithWarnings(opts);
    return models;
  },

  async getAccountStatus(refresh?: boolean): Promise<AccountStatus> {
    const data = await request<unknown>(`/account/status${refresh ? '?refresh=true' : ''}`);
    return readAccount(data);
  },

  async startAccountLogin(attribution?: {
    hookId?: OpenTvHookId;
    entryId?: string;
    entryOccurredAt?: string;
  }): Promise<AccountStatus> {
    const data = await request<unknown>('/account/login', {
      method: 'POST',
      body: JSON.stringify(attribution ?? {}),
    });
    return readAccount(data);
  },

  async cancelAccountLogin(loginId: string): Promise<void> {
    await request('/account/login/cancel', { method: 'POST', body: JSON.stringify({ loginId }) });
  },

  async logoutAccount(): Promise<AccountStatus> {
    const data = await request<unknown>('/account/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return readAccount(data);
  },

  async selectAccountWorkspace(workspaceId: string): Promise<AccountStatus> {
    const data = await request<unknown>('/account/workspace', {
      method: 'POST',
      body: JSON.stringify({ workspaceId }),
    });
    return readAccount(data);
  },

  getAgentModelsStatus() {
    return request<AgentModelsStatus>('/agent-models/status');
  },

  listAgentModels(agent: AgentId) {
    return request<{ models: AgentModel[] }>(`/agent-models/models?agent=${agent}`);
  },

  previewAgentModel(agent: AgentId, model: string) {
    return request<PreviewResult>('/agent-models/preview', {
      method: 'POST',
      body: JSON.stringify({ agent, model }),
    });
  },

  enableAgentModel(agent: AgentId, model: string, previewId: string) {
    return request<AgentStatus>('/agent-models/enable', {
      method: 'POST',
      body: JSON.stringify({ agent, model, previewId }),
    });
  },

  restoreAgentModels(agent: AgentId | 'all') {
    return request<RestoreResult>('/agent-models/restore', {
      method: 'POST',
      body: JSON.stringify({ agent }),
    });
  },

  async listLocalAgents(refresh?: boolean): Promise<LocalAgentInfo[]> {
    const data = await request<unknown>(`/agents${refresh ? '?refresh=true' : ''}`);
    return unwrap<LocalAgentInfo[]>(data, 'agents');
  },

  async saveCustomAgent(agent: LocalAgentInfo): Promise<LocalAgentInfo[]> {
    const data = await request<unknown>('/agents/custom', {
      method: 'POST',
      body: JSON.stringify(agent),
    });
    return unwrap<LocalAgentInfo[]>(data, 'agents');
  },

  async deleteCustomAgent(agentId: string): Promise<void> {
    await request(`/agents/custom/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
  },

  async inspectAgent(agentId: string, signal?: AbortSignal): Promise<LocalAgentInfo> {
    const data = await request<unknown>(`/agents/${encodeURIComponent(agentId)}/inspect`, {
      method: 'POST',
      ...(signal ? { signal } : {}),
    });
    return unwrap<LocalAgentInfo>(data, 'agent');
  },

  async listAgentTasks(): Promise<AgentTaskSummary[]> {
    const data = await request<unknown>('/agent/tasks');
    return unwrap<AgentTaskSummary[]>(data, 'tasks');
  },

  async listProjectFiles(projectId: string): Promise<
    Array<{
      relativePath: string;
      name: string;
      kind: AssetKind;
      mimeType: string;
      sizeBytes?: number;
      url?: string;
    }>
  > {
    const data = await request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/files`,
    );
    return unwrap<
      Array<{
        relativePath: string;
        name: string;
        kind: AssetKind;
        mimeType: string;
        sizeBytes?: number;
        url?: string;
      }>
    >(data, 'files');
  },

  async readProjectFileContent(
    projectId: string,
    relativePath: string,
  ): Promise<{ path: string; content: string; size: number; truncated: boolean }> {
    return request(
      `/projects/${encodeURIComponent(projectId)}/files/content?path=${encodeURIComponent(relativePath)}`,
    );
  },

  async getSettings(): Promise<UserSettingsConfig> {
    const data = await request<unknown>('/settings');
    return unwrap<UserSettingsConfig>(data, 'settings');
  },

  async updateSettings(
    patch: Partial<UserSettingsConfig>,
    options?: { keepalive?: boolean; uiPreferenceSource?: UiPreferenceWriteSource },
  ): Promise<UserSettingsConfig> {
    const data = await request<unknown>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch.telemetryEnabled === undefined ? patch : { ...patch, usageOnly: true }),
      ...(options?.keepalive ? { keepalive: true } : {}),
      ...(options?.uiPreferenceSource
        ? { headers: { 'X-OpenTV-Settings-Source': options.uiPreferenceSource } }
        : {}),
    });
    return unwrap<UserSettingsConfig>(data, 'settings');
  },

  getDiagnosticsExportUrl(): string {
    return apiUrl('/diagnostics/export');
  },

  async exportDiagnosticsZip(client?: ClientDiagnosticsPayload): Promise<{ blob: Blob; filename: string }> {
    const surface = detectClientSurface();
    const res = await apiFetch('/diagnostics/export', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(surface === 'desktop' ? { 'X-OpenTV-Surface': 'desktop' } : {}),
      },
      body: JSON.stringify(client ? { client } : {}),
    });
    if (!res.ok) {
      throw new ApiError(`HTTP ${res.status}`, res.status);
    }
    const disposition = res.headers.get('content-disposition') ?? '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match?.[1] || `${BRAND.slug}-diagnostics.zip`;
    return { blob: await res.blob(), filename };
  },

  async listAgentSessions(projectId: string, canvasId?: string): Promise<AgentSession[]> {
    const qs = canvasId ? `?canvasId=${encodeURIComponent(canvasId)}` : '';
    const data = await request<unknown>(`/projects/${encodeURIComponent(projectId)}/agent/sessions${qs}`);
    return unwrap<AgentSession[]>(data, 'sessions');
  },

  async getAgentSession(projectId: string, sessionId: string): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}`,
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async getTextTarget(providerId: string) {
    const data = await request<{ target: AgentSession['textTarget'] | null }>(
      `/providers/${encodeURIComponent(providerId)}/text-target`,
    );
    return data.target;
  },

  async createAgentSession(
    projectId: string,
    opts?: Omit<CreateSessionInput, 'id'>,
    expectedAccountScope?: string, signal?: AbortSignal,
  ): Promise<AgentSession> {
    const data = await request<unknown>(`/projects/${encodeURIComponent(projectId)}/agent/sessions`, {
      method: 'POST', signal,
      headers: expectedAccountScope ? { 'X-OpenTV-Account-Scope': expectedAccountScope } : undefined,
      body: JSON.stringify(opts ?? {}),
    });
    return unwrap<AgentSession>(data, 'session');
  },

  async updateAgentSession(
    projectId: string,
    sessionId: string,
    patch: UpdateAgentSessionPatch,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async markAgentSessionRead(projectId: string, sessionId: string, turnId: string) {
    return request<{ ok: boolean }>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/read`,
      { method: 'POST', body: JSON.stringify({ turnId }), keepalive: true },
    );
  },

  async deleteAgentSession(projectId: string, sessionId: string): Promise<void> {
    await request(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    );
  },

  async startAgentTurn(
    projectId: string,
    sessionId: string,
    payload: AgentTurnRequest, signal?: AbortSignal,
  ): Promise<{ session: AgentSession; queued: boolean; steered?: boolean }> {
    return request(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/turn`,
      {
        method: 'POST', signal,
        headers: payload.expectedAccountScope ? { 'X-OpenTV-Account-Scope': payload.expectedAccountScope } : undefined,
        body: JSON.stringify(payload),
      },
    );
  },

  async stopAgentSession(projectId: string, sessionId: string): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/stop`,
      { method: 'POST' },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async undoAgentDeletion(projectId: string, sessionId: string) {
    return request<{ session: AgentSession }>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/undo-deletion`,
      { method: 'POST' },
    );
  },

  async approveAgentAction(
    projectId: string,
    sessionId: string,
    approvalId: string,
    decision: 'approve' | 'deny' | 'session',
    alwaysAllow?: boolean,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ approvalId, decision, ...(alwaysAllow ? { alwaysAllow: true } : {}) }),
      },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async enqueueAgentMessage(
    projectId: string,
    sessionId: string,
    payload: AgentTurnRequest,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/queue`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async updateQueuedAgentMessage(
    projectId: string,
    sessionId: string,
    queueId: string,
    content: string,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ content }),
      },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async deleteQueuedAgentMessage(
    projectId: string,
    sessionId: string,
    queueId: string,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
      { method: 'DELETE' },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async sendQueuedAgentMessageNow(
    projectId: string,
    sessionId: string,
    queueId: string,
  ): Promise<{ session: AgentSession; queued: boolean }> {
    return request(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}/send`,
      { method: 'POST' },
    );
  },

  async compactAgentSession(projectId: string, sessionId: string, locale?: Locale): Promise<AgentSession> {
    const data = await requestJob<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/compact${locale ? '?locale=' + encodeURIComponent(locale) : ''}`,
      { method: 'POST' },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  getAgentSessionExportUrl(projectId: string, sessionId: string): string {
    return apiUrl(`/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/export`);
  },

  async exportAgentSession(projectId: string, sessionId: string): Promise<string> {
    const res = await apiFetch(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/export`,
    );
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    return res.text();
  },

  async rateAgentTurn(
    projectId: string,
    sessionId: string,
    messageId: string,
    feedback: Omit<AgentTurnFeedback, 'updatedAt'>,
  ): Promise<AgentSession> {
    const data = await request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/feedback`,
      {
        method: 'POST',
        body: JSON.stringify({ messageId, ...feedback }),
      },
    );
    return unwrap<AgentSession>(data, 'session');
  },

  async sendAgentMessage(
    projectId: string,
    sessionId: string,
    payload: AgentTurnRequest,
    onAccepted?: () => void,
  ): Promise<{ session: AgentSession }> {
    return pollJob(request, `/projects/${encodeURIComponent(projectId)}/agent/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      headers: payload.expectedAccountScope ? { 'X-OpenTV-Account-Scope': payload.expectedAccountScope } : undefined,
      body: JSON.stringify(payload),
    }, reportJob, undefined, onAccepted);
  },

  async getMcpConfig(): Promise<McpConfigResponse> {
    return request<McpConfigResponse>('/mcp/config');
  },

  async getScultaStatus(): Promise<ScultaStatus> {
    return request<ScultaStatus>('/3d/sculta/status');
  },

  async listScultaPresets(): Promise<ScultaPreset[]> {
    const data = await request<unknown>('/3d/sculta/presets');
    return unwrap<ScultaPreset[]>(data, 'presets');
  },

  async buildSculta3d(
    projectId: string,
    input: {
      name?: string;
      code: string;
      unit?: 'm' | 'mm';
      views?: 'quad' | 'front' | 'back' | 'right' | 'left' | 'top' | 'iso';
      strict?: boolean;
      drawBlueprint?: boolean;
      canvasId?: string;
    },
  ): Promise<ScultaBuildResult> {
    return requestJob<ScultaBuildResult>(
      `/projects/${encodeURIComponent(projectId)}/3d/sculta/build`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  async renderScultaViews(
    projectId: string,
    input: {
      glbRelativePath: string;
      views?: 'quad' | 'front' | 'back' | 'right' | 'left' | 'top' | 'iso';
      outputName?: string;
      canvasId?: string;
    },
  ): Promise<{ previewAsset: AssetItem; durationMs: number }> {
    return requestJob<{ previewAsset: AssetItem; durationMs: number }>(
      `/projects/${encodeURIComponent(projectId)}/3d/sculta/render`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  async getLocalH3Status(refresh = false): Promise<LocalH3DoctorReport> {
    return request<LocalH3DoctorReport>(
      `/local-h3/status${refresh ? '?refresh=true' : ''}`,
    );
  },

  async connectLocalH3(input?: {
    baseUrl?: string; engine?: 'freevideo' | 'comfyui' | 'sglang' | 'tela' | 'h3c' | 'h3-ncnn';
    h3cBin?: string; h3cModelDir?: string; roughMode?: 0 | 1 | 2 | 3; apiKey?: string; verify?: boolean;
  }): Promise<{ provider: ProviderConfig; report: LocalH3DoctorReport; missingVideoNodes?: string[] }> {
    return request<{ provider: ProviderConfig; report: LocalH3DoctorReport; missingVideoNodes?: string[] }>(
      '/local-h3/connect',
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
    );
  },

  async cancelLocalH3(): Promise<{ cancelled: boolean }> {
    return request('/local-h3/cancel', { method: 'POST', body: '{}' });
  },

  async startLocalH3(input?: {
    modelFolder?: string; mirror?: 'default' | 'cn';
    engine?: 'auto' | 'freevideo' | 'comfyui' | 'h3c' | 'h3-ncnn'; port?: number; roughMode?: 0 | 1 | 2 | 3;
  }): Promise<{
    started: boolean;
    alreadyRunning?: boolean;
    command: string;
    logPath: string;
    message: string;
  }> {
    return request<{
      started: boolean;
      alreadyRunning?: boolean;
      command: string;
      logPath: string;
      message: string;
    }>('/local-h3/start', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  },

  async stopLocalH3(): Promise<{ stopped: boolean }> {
    return request('/local-h3/stop', { method: 'POST' });
  },

  async getLocalH3Logs(): Promise<{
    managed: boolean;
    running: boolean;
    pid?: number;
    exitCode: number | null;
    cancellable?: boolean;
    failureReason?: 'disk' | 'cancelled';
    command?: string;
    logPath: string;
    startedAt?: string;
    progressPercent?: number;
    progressDetail?: string;
    lines: string[];
  }> {
    return request('/local-h3/logs');
  },

  async checkMcpConnection(mode: 'both' | 'http' | 'stdio' = 'both'): Promise<McpCheckResponse> {
    return request<McpCheckResponse>('/mcp/check', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
  },

  async setupMcpHost(input: {
    host: string;
    transport?: 'stdio' | 'http';
    installSkills?: boolean;
    force?: boolean;
    launcherOnly?: boolean;
    verify?: boolean;
  }): Promise<McpSetupResponse> {
    return request<McpSetupResponse>('/mcp/setup', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async uninstallMcpHost(input: {
    host: string;
    removeSkills?: boolean;
    force?: boolean;
  }): Promise<McpUninstallResponse> {
    return request<McpUninstallResponse>('/mcp/uninstall', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async cleanupLocalIntegrations() {
    return request<{ ok: boolean; failedHosts: string[] }>('/mcp/cleanup', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
  },

  async syncMcpHosts(): Promise<McpSyncResponse> {
    return request<McpSyncResponse>('/mcp/sync', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
};
