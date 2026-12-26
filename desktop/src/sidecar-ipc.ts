import { sidecarErrno } from '../../shared/sidecar-errno.ts';
import { sidecarFailure } from './sidecar-failure.ts';
import { BRAND } from '../../shared/brand.ts';
import type { ChildProcess } from 'node:child_process';

// Only the spawned child can establish readiness. A separate HTTP server may
// have won the port between the bind probe and the child's listen().
export function waitForSidecar(child: ChildProcess, origin: string, timeoutMs = 45_000, signal?: AbortSignal, event = 'opentv:ready') {
  return new Promise<{ url: string; apiToken?: string }>((resolve, reject) => {
    let ready = { url: origin, apiToken: undefined as string | undefined };
    const finish = (error?: Error) => {
      clearTimeout(timer);
      clearTimeout(slow);
      signal?.removeEventListener('abort', aborted);
      child.off('message', message);
      child.off('error', failed);
      child.off('exit', exited);
      child.off('disconnect', disconnected);
      if (error) reject(error);
      else resolve(ready);
    };
    let startupErrno: string | undefined;
    const message = (value: unknown) => {
      if (!value || typeof value !== 'object' || !('type' in value)) return;
      // A failed bind is reported before Node closes IPC. It is context only:
      // never trust a diagnostic as a ready signal or a reason to restart.
      if (value.type === 'fault' && 'reason' in value && value.reason === 'startup_failed' && 'errno' in value) {
        startupErrno ??= sidecarErrno(value.errno);
      }
      if (value.type !== event) return;
      const url = 'url' in value && typeof value.url === 'string' ? value.url : '';
      const parsed = URL.parse(url);
      if (origin ? url !== origin : !parsed || parsed.origin !== url || parsed.protocol !== 'http:' ||
          parsed.hostname !== '127.0.0.1' || !Number(parsed.port)) {
        return finish(sidecarFailure('origin', new Error('Unexpected backend origin')));
      }
      ready = { url, apiToken: 'apiToken' in value && typeof value.apiToken === 'string' ? value.apiToken : undefined };
      finish();
    };
    const aborted = () => finish(sidecarFailure('cancelled', new Error('Sidecar startup cancelled')));
    const slow = setTimeout(() => console.warn('[opentv-sidecar] still waiting for startup after 10s'), 10_000);
    const failed = (error: Error) => finish(sidecarFailure(child.pid ? 'ipc' : 'spawn', error));
    const earlyExit = () => new Error(`${BRAND.displayName} backend exited before becoming ready.`);
    const exited = (code: number | null, signal: string | null) =>
      finish(sidecarFailure('exit', earlyExit(), { code, signal, startupErrno }));
    const disconnected = () => finish(sidecarFailure('disconnect', earlyExit(), { startupErrno }));
    const timer = setTimeout(() => {
      finish(sidecarFailure('timeout', new Error(`${BRAND.displayName} backend readiness timed out.`)));
    }, timeoutMs);
    child.on('message', message);
    child.once('error', failed);
    child.once('exit', exited);
    child.once('disconnect', disconnected);
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
  });
}
