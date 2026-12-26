function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Some reverse proxies serve a successful HTML page for every unknown route.
// Verify the endpoint payload before replacing the saved provider.
async function readProbe(response: Response) {
  try {
    const value: unknown = await response.json();
    if (isRecord(value) && !value.error) return value;
  } catch (error) {
    // JSON parse errors can include parts of the response. Keep transport failures intact.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return undefined;
}

export async function localModelCount(response: Response) {
  const models = await readProbe(response);
  if (!Array.isArray(models?.data)) {
    throw new Error('Expected a model list from /v1/models. Check the server URL and selected engine.');
  }
  return models.data.length;
}

async function comfySystemStats(response: Response) {
  const stats = await readProbe(response);
  const system = stats?.system;
  const devices = stats?.devices;
  if (!isRecord(system) && !Array.isArray(devices)) {
    throw new Error('Expected ComfyUI system information from /system_stats. Check the server URL and selected engine.');
  }
  const version = isRecord(system) ? system.comfyui_version : undefined;
  const device = Array.isArray(devices) ? devices[0]?.name : undefined;
  return {
    version: typeof version === 'string' ? version : undefined,
    device: typeof device === 'string' ? device : undefined,
  };
}

export async function probeComfyVideo(response: Response, options: {
  baseUrl: string; headers: Record<string, string>; engine: 'freevideo' | 'comfyui';
  customWorkflow: boolean; modelCount: number; startedAt: number; signal?: AbortSignal;
}) {
  const { version, device } = await comfySystemStats(response);
  options.signal?.throwIfAborted();
  if (!options.customWorkflow) {
    // Discovery is advisory. Only a confirmed missing node warrants disabling video.
    try {
      const { probeVideoNodes } = await import('./local-video-preflight.ts');
      const timeout = AbortSignal.timeout(1_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const warning = await probeVideoNodes(options.baseUrl, options.headers, signal);
      if (warning) return { ok: true, ...warning, latencyMs: Date.now() - options.startedAt };
    } catch {
      // Keep the verified image connection on timeout or an unavailable preflight.
      options.signal?.throwIfAborted();
    }
  }
  const meta = [version ? `v${version}` : null, device || null].filter(Boolean).join(' · ');
  return {
    ok: true,
    message: `Connected to local ${options.engine === 'freevideo' ? 'FreeVideo' : 'ComfyUI'}${meta ? ` (${meta})` : ''}`,
    modelCount: options.modelCount,
    latencyMs: Date.now() - options.startedAt,
  };
}
