import { lstatSync } from 'node:fs';
import path from 'node:path';

export type Activation = { route: string } | { file: string };

// Match the entire wire format before any URL normalization or decoding. Links
// can preview a template or navigate to a project, never import a path or clone.
export function parseLink(raw: string, candidate: boolean): Activation | undefined {
  if (raw.length > 256 || /[\x00-\x20\x7f]/.test(raw)) return;
  const match = /^(opendesign-tv(?:-candidate)?):\/\/(open\/?\?project|template\/?\?id)=([a-zA-Z0-9_-]{1,128})$/.exec(raw);
  if (!match || match[1] !== (candidate ? 'opendesign-tv-candidate' : 'opendesign-tv')) return;
  return { route: match[2].startsWith('open') ? `/projects/${match[3]}/canvas` : `/?template=${match[3]}` };
}

export function findActivation(args: string[], candidate: boolean, cwd = process.cwd()): Activation | undefined {
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    if (!path.isAbsolute(arg) && /^[a-z][a-z0-9+.-]+:/i.test(arg)) return parseLink(arg, candidate);
    if (!/\.(?:odtv|opendesign-tv\.zip|opentv\.zip)$/i.test(arg)) continue;
    const file = path.resolve(cwd, arg);
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return { file };
    } catch {
      // A removable volume or another user's file can be inaccessible.
    }
  }
}

export interface DesktopOpenTarget {
  projectId?: string;
  canvasId?: string;
  view?: string;
}

export function parseOpenTargetArgs(argv: readonly string[]): DesktopOpenTarget | null {
  let projectId: string | undefined;
  let canvasId: string | undefined;
  let view: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--open-project' && argv[i + 1]) {
      projectId = argv[++i];
    } else if (token?.startsWith('--open-project=')) {
      projectId = token.slice('--open-project='.length);
    } else if (token === '--open-canvas' && argv[i + 1]) {
      canvasId = argv[++i];
    } else if (token?.startsWith('--open-canvas=')) {
      canvasId = token.slice('--open-canvas='.length);
    } else if (token === '--open-view' && argv[i + 1]) {
      view = argv[++i];
    } else if (token?.startsWith('--open-view=')) {
      view = token.slice('--open-view='.length);
    }
  }
  if (!projectId && !view) return null;
  return {
    ...(projectId ? { projectId } : {}),
    ...(canvasId ? { canvasId } : {}),
    ...(view ? { view } : {}),
  };
}

export const viewPaths: Record<string, string> = {
  home: '/',
  projects: '/projects',
  assets: '/assets',
  plugins: '/plugins',
  featured: '/featured',
  settings: '/settings/providers',
  canvas: '/',
};

export function desktopTargetRoute(target: DesktopOpenTarget): string {
  if (target.projectId) {
    const base = `/projects/${encodeURIComponent(target.projectId)}/canvas`;
    return target.canvasId ? `${base}/${encodeURIComponent(target.canvasId)}` : base;
  }
  return target.view && Object.hasOwn(viewPaths, target.view) ? viewPaths[target.view] : '/';
}

// Electron inherits argv by default. Keep the development entry and unrelated
// switches, even if the originally opened archive has since been moved.
export function relaunchArgs(args: readonly string[]) {
  const keep: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^--open-(project|canvas|view)(=|$)/.test(arg)) {
      if (!arg.includes('=')) i++;
    } else if (!/^opendesign-tv(-candidate)?:/i.test(arg) && !/\.(odtv|opendesign-tv\.zip|opentv\.zip)$/i.test(arg)) {
      keep.push(arg);
    }
  }
  return keep;
}
