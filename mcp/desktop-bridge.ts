import { BRAND } from '../shared/brand.ts';
import { request } from 'node:http';
import path from 'node:path';
import { desktopEnvironment } from '../shared/api-environment.ts';
import { requireProjectsLocation, sameProjectRoot } from '../server/projects/location.ts';
import { resolveOpenTvConfigPath } from '../server/config-path.ts';
import { desktopProfileId, readRuntimeState } from '../server/mcp/runtime-state.ts';
import { desktopAccountDir } from '../server/providers/desktop-account.ts';
import { hasEncryptedKey } from '../server/providers/desktop-secrets.ts';
import { readConfigBytes } from '../server/providers/private-config.ts';

export const desktopRequired = `Open ${BRAND.displayName} with the same profile and reconnect this MCP client to use protected credentials. Check task state before retrying. For independent use, set a separate OPENTV_CONFIG_PATH.`;

// Check again on each standalone call. A client may have started before the
// desktop migrated the profile. Never silently switch users to a stale CLI login.
export async function requiresDesktop(configPath: string): Promise<boolean> {
  if (desktopEnvironment?.candidate || configPath === resolveOpenTvConfigPath({ env: {} })) {
    if (await readConfigBytes(path.join(desktopAccountDir(), 'config.json'))) return true;
  }
  const config = await readConfigBytes(configPath);
  if (!config) return false;
  const stored = JSON.parse(config.toString('utf8'));
  return Array.isArray(stored?.providers) && stored.providers.some(hasEncryptedKey);
}

// Only bind to the exact running desktop profile. No raw credentials, redirect
// following, inherited proxy or cross-environment fallback.
export async function desktopBridge(configPath: string) {
  const runtime = await readRuntimeState();
  const binding = runtime?.desktop;
  if (!runtime || !binding || runtime.managedBy !== 'desktop-sidecar' ||
      binding.profile !== desktopProfileId(configPath) || !binding.instance ||
      !Number.isSafeInteger(runtime.pid) || runtime.pid <= 0 || runtime.host !== '127.0.0.1' ||
      !Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535 ||
      runtime.origin !== 'http://127.0.0.1:' + runtime.port || runtime.mcpUrl !== runtime.origin + '/mcp' ||
      !sameProjectRoot(runtime.projectsDir, requireProjectsLocation(process.env).dir)) return;

  const url = new URL(runtime.mcpUrl);
  const check = async () => {
    process.kill(runtime.pid, 0);
    await new Promise<void>((resolve, reject) => {
      const probe = request(new URL('/api/health', url), {
        method: 'HEAD', agent: false, signal: AbortSignal.timeout(3000),
      }, response => {
        response.resume();
        if (response.statusCode === 200 && response.headers['x-opentv-instance'] === binding.instance) resolve();
        else reject(new Error(desktopRequired));
      });
      probe.once('error', reject);
      probe.end();
    });
  };
  return { url, check, token: runtime.mcpToken, message: desktopRequired };
}
