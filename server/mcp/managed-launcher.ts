import path from 'node:path';
import { hash } from '../agent-models/engine/io.ts';
import { mcpArgs } from '../paths.ts';
import { launcherProjectsDir, type ManagedProjects } from './managed-projects.ts';
import type { OpenTvInstallState } from './hosts.ts';

export function buildManagedLauncherSource(options: Partial<ManagedProjects> & {
  repoRoot: string;
  desktopAppVersion?: string;
}): string {
  const repoRoot = path.resolve(options.repoRoot);
  const projectsDir = launcherProjectsDir(options);
  return [
    '#!/usr/bin/env node',
    '// Managed by @opentv/installer — fixed local MCP launcher.',
    '// Keeps host MCP configuration stable across OpenTV desktop/server restarts.',
    "import { spawn } from 'node:child_process';",
    '',
    `const REPO_ROOT = ${JSON.stringify(repoRoot)};`,
    `const MCP_ARGS = ${JSON.stringify(mcpArgs(repoRoot))};`,
    ...(projectsDir ? [`const DEFAULT_PROJECTS_DIR = ${JSON.stringify(path.resolve(projectsDir))};`] : []),
    '',
    'const env = {',
    '  ...process.env,',
    // External hosts don't inherit the running Electron sidecar's environment.
    ...(options.desktopAppVersion ? [
      "  OPENTV_DESKTOP_APP: '1',",
      `  OPENTV_APP_VERSION: ${JSON.stringify(options.desktopAppVersion)},`,
    ] : []),
    ...(projectsDir ? ['  OPENTV_PROJECTS_DIR: process.env.OPENTV_PROJECTS_DIR || DEFAULT_PROJECTS_DIR,'] : []),
    '};',
    '',
    "const child = spawn(process.execPath, MCP_ARGS, {",
    '  cwd: REPO_ROOT,',
    "  stdio: 'inherit',",
    '  env,',
    '  windowsHide: true,',
    '});',
    '',
    "for (const sig of ['SIGINT', 'SIGTERM']) {",
    '  process.on(sig, () => {',
    '    if (child.exitCode === null) {',
    '      try { child.kill(sig); } catch {}',
    '    }',
    '  });',
    '}',
    '',
    "child.on('error', (error) => {",
    '  process.stderr.write(`[opentv-launcher] ${error.message}\\n`);',
    '  process.exit(1);',
    '});',
    '',
    "child.on('exit', (code, signal) => {",
    '  if (signal) {',
    '    process.kill(process.pid, signal);',
    '    return;',
    '  }',
    '  process.exit(code ?? 0);',
    '});',
    '',
  ].join('\n');
}

// Source and packaged installations use different mcpArgs. Compare the
// recorded content hash, falling back to exact generation for legacy states.
export function matchesLauncher(state: OpenTvInstallState, text: string) {
  if (state.launcherHash) return hash(text) === state.launcherHash;
  return [undefined, state.appVersion].some(desktopAppVersion =>
    text === buildManagedLauncherSource({ ...state, desktopAppVersion }));
}

export function managedLauncherForRuntime(
  repoRoot: string, projects: ManagedProjects, env: NodeJS.ProcessEnv, appVersion: string,
): string {
  return buildManagedLauncherSource({
    repoRoot, ...projects, desktopAppVersion: env.OPENTV_DESKTOP_APP === '1' ? appVersion : undefined,
  });
}
