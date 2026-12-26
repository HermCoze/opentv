import { runwayUrl } from '../../shared/runway.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { isSyncHost, syncModelRows, syncModels } from './sync-catalog.ts';
import { readSpeechResponse, validateSpeechInput } from './compatible-speech.ts';
import { speechVoiceState } from '../../shared/speech-voices.ts';
import { acceptedVideo, type VideoLookup, isSubmissionRejected, submitVideoOnce, type VideoSubmissions } from './video-submission.ts';
import { currentGeneration, generationStep } from '../generation-tracking.ts';
import { dispatcher, initializeCompatibleProxy, proxyOptions } from './compatible-proxy.ts';
export { configureCompatibleProxy } from './compatible-proxy.ts';
import type { CatalogQuery } from './catalog-query.ts';
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { appendTextPath } from './text-url.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readErrorBody } from './error-body.ts';
import { compatibleApiBase } from '../../shared/video-references.ts';
import { arkVideoModes, isArkProvider, isRunwayEndpoint } from '../../shared/compatible-provider.ts';
import { readCompatibleCatalog } from '../../shared/compatible-capabilities.ts';
import { customGptSize } from '../../shared/image-ratios.ts';
import { sendSizedImage } from './compatible-image-size.ts';
import { compatibleImageSpec } from '../../shared/ark-image.ts';
import type { ModelDescriptor, ProviderTestResult } from '../../shared/types.ts';
import { buildProviderConnectionFailure } from '../../shared/provider-errors.ts';
import { NodeValidationError, normalizeVideoMode } from '../../shared/node-validation.ts';
import type { AtlasTextResponse, ChatMessage, ChatToolCall, ChatToolDefinition } from './atlascloud.ts';
import { toAtlasMediaInput } from './atlascloud.ts';
import { sendCompatibleMusic } from './compatible-music.ts';
import { sendCompatibleSfx } from './compatible-sfx.ts';
import type { AudioGenerationRequest, ImageGenerationRequest, VideoGenerationRequest } from './store.ts';

function cleanBaseUrl(baseUrl: string): string {
  const trimmed = compatibleApiBase(baseUrl).trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('OpenAI-compatible baseUrl is required');
  return trimmed;
}

export function compatHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export async function compatibleFetch(url: string | URL, init: RequestInit): Promise<Response> {
  if (!proxyOptions || 'dispatcher' in init) return fetch(url, init);
  if (!dispatcher) initializeCompatibleProxy((await import('undici')).default);
  const options = dispatcher ? { ...init, dispatcher } : init;
  return fetch(url, options);
}

function requestCompatibleApi(
  opts: { baseUrl: string; apiKey?: string; signal: AbortSignal },
  endpoint: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  return compatibleFetch(`${cleanBaseUrl(opts.baseUrl)}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: compatHeaders(opts.apiKey, body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' }),
    body: body ? JSON.stringify(body) : undefined,
    redirect: endpoint === '/models' && !opts.apiKey ? 'follow' : 'error',
    signal: opts.signal,
  });
}

type CatalogRequest = {
  videoCatalog?: boolean;
  customModels?: ModelDescriptor[];
  providerId?: string;
  baseUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
  retry?: CatalogQuery['retry'];
  forceRefresh?: boolean;
  preview?: boolean;
};
const retryDelays = [5000, 10_000, 20_000, 40_000, 80_000];

type CatalogResponse = { data?: Array<{ id?: string }> };
type CatalogFlight = { waiters: number; request: Promise<CatalogResponse>; controller: AbortController; previewOnly: boolean; wantErrorCode: boolean; manual: boolean };
const pending = new Map<string, CatalogFlight>();
const failures = new Map<string, { count: number; retryAt: number }>();

function catalogKey(opts: CatalogRequest) {
  const hash = createHash('sha256').update(JSON.stringify([cleanBaseUrl(opts.baseUrl), opts.apiKey])).digest('hex');
  return (opts.providerId ?? '') + (opts.videoCatalog ? ':video-' : ':') + hash;
}

function readCatalog(key: string, opts: CatalogRequest): CatalogFlight | undefined {
  const active = pending.get(key);
  const manual = opts.forceRefresh === true && opts.retry === 'manual';
  // No timer: only a new foreground lookup can spend a retry.
  const failure = failures.get(key);
  if (failure && !opts.preview && (!active || active.previewOnly) &&
    (opts.retry === 'background' || (!manual && Date.now() < failure.retryAt))) {
    return undefined;
  }
  if (active) {
    active.previewOnly &&= !!opts.preview;
    active.wantErrorCode ||= !!opts.preview;
    active.manual ||= manual;
    return active;
  }
  // The shared fetch owns its timeout. Cancelling a waiter cannot abort
  // the request for another caller or count as a provider outage.
  let success = false;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const url = URL.parse(opts.baseUrl);
  if ((url?.hostname === 'api.dev.runwayml.com' || url?.hostname === 'openrouter.ai') &&
      (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href))) {
    throw new Error('Invalid compatible catalog endpoint.');
  }
  const direct = isSyncHost(opts.baseUrl);
  const request = (direct ? syncModels(opts, signal, compatibleFetch) :
    requestCompatibleApi({ ...opts, signal }, opts.videoCatalog ? '/videos/models' : '/models')).then(async res => {
    if (!res.ok) {
      if (opts.videoCatalog || !flight.wantErrorCode) void res.body?.cancel().catch(() => {});
      else {
        const body = await readErrorBody(res) as { error?: { code?: unknown } } | undefined;
        const code = body?.error?.code;
        if (code === 'model_not_found' || code === 'insufficient_quota' || code === 'insufficient_balance' ||
            code === 'rate_limit_exceeded' || code === 'content_policy_violation') {
          throw new Error(code);
        }
      }
      throw new Error(`Catalog HTTP ${res.status}`);
    }
    const json = opts.videoCatalog
      ? JSON.parse((await readBoundedResponse(res, 4 * 1024 * 1024)).toString())
      : await res.json().catch(() => null);
    const data = direct && Array.isArray(json) ? syncModelRows(json) : Array.isArray(json?.data) ? json.data : undefined;
    controller.signal.throwIfAborted();
    success = !!data;
    return { data };
  }).finally(() => {
    // A configuration save may already have replaced this request.
    if (pending.get(key) !== flight) return;
    pending.delete(key);
    if (success) failures.delete(key);
    else if (!flight.previewOnly) {
      // A later successful probe clears backoff without supplying a cached list.
      compatibleModelsCache.delete(key);
      const count = flight.manual ? 1 : (failure?.count ?? 0) + 1;
      failures.set(key, { count, retryAt: Date.now() + (retryDelays[count - 1] ?? Infinity) });
    }
  });
  const flight: CatalogFlight = { waiters: 0, request, controller, previewOnly: !!opts.preview, wantErrorCode: !!opts.preview, manual };
  pending.set(key, flight);
  return flight;
}

async function catalogResponse(opts: CatalogRequest): Promise<CatalogResponse> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const key = catalogKey(opts);
  const flight = readCatalog(key, opts);
  if (!flight) return {};
  flight.waiters++;
  if (!signal) return flight.request;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => {
    if (--flight.waiters === 0 && pending.get(key) === flight) {
      pending.delete(key);
      flight.controller.abort();
    }
    cancelled.reject(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([flight.request, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function testCompatibleConnection(opts: CatalogRequest): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  try {
    opts = { ...opts, baseUrl: compatibleApiBase(opts.baseUrl) };
    if (isRunwayEndpoint(opts.baseUrl)) {
      await (await import('./runway.ts')).testRunway(runwayUrl, opts.apiKey);
      return { ok: true, message: 'Connected to Runway', latencyMs: Date.now() - startedAt };
    }
    const res = await catalogResponse({ ...opts, preview: true });
    if (!res.data) {
      return {
        ok: false,
        message: 'Invalid model catalog.',
        latencyMs: Date.now() - startedAt,
      };
    }
    const count = res.data.length;
    return {
      ok: true,
      message: `Connected (${count} models listed)`,
      modelCount: count,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return buildProviderConnectionFailure(error, {
      providerKind: 'openai-compatible',
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      latencyMs: Date.now() - startedAt,
    });
  }
}

const COMPATIBLE_MODELS_TTL_MS = 60_000;
const compatibleModelsCache = new Map<string, { fetchedAt: number; rows: ReturnType<typeof readCompatibleCatalog> }>();

export function resetCompatibleFailures(providerId: string): void {
  const matches = (key: string) => key.slice(0, key.lastIndexOf(':')) === providerId;
  for (const key of failures.keys()) if (matches(key)) failures.delete(key);
  for (const [key, flight] of pending) {
    if (!matches(key)) continue;
    pending.delete(key);
    flight.controller.abort();
  }
}

export function clearCompatibleModelsCache(providerId?: string): void {
  const video = (key: string) => {
    const split = key.lastIndexOf(':');
    return key.startsWith(':video-', split) && (!providerId || key.slice(0, split) === providerId);
  };
  for (const key of failures.keys()) if (video(key)) failures.delete(key);
  for (const [key, flight] of pending) {
    if (!video(key)) continue;
    pending.delete(key);
    flight.controller.abort();
  }
  if (!providerId) {
    compatibleModelsCache.clear();
    return;
  }
  for (const key of compatibleModelsCache.keys()) {
    if (key.slice(0, key.lastIndexOf(':')) === providerId) compatibleModelsCache.delete(key);
  }
}

export async function listCompatibleModels(opts: CatalogRequest & {
  providerId: string;
  defaultVideoModel?: string;
  onCatalogFailure?: (error?: unknown, retryAt?: () => number) => void;
}): Promise<ModelDescriptor[]> {
  opts = { ...opts, baseUrl: compatibleApiBase(opts.baseUrl) };
  // Runway has no OpenAI model discovery. Its manual catalog is complete.
  if (isRunwayEndpoint(opts.baseUrl)) {
    opts.signal?.throwIfAborted();
    const { resolveModels } = await import('./video-upscale-catalog.ts');
    opts.signal?.throwIfAborted();
    return resolveModels(opts, new Map());
  }
  // Register the shared request synchronously so probes, invalidation and cancellation see it.
  const rows = await cachedCatalog(opts, readCompatibleCatalog, opts.onCatalogFailure);
  const { discoverVideoModels, readVideoCatalog, resolveModels } = await import('./video-upscale-catalog.ts');
  return resolveModels(opts, await discoverVideoModels(opts, rows, baseUrl =>
    cachedCatalog({ ...opts, baseUrl, videoCatalog: true }, readVideoCatalog)));
}

async function cachedCatalog(opts: CatalogRequest,
  parse: (data: NonNullable<CatalogResponse['data']>) => ReturnType<typeof readCompatibleCatalog>,
  onFailure?: (error?: unknown, retryAt?: () => number) => void) {
  const key = catalogKey(opts);
  // A probe can restore discovery before an aggregate cache entry expires.
  const retryAt = () => failures.get(key)?.retryAt ?? 0;
  const now = Date.now();
  if (opts.videoCatalog) opts.signal?.throwIfAborted();
  const useCache = !opts.preview && !opts.forceRefresh && (opts.videoCatalog || !opts.signal);
  // Cache only provider metadata. Each caller applies its own current declarations,
  // including callers sharing a single in-flight request.
  const cached = compatibleModelsCache.get(key);
  if (useCache && cached && !failures.has(key) && now - cached.fetchedAt < COMPATIBLE_MODELS_TTL_MS) {
    return cached.rows;
  }
  let data: CatalogResponse['data'];
  try {
    ({ data } = await catalogResponse(opts));
  } catch (error) {
    if (opts.videoCatalog) opts.signal?.throwIfAborted();
    onFailure?.(error, retryAt);
    return new Map();
  }
  if (!data) {
    onFailure?.(undefined, retryAt);
    return new Map();
  }
  const rows = parse(data);
  if (!opts.preview) compatibleModelsCache.set(key, { fetchedAt: Date.now(), rows });
  return rows;
}

export interface CompatibleTextOptions {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  conversationKey?: string;
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: 'json_object' | 'text' };
  onDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  httpError?: (status: number | undefined, body: unknown) => Error;
}

function parseCompatibleUsage(raw: unknown): AtlasTextResponse['usage'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v.trim());
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return undefined;
  };
  const promptTokens = num(u.prompt_tokens) ?? num(u.input_tokens);
  const completionTokens = num(u.completion_tokens) ?? num(u.output_tokens);
  const totalTokens =
    num(u.total_tokens) ??
    (promptTokens !== undefined || completionTokens !== undefined
      ? (promptTokens ?? 0) + (completionTokens ?? 0)
      : undefined);
  const costUsd = num(u.cost_usd) ?? num(u.costUsd) ?? num(u.total_cost) ?? num(u.cost);
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function applyOpenCodeSession(url: URL, headers: Headers, conversationKey?: string) {
  const isOpenCodeGo = url.href === 'https://opencode.ai/inference/go/openai/v1/chat/completions';
  if (isOpenCodeGo) {
    const sessionId = conversationKey
      ? createHash('sha256').update(conversationKey).digest('hex')
      : randomUUID();
    headers.set('x-opencode-session', sessionId);
  } else {
    headers.delete('x-opencode-session');
  }
  return isOpenCodeGo;
}

export function generateByokText(opts: CompatibleTextOptions) {
  return generateCompatibleText(opts, compatibleFetch);
}

// Official Link shares the wire format, but keeps the native fetch transport.
export async function generateCompatibleText(opts: CompatibleTextOptions, request: typeof compatibleFetch = fetch): Promise<AtlasTextResponse> {
  const useStream = Boolean(opts.stream || opts.onDelta);
  const url = appendTextPath(new URL(opts.baseUrl), 'chat/completions');
  const headers = new Headers(compatHeaders(opts.apiKey, {
    'Content-Type': 'application/json',
    ...opts.headers,
  }));
  const isOpenCodeGo = applyOpenCodeSession(url, headers, opts.conversationKey);

  const response = await request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: useStream,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
    }),
    redirect: isOpenCodeGo ? 'error' : opts.redirect,
    signal: opts.signal ?? AbortSignal.timeout(120_000),
  });

  currentGeneration()?.textResponse(response.status);
  if (!response.ok) {
    if (opts.httpError) throw opts.httpError(response.status, await readErrorBody(response));
    const detail = compatibleErrorDetail(await readErrorBody(response, { allowText: true }), opts.apiKey);
    throw new Error(`Compatible chat failed (HTTP ${response.status}): ${detail}`);
  }

  if (!useStream) {
    const json = (await response.json()) as any;
    if (json?.error != null && opts.httpError) throw opts.httpError(undefined, json);
    const choice = json?.choices?.[0];
    const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? undefined;
    const usage = parseCompatibleUsage(json?.usage);
    return {
      content: choice?.message?.content ?? '',
      ...(reasoning ? { reasoning } : {}),
      toolCalls: Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [],
      finishReason: choice?.finish_reason,
      ...(usage ? { usage } : {}),
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('Compatible chat stream has no body');
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let finishReason: string | undefined;
  let usage: AtlasTextResponse['usage'] | undefined;
  const toolMap = new Map<number, ChatToolCall>();

  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    if (done && buffer) buffer += '\n';
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line || !line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;
      let chunk: any;
      try {
        chunk = JSON.parse(raw);
      } catch {
        continue;
      }
      if (chunk?.error != null && opts.httpError) {
        void reader.cancel().catch(() => {});
        throw opts.httpError(undefined, chunk);
      }
      const chunkUsage = parseCompatibleUsage(chunk?.usage);
      if (chunkUsage) usage = chunkUsage;
      const choice = chunk?.choices?.[0];
      if (!choice) continue;
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) continue;
      const reasoningPiece =
        typeof delta.reasoning_content === 'string' && delta.reasoning_content
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' && delta.reasoning
            ? delta.reasoning
            : '';
      if (reasoningPiece) {
        reasoning += reasoningPiece;
        await opts.onReasoningDelta?.(reasoningPiece);
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        await opts.onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          let idx: number;
          if (typeof tc.index === 'number') {
            idx = tc.index;
          } else if (typeof tc.id === 'string' && tc.id) {
            const matched = [...toolMap.entries()].find(([, v]) => v.id === tc.id);
            idx = matched ? matched[0] : toolMap.size;
          } else {
            idx = Math.max(0, toolMap.size - 1);
          }
          const existing = toolMap.get(idx) ?? {
            id: tc.id || `call_${idx}`,
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (typeof tc.id === 'string' && tc.id) existing.id = tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name) {
            if (existing.function.name !== tc.function.name) {
              existing.function.name += tc.function.name;
            }
          }
          if (typeof tc.function?.arguments === 'string') existing.function.arguments += tc.function.arguments;
          toolMap.set(idx, existing);
        }
      }
    }
    if (done) break;
  }

  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    toolCalls: [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    finishReason,
    ...(usage ? { usage } : {}),
  };
}

export function compatibleErrorDetail(body: unknown, apiKey?: string) {
  const error = (body as ArkTask | null)?.error ?? body as ArkTask['error'];
  const message = typeof error === 'string' ? error :
    [error?.code, error?.message].filter(value => typeof value === 'string').join(' ');
  const safe = apiKey?.trim() ? message.replaceAll(apiKey.trim(), '***') : message;
  return safe.replace(/Bearer\s+\S+|https?:\/\/\S+|data:image\/\S+/gi, '***').slice(0, 400);
}

const maxImageBytes = 30 * 1024 * 1024;

export async function arkImageInput(input: string | Buffer, validateOnly = false) {
  const source = await readCompatibleImage(input, validateOnly);
  if (typeof source === 'string') return source;
  return validateOnly ? source.format : toAtlasMediaInput(source.bytes, `image/${source.format}`);
}

const unreadableImage = 'Cannot read source image. 请检查原图文件。';

export async function readCompatibleImage(input: string | Buffer, validateOnly = false, videoEdit = false) {
  if (!videoEdit) return imageSource(input, validateOnly, Error);
  try {
    return await imageSource(input, validateOnly, NodeValidationError);
  } catch (error) {
    if (error instanceof NodeValidationError) throw error;
    throw new NodeValidationError(unreadableImage);
  }
}

async function imageSource(input: string | Buffer, validateOnly: boolean, InputError: new (message: string) => Error) {
  let bytes: Buffer;
  let fileSize: number | undefined;
  if (typeof input === 'string') {
    const value = input.trim();
    if (/^https?:\/\//i.test(value) && URL.canParse(value)) return value;
    if (/^data:/i.test(value)) {
      if (!/^data:image\/(?:png|jpeg|webp|gif|bmp|tiff|heic|heif);base64,[a-z0-9+/]+=*$/i.test(value)) {
        throw new InputError('Invalid source image data URL.');
      }
      bytes = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
    } else {
      const file = await open(value, 'r').catch(() => { throw new InputError(unreadableImage); });
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxImageBytes) throw new InputError('Invalid source image. 请选择不超过 30 MB 的图片。');
        if (validateOnly) fileSize = info.size;
        bytes = validateOnly ? (await file.read(Buffer.alloc(Math.min(info.size, 12)))).buffer : await file.readFile();
      } finally {
        await file.close();
      }
    }
  } else {
    bytes = input;
  }
  const header = bytes.subarray(0, 12).toString('latin1');
  const format = header.startsWith('\xff\xd8\xff') ? 'jpeg' : header.startsWith('\x89PNG') ? 'png'
    : header.startsWith('RIFF') && header.endsWith('WEBP') ? 'webp' : header.startsWith('GIF8') ? 'gif'
    : header.startsWith('BM') ? 'bmp' : /^(II\x2a\x00|MM\x00\x2a)/.test(header) ? 'tiff'
    : /ftyp(heic|heix)/.test(header) ? 'heic' : /ftyp(mif1|heif)/.test(header) ? 'heif' : undefined;
  if (!format || bytes.length > maxImageBytes) throw new InputError('Invalid or oversized source image. 请选择不超过 30 MB 的有效图片。');
  return { bytes, format, size: fileSize ?? bytes.length };
}

export async function generateCompatibleImage(opts: ImageGenerationRequest & {
  baseUrl: string;
  apiKey?: string;
  model: string;
  descriptor?: ModelDescriptor;
  n?: number;
}): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  const baseUrl = cleanBaseUrl(opts.baseUrl);
  const refs = opts.referenceImages ?? [];
  const { error, inputError, edit, ...output } = compatibleImageSpec(opts.providerId ?? '', baseUrl, opts.descriptor ?? opts.model, opts, refs.length);
  if (error || inputError) throw new Error(error ?? inputError);
  const optionalSize = output.size && !isArkProvider(opts.providerId ?? '', baseUrl) && !customGptSize(opts.descriptor?.id ?? opts.model);
  const prompt = refs.length && !opts.prompt.trim() ? 'Enhance details while preserving the original subject and composition.' : opts.prompt;
  if (opts.resolvedMask && (!edit || !refs.length || !opts.resolvedMask.path)) throw new Error('A mask requires an image edit.');
  if (edit) {
    const endpoint = URL.parse(baseUrl);
    if (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || (opts.descriptor && opts.descriptor.id !== opts.model)) {
      throw new Error('Invalid image edit endpoint or model.');
    }
    const { editBody, editInputs, editResults } = await import('./compatible-image.ts');
    const json = edit === 'json';
    const images = await generationStep('read', () => editInputs(refs, json, opts.signal, opts.resolvedMask?.path));
    const makeBody = (size?: string) => editBody(images, json, { model: opts.model, prompt, ...output, size, n: opts.n });
    const body = makeBody(output.size);
    opts.signal?.throwIfAborted();
    await opts.beforeDispatch?.();
    const timeout = AbortSignal.timeout(180_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const res = await sendSizedImage(body => compatibleFetch(`${baseUrl}/images/edits`, {
      method: 'POST', redirect: 'error', signal, body,
      headers: compatHeaders(opts.apiKey, json ? { 'Content-Type': 'application/json' } : {}),
    }), body, signal, optionalSize ? makeBody : undefined);
    return editResults(res, signal, compatibleFetch);
  }
  const images = await generationStep('read', async () => {
    for (const input of refs) {
      await validateProviderMediaInput(input, 'image', { signal: opts.signal });
    }
    return Promise.all(refs.map(input => arkImageInput(input)));
  });
  const { generationResults } = await import('./compatible-image.ts');
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  opts.signal?.throwIfAborted();
  const signal = opts.signal ?? AbortSignal.timeout(180_000);
  const makeBody = (size?: string) => JSON.stringify({
    model: opts.model, prompt,
    ...(images.length && { image: images.length === 1 ? images[0] : images }),
    ...output, size, ...(opts.n ? { n: opts.n } : {}),
  });
  const res = await sendSizedImage(body => compatibleFetch(`${baseUrl}/images/generations`, {
    method: 'POST', body, signal,
    redirect: images.length || opts.apiKey ? 'error' : 'follow',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
  }), makeBody(output.size), signal, optionalSize ? makeBody : undefined);
  if (!res.ok) {
    const body = res.headers.get('content-type')?.includes('json') ? await readErrorBody(res) : await res.text().catch(() => '');
    throw new Error(`Compatible image failed (HTTP ${res.status}): ${compatibleErrorDetail(body, opts.apiKey)}`);
  }
  return generationResults(res, opts.signal);
}

interface ArkTask {
  id?: string;
  status?: string;
  content?: { video_url?: string };
  error?: { code?: string; message?: string };
}

type ArkVideoOptions = VideoGenerationRequest & { baseUrl: string; apiKey: string; model: string; descriptor: ModelDescriptor };

async function arkVideoContent(opts: ArkVideoOptions) {
  const mode = opts.mode ? normalizeVideoMode(opts.mode)
    : opts.lastImage ? 'first-last-frame' : opts.image ? 'image-to-video'
      : opts.referenceImages?.length ? 'reference-to-video' : 'text-to-video';
  if (!arkVideoModes(opts.model).includes(mode) || opts.video || opts.audio) {
    throw new Error(`Ark model ${opts.model} does not support this video input mode (${mode}).`);
  }
  const refs = opts.referenceImages?.filter(ref => ref !== opts.image && ref !== opts.lastImage) ?? [];
  if (mode !== 'reference-to-video' && refs.length) {
    throw new Error('Ark reference images require reference-to-video mode without first or last frames.');
  }
  if ((mode === 'image-to-video' || mode === 'first-last-frame') !== Boolean(opts.image) ||
      (mode === 'first-last-frame') !== Boolean(opts.lastImage) ||
      (mode === 'reference-to-video' && !refs.length)) {
    throw new Error(`Check first frame, last frame and reference images for Ark ${mode}.`);
  }
  const photo = async (input: string | Buffer, role: string) => {
    await validateProviderMediaInput(input, 'image', { signal: opts.signal });
    return {
      type: 'image_url', role, image_url: { url: await toAtlasMediaInput(input) },
    };
  };
  return [
    ...(opts.prompt.trim() ? [{ type: 'text', text: opts.prompt }] : []),
    ...(opts.image ? [await photo(opts.image, 'first_frame')] : []),
    ...(opts.lastImage ? [await photo(opts.lastImage, 'last_frame')] : []),
    ...await Promise.all(refs.map(ref => photo(ref, 'reference_image'))),
  ];
}

async function arkTaskRequest(opts: Pick<VideoLookup, 'baseUrl' | 'signal' | 'apiKey'>, endpoint: string, body?: Record<string, unknown>, rejected?: () => void): Promise<ArkTask> {
  const requestSignal = AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]);
  const response = await requestCompatibleApi({ ...opts, signal: requestSignal }, endpoint, body);
  if (isSubmissionRejected(response.status)) rejected?.();
  const task = (response.ok ? await response.json().catch(() => {
    requestSignal.throwIfAborted();
    throw new Error('Ark returned invalid video task JSON.');
  }) : await readErrorBody(response)) as ArkTask | undefined;
  if (!response.ok || (body && task?.error)) {
    const reason = response.ok ? '' : ` (HTTP ${response.status})`;
    throw new Error(`Ark video ${body ? 'submission' : 'generation'} failed${reason} ${compatibleErrorDetail(task, opts.apiKey)}`);
  }
  if (!task) throw new Error('Ark returned an empty video task response.');
  return task;
}

export async function generateArkVideo(opts: ArkVideoOptions, accepted: VideoSubmissions) {
  const tasks = '/contents/generations/tasks';
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Ark videos.');
  const payload = {
    model: opts.model,
    content: await arkVideoContent(opts),
    duration: opts.duration,
    resolution: opts.resolution,
    ratio: opts.image || opts.aspectRatio === 'auto' ? 'adaptive' : opts.aspectRatio,
    generate_audio: opts.descriptor.compatible?.audioControl === 'toggle' ? opts.generateAudio : undefined,
    seed: opts.extraParams?.seed,
  };
  const submit = async (rejected: () => void) => {
    const { id } = await arkTaskRequest({ ...opts, signal }, tasks, payload, rejected);
    if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..') throw new Error('Ark did not return a video task ID.');
    return id;
  };
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  signal.throwIfAborted();
  const id = await submitVideoOnce(accepted, opts, 'ark-video', JSON.stringify(payload), submit);
  return acceptedVideo(opts, accepted, 'ark-video', id, signal, context => lookupArkVideo(context, id, ffmpeg));
}

export async function lookupArkVideo(opts: VideoLookup, id: string, ffmpeg: string) {
  const { signal } = opts;
  for (;;) {
    const task = await arkTaskRequest(opts, `/contents/generations/tasks/${encodeURIComponent(id)}`);
    if (task.id !== undefined && task.id !== id) throw new Error('Mismatched Ark video task ID.');
    if (['failed', 'expired', 'cancelled', 'canceled'].includes(task.status ?? '')) {
      await opts.update('failed');
      if (opts.once) return;
      const error = new Error(task.error ? `Ark video generation failed ${compatibleErrorDetail(task, opts.apiKey)}`
        : `Ark video task did not complete (${task.status}).`);
      opts.onTerminalError?.(error);
      throw error;
    }
    if (task.error) throw new Error(`Ark video generation failed ${compatibleErrorDetail(task, opts.apiKey)}`);
    if (task.status === 'succeeded') {
      await opts.update('succeeded');
      const url = URL.parse(task.content?.video_url ?? '');
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Ark task succeeded without a valid video_url.');
      }
      const response = await fetch(url.href, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
      if (!response.ok) throw new Error(`Ark video download failed (HTTP ${response.status}).`);
      const buffer = Buffer.from(await response.arrayBuffer());
      await validateMp4Buffer(buffer, ffmpeg, signal);
      return buffer;
    }
    if (opts.once) return;
    if (task.status !== 'queued' && task.status !== 'running') throw new Error('Ark video task did not complete (unknown status).');
    await opts.onProgress?.(task.status);
    await delay(3000, undefined, { signal });
  }
}

export function generateCompatibleMusic(baseUrl: string, apiKey: string | undefined, model: ModelDescriptor, req: AudioGenerationRequest) {
  return sendCompatibleMusic(compatibleFetch, cleanBaseUrl(baseUrl), apiKey, model, req);
}

export function generateCompatibleSfx(baseUrl: string, apiKey: string | undefined, model: ModelDescriptor, req: AudioGenerationRequest) {
  return sendCompatibleSfx(compatibleFetch, cleanBaseUrl(baseUrl), apiKey, model, req);
}

export async function generateCompatibleSpeech(opts: {
  baseUrl: string;
  apiKey?: string;
  model: ModelDescriptor;
  input: string;
  voice?: string;
  responseFormat?: string;
  beforeDispatch?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const baseUrl = cleanBaseUrl(opts.baseUrl);
  const { model } = opts;
  if (isArkProvider(model.providerId, baseUrl)) {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  validateSpeechInput(model, opts.input);
  const { voice, blocked } = speechVoiceState(model, { voiceId: opts.voice });
  if (blocked) throw new Error(`Invalid TTS voice for ${model.id}.`);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  opts.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(120_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const format = opts.responseFormat?.trim() || 'mp3';
  const res = await compatibleFetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: model.id,
      input: opts.input,
      voice,
      response_format: format,
    }),
    redirect: 'error',
    signal,
  });
  return readSpeechResponse(res, format, signal);
}
