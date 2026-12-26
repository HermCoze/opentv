import { applyEdits, modify } from 'jsonc-parser';
import fs, { type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSafeRelativeAssetPath, localAssetLocation, isExternalAssetUrl } from '../../shared/asset-urls.ts';
import { timelineTemplateAsset } from '../../shared/media-refs.ts';
import type { AssetRef } from '../../shared/types.ts';
import { visitCanvasMedia } from '../../server/projects/canvas-assets.ts';
import { hasValidProjectMetadata } from '../../shared/project-list.ts';
import { parseProjectFile } from '../../server/projects/schema.ts';
import { sameProjectRoot } from '../../server/projects/location.ts';
import { stop, type Operation } from './migrationTypes.ts';

// Creation time distinguishes a reused inode. macOS moves it back when restoring an
// older mtime, and APFS does not reuse inodes, so it is left out there.
export function identity(s: BigIntStats) {
  return process.platform === 'darwin' ? [s.dev, s.ino].join(':') : [s.dev, s.ino, s.birthtimeNs].join(':');
}

export function version(s: BigIntStats) {
  return [identity(s), s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

export function regular(s: BigIntStats, volume: string) {
  if (!s.ino || String(s.dev) !== volume || s.isSymbolicLink() ||
      !(s.isDirectory() || (s.isFile() && s.nlink === 1n)) || (s.mode & 0o7000n)) stop('unsupported');
}

export function safeName(name: string, target: string) {
  if (name.includes('\uFFFD') || name.includes('\\') || (process.platform === 'win32' &&
      (target.length >= 260 || /[. ]$|[:*?"<>|]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)))) stop('unsupportedName');
}

export function syncDirectory(dir: string) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const buffer = Buffer.allocUnsafe(1024 * 1024);
export function stream(file: string, check: () => void, out?: number, progress?: (bytes: number) => void, limit = Infinity) {
  const fd = fs.openSync(file, 'r');
  const hash = createHash('sha256');
  try {
    while (limit > 0) {
      check();
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, limit), null);
      if (!n) break;
      limit -= n;
      hash.update(buffer.subarray(0, n));
      if (out !== undefined) {
        let offset = 0;
        while (offset < n) {
          const written = fs.writeSync(out, buffer, offset, n - offset);
          if (!written) stop('write');
          offset += written;
        }
      }
      progress?.(n);
    }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function json(file: string) {
  if (fs.statSync(file).size > 64 * 1024 * 1024) stop('metadataTooLarge');
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
}

export function rewrite(op: Operation, rel: string) {
  const project = /^([^.][^/]*)\/project\.json$/.exec(rel);
  if (!project && path.basename(rel) !== '.opentv.json') return;
  const raw = json(path.join(op.source.path, rel));
  const data = JSON.parse(raw);
  const id = project?.[1] ?? data?.projectId;
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) return;
  if (!project && (!sameProjectRoot(data.rootDir, path.join(op.source.path, id)) ||
      !fs.lstatSync(path.join(op.source.path, id), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(path.join(op.source.path, id, 'project.json'), { throwIfNoEntry: false })?.isFile())) return;
  const root = path.join(op.target.path, id);
  const changed = applyEdits(raw, modify(raw, ['rootDir'], root, {}));
  if (JSON.parse(changed).rootDir !== root) stop('binding');
  return Buffer.from(changed);
}

export function validateDocuments(db: DatabaseSync, op: Operation, inspect: (file: string, work: () => void) => void) {
  const external = db.prepare('SELECT 1 FROM links WHERE id=?');
  const exists = db.prepare('SELECT 1 FROM files WHERE rel=? AND dir=0');
  function asset(project: string, relative: string) {
    if (!isSafeRelativeAssetPath(relative) || !/^[\w-]+$/.test(project)) stop('asset');
    const missing = project + '/' + relative;
    if (!external.get(project) && (!exists.get(project + '/project.json') || !exists.get(missing))) {
      stop('asset', undefined, missing);
    }
  }
  db.exec('CREATE TEMP TABLE canvases(rel TEXT PRIMARY KEY, project TEXT, id TEXT)');
  const canvas = db.prepare('INSERT INTO canvases VALUES (?, ?, ?)');
  for (const row of db.prepare("SELECT rel FROM files WHERE rel GLOB '*/project.json'").iterate()) {
    const rel = String(row.rel);
    const [id] = rel.split('/');
    if (id.startsWith('.') || rel !== id + '/project.json') continue;
    inspect(rel, () => {
      const project = parseProjectFile('project', json(path.join(op.source.path, rel)));
      if (!hasValidProjectMetadata(project) || id !== project.id || !/^[\w-]+$/.test(id) ||
          !project.canvases?.length || (project.activeCanvasId && !project.canvases.some(c => c.id === project.activeCanvasId))) stop('project');
      // A deleted cover can leave a stale preview path. Required media is checked below.
      const ids = new Set<string>();
      for (const ref of project.canvases) {
        if (!isSafeRelativeAssetPath(ref.file) || ids.has(ref.id) || !exists.get(id + '/' + ref.file)) stop('canvas');
        ids.add(ref.id);
        canvas.run(id + '/' + ref.file, id, ref.id);
      }
    });
  }
  for (const row of db.prepare(`SELECT rel, project, id FROM files LEFT JOIN canvases USING(rel)
    WHERE id IS NOT NULL OR rel GLOB '*/canvases/*.canvas.json' OR rel GLOB '*/assets-index.json'`).iterate()) {
    const rel = String(row.rel);
    const [project] = rel.split('/');
    if (!exists.get(project + '/project.json')) continue;
    inspect(rel, () => {
      const raw = json(path.join(op.source.path, rel));
      if (rel === project + '/assets-index.json') {
        const assets = parseProjectFile('assets', raw);
        for (const [key, item] of Object.entries(assets)) {
          if (!isSafeRelativeAssetPath(key) || !item || typeof item !== 'object') stop('asset');
          asset(project, item.relativePath ?? key);
        }
      } else if (row.id || rel.startsWith(project + '/canvases/')) {
        const doc = parseProjectFile('canvas', raw);
        if ((row.id && doc.id !== row.id) || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) stop('canvas');
        for (const { data } of doc.nodes) {
          const checkPath = (rel?: string) => { if (rel) asset(project, rel); };
          const checkRef = (ref: AssetRef) => {
            if (isExternalAssetUrl(ref.url)) return;
            const { relativePath, sourceProjectId = project } = localAssetLocation(ref);
            asset(sourceProjectId, relativePath);
          };
          visitCanvasMedia(data, {
            path: checkPath, ref: checkRef,
            // The editor only uses the last render as a fallback for an absent output.
            render(rel) { if (!data.outputAssets?.[0]) checkPath(rel); },
            clip(clip) {
              if (!timelineTemplateAsset(doc, clip)) asset(clip.sourceProjectId ?? project, clip.assetPath);
            },
          });
          data.takeHistory?.forEach(take => take.outputAssets?.forEach(checkRef));
        }
      }
    });
  }
}
