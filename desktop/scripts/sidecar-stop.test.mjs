import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { DesktopSidecarManager } from '../src/sidecar.ts';
import { createShutdown } from '../src/updates.ts';

for (const mode of ['quit', 'restart']) {
  for (const outcome of ['clean', 'forced', 'stuck', 'nonzero']) {
    test(`sidecar drain on ${mode} with ${outcome} exit`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const calls = [];
      const logs = [];
      const child = Object.assign(new EventEmitter(), {
        connected: true, exitCode: null, signalCode: null,
        send(message) { calls.push(message); },
        kill(signal) { calls.push(signal); return true; },
      });
      const manager = new DesktopSidecarManager({
        appRoot: '/', projectsDir: '/', diagnostics: { logger: { log: (...args) => logs.push(args) } },
      });
      manager.child = child;
      const updater = Object.assign(new EventEmitter(), {
        autoInstallOnAppQuit: true, quitAndInstall() { calls.push('install'); },
      });
      let result;
      const shutdown = createShutdown(async () => {
        result = await manager.stop();
        calls.push('stopped');
      }, () => calls.push('quit'), () => calls.push('error'));
      const done = mode === 'quit' ? shutdown.quit() : shutdown.restartAndInstall(updater);
      assert.deepEqual(calls, ['opentv:shutdown']);
      const killed = outcome === 'forced' || outcome === 'stuck';
      if (killed) {
        t.mock.timers.tick(3500);
        assert.deepEqual(calls, ['opentv:shutdown', 'SIGKILL']);
      }
      if (outcome === 'stuck') t.mock.timers.tick(1500);
      else child.emit('exit', killed ? null : outcome === 'clean' ? 0 : 1, killed ? 'SIGKILL' : null);
      await done;
      const restart = mode === 'restart';
      assert.deepEqual(calls, ['opentv:shutdown', ...killed ? ['SIGKILL'] : [],
        ...outcome === 'stuck' ? (restart ? ['error', 'quit'] : ['quit']) : ['stopped', restart ? 'install' : 'quit']]);
      assert.equal(updater.autoInstallOnAppQuit, !restart || outcome !== 'stuck');
      if (outcome !== 'stuck') assert.deepEqual(result, {
        code: killed ? null : outcome === 'clean' ? 0 : 1, signal: killed ? 'SIGKILL' : null, forced: killed,
      });
      if (killed) assert.ok(logs.some(([, level, , fields]) => level === 'warn' && fields.reason === 'shutdown_deadline'));
    });
  }
}

for (const mode of ['already exited', 'external', 'refused', 'sent']) {
  test(`forced stop requires successful submission: ${mode}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const logs = [];
    const child = Object.assign(new EventEmitter(), {
      connected: true, exitCode: null, signalCode: mode === 'already exited' ? 'SIGKILL' : null,
      send() {}, kill(signal) { assert.equal(signal, 'SIGKILL'); return mode === 'sent'; },
    });
    const manager = new DesktopSidecarManager({
      appRoot: '/', projectsDir: '/', diagnostics: { logger: { log: (...args) => logs.push(args) } },
    });
    manager.child = child;
    if (mode === 'refused' && process.platform !== 'win32') {
      child.pid = 777777;
      t.mock.method(process, 'kill', (group, signal) => {
        assert.equal(group, -child.pid);
        assert.equal(signal, 'SIGKILL');
        throw new Error('group already gone');
      });
    }
    const stopping = manager.stop();
    if (mode === 'sent' || mode === 'refused') t.mock.timers.tick(3500);
    if (mode !== 'already exited') child.emit('exit', null, 'SIGKILL');
    const result = await stopping;
    assert.deepEqual(result, { code: null, signal: 'SIGKILL', forced: mode === 'sent' });
    if (mode !== 'already exited') assert.deepEqual(logs.find(row => row[2] === 'abnormal_stop')[3], result);
    assert.equal(logs.some(row => row[2] === 'forced_stop'), mode === 'sent');
  });
}

test('library shutdown refuses a lost acknowledgement without escalating to a kill', async t => {
  const { stopPaused } = await import('../src/sidecarQuiesce.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    send(message) { assert.equal(message, 'opentv:shutdown'); },
    kill() { assert.fail('unexpected signal'); },
  });
  const stopping = stopPaused(child);
  t.mock.timers.tick(6500);
  await assert.rejects(stopping, /unconfirmed/);
  assert.equal(child.listenerCount('exit'), 0);
});

test('cleanup, update handoff and switching share the same reservation through async prompts', async t => {
  const { updateTempDir } = await import('./update-fixtures.mjs');
  const { commitProjectsLocation } = await import('../src/projectsLocation.ts');
  const { identifyLibrary } = await import('../../server/projects/library-lock.ts');
  const { requireProjectsLocation } = await import('../../server/projects/location.ts');
  const { mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const home = await updateTempDir(t, 'maintenance-');
  t.mock.method((await import('node:os')).default, 'homedir', () => home);
  const env = { HOME: home, USERPROFILE: home };
  const current = requireProjectsLocation(env, { homeDir: home });
  await mkdir(current.dir);
  await mkdir(join(home, 'target'));
  const target = identifyLibrary(join(home, 'target'));
  const options = {
    env, async restore() {},
    sidecar: { async quiesce() { return { state: 'idle', async stopForSwitch() { return true; }, async resume() {} }; } },
  };
  const { initializeStorage } = await import('../src/storageLayout.ts');
  const { createInventory } = await import('../src/storage.ts');
  const storage = initializeStorage({ home, profile: home, projects: current.dir, logs: home, cache: home, temp: home, runtime: home });
  const inventory = createInventory(storage);
  const prepare = t.mock.fn(async () => ({ status: 'withdrawn' }));
  const shutdown = createShutdown(async () => {}, assert.fail, assert.fail, undefined, prepare, undefined, storage.maintenance);
  const guard = Promise.withResolvers();
  const pending = commitProjectsLocation(current, target, {
    ...options, maintenance: storage.maintenance,
    sidecar: { async quiesce() {
      return { state: 'idle', stopForSwitch: () => guard.promise, async resume() {} };
    } },
  });
  await shutdown.quit();
  assert.equal(prepare.mock.callCount(), 0);
  await assert.rejects(inventory.clean('logs', async () => true), /maintenance/);
  guard.resolve(false);
  await assert.rejects(pending, { code: 'library_unavailable' });
  const cleanup = inventory.clean('logs', async () => false);
  await assert.rejects(commitProjectsLocation(current, target, { ...options, maintenance: storage.maintenance }), /maintenance/);
  await cleanup;
  const checking = shutdown.quit(async () => false);
  await assert.rejects(inventory.clean('logs', async () => true), /maintenance/);
  await checking;
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal((await commitProjectsLocation(current, target, { ...options, maintenance: storage.maintenance })).revision, 1);
});
