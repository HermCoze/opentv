import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { issue, type Progress } from '../../desktop/src/migrationTypes.ts';
import { createMaintenance } from '../../desktop/src/maintenance.ts';
import { desktopDrafts } from '../../desktop/src/canvasDrafts.ts';
import { loadMigration, prepareLibrary, confirmLibrary, manageLibrary, type Options } from '../../desktop/src/libraryService.ts';
import { quiesce, stopPaused } from '../../desktop/src/sidecarQuiesce.ts';
import { waitForSidecar } from '../../desktop/src/sidecar-ipc.ts';
import { LibraryWriter } from '../../server/projects/library-lock.ts';
import { readPreference, requireProjectsLocation } from '../../server/projects/location.ts';
import { rawProcessEnv } from '../../server/providers/store.ts';

const [action, fault, target] = process.argv.slice(2);
const home = os.homedir();
const env = rawProcessEnv();
const file = path.join(home, '.opentv', 'projects-location.json');
const source = path.join(home, 'OpenTVProjects');
const { migration, pendingCopies, copyResult } = await loadMigration();

function kill(phase: string) {
  if (fault !== phase) return;
  fs.writeSync(1, phase);
  process.kill(process.pid, 'SIGKILL');
}

async function restart() {
  const pending = readPreference(file, true);
  assert.ok(pending?.ok && pending.pendingList);
  for (const dir of [source, target]) {
    assert.throws(() => new LibraryWriter(requireProjectsLocation(env, { projectsRoot: dir })).enter(), { code: 'library_busy' });
  }
  const location = await prepareLibrary(file, env);
  kill('prepared');
  const child = fork(new URL('../../server/index.ts', import.meta.url), [], {
    cwd: home, silent: true, execArgv: ['--experimental-strip-types'], timeout: 30000,
    env: { ...env, OPENTV_DESKTOP_APP: '1', OPENTV_PROJECTS_DIR: location.dir, OPENTV_PROJECTS_DIR_SOURCE: location.source,
      OPENTV_PROJECTS_REVISION: String(location.revision), PORT: '0' },
  });
  const closed = once(child, 'close');
  try {
    const { url } = await waitForSidecar(child, '', 20000, undefined, 'opentv:library-ready');
    await confirmLibrary(location, env);
    child.send('opentv:library-confirmed');
    const ready = await waitForSidecar(child, url, 20000);
    const headers: Record<string, string> = ready.apiToken ? { 'X-OpenTV-Token': ready.apiToken } : {};
    const health = await fetch(url + '/api/health?media=0', { headers });
    assert.equal((await health.json()).projectsDir, target);
    const list = await fetch(url + '/api/projects', { headers });
    const body = await list.json();
    assert.equal(list.status, 200);
    assert.deepEqual((body.projects ?? body).map((p: { id: string }) => p.id).sort(), ['a', 'b', 'linked']);
    for (const id of ['a', 'b']) {
      for (const page of ['one', 'two']) {
        const response = await fetch(url + '/api/projects/' + id + '/canvases/' + page, { headers });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).canvas.id, page);
      }
      const media = await fetch(url + '/api/projects/' + id + '/assets/file?path=assets/x', { headers });
      assert.equal(media.status, 200);
      assert.equal(await media.text(), JSON.stringify('content'));
    }
    const current = requireProjectsLocation(env);
    assert.equal((await copyResult(current))?.result, 'completed');
    assert.deepEqual(await pendingCopies(current), []);
    return current;
  } finally {
    if (child.connected) child.send('opentv:shutdown');
    await closed;
  }
}

async function run() {
  if (action === 'restart') return restart();
  if (action === 'link') {
    const { ProjectStore } = await import('../../server/projects/store.ts');
    const store = new ProjectStore();
    await store.linkFolder(path.join(target, 'a'));
    return { root: (await store.getProject('a')).rootDir };
  }
  if (action === 'prepare') {
    const ready = await prepareLibrary(file, env);
    return { dir: ready.dir, status: await copyResult(ready) };
  }
  if (action === 'confirm') {
    const pending = readPreference(file, true);
    assert.ok(pending?.ok && pending.pendingList);
    const failure = await confirmLibrary(pending, env).then(() => undefined, error => issue(error));
    return { failure, dir: requireProjectsLocation(env).dir };
  }
  const location = requireProjectsLocation(env);
  const controller = new AbortController();
  const db = desktopDrafts(path.dirname(file), 'test', location);
  const phases: string[] = [];
  let restored = false;
  let stopped = false;
  if (fault === 'drafts') db.run({ action: 'put', key: ['other', path.join(source, 'a'), 'a', 'page', 'writer'],
    payload: '{}', writeId: 'draft' });
  const old = fault === 'live' ? fork(new URL('../../server/index.ts', import.meta.url), [], {
    cwd: home, silent: true, execArgv: ['--experimental-strip-types'], timeout: 30000,
    env: { ...env, OPENTV_DESKTOP_APP: '1', PORT: '0' },
  }) : undefined;
  const closed = old && once(old, 'close');
  if (old) await waitForSidecar(old, '', 20000);
  const options: Options & { progress(value: Progress): void } = {
    pick: async () => path.join(home, 'other'),
    env, signal: controller.signal, protectedDirs: [path.dirname(file)], maintenance: createMaintenance(),
    trusted: () => true, detect: async () => 'fixed', save: callback => callback(),
    checkDrafts() { if (db.hasDrafts()) throw Object.assign(new Error('Drafts'), { problem: 'drafts' }); },
    sidecar: {
      async quiesce() {
        if (old) return { ...await quiesce(old, false), stopForSwitch: () => stopPaused(old) };
        return { state: 'idle', async resume() {}, async stopForSwitch() { stopped = true; return true; } };
      },
    },
    async restore() { restored = true; }, relaunch() {},
    progress({ phase }) {
      if (phases.at(-1) === phase) return;
      phases.push(phase);
      kill(phase);
      if (phase === 'abandoning') {
        for (const dir of [location.dir, ...location.knownRoots.map(root => root.path), target]) {
          const writer = new LibraryWriter(requireProjectsLocation(env, { projectsRoot: dir }));
          assert.throws(() => writer.enter(), { code: 'library_busy' });
        }
      }
      if (phase === 'copying') {
        assert.throws(() => new LibraryWriter(location).enter(), { code: 'library_busy' });
        if (fault === 'cancel') controller.abort();
      }
      if (phase === 'stopping' && fault === 'gone') fs.renameSync(target, target + '-gone');
      if (phase === 'stopping' && fault === 'intruder') fs.writeFileSync(path.join(target, 'other'), 'keep');
      if (phase === 'switching' && fault === 'lateDraft') db.run({
        action: 'put', key: ['other', path.join(source, 'a'), 'a', 'page', 'writer'], payload: '{}', writeId: 'draft',
      });
    },
  };
  const engine = migration(location, options);
  if (fault === 'abortBeforeSave') controller.abort();
  try {
    if (action === 'status') return await engine.status();
    if (action === 'choose' || action === 'back') {
      if (action === 'choose') fs.mkdirSync(path.join(home, 'other'));
      const owner = {};
      const { plan } = await manageLibrary(location, owner, { action }, options);
      assert.ok(plan);
      assert.deepEqual(await manageLibrary(location, owner, { action: 'commit', id: plan.id }, options), {});
      await confirmLibrary(await prepareLibrary(file, env), env);
      return requireProjectsLocation(env);
    }
    const plan = action === 'start' || action === 'plan' ? await engine.plan(target) : undefined;
    if (action === 'plan' || plan?.problems.length) return { plan };
    const id = plan?.id ?? (await pendingCopies(location))[0];
    if (action !== 'start' && action !== 'resume' && action !== 'abandon' && action !== 'forget') throw new Error('Unexpected command');
    const result = await engine.execute(action, id);
    if (stopped && result.status !== 'pendingRestart') assert.ok(restored);
    if (result.status !== 'pendingRestart') assert.equal(requireProjectsLocation(env).dir, location.dir);
    return { plan, result, phases, rssKiB: process.resourceUsage().maxRSS };
  } finally {
    db.close();
    if (old?.connected) old.send('opentv:shutdown');
    await closed;
  }
}

console.log(JSON.stringify(await run()));
