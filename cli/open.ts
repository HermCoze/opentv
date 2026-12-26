import { BRAND, DISPLAY_NAMES } from '../shared/brand.ts';
import { desktopLink } from '../server/mcp/preview.ts';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_OPENTV_PORT } from '../shared/ports.ts';
import { readRuntimeState, resolveOpenTvHome, resolveRuntimeStatePath } from '../server/mcp/runtime-state.ts';
import { requireProjectsLocation, sameProjectRoot } from '../server/projects/location.ts';
import { REPO_ROOT } from '../server/paths.ts';
import { CLI_EXIT, CliError } from './args.ts';
import { CliClient, detectLiveRuntime, probeOriginHealth } from './client.ts';

export type OpenStudioView = 'canvas' | 'projects' | 'assets' | 'plugins' | 'featured' | 'settings' | 'home';

export interface OpenStudioOptions {
  projectId?: string;
  canvasId?: string;
  view?: OpenStudioView;
  web?: boolean;
  openBrowser?: boolean;
  launch?: boolean;
  waitMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface OpenStudioResult {
  ok: true;
  mode: 'desktop-focus' | 'desktop-launch' | 'in-place-sse' | 'local-web' | 'dsh-panel' | 'url-only';
  studioUrl?: string;
  projectId?: string;
  canvasId?: string;
  view: OpenStudioView;
  desktopAppPath?: string;
  serverPid?: number;
  hint?: string;
}

export function buildStudioUrl(
  origin: string,
  opts: { projectId?: string; canvasId?: string; view?: OpenStudioView },
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  if (opts.projectId) {
    const base = `${cleanOrigin}/projects/${encodeURIComponent(opts.projectId)}/canvas`;
    return opts.canvasId ? `${base}/${encodeURIComponent(opts.canvasId)}` : base;
  }
  const viewPaths: Record<OpenStudioView, string> = {
    home: '/',
    projects: '/projects',
    assets: '/assets',
    plugins: '/plugins',
    featured: '/featured',
    settings: '/settings/providers',
    canvas: '/',
  };
  return `${cleanOrigin}${viewPaths[opts.view ?? 'home'] ?? '/'}`;
}

export async function discoverDesktopAppPath(options: {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
} = {}): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);

  const explicit = env.OPENTV_DESKTOP_APP_PATH?.trim();
  if (explicit && exists(explicit)) return explicit;

  // If CLI runs inside packaged Desktop app-server, derive the enclosing bundle / exe.
  if (platform === 'darwin') {
    const normalized = repoRoot.replaceAll('\\', '/');
    const marker = '.app/Contents/Resources/app-server';
    const idx = normalized.indexOf(marker);
    if (idx !== -1) {
      const appBundle = normalized.slice(0, idx + 4);
      if (exists(appBundle)) return appBundle;
    }
  } else {
    const resourcesMarker = `${path.sep}resources${path.sep}app-server`;
    const idx = repoRoot.toLowerCase().indexOf(resourcesMarker.toLowerCase());
    if (idx !== -1) {
      const installDir = repoRoot.slice(0, idx);
      const exeName = platform === 'win32' ? 'OpenTV.exe' : 'opentv';
      const exePath = path.join(installDir, exeName);
      if (exists(exePath)) return exePath;
    }
  }

  // Check recorded desktopAppPath in ~/.opentv/cli-state.json or runtime.json
  const home = resolveOpenTvHome(env);
  for (const stateFile of [path.join(home, 'cli-state.json'), path.join(home, 'runtime.json')]) {
    if (!exists(stateFile)) continue;
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as { desktopAppPath?: unknown };
      if (typeof parsed.desktopAppPath === 'string' && parsed.desktopAppPath.trim() && exists(parsed.desktopAppPath.trim())) {
        return parsed.desktopAppPath.trim();
      }
    } catch {
      // Ignore corrupt state files
    }
  }

  // Platform default locations
  const candidates =
    platform === 'darwin'
      ? [...new Set([`${BRAND.internal.macBundleBaseName}.app`, ...BRAND.legacy.macBundleNames])].flatMap(bundle => [
          path.join('/Applications', bundle),
          path.join(os.homedir(), 'Applications', bundle),
        ])
      : platform === 'win32'
        ? [
            path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'OpenTV', 'OpenTV.exe'),
            path.join(env.ProgramFiles || 'C:\\Program Files', 'OpenTV', 'OpenTV.exe'),
          ]
        : [
            '/usr/bin/opentv',
            ...DISPLAY_NAMES.map(name => path.join('/opt', name, BRAND.internal.linuxExecutableName)),
          ];

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function buildDesktopLaunchArgs(opts: { projectId?: string; canvasId?: string; view?: OpenStudioView }): string[] {
  const args: string[] = [];
  if (opts.projectId) args.push('--open-project', opts.projectId);
  if (opts.canvasId) args.push('--open-canvas', opts.canvasId);
  if (!opts.projectId && opts.view) args.push('--open-view', opts.view);
  return args;
}

export function spawnDesktopDetached(
  desktopAppPath: string,
  launchArgs: string[],
  platform: NodeJS.Platform = process.platform,
  launchEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    // The CLI shim can run under Electron's Node mode. The GUI must not inherit it.
    const env = { ...launchEnv };
    delete env.ELECTRON_RUN_AS_NODE;
    if (platform === 'darwin' && desktopAppPath.endsWith('.app')) {
      const args = ['-a', desktopAppPath, ...(launchArgs.length > 0 ? ['--args', ...launchArgs] : [])];
      const child = spawn('open', args, { env, detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    const child = spawn(desktopAppPath, launchArgs, {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function openUrlInBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const safeUrl = parsed.toString();
    const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', safeUrl] : [safeUrl];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function spawnDetachedLocalServer(
  env: NodeJS.ProcessEnv,
  waitMs = 15_000,
): Promise<{ origin: string; pid?: number }> {
  const compiled = path.join(REPO_ROOT, 'server', 'index.mjs');
  const entry = existsSync(compiled) ? compiled : path.join(REPO_ROOT, 'server', 'index.ts');
  const args = entry === compiled ? [compiled] : ['--experimental-strip-types', entry];
  const port = Number(env.OPENTV_PORT || env.PORT) || DEFAULT_OPENTV_PORT;

  let spawnError: Error | undefined;
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...env,
      PORT: String(port),
      HOST: '127.0.0.1',
      OPENTV_WRITE_RUNTIME_STATE: '1',
    },
  });
  child.on('error', (err) => {
    spawnError = err;
  });
  child.unref();

  const deadline = Date.now() + waitMs;
  const fallbackOrigin = `http://127.0.0.1:${port}`;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new CliError('STUDIO_START_FAILED', `Failed to start local ${BRAND.displayName} server: ${spawnError.message}`, {
        exitCode: CLI_EXIT.ERROR,
      });
    }
    const live = await detectLiveRuntime({ env });
    if (live && !live.runtime?.apiToken && !live.runtime?.mcpToken) return { origin: live.origin, pid: child.pid };
    if (await probeOriginHealth(fallbackOrigin, 800)) return { origin: fallbackOrigin, pid: child.pid };
    await delay(180);
  }
  throw new CliError(
    'STUDIO_START_TIMEOUT',
    `Local ${BRAND.displayName} server did not become healthy on ${fallbackOrigin} within ${Math.round(waitMs / 1000)}s.`,
    { exitCode: CLI_EXIT.ERROR },
  );
}

export async function openStudioCanvas(
  client: CliClient,
  options: OpenStudioOptions = {},
): Promise<OpenStudioResult> {
  const env = options.env ?? process.env;
  const view: OpenStudioView = options.view ?? (options.projectId ? 'canvas' : 'home');
  const isDshHost = env.OPENTV_HOST === 'dsh';
  const isHeadlessTest = Boolean(env.CI || env.NODE_TEST_CONTEXT);
  const allowLaunch = options.launch !== false && !isDshHost && !isHeadlessTest;
  const allowBrowser = options.openBrowser !== false && !isDshHost && !isHeadlessTest;

  // 1. Live Studio already running → use HTTP MCP opentv_open_preview (emits SSE + IPC desktop focus).
  if (client.mode === 'http' && client.origin) {
    const preview = await client.callTool<{
      studioUrl?: string;
      mode?: string;
      activeClients?: number;
      hint?: string;
    }>('opentv_open_preview', {
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      view,
      openBrowser: allowBrowser,
    });
    const studioUrl = client.runtime?.apiToken ? desktopLink(client.runtime.mcpProfile, options)
      : preview.studioUrl || buildStudioUrl(client.origin, { projectId: options.projectId, canvasId: options.canvasId, view });
    if (isDshHost) {
      return {
        ok: true,
        mode: 'dsh-panel',
        studioUrl,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.canvasId ? { canvasId: options.canvasId } : {}),
        view,
        hint: preview.hint || `Running inside DeepSeek Harness: open the embedded ${BRAND.displayName} panel.`,
      };
    }
    const isDesktop = client.runtime?.managedBy === 'desktop-sidecar';
    return {
      ok: true,
      mode: isDesktop ? 'desktop-focus' : (preview.activeClients ?? 0) > 0 ? 'in-place-sse' : 'local-web',
      studioUrl,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      view,
    };
  }

  // 2. No live Studio yet → prefer launching installed Desktop app (unless --web or --no-launch).
  if (!options.web && allowLaunch) {
    const desktopAppPath = await discoverDesktopAppPath({ env });
    if (desktopAppPath) {
      const launchArgs = buildDesktopLaunchArgs({
        projectId: options.projectId,
        canvasId: options.canvasId,
        view,
      });
      const launched = spawnDesktopDetached(desktopAppPath, launchArgs, process.platform, env);
      if (launched) {
        const deadline = Date.now() + (options.waitMs ?? 8_000);
        let live: Awaited<ReturnType<typeof detectLiveRuntime>> = null;
        while (Date.now() < deadline) {
          live = await detectLiveRuntime({ env });
          if (live) break;
          await delay(250);
        }
        return {
          ok: true,
          mode: 'desktop-launch',
          ...(live
            ? { studioUrl: live.runtime?.apiToken ? desktopLink(live.runtime.mcpProfile, options)
              : buildStudioUrl(live.origin, { projectId: options.projectId, canvasId: options.canvasId, view }) }
            : { hint: 'Studio is starting. Its URL is not yet available. Retry after the window opens.' }),
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.canvasId ? { canvasId: options.canvasId } : {}),
          view,
          desktopAppPath,
        };
      }
    }
  }

  // 3. Web fallback (or --web explicitly requested): spawn detached local server + open browser.
  if (allowLaunch) {
    const started = await spawnDetachedLocalServer(env, options.waitMs ?? 12_000);
    const studioUrl = buildStudioUrl(started.origin, {
      projectId: options.projectId,
      canvasId: options.canvasId,
      view,
    });
    if (allowBrowser) {
      openUrlInBrowser(studioUrl);
    }
    return {
      ok: true,
      mode: 'local-web',
      studioUrl,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      view,
      ...(started.pid ? { serverPid: started.pid } : {}),
    };
  }

  // 4. Check the requested library before returning any fallback URL, including the DSH panel.
  const runtime = await readRuntimeState(resolveRuntimeStatePath(env)).catch(() => null);
  const location = requireProjectsLocation(env);
  const fallback = `http://127.0.0.1:${Number((!isDshHost && env.OPENTV_PORT) || env.PORT) || DEFAULT_OPENTV_PORT}`;
  if (location.source !== 'default' && (runtime ? !sameProjectRoot(runtime.projectsDir, location.dir)
    : !await probeOriginHealth(fallback, undefined, location.dir))) {
    return { ok: true, mode: 'url-only', view, hint: 'Studio is using a different projects directory. Open the requested library first.' };
  }

  if (isDshHost) {
    return {
      ok: true,
      mode: 'dsh-panel',
      studioUrl: buildStudioUrl(fallback, {
        projectId: options.projectId,
        canvasId: options.canvasId,
        view,
      }),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      view,
      hint: `Running inside DeepSeek Harness: open the embedded ${BRAND.displayName} right split panel.`,
    };
  }

  const origin = runtime?.origin || fallback;
  const studioUrl = runtime?.apiToken ? desktopLink(runtime.mcpProfile, options)
    : buildStudioUrl(origin, { projectId: options.projectId, canvasId: options.canvasId, view });
  return {
    ok: true,
    mode: 'url-only',
    ...(studioUrl ? { studioUrl } : { hint: 'Open the desktop app to view this target.' }),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.canvasId ? { canvasId: options.canvasId } : {}),
    view,
  };
}
