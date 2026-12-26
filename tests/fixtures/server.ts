import { rm } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { createServer as createStudio, type ServerOptions } from '../../server/index.ts';

// Hono's in-process request helper has no HTTP transport. Supply the same peer
// and Host as a loopback connection without changing app.fetch or real HTTP.
export async function createServer(options: ServerOptions = {}) {
  const server = await createStudio(options);
  const request = server.app.request.bind(server.app);
  server.app.request = (input, init, env, executionCtx) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('host')) headers.set('host', url.host);
    const socket = { remoteAddress: '127.0.0.1', localPort: Number(url.port || 80) };
    return request(input, { ...init, headers }, env ?? { incoming: { socket } }, executionCtx);
  };
  return server;
}

// Node runs after hooks in registration order. Windows cannot unlink the
// SQLite writer lock under the test home until the listening server exits.
export function cleanupServerHome(t: TestContext, home: string, maxRetries: number) {
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await rm(home, { recursive: true, force: true, maxRetries });
  });
  return (close: () => void | Promise<void>) => cleanup.push(close);
}
