import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopEnvironment } from '../../shared/api-environment.ts';
import { resolveIsolatedDesktopHome } from '../config-path.ts';
import { resolveOpenTvHome } from '../mcp/runtime-path.ts';

interface ProjectRoot {
  path: string;
  id?: string;
  volumeId?: string;
}

export interface KnownProjectRoot extends ProjectRoot {
  lastUsedAt?: string;
  label?: string;
}

export interface ProjectsLocationConfig {
  schemaVersion: 1;
  revision: number;
  active: ProjectRoot & { updatedAt?: string };
  knownRoots: KnownProjectRoot[];
  lastStatus?: unknown;
}

export interface ProjectsLocation {
  ok: true;
  dir: string;
  source: 'explicit' | 'env' | 'config' | 'default';
  configPath: string;
  revision: number;
  activeId?: string;
  volumeId?: string;
  knownRoots: KnownProjectRoot[];
  overriddenByEnv: boolean;
  pendingList?: string;
  manualRecovery?: boolean;
}

interface LocationError {
  ok: false;
  errorCode: 'invalid_env' | 'corrupt_config' | 'unsupported_version' | 'invalid_config' | 'read_error' | 'recovery_required';
  message: string;
  configPath: string;
  source: 'env' | 'config';
}

interface LocationOptions {
  projectsRoot?: string;
  configHome?: string;
  homeDir?: string;
  // Desktop resolves relative overrides from the app root. Node tools use their working directory.
  baseDir?: string;
}

function validRoot(root: unknown, fields: string[]): root is ProjectRoot {
  if (!root || typeof root !== 'object' || !('path' in root)) return false;
  const dir = root.path;
  if (typeof dir !== 'string' || dir.trim() !== dir || !path.isAbsolute(dir) || /[\0\r\n]/.test(dir)) return false;
  // A drive-relative Windows root such as \projects changes meaning across processes.
  if (path.sep === '\\' && path.parse(dir).root.length === 1) return false;
  return ['id', 'volumeId', ...fields].every(key => !(key in root) || typeof Reflect.get(root, key) === 'string');
}

export function readPreference(configPath: string, inspectPending = false): ProjectsLocation | LocationError | undefined {
  const invalid = (errorCode: LocationError['errorCode']): LocationError => ({
    ok: false, errorCode, configPath, source: 'config', message: `Cannot load projects-location.json (${errorCode}).`,
  });
  let text: string;
  try {
    const info = lstatSync(configPath, { throwIfNoEntry: false });
    if (!info) {
      if (lstatSync(configPath + '.previous', { throwIfNoEntry: false })) return invalid('recovery_required');
      return;
    }
    if (!info.isFile()) return invalid('read_error');
    text = readFileSync(configPath, 'utf8');
  } catch {
    return invalid('read_error');
  }
  let config: ProjectsLocationConfig;
  try {
    config = JSON.parse(text);
  } catch {
    return invalid('corrupt_config');
  }
  if (!Number.isSafeInteger(config?.schemaVersion)) return invalid('invalid_config');
  if (config.schemaVersion !== 1) return invalid('unsupported_version');
  if (!Number.isSafeInteger(config.revision) || config.revision < 0 ||
      !validRoot(config.active, ['updatedAt']) || !Array.isArray(config.knownRoots) ||
      !config.knownRoots.every(root => validRoot(root, ['label', 'lastUsedAt']))) return invalid('invalid_config');
  // Only desktop recovery may inspect an unverified restart. Other writers
  // must stay out until the main process verifies the target and tools.
  const status = config.lastStatus as { pendingList?: unknown; manualRecovery?: boolean } | undefined;
  if (status?.pendingList !== undefined && (!inspectPending || typeof status.pendingList !== 'string')) {
    return invalid('recovery_required');
  }
  return {
    ...(status?.manualRecovery && { manualRecovery: true }),
    ...(typeof status?.pendingList === 'string' && { pendingList: status.pendingList }),
    ok: true, source: 'config', configPath, dir: path.resolve(config.active.path), revision: config.revision,
    ...(config.active.id !== undefined && { activeId: config.active.id }), overriddenByEnv: false,
    ...(config.active.volumeId !== undefined && { volumeId: config.active.volumeId }),
    knownRoots: config.knownRoots.map(root => ({ ...root, path: path.resolve(root.path) })),
  };
}

export function sameProjectRoot(a: string | undefined, b: string, paths = path): boolean {
  return typeof a === 'string' && paths.isAbsolute(a) && paths.isAbsolute(b) && paths.relative(a, b) === '';
}

export function resolveProjectsLocation(env: NodeJS.ProcessEnv, options: LocationOptions = {}): ProjectsLocation | LocationError {
  const home = options.configHome ?? resolveIsolatedDesktopHome(desktopEnvironment, options.homeDir, env)
    ?? resolveOpenTvHome(env, options.homeDir);
  const configPath = path.resolve(home, 'projects-location.json');
  const base = options.baseDir ?? process.cwd();
  const defaults = { ok: true as const, configPath, revision: 0, knownRoots: [], overriddenByEnv: false };
  if (options.projectsRoot !== undefined) {
    return { ...defaults, source: 'explicit', dir: path.resolve(base, options.projectsRoot) };
  }
  const override = env.OPENTV_PROJECTS_DIR?.trim();
  if (override) {
    if (/[\0\r\n]/.test(override)) {
      return { ok: false, source: 'env', errorCode: 'invalid_env', configPath, message: 'Invalid OPENTV_PROJECTS_DIR.' };
    }
    const marker = env.OPENTV_PROJECTS_DIR_SOURCE;
    const source = marker === 'config' || marker === 'default' || marker === 'explicit' ? marker : 'env';
    // Preserve fully qualified Windows paths when forwarding overrides from a POSIX host.
    const dir = !path.isAbsolute(override) && path.win32.isAbsolute(override) && path.win32.parse(override).root.length > 1
      ? path.win32.resolve(override) : path.resolve(base, override);
    if (source === 'config') {
      // A forwarded sidecar may bind its listener while admission stays closed.
      // LibraryWriter still verifies the ordinary preference on every entry.
      const saved = readPreference(configPath, env.OPENTV_DESKTOP_APP === '1' && !!env.OPENTV_PROJECTS_REVISION);
      if (saved?.ok && sameProjectRoot(saved.dir, dir)) return saved;
    }
    return { ...defaults, source, dir, overriddenByEnv: source === 'env' };
  }
  return readPreference(configPath) ?? {
    ...defaults, source: 'default', dir: path.resolve(options.homeDir ?? os.homedir(), 'OpenTVProjects'),
  };
}

export class ProjectsLocationError extends Error {
  readonly code: LocationError['errorCode'];
  constructor(result: LocationError) {
    super(result.message);
    this.code = result.errorCode;
  }
}

export function requireProjectsLocation(env: NodeJS.ProcessEnv, options?: LocationOptions): ProjectsLocation {
  const result = resolveProjectsLocation(env, options);
  if (!result.ok) throw new ProjectsLocationError(result);
  return result;
}

// Recheck at cleanup time. Even an overriding environment must protect the saved library.
export function protectedProjectRoots(dir: string, configPath?: string): string[] | null {
  const saved = configPath && readPreference(configPath);
  if (!saved) return [dir];
  if (!saved.ok) return null;
  return [...new Set([dir, saved.dir, ...saved.knownRoots.map(root => root.path)])];
}
