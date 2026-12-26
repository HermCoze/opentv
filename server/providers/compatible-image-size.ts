import { readErrorBody } from './error-body.ts';

const validationCodes = new Set([
  'invalid_request_error', 'invalid_parameter', 'invalid_value',
  'unsupported_parameter', 'unknown_parameter', 'unsupported_value',
]);

// Match whole messages only. Additional context can identify a different field or a quoted prompt.
const sizeMessages = [
  /^(?:unsupported|invalid) size(?:(?:: *| +)\d+x\d+)?\.?$/i,
  /^(?:(?:unknown|unsupported) (?:parameter|field)|unrecognized request argument supplied): *(?:size|'size'|"size")\.?$/i,
  /^size is not supported\.?$/i,
  /^(?:不支持|未知)(?:的)?(?:参数|字段)?[：: ]*(?:size|'size'|"size")。?$/i,
  /^(?:size(?:参数|字段)?不支持|不支持(?:的)?(?:图片|输出)?尺寸|(?:图片|输出)尺寸不支持)(?:[：: ]+\d+x\d+)?。?$/i,
];

function rejectsSize(body: unknown, request: string | FormData) {
  if (!body || typeof body !== 'object' && typeof body !== 'string') return false;
  if (typeof body === 'string' && Buffer.byteLength(body) >= 4096) return false;
  const envelope = typeof body === 'string' ? { message: body } : body;
  if ('error' in envelope && ['message', 'code', 'type', 'param'].some(key => key in envelope)) return false;
  const error = 'error' in envelope ? envelope.error : envelope;
  const fields = typeof error === 'string' ? { message: error } : error;
  if (!fields || typeof fields !== 'object') return false;
  const { message, code, type, param } = fields as Record<string, unknown>;
  if (param != null && param !== 'size') return false;
  for (const value of [code, type]) {
    if (value != null && (typeof value !== 'string' || !validationCodes.has(value))) return false;
  }
  if (message != null && typeof message !== 'string') return false;
  const reason = message?.trim() ?? '';
  if (!sizeMessages.some(pattern => pattern.test(reason))) {
    if (param !== 'size') return false;
    if (reason && !/^(?:(?:invalid|unsupported) (?:value|parameter)|unknown parameter)\.?$/i.test(reason)) return false;
  }

  // The gateway may echo the prompt anywhere in its JSON envelope, including outside error.message.
  const prompt = typeof request === 'string' ? JSON.parse(request).prompt : request.get('prompt');
  if (typeof prompt !== 'string') return false;
  const echo = JSON.stringify(prompt.trim()).slice(1, -1).toLowerCase();
  return !echo || !JSON.stringify(body).toLowerCase().includes(echo);
}

// Both attempts belong to one dispatch and share its cancellation and timeout budget.
export async function sendSizedImage(
  send: (body: string | FormData) => Promise<Response>, body: string | FormData,
  signal: AbortSignal, withoutSize?: () => string | FormData,
) {
  const response = await send(body);
  if (!withoutSize || (response.status !== 400 && response.status !== 422)) return response;
  const error = await readErrorBody(response.clone(), { allowText: true });
  if (!rejectsSize(error, body)) return response;
  await response.body?.cancel();
  signal.throwIfAborted();
  console.warn('[compatible] Image gateway rejected size. Retrying once without size.');
  return send(withoutSize());
}
