import type { LocalH3ServiceInfo, ProviderConfig } from './types.ts';

export type LocalVideoEngine = LocalH3ServiceInfo['engine'];

// Compare only for the settings badge. Never rewrite the saved request URL.
export function sameLocalEndpoint(saved?: string, active?: string) {
  const normalized = (value: string) => value.trim().replace(/\/+$/, '')
    .replace(/(?<=^https?:\/\/)localhost(?=[:/]|$)/i, '127.0.0.1');
  return Boolean(saved && active && normalized(saved) === normalized(active));
}

export function isTelaEndpointUrl(rawUrl?: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.port === '8765';
  } catch {
    // fail-open: fall back to substring port check for partial/non-standard URL strings
    return trimmed.toLowerCase().includes(':8765');
  }
}

export function parseLocalVideoNotes(notes?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!notes) return out;
  for (const part of notes.split(/[;\n]+/)) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const value = trimmed.slice(eq + 1).trim();
    if (key && value) {
      out[key] = value;
    }
  }
  return out;
}

export function detectLocalVideoEngine(
  provider: Pick<ProviderConfig, 'baseUrl' | 'notes'>,
): LocalVideoEngine {
  const notesMap = parseLocalVideoNotes(provider.notes);
  const explicit = notesMap.engine?.toLowerCase();
  if (
    explicit === 'freevideo' ||
    explicit === 'comfyui' ||
    explicit === 'sglang' ||
    explicit === 'tela' ||
    explicit === 'h3c' ||
    explicit === 'h3-ncnn'
  ) {
    return explicit;
  }

  const rawUrl = (provider.baseUrl || '').trim();
  const lowerUrl = rawUrl.toLowerCase();
  if (lowerUrl.startsWith('h3c://')) return 'h3c';
  if (lowerUrl.startsWith('h3ncnn://')) return 'h3-ncnn';
  if (isTelaEndpointUrl(rawUrl)) return 'tela';
  if (
    lowerUrl.includes(':30000') ||
    lowerUrl.includes(':8000') ||
    lowerUrl.endsWith('/v1') ||
    lowerUrl.includes('/v1/')
  ) {
    return 'sglang';
  }

  const lowerNotes = (provider.notes || '').toLowerCase();
  if (lowerNotes.includes('h3-ncnn') || lowerNotes.includes('h3ncnnbin=')) return 'h3-ncnn';
  if (lowerNotes.includes('h3.c') || lowerNotes.includes('h3cbin=')) return 'h3c';
  if (lowerNotes.includes('tela')) return 'tela';
  if (lowerNotes.includes('sglang')) return 'sglang';
  if (lowerNotes.includes('comfyui')) return 'comfyui';
  return 'freevideo';
}
