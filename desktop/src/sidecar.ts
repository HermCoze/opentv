import { BRAND } from '../../shared/brand.ts';
import type { RuntimeConfig } from '../../shared/runtime-config.ts';
import type { DesktopLogger } from './logger.ts';
import { attachSecretBridge, type DesktopStorage } from './secret-bridge.ts';
import { killSidecarTree, watchSidecarGroups } from './sidecar-process.ts';
import { macHelperNames } from '../../shared/mac-helpers.ts';
import { API_ENV, desktopEnvironment } from '../../shared/api-environment.ts';
import type { ProjectsLocation } from '../../server/projects/location.ts';
import { resolveIsolatedDesktopHome } from '../../server/config-path.ts';
import { prepareNetwork, sendProxy, type ProxyOptions, type ResolveProxy } from './sidecar-proxy.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { prewarmAppImage } from './prewarm.ts';
import { recordCleanup, sidecarFailure, type StopAction } from './sidecar-failure.ts';
import { waitForSidecar } from './sidecar-ipc.ts';
import { asyncToolchainDirs } from '../../server/toolchain.ts';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_OPENTV_PORT } from '../../shared/ports.ts';

export const DEFAULT_SIDECAR_PORT = DEFAULT_OPENTV_PORT;

export function resolveSidecarRuntimeBinary(options: {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
} = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPENTV_NODE_BINARY?.trim();
  if (override) return override;

  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.exists ?? existsSync;

  // On macOS, running the main .app binary with ELECTRON_RUN_AS_NODE=1 spawns
  // a second Dock icon; prefer the Helper.app binary if present.
  if (platform === 'darwin') {
    const normalized = path.resolve(execPath);
    const macOsDir = path.dirname(normalized);
    if (path.basename(macOsDir) === 'MacOS') {
      const appName = path.basename(normalized);
      const frameworksDir = path.resolve(macOsDir, '..', 'Frameworks');
      for (const helper of macHelperNames(appName)) {
        const candidate = path.join(frameworksDir, `${helper}.app`, 'Contents', 'MacOS', helper);
        if (exists(candidate)) {
          return candidate;
        }
      }
    }
  }

  return execPath;
}

export async function augmentDesktopPath(
  basePath = process.env.PATH || '',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const candidates = await asyncToolchainDirs(env, platform);
  const available = await Promise.all(candidates.map(dir => access(dir).then(() => true, () => false)));
  const existing = basePath.split(delimiter).filter(Boolean);
  const seen = new Set(existing.map(dir => (platform === 'win32' ? dir.toLowerCase() : dir)));
  const merged = [...existing];
  for (const [i, dir] of candidates.entries()) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (available[i] && !seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged.join(delimiter);
}

// A normal launch lets the child bind port zero. Only an explicit port or
// recovery needs a probe. Import errors follow the normal startup failure path.
export async function resolvePreferredPort(host = '127.0.0.1', preferredPort = DEFAULT_SIDECAR_PORT) {
  return (await import('./sidecar-ports.ts')).resolvePreferredPort(host, preferredPort);
}

export async function findFreePort(host = '127.0.0.1') {
  return (await import('./sidecar-ports.ts')).findFreePort(host);
}

// Managed startup uses IPC. Diagnostics and health probes run later.
async function loadSidecarTools() {
  try {
    return await import('./sidecar-network.ts');
  } catch {
    console.warn('[opentv-sidecar] failed to load sidecar tools');
  }
}

type StopResult = { code: number | null; signal: NodeJS.Signals | null; forced: boolean };

interface SidecarDiagnostics {
  startup?: (message: unknown) => void;
  logger: DesktopLogger;
  ready: () => void;
  message: (message: unknown) => void;
  exited: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface FocusStudioMessage {
  studioUrl?: string;
  projectId?: string;
  canvasId?: string;
  view?: string;
  activeClients?: number;
}

function resolveDesktopAppBundlePath(
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform,
  packaged = false,
): string | undefined {
  if (!packaged) return undefined;
  if (platform === 'darwin') {
    const normalized = path.resolve(execPath).replaceAll('\\', '/');
    const marker = '.app/Contents/MacOS/';
    const idx = normalized.indexOf(marker);
    if (idx !== -1) return normalized.slice(0, idx + 4);
  }
  return path.resolve(execPath);
}

export class DesktopSidecarManager {
  confirmLibrary?: () => Promise<void>;
  private readonly projectsRevision?: number;
  private readonly projectsSource: ProjectsLocation['source'];
  private readonly diagnostics?: SidecarDiagnostics;
  private readonly storage?: DesktopStorage;
  readonly appRoot: string;
  readonly packaged: boolean;
  readonly projectsDir: string;
  readonly preferredPort: number;
  readonly appVersion?: string;
  readonly isPackaged: boolean;
  runtimeConfig?: RuntimeConfig;
  private readonly onRuntimeConfig?: (config: RuntimeConfig) => void;
  private readonly onFocusStudio?: (payload: FocusStudioMessage) => void;
  private readonly cacheDir?: string;
  private readonly onSpawn?: (child: ChildProcess) => void;
  private readonly extraCa?: string;
  private readonly proxyOptions?: ProxyOptions;
  private readonly resolveProxy?: ResolveProxy;
  private network?: ReturnType<typeof prepareNetwork>;
  private child: ChildProcess | null = null;
  private stopping = false;
  private readonly stopActions = new WeakMap<ChildProcess, StopAction>();
  onUnexpectedExit?: () => void;
  private stopTask?: Promise<StopResult | undefined>;
  private lastPort?: number;
  private sessionToken?: string;
  private _origin = '';
  private _appUrl = '';

  async archive(client?: unknown) {
    const child = this.child;
    return (await loadSidecarTools())?.sidecarArchive(child, client);
  }

  constructor(options: {
    cacheDir?: string;
    onSpawn?: (child: ChildProcess) => void;
    diagnostics?: SidecarDiagnostics;
    storage?: DesktopStorage;
    extraCa?: string;
    resolveProxy?: ResolveProxy;
    proxyOptions?: ProxyOptions;
    appRoot: string;
    packaged?: boolean;
    projectsDir: string;
    projectsRevision?: number;
    projectsSource?: ProjectsLocation['source'];
    preferredPort?: number;
    appVersion?: string;
    isPackaged?: boolean;
    onRuntimeConfig?: (config: RuntimeConfig) => void;
    onFocusStudio?: (payload: FocusStudioMessage) => void;
  }) {
    this.cacheDir = options.cacheDir;
    this.onSpawn = options.onSpawn;
    this.diagnostics = options.diagnostics;
    this.storage = options.storage;
    this.extraCa = options.extraCa;
    this.resolveProxy = options.resolveProxy;
    this.proxyOptions = options.proxyOptions;
    this.appRoot = options.appRoot;
    this.packaged = Boolean(options.packaged);
    this.projectsDir = options.projectsDir;
    this.projectsRevision = options.projectsRevision;
    this.projectsSource = options.projectsSource ?? 'explicit';
    this.appVersion = options.appVersion?.trim() || undefined;
    this.isPackaged = options.isPackaged ?? true;
    this.onFocusStudio = options.onFocusStudio;
    this.onRuntimeConfig = options.onRuntimeConfig;
    const envPort = Number.parseInt(process.env.OPENTV_PORT || process.env.PORT || '', 10);
    this.preferredPort =
      options.preferredPort ??
      (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535
        ? envPort
        : 0);
  }

  get apiToken() {
    return this.isRunning() ? this.sessionToken : undefined;
  }

  get origin(): string {
    return this._origin;
  }

  get appUrl(): string {
    return this._appUrl;
  }

  async readRss() {
    const child = this.child;
    return (await loadSidecarTools())?.readSidecarRss(child);
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.stopping);
  }

  get intentionalStop() { return this.stopping; }

  async healthy() {
    if (!this.isRunning()) return false;
    const { origin, child } = this;
    // A missing chunk cannot be repaired by repeatedly restarting a live child.
    const probes = await loadSidecarTools();
    if (!probes) return this.child === child && this.isRunning() && child?.connected === true;
    return probes.checkServerHealth(origin, child?.pid);
  }

  async ensureStarted(): Promise<{ appUrl: string; apiOrigin: string; managed: boolean }> {
    return await this.start();
  }

  async start(signal?: AbortSignal): Promise<{ appUrl: string; apiOrigin: string; managed: boolean }> {
    signal?.throwIfAborted();
    // Reopening a window or refocusing the studio must reuse the running child.
    if (this.isRunning() && this._appUrl && this._origin) {
      return { appUrl: this._appUrl, apiOrigin: this._origin, managed: true };
    }
    if (this.stopTask || this.child) await this.stop();
    signal?.throwIfAborted();
    this.stopping = false;
    const devUrl = process.env.OPENTV_DESKTOP_DEV_URL?.trim();
    const devApi = process.env.OPENTV_DESKTOP_API_URL?.trim();
    if (!this.confirmLibrary && !this.packaged && !desktopEnvironment?.candidate && devUrl && devApi) {
      this._appUrl = devUrl;
      this._origin = devApi;
      const { waitForDevServer } = await import('./sidecar-network.ts');
      await waitForDevServer(devApi, signal);
      return { appUrl: devUrl, apiOrigin: devApi, managed: false };
    }

    const compiled = path.join(this.appRoot, 'server', 'index.mjs');
    const serverEntry = existsSync(compiled) ? compiled : path.join(this.appRoot, 'server', 'index.ts');
    if (!existsSync(serverEntry)) {
      throw sidecarFailure('entry', new Error(`${BRAND.displayName} server entry not found at ${serverEntry}`));
    }

    const network = prepareNetwork({ ...process.env, OPENTV_EXTRA_CA_CERTS: this.extraCa }, this.resolveProxy, this.proxyOptions);
    // A live renderer must be able to flush unsaved edits to its original origin after a crash.
    const preferred = this.lastPort ?? this.preferredPort;
    const [{ port }, desktopPath, networkEnv, devTools] = await Promise.all([
      preferred ? resolvePreferredPort('127.0.0.1', preferred).catch(error => { throw sidecarFailure('port', error); }) : { port: 0 },
      process.env.PATH === '' ? '' : augmentDesktopPath(),
      network.startup,
      !this.packaged && import('./sidecar-network.ts'),
      this.packaged && prewarmAppImage(this.appRoot),
    ]);
    if (signal?.aborted || this.stopping) throw sidecarFailure('cancelled', new Error('Sidecar startup cancelled'));
    this._origin = this._appUrl = '';
    this.sessionToken = undefined;

    const installMarkerCandidates = [
      path.join(this.appRoot, 'shared', 'install-attribution.json'),
      path.join(path.dirname(this.appRoot), 'install-attribution.json'),
    ];
    const discoveredInstallMarker =
      !process.env.OPENTV_INSTALL_ATTRIBUTION_FILE?.trim()
        ? installMarkerCandidates.find((candidate) => existsSync(candidate))
        : undefined;
    const isTranslocated =
      process.platform === 'darwin' &&
      (process.execPath.includes('/AppTranslocation/') ||
        this.appRoot.includes('/AppTranslocation/'));

    const desktopAppPath = resolveDesktopAppBundlePath(process.execPath, process.platform, this.isPackaged);
    const env: NodeJS.ProcessEnv = {
      ...network.snapshot(networkEnv),
      PATH: desktopPath,
      ...(this.cacheDir && !isTranslocated ? { NODE_COMPILE_CACHE: this.cacheDir } : {}),
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(port),
      OPENTV_PORT: String(port),
      HOST: '127.0.0.1',
      OPENTV_PROJECTS_DIR: this.projectsDir,
      OPENTV_PROJECTS_DIR_SOURCE: this.projectsSource,
      OPENTV_PROJECTS_REVISION: this.projectsRevision?.toString(),
      OPENTV_API_ENV: API_ENV,
      ...(API_ENV === 'test' && process.env.OPENTV_PRISM_ENV !== 'off' ? { OPENTV_PRISM_ENV: 'dev' } : {}),
      ...(networkEnv.OPENTV_PRISM_PRICING_RESOURCE_ID?.trim()
        ? { OPENTV_PRISM_PRICING_RESOURCE_ID: networkEnv.OPENTV_PRISM_PRICING_RESOURCE_ID.trim() }
        : {}),
      ...(desktopEnvironment?.candidate ? {
        AMR_HOME: desktopEnvironment.candidate.velaHome,
        OPENTV_CONFIG_PATH: path.join(desktopEnvironment.candidate.home, 'config.json'),
      } : resolveIsolatedDesktopHome(desktopEnvironment) ? {
        OPENTV_CONFIG_PATH: path.join(resolveIsolatedDesktopHome(desktopEnvironment)!, 'config.json'),
      } : {}),
      OPENTV_DESKTOP_APP: '1',
      OPENTV_SAFE_STORAGE: this.storage ? '1' : undefined,
      OPENTV_DESKTOP_PACKAGED: this.packaged ? '1' : '0',
      ...(desktopAppPath ? { OPENTV_DESKTOP_APP_PATH: desktopAppPath } : {}),
      OPENTV_WRITE_RUNTIME_STATE: '1',
      OPENTV_PARENT_PID: String(process.pid),
      ...(discoveredInstallMarker
        ? { OPENTV_INSTALL_ATTRIBUTION_FILE: discoveredInstallMarker }
        : {}),
      ...(this.appVersion ? { OPENTV_APP_VERSION: this.appVersion } : {}),
      ...(isTranslocated ? { OPENTV_APP_TRANSLOCATED: '1' } : {}),
      ...(!this.isPackaged && !process.env.OPENTV_TRACERT_ENV?.trim() ? { OPENTV_DEV_MODE: '1' } : {}),
    };

    const nodeBin = resolveSidecarRuntimeBinary({ env });
    const args = serverEntry === compiled ? [compiled] : ['--experimental-strip-types', serverEntry];
    // The sidecar installs the initial proxy itself so Node's restore()
    // always returns to direct agents, even when a proxy was set at launch.
    if (env.NODE_USE_ENV_PROXY === '1' && env.OPENTV_NO_SYSTEM_PROXY !== '1' &&
        (env.HTTP_PROXY || env.HTTPS_PROXY) && network.live) {
      env.NODE_USE_ENV_PROXY = '0';
      env.OPENTV_INSTALL_ENV_PROXY = '1';
    }
    let child: ChildProcess;
    try {
      child = spawn(nodeBin, args, {
        cwd: this.appRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      throw sidecarFailure('spawn', error);
    }
    watchSidecarGroups(child);
    // Node returns a handle without a PID on failed spawn. Its error is
    // asynchronous and no exit is promised, even if shutdown wins the race.
    this.child = child.pid ? child : null;
    this.network = network;
    this.onSpawn?.(child);

    if (this.storage) attachSecretBridge(child, this.storage);
    if (devTools) {
      if (child.stdout) devTools.forwardLogs(child.stdout, '[opentv-sidecar] ');
      if (child.stderr) devTools.forwardLogs(child.stderr, '[opentv-sidecar:err] ');
    }
    const log = this.diagnostics?.logger;
    log?.log('sidecar', 'info', 'spawn');
    child.stdout?.on('data', chunk => log?.output('sidecar', 'info', chunk.toString('utf8')));
    child.stderr?.on('data', chunk => log?.output('sidecar', 'warn', chunk.toString('utf8')));
    child.on('message', (msg: unknown) => {
      if (this.child !== child || this.stopping) return;
      if (msg && typeof msg === 'object' && 'type' in msg && msg.type === 'opentv:startup-timing') {
        this.diagnostics?.startup?.(msg);
        return;
      }
      if (msg && typeof msg === 'object' && 'type' in msg && msg.type === 'opentv:proxy-ready') {
        network.connect(snapshot => {
          if (this.child === child && !this.stopping && child.connected) {
            sendProxy(child, snapshot);
          }
        });
      }
      if (this.packaged && msg && typeof msg === 'object' && 'type' in msg && msg.type === 'opentv:runtime-config' && 'config' in msg) {
        this.runtimeConfig = msg.config as RuntimeConfig;
        this.onRuntimeConfig?.(this.runtimeConfig);
      }
      // Keep the credential bridge and archive replies out of diagnostic events.
      if (msg === 'opentv:consent-changed' || (msg && typeof msg === 'object' && 'type' in msg &&
          (msg.type === 'fault' || msg.type === 'diagnostic'))) this.diagnostics?.message(msg);
      if (
        msg &&
        typeof msg === 'object' &&
        (msg as { type?: unknown }).type === 'opentv:focus-studio'
      ) {
        const payload = msg as FocusStudioMessage;
        this.onFocusStudio?.(payload);
      }
    });

    let ready = false;
    // Keep a listener after the readiness wait, including during cancellation.
    child.on('error', () => {
      if (ready || this.stopping) log?.log('sidecar', 'warn', 'ipc_error');
    });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      log?.log('sidecar', 'info', 'exit', { code, signal, stopping: this.stopping });
      if (this.stopping) return;
      this.diagnostics?.exited(code, signal);
      if (ready) this.onUnexpectedExit?.();
    });

    try {
      let origin = port ? 'http://127.0.0.1:' + port : '';
      const timeout = this.packaged ? 90_000 : 45_000;
      if (this.confirmLibrary) {
        origin = (await waitForSidecar(child, origin, timeout, signal, 'opentv:library-ready')).url;
        if (this.child !== child || !this.isRunning()) throw new Error('Library service exited');
        await this.confirmLibrary();
        this.confirmLibrary = undefined;
        child.send('opentv:library-confirmed');
      }
      const result = await waitForSidecar(child, origin, timeout, signal);
      if (this.child !== child || !this.isRunning()) throw sidecarFailure('cancelled', new Error('Sidecar startup cancelled'));
      this._origin = this._appUrl = result.url;
      this.sessionToken = result.apiToken;
      this.lastPort = Number(new URL(result.url).port);
      ready = true;
      this.diagnostics?.ready();
    } catch (error) {
      // A later IPC error or shutdown deadline must not replace the first failure.
      try {
        const stopped = await this.stop();
        // The child can already have exited between disconnect and this catch.
        const exited = child.pid && (child.exitCode !== null || child.signalCode != null);
        recordCleanup(error, this.stopActions.get(child) ?? 'none',
          stopped ?? (exited ? { code: child.exitCode, signal: child.signalCode } : undefined));
      } catch {
        recordCleanup(error, this.stopActions.get(child) ?? 'none', 'unconfirmed');
      }
      throw error;
    }

    return { appUrl: this.appUrl, apiOrigin: this.origin, managed: true };
  }

  refreshProxy(): void {
    if (!this.stopping && this.child?.connected) void this.network?.refresh();
  }

  refreshProjects(): void {
    if (!this.stopping && this.child?.connected) this.child.send('opentv:refresh-projects', () => {});
  }

  async quiesce(interrupt: boolean) {
    // The pause handler is installed just before the child announces its URL.
    const child = this._origin ? this.child : null;
    const { quiesce, stopPaused } = await import('./sidecarQuiesce.ts');
    const pause = await quiesce(child, interrupt);
    return { ...pause, stopForSwitch: async () => {
      if (interrupt || pause.state !== 'idle' || !child?.connected || child !== this.child || this.stopping) {
        throw new Error('Sidecar changed');
      }
      this.stopping = true;
      try {
        return await stopPaused(child);
      } catch (error) {
        this.stopping = false;
        throw error;
      }
    } };
  }

  async stop(timeoutMs = 3_500) {
    this.stopping = true;
    if (this.stopTask) return this.stopTask;
    this.stopTask = this.stopChild(timeoutMs).finally(() => { this.stopTask = undefined; });
    return this.stopTask;
  }

  private async stopChild(timeoutMs: number) {
    const child = this.child;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode != null) {
      this.child = null;
      return { code: child.exitCode, signal: child.signalCode, forced: false };
    }
    return new Promise<StopResult>((resolve, reject) => {
      let settled = false;
      let forced = false;
      const force = (reason: string) => {
        this.stopActions.set(child, 'kill');
        // Attempt, signal submission and observed exit are independent.
        const sent = killSidecarTree(child);
        forced ||= sent;
        this.diagnostics?.logger.log('sidecar', 'warn', sent ? 'forced_stop' : 'force_unconfirmed', { reason });
      };
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (code = child.exitCode, signal = child.signalCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        if (this.child === child) this.child = null;
        const result = { code, signal, forced };
        if (result.forced || code !== 0 || signal) this.diagnostics?.logger.log('sidecar', 'warn', 'abnormal_stop', result);
        // A confirmed exit still releases the installer. Only a live child
        // after the confirmation deadline rejects the handoff.
        resolve(result);
      };
      child.once('exit', done);
      // Windows SIGTERM terminates immediately. Ask the server to flush
      // its state first, keeping the existing deadline for a stuck child.
      const terminate = () => {
        if (settled) return;
        try {
          if (process.platform === 'win32' && child.pid) force('ipc_unavailable');
          else {
            this.stopActions.set(child, 'term');
            child.kill('SIGTERM');
          }
        } catch {
          // The process may already be exiting.
        }
      };
      if (child.connected) {
        try {
          this.stopActions.set(child, 'shutdown');
          child.send('opentv:shutdown', error => { if (error) terminate(); });
        } catch {
          terminate();
        }
      } else {
        terminate();
      }
      if (settled) return;
      killTimer = setTimeout(() => {
        try {
          force('shutdown_deadline');
        } catch {
          // Process already exited.
        }
        if (!settled) killTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode != null) return done();
          settled = true;
          child.removeListener('exit', done);
          this.diagnostics?.logger.log('sidecar', 'error', 'stop_unconfirmed');
          reject(new Error('Sidecar did not exit after SIGKILL'));
        }, 1_500);
      }, timeoutMs);
    });
  }
}
