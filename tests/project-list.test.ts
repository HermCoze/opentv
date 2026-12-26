import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import files, { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { identifyLibrary, withLibraryMaintenance } from '../server/projects/library-lock.ts';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { normalizeProjectList } from '../shared/project-list.ts';
import { createServer } from './fixtures/server.ts';

async function fixture(t: TestContext, canAccessProject?: (request: Request, id: string) => boolean) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-list-'));
  const projectsDir = path.join(root, 'projects');
  const handle = await createServer({
    projectsDir, configPath: path.join(root, 'config.json'), enableWatcher: false, writeRuntimeState: false,
    canAccessProject,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const list = () => handle.app.request('/api/projects');
  const metadata = async (id: string, content: string) => {
    await mkdir(path.join(projectsDir, id), { recursive: true });
    await writeFile(path.join(projectsDir, id, 'project.json'), content);
  };
  return { app: handle.app, root, projectsDir, store: handle.store, list, metadata, registry: path.join(projectsDir, '.linked-projects.json') };
}

test('unreadable project root fails the request without exposing its path', async t => {
  const { list, projectsDir } = await fixture(t);
  // Keep the root identity intact: replacing it with a file is a distinct library error.
  const read = files.readdir;
  const mock = t.mock.method(files, 'readdir', async (...args: Parameters<typeof read>) => {
    if (args[0] === projectsDir) throw Object.assign(new Error(projectsDir), { code: 'EACCES' });
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const response = await list();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Could not load projects' });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await list()).status, 200);
});

test('library failures take precedence over per-entry diagnostics and allow retry after recovery', async t => {
  const { list, projectsDir, metadata } = await fixture(t);
  await metadata('broken', '{');
  const checkIssue = async () => {
    const response = await list();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).issues, [{ entry: 'broken', code: 'corrupt_metadata' }]);
  };
  const checkFailure = async (code: string) => {
    const response = await list();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '1');
    const body = await response.json();
    assert.equal(body.code, code);
    assert.ok(!('projects' in body || 'issues' in body || JSON.stringify(body).includes('opentv-list-')));
  };
  await checkIssue();
  await withLibraryMaintenance([identifyLibrary(projectsDir)], {}, () => checkFailure('library_busy'));
  const original = projectsDir + '.original';
  await rename(projectsDir, original);
  await checkFailure('library_missing');
  await assert.rejects(stat(projectsDir), { code: 'ENOENT' });
  await writeFile(projectsDir, 'not a directory');
  await checkFailure('library_replaced');
  await rm(projectsDir);
  await mkdir(projectsDir);
  await checkFailure('library_replaced');
  assert.deepEqual(await readdir(projectsDir), []);
  await rm(projectsDir, { recursive: true });
  await rename(original, projectsDir);
  await checkIssue();
});

test('a scoped listing cannot turn a disconnected library into a generic read error', async t => {
  const { list, projectsDir, metadata } = await fixture(t, () => true);
  await metadata('hidden', '{');
  await rename(projectsDir, projectsDir + '.original');
  const response = await list();
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'library_missing');
  assert.doesNotMatch(JSON.stringify(body), /hidden|opentv-list-/);
  await assert.rejects(stat(projectsDir), { code: 'ENOENT' });
});

test('managed projects report damaged metadata and schema warnings but ignore unrelated directories', async t => {
  const { list, projectsDir, store, metadata } = await fixture(t);
  await store.createProject({ id: 'ok', name: 'Healthy' });
  await mkdir(path.join(projectsDir, 'unrelated'));
  await metadata('truncated', '{"id":');
  await metadata('future', '{"schemaVersion":999}');
  await mkdir(path.join(projectsDir, 'unreadable', 'project.json'), { recursive: true });
  const { projects, issues, warnings } = await (await list()).json();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].id, 'ok');
  assert.deepEqual(new Set(issues), new Set([
    { entry: 'future', code: 'invalid_schema' },
    { entry: 'truncated', code: 'corrupt_metadata' },
    { entry: 'unreadable', code: 'read_error' },
  ]));
  assert.match(warnings.join(' '), /newer version/);
});

test('linked registry corruption, offline folders and invalid external metadata remain visible', async t => {
  const { list, root, store, registry } = await fixture(t);
  const { project } = await store.linkFolder(path.join(root, 'external'));
  const file = path.join(project.rootDir, 'project.json');
  for (const [raw, code] of [['{', 'corrupt_metadata'], ['{"schemaVersion":0}', 'invalid_schema']]) {
    await writeFile(file, raw);
    assert.deepEqual((await (await list()).json()).issues, [{ code, entry: project.id }]);
  }
  await rm(project.rootDir, { recursive: true });
  assert.deepEqual((await (await list()).json()).issues, [{ code: 'linked_missing', entry: project.id }]);
  for (const raw of ['{', '{}', '[null]']) {
    await writeFile(registry, raw);
    assert.deepEqual((await (await list()).json()).issues, [{ code: 'linked_registry_corrupt' }]);
  }
});

test('scoped listing excludes denied entries and exposes no paths or identifiers in diagnostics', async t => {
  const { list, root, metadata, registry } = await fixture(t, (_, id) => id === 'allowed');
  await metadata('private', '{"schemaVersion":999}');
  await metadata('allowed', '{');
  await writeFile(registry, JSON.stringify([{ id: 'secret', rootDir: path.join(root, 'hidden') }]));
  for (const raw of [undefined, '{']) {
    if (raw) await writeFile(registry, raw);
    const result = await (await list()).json();
    assert.deepEqual(result.projects, []);
    assert.deepEqual(result.issues, [{ code: 'corrupt_metadata' }]);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /Invalid JSON/);
    assert.doesNotMatch(JSON.stringify(result), /private|allowed|secret|hidden|opentv-list-/);
  }
});

test('permission errors are distinct from absent metadata', async t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('Requires POSIX file permissions');
  const { list, projectsDir, metadata } = await fixture(t);
  await metadata('denied', '{}');
  const file = path.join(projectsDir, 'denied', 'project.json');
  await chmod(file, 0);
  try {
    assert.deepEqual((await (await list()).json()).issues, [{ code: 'permission_denied', entry: 'denied' }]);
  } finally {
    await chmod(file, 0o600);
  }
});

test('legacy warnings prevent false empty states without double counting structured issues', () => {
  const data = { projects: [], warnings: ['Invalid JSON'] };
  assert.deepEqual(normalizeProjectList(data).issues, [{ code: 'read_error' }]);
  const issues = [{ code: 'corrupt_metadata' as const }];
  assert.deepEqual(normalizeProjectList({ ...data, issues }).issues, issues);
  assert.deepEqual(normalizeProjectList([]), { projects: [], issues: [] });
});

test('restricted health omits the host directory even when all projects are allowed', async t => {
  const { app, root } = await fixture(t, () => true);
  const response = await app.request('/api/health?media=0');
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal('projectsDir' in health, false);
  assert.ok(!JSON.stringify(health).includes(root));
});

test('invalid project card fields are isolated while finite and legacy costs remain readable', async t => {
  const { list, store, metadata } = await fixture(t);
  const { project } = await store.createProject({ id: 'ok', name: 'Healthy' });
  const legacy = { ...project, id: 'legacy', totalCostUsd: undefined };
  await metadata('legacy', JSON.stringify(legacy));
  await metadata('string-cost', JSON.stringify({ ...project, id: 'string-cost', totalCostUsd: '1.5' }));
  await metadata('overflow', JSON.stringify({ ...project, id: 'overflow', totalCostUsd: 1 }).replace('"totalCostUsd":1', '"totalCostUsd":1e999'));
  await metadata('date', JSON.stringify({ ...project, id: 'date', updatedAt: 1 }));
  await metadata('name', JSON.stringify({ ...project, id: 'name', name: {} }));
  await metadata('id', JSON.stringify({ ...project, id: 1 }));
  const { projects, issues } = await (await list()).json();
  assert.deepEqual(projects.map((p: { id: string }) => p.id).sort(), ['legacy', 'ok']);
  assert.deepEqual(new Set(issues), new Set(['string-cost', 'overflow', 'date', 'name', 'id']
    .map(entry => ({ entry, code: 'invalid_schema' }))));
});

test('optional card fields isolate malformed projects and allow sparse legacy metadata', async t => {
  const { list, metadata } = await fixture(t);
  const legacy = { id: 'legacy', name: 'Legacy', updatedAt: '2026-01-01' };
  await metadata('legacy', JSON.stringify(legacy));
  await metadata('minimal', JSON.stringify({ ...legacy, id: 'minimal', canvases: [{ id: 'one' }] }));
  const invalid = {
    ratio: { aspectRatio: { bad: true } }, description: { description: [] }, kind: { kind: null },
    active: { activeCanvasId: 1 }, created: { createdAt: false }, cover: { coverImage: {} },
    asset: { coverAssetPath: [] }, root: { rootDir: null }, template: { sourceTemplateId: 2 },
    tags: { tags: 'tag' }, tag: { tags: ['tag', null] }, canvases: { canvases: {} },
    canvas: { canvases: [null] }, missing: { canvases: [{}] }, numeric: { canvases: [{ id: 1 }] },
    title: { canvases: [{ id: 'one', name: {} }] }, adaptation: { adaptationMeta: { sourceTitle: {} } },
    orders: { videoOrders: {} }, order: { videoOrders: [null] },
  };
  for (const [id, fields] of Object.entries(invalid)) {
    await metadata(id, JSON.stringify({ ...legacy, id, ...fields }));
  }
  const { projects, issues } = await (await list()).json();
  assert.deepEqual(projects.map((p: { id: string }) => p.id).sort(), ['legacy', 'minimal']);
  assert.deepEqual(new Set(issues), new Set(Object.keys(invalid).map(entry => ({ entry, code: 'invalid_schema' }))));
});

test('legacy list responses cannot pass malformed cards to the renderer', () => {
  const healthy = { id: 'ok', name: 'Healthy', updatedAt: '2026-01-01' };
  const data = JSON.parse(JSON.stringify([healthy, { ...healthy, aspectRatio: { bad: true } }]));
  assert.deepEqual(normalizeProjectList(data), { projects: [healthy], issues: [{ code: 'invalid_schema' }] });
});

test('listing rechecks the root after reporting an unreadable entry', async t => {
  const { projectsDir, store, metadata } = await fixture(t);
  await metadata('broken', '{');
  await assert.rejects(store.listProjects(undefined, issue => {
    assert.equal(issue.code, 'corrupt_metadata');
    renameSync(projectsDir, projectsDir + '.offline');
  }), { code: 'library_missing' });
  await assert.rejects(stat(projectsDir), { code: 'ENOENT' });
});
