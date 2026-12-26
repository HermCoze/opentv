import { detectLocalVideoEngine, parseLocalVideoNotes, type LocalVideoEngine } from '../../shared/local-video-engine.ts';
import { h3ReferenceImages, probeH3cWeights, readH3Output, resolveH3cExecutable, writeH3Input } from './h3-cli.ts';
import { checkLocalImageEndpoint, LocalImageError, localImageFetch } from './local-image.ts';
import { withComfyPromptCancellation } from './comfy-cancel.ts';
import { localFailure, localFileFailure, localResponseError } from './local-diagnostics.ts';
import { buildComfyImageWorkflow, prepareComfyImageWorkflow, prepareComfyVideoWorkflow, type PreparedImageWorkflow } from './comfy-workflow.ts';
import { BRAND } from '../../shared/brand.ts';
import { probeComfyVideo, localModelCount } from './local-probe.ts';
import { readLocalVideoDownload, readVideoItems } from './local-video-output.ts';
import { reserveH3 } from '../storage-maintenance.ts';
import { runCommand as execFileAsync, spawnManaged as spawn, stopAndCloseChild } from '../child-processes.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { bundledH3, bundledMediaEnv, computeH3cDimensions, hasBundledH3, verifyBundledH3 } from './h3-runtime.ts';
import { receiptPath, verifiedWeights } from '../../scripts/local-h3/weights.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import {
  buildH3NcnnArgs,
  computeH3NcnnDimensions,
  generateViaH3NcnnCli,
  hasH3NcnnWeights,
  resolveH3NcnnConfig,
  testH3NcnnConnection,
  verifyH3NcnnEngine,
} from './h3-ncnn.ts';
import {
  DEFAULT_TELA_URL,
  generateViaTelaImage,
  generateViaTelaVideo,
  isTelaEndpointUrl,
  pickTelaCheckpointId,
  testTelaConnection,
  validateHttpEndpointUrl,
} from './h3-tela.ts';
import {
  type ComfyHistoryOutputItem,
  type ComfyPromptResponse,
  comfyPromptNodeLabel,
  extractComfyOutputs,
  matchingComfyMime,
  readComfyHistoryEntry,
} from './comfy-output.ts';
import { localVideoJobState } from './local-video-job.ts';
import { buildLocalVideoModels, builtInVideoInputs } from './local-video-models.ts';
export { buildH3NcnnArgs, computeH3NcnnDimensions, hasH3NcnnWeights, resolveH3NcnnConfig };
export { DEFAULT_TELA_URL, isTelaEndpointUrl, pickTelaCheckpointId, validateHttpEndpointUrl };
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LocalH3DoctorReport, ModelDescriptor, ProviderConfig, ProviderTestResult } from '../../shared/types.ts';
import { buildProviderConnectionFailure, extractSafeEndpointTarget } from '../../shared/provider-errors.ts';

export const DEFAULT_LOCAL_H3_URL = 'http://127.0.0.1:8188';

export interface LocalMediaOutput {
  buffer: Buffer;
  mimeType: string;
  sourceUrl?: string;
}

export interface LocalVideoGenerationOptions {
  beforeDispatch?: () => Promise<void>;
  baseUrl?: string;
  apiKey?: string;
  notes?: string;
  model: string;
  prompt: string;
  negativePrompt?: string;
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}

export interface LocalImageGenerationOptions {
  workflow?: PreparedImageWorkflow;
  beforeDispatch?: () => Promise<void>;
  baseUrl?: string;
  apiKey?: string;
  notes?: string;
  model: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  referenceImages?: Array<string | Buffer>;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}

export interface LocalGenerationResult {
  outputs: LocalMediaOutput[];
  predictionId?: string;
}

const DOCTOR_CACHE_TTL_MS = 15_000;
let doctorCache: { repoRoot: string; fetchedAt: number; report: LocalH3DoctorReport } | null = null;

export function clearLocalH3DoctorCache(): void {
  doctorCache = null;
}

function cleanHttpBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl || DEFAULT_LOCAL_H3_URL).trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_LOCAL_H3_URL;
}

function buildAuthHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': 'OpenTV/1.0', ...extra };
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  return headers;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}

export { detectLocalVideoEngine, type LocalVideoEngine };

export function localSeed(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function listLocalVideoModels(provider: ProviderConfig, env?: NodeJS.ProcessEnv): ModelDescriptor[] {
  return buildLocalVideoModels(provider, detectLocalVideoEngine(provider), Boolean(workflowSpec('edit', env)));
}

function resolveH3cPaths(baseUrl?: string, notes?: string): { bin: string; modelDir: string } {
  const notesMap = parseLocalVideoNotes(notes);
  const exeName = process.platform === 'win32' ? 'h3.exe' : 'h3';
  const defaultInstallDir = path.join(os.homedir(), '.opentv', 'local-h3');

  // v0.1.2 registered the locally built CLI and its sibling model directory
  // together. Never infer this opt-in from a stray binary or a missing receipt.
  const bundled = hasBundledH3();
  if (bundled && notesMap.h3cmodeldir && path.isAbsolute(notesMap.h3cmodeldir)) {
    const root = path.dirname(path.dirname(notesMap.h3cmodeldir));
    const legacy = path.join(root, 'h3.c', 'h3');
    if (notesMap.h3cbin === legacy && notesMap.h3cmodeldir === path.join(root, 'models', 'MiniMax-H3') &&
        baseUrl === 'h3c://' + notesMap.h3cmodeldir) {
      const options = { throwIfNoEntry: false } as const;
      const install = lstatSync(root, options);
      const cli = lstatSync(path.dirname(legacy), options);
      const info = lstatSync(legacy, options);
      const uid = process.getuid?.();
      // Even a dangling receipt link means this isn't a receipt-free installation.
      if (install?.isDirectory() && cli?.isDirectory() && info?.isFile() && info.nlink === 1 && (info.mode & 0o111) &&
          (uid === undefined || [install, cli, info].every(entry => entry.uid === uid && !(entry.mode & 0o002))) &&
          !lstatSync(receiptPath(root), options)) {
        return { bin: legacy, modelDir: notesMap.h3cmodeldir };
      }
    }
  }
  const binCandidates = [
    bundled ? bundledH3 : undefined,
    notesMap.h3cbin,
    path.join(defaultInstallDir, 'h3.c', exeName),
    path.join(os.homedir(), 'h3.c', exeName),
  ].filter((v): v is string => Boolean(v));

  let bin = binCandidates.find((p) => existsSync(p)) || notesMap.h3cbin || 'h3';

  let modelDir = notesMap.h3cmodeldir || '';
  if (!modelDir && baseUrl?.toLowerCase().startsWith('h3c://')) {
    modelDir = baseUrl.slice('h3c://'.length);
  }
  if (!modelDir) {
    modelDir = path.join(defaultInstallDir, 'models', 'MiniMax-H3');
  }

  return { bin: resolveH3cExecutable(bin), modelDir };
}

export async function testLocalVideoConnection(
  provider: ProviderConfig,
  env?: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  const engine = detectLocalVideoEngine(provider);
  const modelCount = listLocalVideoModels(provider).length;

  try {
    if (engine === 'h3c') {
      const { bin, modelDir } = resolveH3cPaths(provider.baseUrl, provider.notes);
      if (bin === bundledH3) {
        await verifyBundledH3();
        if (!verifiedWeights(path.join(os.homedir(), '.opentv', 'local-h3'), modelDir)) {
          return { ok: false, message: 'Verify FL2VA weights in Local H3 settings.' };
        }
      }
      try {
        await execFileAsync(bin, ['--help'], { timeout: 5_000 });
      } catch (err: unknown) {
        const execErr = err as { code?: string | number; stdout?: string; stderr?: string };
        // Many C CLIs print usage on --help and exit with code 1; only fail if ENOENT / spawn failure
        if (execErr?.code === 'ENOENT' || (!execErr?.stdout && !execErr?.stderr)) {
          return {
            ok: false,
            message: 'h3.c binary not runnable. Run setup-h3.sh --engine h3c first.',
            latencyMs: Date.now() - startedAt,
          };
        }
      }
      const weightsPresent = bin === bundledH3 || await probeH3cWeights(bin, modelDir);
      return {
        ok: weightsPresent,
        message: weightsPresent ? 'h3.c ready' : 'h3.c binary connected, but model weights are missing, empty, or failed verification.',
        modelCount: weightsPresent ? modelCount : 0,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (engine === 'h3-ncnn') return testH3NcnnConnection(provider, modelCount, startedAt);
    if (engine === 'tela') return testTelaConnection(provider, modelCount, startedAt);

    const baseUrl = cleanHttpBaseUrl(provider.baseUrl);
    const safeTarget = extractSafeEndpointTarget(baseUrl);
    const targetSuffix = safeTarget ? ` (${safeTarget})` : '';
    if (engine === 'sglang') {
      const modelsUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
      const res = await fetch(modelsUrl, {
        method: 'GET',
        headers: buildAuthHeaders(provider.apiKey, { Accept: 'application/json' }),
        signal: withTimeout(signal, 5_000),
      });
      if (!res.ok) {
        return {
          ok: false,
          message: `SGLang endpoint returned HTTP ${res.status}${targetSuffix}`,
          latencyMs: Date.now() - startedAt,
        };
      }
      const remoteCount = await localModelCount(res);
      return {
        ok: true,
        message: `Connected to SGLang local video server (${remoteCount} server models)`,
        modelCount: Math.max(modelCount, remoteCount),
        latencyMs: Date.now() - startedAt,
      };
    }

    // FreeVideo / ComfyUI
    const res = await fetch(`${baseUrl}/system_stats`, {
      method: 'GET',
      headers: buildAuthHeaders(provider.apiKey, { Accept: 'application/json' }),
      signal: withTimeout(signal, 5_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `${engine} endpoint returned HTTP ${res.status}${targetSuffix}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    return await probeComfyVideo(res, {
      baseUrl, headers: buildAuthHeaders(provider.apiKey), engine, modelCount, startedAt, signal,
      customWorkflow: Boolean(workflowSpec('video', env)),
    });
  } catch (err) {
    signal?.throwIfAborted();
    return buildProviderConnectionFailure(err, {
      providerKind: 'local-video',
      baseUrl: cleanHttpBaseUrl(provider.baseUrl),
      apiKey: provider.apiKey,
      latencyMs: Date.now() - startedAt,
    });
  }
}

function computeDimensions(
  aspectRatio?: string,
  resolution?: string, multiple: 16 | 32 = 16,
): { width: number; height: number } {
  const shortSide = resolution === '480p' ? 480 : resolution === '1080p' ? 1080 : 720;
  const round = (n: number) => Math.max(256, Math.round(n / multiple) * multiple);

  switch (aspectRatio) {
    case '9:16':
      return { width: round(shortSide), height: round((shortSide * 16) / 9) };
    case '1:1':
      return { width: round(shortSide), height: round(shortSide) };
    case '4:3':
      return { width: round((shortSide * 4) / 3), height: round(shortSide) };
    case '3:4':
      return { width: round(shortSide), height: round((shortSide * 4) / 3) };
    case '16:9':
    default:
      return { width: round((shortSide * 16) / 9), height: round(shortSide) };
  }
}

async function resolveInputMedia(
  input: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  if (Buffer.isBuffer(input)) {
    return { buffer: input, filename: fallbackName, mimeType: 'image/png' };
  }
  const trimmed = input.trim();
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.+)$/i.exec(trimmed);
    if (!match) throw new Error('Invalid data URL for local video input media');
    const mimeType = match[1];
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
    return {
      buffer: Buffer.from(match[2], 'base64'),
      filename: `${path.parse(fallbackName).name}.${ext}`,
      mimeType,
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetch(trimmed, { signal: withTimeout(signal, 30_000) });
    if (!res.ok) throw localResponseError(res.status, `Failed to fetch input media (${res.status}): ${trimmed}`, 'input');
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      filename: fallbackName,
      mimeType,
    };
  }
  // Local file path
  const buf = await readFile(trimmed).catch(localFileFailure('input'));
  const ext = path.extname(trimmed).toLowerCase();
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return {
    buffer: buf,
    filename: path.basename(trimmed) || fallbackName,
    mimeType,
  };
}

async function uploadComfyImage(
  baseUrl: string,
  apiKey: string | undefined,
  media: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<string> {
  const resolved = await resolveInputMedia(media, fallbackName, signal);
  const form = new FormData();
  const uint8 = new Uint8Array(resolved.buffer);
  form.append('image', new Blob([uint8], { type: resolved.mimeType }), resolved.filename);
  form.append('type', 'input');
  // Let ComfyUI rename collisions. Queued graphs may still reference the previous upload.

  const res = await fetch(`${baseUrl}/upload/image`, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey),
    body: form,
    signal: withTimeout(signal, 60_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw localResponseError(res.status, `ComfyUI /upload/image failed (HTTP ${res.status})`, 'input');
  }
  const json = (await res.json().catch(() => null)) as { name?: string; subfolder?: string } | null;
  if (!json?.name) {
    throw new Error('ComfyUI /upload/image returned no filename');
  }
  return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
}

function workflowSpec(kind: 'image' | 'edit' | 'video', env: NodeJS.ProcessEnv = process.env) {
  if (kind === 'edit') return env.OPENTV_LOCAL_H3_IMAGE_EDIT_WORKFLOW?.trim();
  return (kind === 'image' ? env.OPENTV_LOCAL_H3_IMAGE_WORKFLOW : env.OPENTV_LOCAL_H3_WORKFLOW)?.trim();
}

async function buildComfyVideoWorkflow(opts: {
  plan?: Awaited<ReturnType<typeof import('./local-video-preflight.ts').comfyVideoPlan>>;
  prompt: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  seed: number;
  firstFrameName?: string;
  lastFrameName?: string;
  refImageNames: string[];
}): Promise<Record<string, unknown>> {
  const { LocalVideoError, addComfyVideoOutput } = await import('./local-video-preflight.ts');
  if (!opts.plan) throw new LocalVideoError('invalid_request');
  const { freeVideoNode, checkpoint, output } = opts.plan;
  const workflow: Record<string, unknown> = {};
  let nextId = 1;
  const allocId = () => String(nextId++);

  const loaders = new Map<string, [string, number]>();
  function loadImage(image: string): [string, number] {
    const existing = loaders.get(image);
    if (existing) return existing;
    const id = allocId();
    workflow[id] = { class_type: 'LoadImage', inputs: { image } };
    const link: [string, number] = [id, 0];
    loaders.set(image, link);
    return link;
  }
  const firstFrameRef = opts.firstFrameName && loadImage(opts.firstFrameName);
  const lastFrameRef = opts.lastFrameName && loadImage(opts.lastFrameName);
  const refNodeRefs = opts.refImageNames.map(loadImage);

  if (freeVideoNode) {
    const genId = allocId();
    workflow[genId] = {
      class_type: freeVideoNode,
      inputs: {
        model: checkpoint,
        prompt: opts.prompt,
        width: opts.width,
        height: opts.height,
        num_frames: opts.frames,
        fps: opts.fps,
        seed: opts.seed,
        ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
        ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
        ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
      },
    };
    addComfyVideoOutput(workflow, allocId, output, { id: genId, fps: opts.fps });
    return workflow;
  }

  // Standard ComfyUI MiniMax H3 workflow graph
  const loaderId = allocId();
  const samplerId = allocId();

  workflow[loaderId] = {
    class_type: 'MiniMaxH3Loader',
    inputs: {
      model_name: checkpoint,
    },
  };
  workflow[samplerId] = {
    class_type: 'MiniMaxH3Sampler',
    inputs: {
      model: [loaderId, 0],
      prompt: opts.prompt,
      width: opts.width,
      height: opts.height,
      frames: opts.frames,
      fps: opts.fps,
      seed: opts.seed,
      ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
      ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
      ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
    },
  };
  addComfyVideoOutput(workflow, allocId, output, { id: samplerId, fps: opts.fps });
  return workflow;
}

async function runComfyPromptAndDownload(opts: {
  baseUrl: string;
  apiKey?: string;
  workflow: Record<string, unknown>;
  preferImages?: boolean;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}): Promise<LocalGenerationResult> {
  const clientId = `opentv-${randomUUID()}`;
  await opts.onProgress?.('Submitting workflow to local server...');

  const request = opts.preferImages ? localImageFetch : fetch;
  const video = opts.preferImages ? undefined : await import('./local-video-preflight.ts');
  const submit = video?.submitLocalVideo ?? localImageFetch;
  const headers = buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' });
  const promptRes = await submit(`${opts.baseUrl}/prompt`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: opts.workflow, client_id: clientId }),
    signal: withTimeout(opts.signal, 30_000),
  });
  const promptJson = (await promptRes.json()) as ComfyPromptResponse;
  if (promptJson.error || (!promptJson.prompt_id && Object.keys(promptJson.node_errors ?? {}).length)) {
    if (!video) throw new LocalImageError('invalid_request');
    throw new video.LocalVideoError('invalid_request', undefined, comfyPromptNodeLabel(promptJson));
  }
  const promptId = promptJson.prompt_id;
  if (!promptId) {
    throw new Error('Local server /prompt response missing prompt_id');
  }

  // Cancellation needs the raw 404/405 status even for image jobs.
  const job = { baseUrl: opts.baseUrl, promptId, headers, signal: opts.signal, request: fetch };
  let outputItems: ComfyHistoryOutputItem[] = await withComfyPromptCancellation(job, async onTimeout => {
    await opts.onProgress?.(`Queued local job ${promptId}...`);
    const deadline = Date.now() + 15 * 60_000;
    let pollDelayMs = 150;
    const historyUrl = `${opts.baseUrl}/history/${encodeURIComponent(promptId)}`;
    const historyHeaders = buildAuthHeaders(opts.apiKey, { Accept: 'application/json' });
    while (Date.now() < deadline) {
      opts.signal?.throwIfAborted();
      const signal = withTimeout(opts.signal, 15_000);
      const histRes = await request(historyUrl, { method: 'GET', headers: historyHeaders, signal }).catch(error => {
        if (signal.aborted) onTimeout();
        throw error;
      });
      const history = await readComfyHistoryEntry(histRes, promptId);
      if (history) {
        const items = extractComfyOutputs(history.entry, opts.preferImages);
        if (history.completed || items.length > 0) return items;
      }

      // An interrupted history body also looks like an incomplete response.
      opts.signal?.throwIfAborted();
      await opts.onProgress?.(`Generating locally (${promptId})...`);
      await delay(pollDelayMs, undefined, { signal: opts.signal }).catch(error => {
        opts.signal?.throwIfAborted();
        throw error;
      });
      pollDelayMs = Math.min(1500, Math.round(pollDelayMs * 1.6));
    }
    onTimeout();
    throw new Error(`Local generation timed out waiting for job ${promptId}`);
  });

  // History may include the original input and intermediate previews for both images and videos.
  // Keep batch order and download previews only if no saved output succeeds.
  const candidates = outputItems.filter(item => item.type !== 'input');
  const previews = candidates.filter(item => item.type === 'temp');
  const firstPreview = previews[0];
  outputItems = [...candidates.filter(item => item.type !== 'temp'), ...previews];

  const outputs: LocalMediaOutput[] = [];
  let formalDownloadFailure: Error | undefined, invalidFormalOutput: Error | undefined, tempDownloadFailure: Error | undefined;
  for (const item of outputItems) {
    if (item === firstPreview && outputs.length) break;
    const filename = item.filename, itemType = item.type || 'output', isPreview = itemType !== 'output';
    const qs = new URLSearchParams({
      filename,
      subfolder: item.subfolder || '',
      type: itemType,
    });
    const viewUrl = `${opts.baseUrl}/view?${qs.toString()}`;
    let buffer: Buffer, header: string | null;
    try {
      const viewRes = await fetch(viewUrl, {
        method: 'GET',
        headers: buildAuthHeaders(opts.apiKey),
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!viewRes.ok) {
        await viewRes.body?.cancel();
        throw localResponseError(viewRes.status, `Failed to download local output (HTTP ${viewRes.status})`, 'output');
      }
      header = viewRes.headers.get('content-type');
      buffer = Buffer.from(await viewRes.arrayBuffer());
    } catch (error) {
      // A temporary preview can expire or disconnect independently of the result.
      opts.signal?.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      if (isPreview) tempDownloadFailure ??= error; else formalDownloadFailure ??= error;
      continue;
    }
    const mimeType = matchingComfyMime(buffer, header, filename, opts.preferImages);
    const declaredTarget = matchingComfyMime(Buffer.from([0]), null, filename, opts.preferImages) || matchingComfyMime(Buffer.from([0]), header, '', opts.preferImages);
    if (!mimeType) { if (!isPreview && (declaredTarget || !matchingComfyMime(buffer, header, filename, !opts.preferImages))) invalidFormalOutput ??= new Error('Invalid local output media'); continue; }
    outputs.push({ buffer, mimeType, sourceUrl: viewUrl });
  }
  if (!outputs.length) {
    if (formalDownloadFailure) throw formalDownloadFailure; if (invalidFormalOutput) throw Object.assign(new Error('Local generation completed without usable output'), { code: 'LOCAL_OUTPUT_INVALID', cause: invalidFormalOutput }); if (tempDownloadFailure) throw tempDownloadFailure;
    const kind = opts.preferImages ? 'image' : 'video'; throw Object.assign(new Error(`Local generation completed without usable ${kind} output`), { code: 'LOCAL_OUTPUT_INVALID' });
  }
  await opts.onProgress?.('Local generation complete'); return { outputs, predictionId: promptId };
}

async function generateViaSglangVideo(opts: LocalVideoGenerationOptions): Promise<LocalGenerationResult> {
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const v1 = baseUrl.endsWith('/v1') ? baseUrl : baseUrl + '/v1';
  const videosUrl = v1 + '/videos';
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);

  const { builtInVideoVariant, resolveVideoModel, submitLocalVideo, videoModelIds } = await import('./local-video-preflight.ts');
  const ids = builtInVideoVariant(opts.model) ? await videoModelIds(v1, buildAuthHeaders(opts.apiKey), opts.signal) : [];
  const checkpoint = resolveVideoModel(ids, opts.model);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  const payload: Record<string, unknown> = {
    model: checkpoint ?? opts.model,
    prompt: opts.prompt,
    size: `${width}x${height}`,
    seconds: String(opts.duration ?? 5),
    duration: opts.duration ?? 5,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  };

  if (opts.image) {
    const resolved = await resolveInputMedia(opts.image, 'first_frame.png', opts.signal);
    payload.input_reference = `data:${resolved.mimeType};base64,${resolved.buffer.toString('base64')}`;
  }
  if (opts.lastImage) {
    const resolved = await resolveInputMedia(opts.lastImage, 'last_frame.png', opts.signal);
    payload.last_frame = `data:${resolved.mimeType};base64,${resolved.buffer.toString('base64')}`;
  }

  await opts.onProgress?.('Submitting video job to SGLang server...');
  const createRes = await submitLocalVideo(videosUrl, {
    method: 'POST',
    headers: buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    signal: withTimeout(opts.signal, 60_000),
  });
  let job = (await createRes.json()) as {
    id?: string;
    status?: unknown;
    url?: string;
    video_url?: string;
    output_url?: string;
    outputs?: string[];
    data?: Array<{ url?: string; b64_json?: string }>;
    error?: unknown;
  };

  const extractDirectOutput = async (
    body: typeof job,
  ): Promise<LocalMediaOutput[] | null> => {
    const videos = readVideoItems(body.data);
    if (videos.length) {
      const outs: LocalMediaOutput[] = [];
      for (const video of videos) {
        if (typeof video === 'string') {
          const resolvedUrl = new URL(video, `${baseUrl}/`).toString();
          const dl = await fetch(resolvedUrl, {
            headers: buildAuthHeaders(opts.apiKey),
            signal: withTimeout(opts.signal, 120_000),
          });
          if (!dl.ok) throw localResponseError(dl.status, `Failed to download SGLang video (${dl.status})`, 'output');
          outs.push(await readLocalVideoDownload(dl, resolvedUrl));
        } else {
          outs.push(video);
        }
      }
      return outs;
    }

    const singleUrl = body.url || body.video_url || body.output_url || body.outputs?.[0];
    if (singleUrl) {
      const resolvedUrl = new URL(singleUrl, `${baseUrl}/`).toString();
      const dl = await fetch(resolvedUrl, {
        headers: buildAuthHeaders(opts.apiKey),
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!dl.ok) throw localResponseError(dl.status, `Failed to download SGLang video (${dl.status})`, 'output');
      return [await readLocalVideoDownload(dl, resolvedUrl)];
    }
    return null;
  };

  const jobId = job.id;
  let phase: 'submit' | 'poll' = 'submit';
  const deadline = Date.now() + 15 * 60_000;
  let pollDelayMs = 150;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw new Error('SGLang video generation cancelled');
    }

    const state = localVideoJobState('SGLang', job.status, phase);
    if (state !== 'pending') {
      const outputs = await extractDirectOutput(job);
      if (outputs) {
        return { outputs, predictionId: jobId };
      }
    }
    if (!jobId) {
      throw new Error('SGLang /v1/videos returned neither video outputs nor a job id');
    }
    if (state === 'completed') {
      // OpenAI Videos API fallback: GET /v1/videos/{id}/content
      const contentUrl = `${videosUrl}/${encodeURIComponent(jobId)}/content`;
      const contentRes = await fetch(contentUrl, {
        method: 'GET',
        headers: buildAuthHeaders(opts.apiKey),
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!contentRes.ok) {
        throw localResponseError(contentRes.status, `SGLang video content download failed (HTTP ${contentRes.status})`, 'output');
      }
      return {
        outputs: [await readLocalVideoDownload(contentRes, contentUrl)],
        predictionId: jobId,
      };
    }

    const status = typeof job.status === 'string' ? job.status.trim() : '';
    await opts.onProgress?.(`SGLang job ${jobId}: ${status || 'running'}...`);
    await delay(pollDelayMs, undefined, { signal: opts.signal }).catch(() => {
      throw new Error('SGLang video generation cancelled');
    });
    pollDelayMs = Math.min(1500, Math.round(pollDelayMs * 1.6));

    const pollRes = await fetch(`${videosUrl}/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: buildAuthHeaders(opts.apiKey, { Accept: 'application/json' }),
      signal: withTimeout(opts.signal, 15_000),
    });
    if (!pollRes.ok) {
      throw localResponseError(pollRes.status, `SGLang video poll failed (HTTP ${pollRes.status})`);
    }
    phase = 'poll';
    job = (await pollRes.json()) as typeof job;
  }

  throw new Error(`SGLang video job ${jobId} timed out`);
}

async function generateViaH3cCli(opts: LocalVideoGenerationOptions): Promise<LocalGenerationResult> {
  opts.signal?.throwIfAborted();
  const { bin, modelDir } = resolveH3cPaths(opts.baseUrl, opts.notes);
  if (bin === bundledH3) {
    // codesign can reject with its own AbortError instead of the caller's reason.
    await verifyBundledH3(opts.signal).finally(() => opts.signal?.throwIfAborted());
    if (!verifiedWeights(path.join(os.homedir(), '.opentv', 'local-h3'), modelDir)) {
      throw localFailure(new Error('Verify FL2VA weights in Local H3 settings.'), 'weights');
    }
  }
  const { width, height } = computeH3cDimensions(opts.aspectRatio, opts.resolution);
  const fps = 24, frames = Math.min(362, Math.max(5, Math.round((opts.duration ?? 5) * fps)));
  const binDir = path.dirname(bin), cwd = binDir && binDir !== '.' && existsSync(binDir) ? binDir : undefined;

  if (bin !== bundledH3) try {
    if (!(await probeH3cWeights(bin, modelDir, { signal: opts.signal }))) throw localFailure(new Error('h3.c binary connected, but model weights are missing, empty, or failed verification.'), 'weights');
  } catch (error) {
    const errorInfo = error as NodeJS.ErrnoException;
    if (errorInfo.syscall === 'spawn' || String(errorInfo.syscall ?? '').startsWith('spawn ')) throw localFailure(new Error('h3.c binary could not be started.'), 'executable');
    throw error;
  }
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  opts.signal?.throwIfAborted();

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-h3c-'));
  let stopping: Promise<void> | undefined;
  try {
    const outPath = path.join(tmpDir, 'output.mp4');
    const args: string[] = [
      '-d',
      modelDir,
      '-p',
      opts.prompt,
      '--width',
      String(width),
      '--height',
      String(height),
      '--frames',
      String(frames),
      '--layers',
      '45',
      '--reuse',
      '2',
      '--ssd-streaming',
      '-o',
      outPath,
    ];

    if (opts.seed !== undefined) {
      args.push('--seed', String(opts.seed));
    }
    // --first-frame selects FL2VA, even when the user selected Ref2VA.
    const useReferences = !opts.lastImage && (!opts.image || opts.model.toLowerCase().includes('ref2va'));
    if (opts.image && !useReferences) {
      const first = await resolveInputMedia(opts.image, 'first.png', opts.signal);
      args.push('--first-frame', await writeH3Input(tmpDir, 'first', first));
    }
    if (opts.lastImage) {
      const last = await resolveInputMedia(opts.lastImage, 'last.png', opts.signal);
      args.push('--last-frame', await writeH3Input(tmpDir, 'last', last));
    }
    if (useReferences) {
      for (const [i, image] of h3ReferenceImages(opts.image, opts.referenceImages).entries()) {
        const ref = await resolveInputMedia(image, `ref-${i}.png`, opts.signal);
        args.push('--ref-image', await writeH3Input(tmpDir, `ref-${i}`, ref));
      }
    }

    await opts.onProgress?.(`Running h3.c (${width}x${height}, ${frames} frames)...`);

    opts.signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env: bin === bundledH3 ? bundledMediaEnv() : process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let outputTail = '';

      const onAbort = () => {
        stopping = stopAndCloseChild(child);
        reject(new Error('h3.c generation cancelled'));
      };
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener('abort', onAbort, { once: true });

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        outputTail = (outputTail + text).slice(-2000);
        const lines = text.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
        const lastLine = lines.pop();
        if (lastLine) {
          void opts.onProgress?.(lastLine);
        }
      };

      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);

      child.on('error', (err) => {
        opts.signal?.removeEventListener('abort', onAbort);
        reject(localFailure(new Error(`Failed to launch h3.c binary "${bin}": ${err.message}`), 'executable'));
      });

      child.on('close', (code) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(`h3.c exited with code ${code}: ${outputTail.trim() || 'no output'}`));
      });
    });

    const buffer = await readH3Output(outPath);
    return {
      outputs: [{ buffer, mimeType: 'video/mp4' }],
      predictionId: `h3c-${Date.now().toString(36)}`,
    };
  } finally {
    await stopping;
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function generateLocalVideo(
  opts: LocalVideoGenerationOptions,
  env?: NodeJS.ProcessEnv,
): Promise<LocalGenerationResult> {
  opts.signal?.throwIfAborted();
  const engine = detectLocalVideoEngine({ baseUrl: opts.baseUrl, notes: opts.notes });
  if (engine === 'h3c') {
    const release = await reserveH3('use');
    return generateViaH3cCli(opts).finally(release);
  }
  if (engine === 'h3-ncnn') {
    const release = await reserveH3('use');
    return generateViaH3NcnnCli({ ...opts, resolveMedia: resolveInputMedia }).finally(release);
  }
  if (engine === 'sglang') return generateViaSglangVideo(opts);
  if (engine === 'tela') {
    const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution, 32);
    return generateViaTelaVideo({
      ...opts,
      width,
      height,
      resolveMedia: resolveInputMedia,
    });
  }

  // ComfyUI / FreeVideo adapter
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution);
  const fps = 24;
  const frames = Math.max(24, Math.round((opts.duration ?? 5) * fps));
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);
  opts.signal?.throwIfAborted();
  const custom = await prepareComfyVideoWorkflow(workflowSpec('video', env), {
    WIDTH: width, HEIGHT: height, FRAMES: frames, FPS: fps, SEED: seed,
  });
  const { comfyVideoPlan } = await import('./local-video-preflight.ts');
  const plan = custom ? undefined : await comfyVideoPlan(baseUrl, buildAuthHeaders(opts.apiKey), opts.model,
    Boolean(opts.image || opts.lastImage || opts.referenceImages?.length), opts.signal);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  let firstFrameName: string | undefined;
  let lastFrameName: string | undefined;
  const refImageNames: string[] = [];

  if (opts.image) {
    await opts.onProgress?.('Uploading first frame to local server...');
    firstFrameName = await uploadComfyImage(baseUrl, opts.apiKey, opts.image, 'first_frame.png', opts.signal);
  }
  if (opts.lastImage) {
    await opts.onProgress?.('Uploading last frame to local server...');
    lastFrameName = await uploadComfyImage(baseUrl, opts.apiKey, opts.lastImage, 'last_frame.png', opts.signal);
  }
  const references = custom ? opts.referenceImages ?? [] : builtInVideoInputs(opts).references;
  for (const [i, ref] of references.entries()) {
    const frame = ref === opts.image ? firstFrameName : ref === opts.lastImage ? lastFrameName : undefined;
    refImageNames.push(frame ?? await uploadComfyImage(baseUrl, opts.apiKey, ref, `ref_${i + 1}.png`, opts.signal));
  }

  const workflow = custom ? custom({
    PROMPT: opts.prompt, NEGATIVE_PROMPT: opts.negativePrompt ?? '', MODEL: opts.model,
    FIRST_FRAME: firstFrameName ?? '', LAST_FRAME: lastFrameName ?? '', REF_IMAGE_1: refImageNames[0] ?? '',
  }) : await buildComfyVideoWorkflow({
    plan,
    prompt: opts.prompt,
    width, height,
    frames,
    fps,
    seed,
    firstFrameName,
    lastFrameName,
    refImageNames,
  });

  return runComfyPromptAndDownload({
    baseUrl,
    apiKey: opts.apiKey,
    workflow,
    preferImages: false,
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
}

export async function prepareLocalImageWorkflow(
  opts: Pick<LocalImageGenerationOptions, 'notes' | 'baseUrl'>,
  directCount: number, optionalCount: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv,
): Promise<PreparedImageWorkflow> {
  signal?.throwIfAborted();
  const engine = detectLocalVideoEngine(opts);
  if (engine !== 'comfyui' && engine !== 'freevideo') return { referenceCount: directCount + optionalCount };
  return prepareComfyImageWorkflow(workflowSpec('image', env), workflowSpec('edit', env), directCount, optionalCount);
}

export async function preflightLocalImage(
  opts: Pick<LocalImageGenerationOptions, 'notes' | 'baseUrl' | 'apiKey' | 'model'>,
  { graph, referenceCount }: PreparedImageWorkflow, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const engine = detectLocalVideoEngine(opts);
  const edit = referenceCount > 0;
  if (graph || opts.model === 'local/minimax-h3-image' || engine === 'h3c' || engine === 'h3-ncnn') {
    const baseUrl = cleanHttpBaseUrl(opts.baseUrl?.trim() || (engine === 'tela' ? DEFAULT_TELA_URL : undefined));
    await checkLocalImageEndpoint(engine, baseUrl, buildAuthHeaders(opts.apiKey), edit, signal, Boolean(graph));
  }
  return graph;
}

export async function generateLocalImage(
  opts: LocalImageGenerationOptions, env?: NodeJS.ProcessEnv,
): Promise<LocalGenerationResult> {
  const engine = detectLocalVideoEngine(opts);
  const { width, height } = computeDimensions(opts.aspectRatio, opts.resolution, engine === 'tela' ? 32 : 16);
  const references = opts.referenceImages ?? [];
  // Use the exact graph validated before consuming an execution key or uploading references.
  const prepared = opts.workflow ?? await prepareLocalImageWorkflow(opts, references.length, 0, opts.signal, env);
  const graph = await preflightLocalImage(opts, prepared, opts.signal);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  if (engine === 'tela') {
    return generateViaTelaImage({
      ...opts,
      width,
      height,
      resolveMedia: resolveInputMedia,
    });
  }

  if (engine === 'sglang') {
    const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
    const imagesUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/images/generations` : `${baseUrl}/v1/images/generations`;
    const res = await localImageFetch(imagesUrl, {
      method: 'POST',
      headers: buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: opts.model,
        prompt: opts.prompt,
        size: `${width}x${height}`,
      }),
      signal: withTimeout(opts.signal, 120_000),
    });
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const outputs: LocalMediaOutput[] = [];
    for (const item of json.data ?? []) {
      if (item.b64_json) {
        outputs.push({ buffer: Buffer.from(item.b64_json, 'base64'), mimeType: 'image/png' });
      } else if (item.url) {
        const dlUrl = new URL(item.url, `${baseUrl}/`).toString();
        const dl = await fetch(dlUrl, {
          headers: buildAuthHeaders(opts.apiKey),
          signal: withTimeout(opts.signal, 60_000),
        });
        if (!dl.ok) throw localResponseError(dl.status, `Failed to download local image (${dl.status})`, 'output');
        outputs.push({
          buffer: Buffer.from(await dl.arrayBuffer()),
          mimeType: dl.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png',
          sourceUrl: dlUrl,
        });
      }
    }
    if (!outputs.length) throw new Error('Local image endpoint returned no images');
    return { outputs };
  }

  // ComfyUI / FreeVideo image workflow
  const baseUrl = cleanHttpBaseUrl(opts.baseUrl);
  const seed = opts.seed ?? Math.floor(Math.random() * 2_147_483_647);

  const workflow = await buildComfyImageWorkflow(
    graph, { prompt: opts.prompt, negativePrompt: opts.negativePrompt, width, height, seed },
    references.map((ref, i) => () => uploadComfyImage(baseUrl, opts.apiKey, ref, `ref_${i + 1}.png`, opts.signal)),
  );

  return runComfyPromptAndDownload({
    baseUrl,
    apiKey: opts.apiKey,
    workflow,
    preferImages: true,
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
}

export async function runLocalH3Doctor(
  repoRoot: string,
  opts?: { refresh?: boolean },
): Promise<LocalH3DoctorReport> {
  const now = Date.now();
  if (
    !opts?.refresh &&
    doctorCache &&
    doctorCache.repoRoot === repoRoot &&
    now - doctorCache.fetchedAt < DOCTOR_CACHE_TTL_MS
  ) {
    return doctorCache.report;
  }

  const scriptPath = path.join(repoRoot, 'scripts', 'local-h3', 'doctor-h3.mjs');
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, '--json'], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', OPENTV_DOCTOR_DISPLAY_NAME: BRAND.displayName },
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });

  const report = JSON.parse(stdout) as LocalH3DoctorReport;
  doctorCache = { repoRoot, fetchedAt: now, report };
  return report;
}

export async function verifyLocalH3Engine(report: LocalH3DoctorReport, targetEngine?: 'h3c' | 'h3-ncnn'): Promise<boolean> {
  if (targetEngine === 'h3-ncnn') return verifyH3NcnnEngine(report);
  const service = report.services.find((item) => item.engine === 'h3c' && item.running);
  if (!service?.binaryPath || !service.endpoint) return false;
  try {
    if (service.binaryPath === bundledH3) await verifyBundledH3();
    await execFileAsync(service.binaryPath, ['--info', '-d', service.endpoint.slice('h3c://'.length)], {
      cwd: path.dirname(service.binaryPath), timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}
