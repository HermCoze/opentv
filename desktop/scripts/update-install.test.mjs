import { BRAND } from '../../shared/brand.ts';
import os from 'node:os';
import { createUpdateTracking } from '../src/updateTracking.ts';
import { OpenTvTracker } from '../../server/tracking.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { createDesktopUpdates, createShutdown } from '../src/updates.ts';

test('shutdown drains once before stop and replays the original IDs across the bundle rename', async t => {
  for (const mode of ['quit', 'restart']) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-replay-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const profile = path.join(root, BRAND.internal.profileName);
    await mkdir(profile);
    const marker = path.join(profile, 'pending-update.json');
    const receipts = path.join(profile, 'pending-update-results.json');
    const events = [], actions = [];
    const tracker = new OpenTvTracker({ spmA: null });
    tracker.isActive = () => true;
    tracker.capture = (event, props, ctx) => events.push({ event, ...props, id: ctx.eventUuid });
    const drained = Promise.withResolvers();
    const totals = { accepted: 0, rejected: 0, duplicate: 0, dropped: 0, status: 'confirmed', pending: 0 };
    tracker.flush = async () => {
      actions.push('flush');
      await drained.promise;
      return totals;
    };
    const target = '0.1.4';
    const oldBundle = path.join(root, 'OpenDesign TV.app');
    const newBundle = path.join(root, 'OpenTV.app');
    await mkdir(oldBundle);
    const tracking = createUpdateTracking(oldBundle, profile, '0.1.3', tracker);
    tracking.report({ type: 'check_started', trigger: 'scheduled', metadata_only: false });
    tracking.report({ type: 'check_finished', trigger: 'scheduled', metadata_only: false, outcome: 'available', target });
    tracking.report({ type: 'download_finished', outcome: 'success', target, duration_ms: 20, differential: false });
    const updater = { on() {}, once() {}, quitAndInstall() { actions.push('restart'); } };
    const shutdown = createShutdown(async () => { actions.push('stop'); }, () => actions.push('quit'), assert.fail,
      { ...tracking, staged: () => ({ updater, target }) });
    const done = mode === 'quit' ? shutdown.quit() : shutdown.restartAndInstall(updater, target);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(actions, ['flush']);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    drained.resolve();
    await done;
    assert.deepEqual(actions, ['flush', 'stop', mode]);
    const pending = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(pending.retryStart, true);
    assert.notEqual(pending.startId, pending.finishId);
    assert.equal(events.length, 3);
    await rm(oldBundle, { recursive: true });
    await mkdir(newBundle);
    const launch = () => createUpdateTracking(newBundle, profile, target, tracker);
    launch();
    launch();
    await new Promise(resolve => setImmediate(resolve));
    launch();
    assert.deepEqual(events.map(e => e.event), ['desktop_update_check_started', 'desktop_update_check_finished',
      'desktop_update_download_finished', 'desktop_update_install_started', 'desktop_update_install_finished']);
    assert.deepEqual(events.slice(-2).map(e => e.id), [pending.startId, pending.finishId]);
    assert.equal(events.at(-1).from_version, '0.1.3');
    assert.equal(events.at(-1).outcome, 'success');
    assert.ok(Number.isSafeInteger(events[1].duration_ms));
    assert.ok(Number.isSafeInteger(events[3].time_since_download_ms));
    assert.ok(Number.isSafeInteger(events[4].duration_ms));
    assert.deepEqual(actions, ['flush', 'stop', mode, 'flush']);
    for (const file of [marker, receipts]) await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
});

test('missing legacy markers do nothing and failed receipts survive crashes with bounded retries', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'opentv-bounded-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const marker = path.join(profile, 'pending-update.json');
  const receipts = path.join(profile, 'pending-update-results.json');
  const warn = t.mock.method(console, 'warn', () => {});
  const attempts = [];
  function launch() {
    const tracker = new OpenTvTracker({ spmA: null });
    tracker.isActive = () => true;
    tracker.capture = (event, props, ctx) => attempts.push([event, ctx.eventUuid, props.error_category]);
    tracker.flush = async () => null;
    return createUpdateTracking(profile, profile, '0.1.4', tracker);
  }
  const source = launch();
  assert.deepEqual(attempts, []);
  for (const file of [marker, receipts]) await assert.rejects(readFile(file), { code: 'ENOENT' });
  const install = { mode: 'restart', target: '0.1.5' };
  source.report({ ...install, type: 'install_started' }, true);
  const pending = JSON.parse(await readFile(marker, 'utf8'));
  source.report({ ...install, type: 'install_finished', outcome: 'failure', error_category: 'signature' });
  assert.deepEqual(attempts, []);
  for (let n = 1; n <= 3; n++) {
    launch();
    await new Promise(resolve => setImmediate(resolve));
    const data = JSON.parse(await readFile(receipts, 'utf8'));
    assert.equal(data.length, 1);
    assert.equal(data[0].retries, n);
    assert.equal(attempts.length, n * 2);
    assert.deepEqual(attempts.slice(-2), [
      ['desktop_update_install_started', pending.startId, undefined],
      ['desktop_update_install_finished', pending.finishId, 'signature'],
    ]);
    // Reproduce a crash between persisting the receipt and unlinking the old marker.
    await writeFile(marker, JSON.stringify(pending));
  }
  launch();
  launch();
  assert.equal(attempts.length, 6);
  assert.equal(new Set(attempts.map(e => e[1])).size, 2);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [['update_receipt_retry_exhausted']]);
  for (const file of [marker, receipts]) await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('Mac never hands a ZIP to Squirrel before the final online check and waits for verification', async () => {
  for (const mode of ['same', 'withdrawn', 'offline', 'signature', 'changed-digest', 'no-offer']) {
    let checks = 0;
    const updater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        assert.equal(this.autoInstallOnAppQuit, false);
        if (++checks === 2 && mode === 'offline') throw new Error('offline');
        return { isUpdateAvailable: checks !== 2 || mode !== 'withdrawn', updateInfo: {
          version: '1.0.1', files: [{ url: 'test.zip', sha512: mode === 'changed-digest' && checks === 2 ? 'changed' : 'original' }],
        },
          downloadPromise: this.autoDownload ? Promise.resolve() : null };
      },
    });
    let handoffs = 0;
    const native = Object.assign(new EventEmitter(), {
      checkForUpdates() {
        handoffs++;
        if (mode === 'signature') this.emit('error', new Error('bad signature'));
        else this.emit(mode === 'no-offer' ? 'update-not-available' : 'update-downloaded');
      },
    });
    const downloads = [];
    const updates = createDesktopUpdates({
      report: event => { if (event.type === 'download_finished') downloads.push(event.outcome); },
      packaged: true, platform: 'darwin', signed: async () => true, nativeMacUpdater: native,
      load: async () => updater, showReady() {},
    });
    await updates.check('startup');
    assert.equal(handoffs, 0);
    const actions = [];
    const events = [];
    updater.quitAndInstall = () => actions.push('install');
    const shutdown = createShutdown(async () => { actions.push('stop'); }, () => actions.push('quit'),
      reason => actions.push(reason), { report: event => events.push(event), staged: () => updates.staged, flush: async () => {} },
      updates.prepareInstall);
    await shutdown.restartAndInstall(updater, '1.0.1');
    assert.deepEqual(downloads, ['success']);
    assert.equal(handoffs, ['same', 'signature', 'no-offer'].includes(mode) ? 1 : 0);
    for (const name of ['update-downloaded', 'update-not-available', 'error']) assert.equal(native.listenerCount(name), 0);
    assert.equal(Boolean(updates.staged), mode === 'same' || mode === 'offline');
    assert.equal(shutdown.active, mode === 'same');
    if (mode === 'same') assert.deepEqual(actions, ['stop', 'install']);
    else {
      assert.deepEqual(actions, [mode === 'signature' ? 'failed' : mode === 'offline' ? 'offline' : 'withdrawn']);
      assert.equal(updater.autoInstallOnAppQuit, false);
      if (mode === 'signature' || mode === 'offline') {
        assert.deepEqual(events, [{ type: 'install_finished', mode: 'restart', target: '1.0.1', outcome: 'failure',
          error_category: mode === 'signature' ? 'signature' : 'network' }]);
      } else assert.deepEqual(events, []);
      await updates.check('scheduled');
      assert.equal(checks, 3);
      assert.equal(updates.staged.target, '1.0.1');
    }
  }
});

test('each four-hour poll draws fresh jitter up to fifteen minutes either way', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let checks = 0;
  const values = [0, 1, 0.5];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { checks++; return { isUpdateAvailable: false }; },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env: {}, random: () => values.shift(), load: async () => updater,
  });
  const stop = updates.start(new EventEmitter());
  t.mock.timers.tick(12_000);
  await new Promise(resolve => setImmediate(resolve));
  for (const [delay, expected] of [[225 * 60_000 - 12_000, 1], [255 * 60_000, 2]]) {
    t.mock.timers.tick(delay - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, expected);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, expected + 1);
  }
  stop();
});

export function installTests({ nsisFixture, readyFixture, readyOffer, tick, desktopFixture }) {
  test('normal Windows quit disarms NSIS if service shutdown fails after revalidation', async t => {
    const fixture = await nsisFixture(t);
    const { updates, calls, events } = fixture;
    await updates.check('startup');
    calls.length = 0;
    const shutdown = createShutdown(async () => {
      throw Object.assign(new Error('service still running'), { code: 'EBUSY' });
    }, () => { calls.push('quit'); fixture.quit(0); }, assert.fail, {
      platform: 'win32', staged: () => updates.staged, report: event => events.push(event), flush: async () => {},
      flushFailure: async () => { calls.push('drain'); throw new Error('offline'); },
    }, updates.prepareInstall);
    await Promise.all([shutdown.quit(), shutdown.quit()]);
    assert.deepEqual(calls, ['drain', 'quit']);
    assert.deepEqual(events.filter(e => e.type.startsWith('install_')), [{
      type: 'install_finished', target: '1.2.3', mode: 'quit', outcome: 'failure', error_category: 'file_busy',
    }]);
  });

  test('HTTP failures during a full update download report only the network category', async t => {
    for (const status of [404, 503]) {
      const { updates, events, url } = await nsisFixture(t, null, status);
      await updates.check('startup');
      assert.equal(events.at(-1).type, 'download_finished');
      assert.equal(events.at(-1).outcome, 'failure');
      assert.equal(events.at(-1).error_category, 'network');
      assert.ok(!JSON.stringify(events).includes(url));
      assert.equal(updates.staged, undefined);
    }
  });

  test('tracking loads on first check or immediately for pending cross-version receipts', async t => {
    for (const marker of [undefined, 'pending-update.json', 'pending-update-results.json']) {
      let initialized = 0;
      const tracking = { promise: Promise.resolve({ createUpdateTracking() {
        initialized++;
        return { report() {}, flush() {} };
      } }) };
      const previousHome = await mkdtemp(path.join(os.tmpdir(), 'opentv-cold-'));
      t.after(() => rm(previousHome, { recursive: true, force: true }));
      if (marker) {
        const { mkdir, writeFile } = await import('node:fs/promises');
        const profile = path.join(previousHome, 'appData', 'OpenTV');
        await mkdir(profile, { recursive: true });
        await writeFile(path.join(profile, marker), '{}');
      }
      const f = await readyFixture(t, 'darwin', 'unsupported', { previousHome, tracking });
      assert.equal(initialized, marker ? 1 : 0);
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      assert.equal(f.updates.staged.target, '0.1.1');
      assert.equal(initialized, 1);
    }
  });

  test('a tracking import failure leaves updates usable and retries next time', async t => {
    let attempts = 0;
    const tracking = { get promise() {
      if (++attempts === 1) return Promise.reject(new Error('missing chunk'));
      return Promise.resolve({ createUpdateTracking: () => ({ report() {}, flush() {} }) });
    } };
    const f = await readyFixture(t, 'darwin', 'unsupported', { tracking });
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    assert.equal(f.updates.staged.target, '0.1.1');
    await f.updates.check('scheduled');
    assert.equal(attempts, 2);
  });

  test('a retry after timeout ignores the old NSIS response and checks again for withdrawal', async t => {
    const { updates, updater, url, sha512 } = await nsisFixture(t);
    await updates.check('startup');
    const slow = Promise.withResolvers();
    let requests = 0;
    updater.httpExecutor.request = async () => ++requests === 1
      ? slow.promise : JSON.stringify({ version: '1.2.2', files: [{ url, sha512 }] });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = updates.prepareInstall();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests, 1);
    let settled = false;
    first.then(() => { settled = true; });
    t.mock.timers.tick(3000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    t.mock.timers.tick(7000);
    assert.equal((await first).status, 'offline');
    assert.equal(updates.staged.target, '1.2.3');
    const retry = updates.prepareInstall();
    slow.resolve(JSON.stringify({ version: '1.2.3', files: [{ url, sha512 }] }));
    assert.equal((await retry).status, 'withdrawn');
    assert.equal(requests, 2);
    assert.equal(updater.autoInstallOnAppQuit, false);
  });

  test('offline quit disarms NSIS within three seconds without losing the package or claiming installation', async t => {
    const fixture = await nsisFixture(t);
    const { updates, events, updater, calls } = fixture;
    await updates.check('startup');
    calls.length = events.length = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = Promise.withResolvers();
    updater.checkForUpdates = () => late.promise;
    const shutdown = createShutdown(async () => calls.push('stop'), () => {
      calls.push('quit');
      fixture.quit(0);
    }, assert.fail, { staged: () => updates.staged, report: e => events.push(e), flush: async () => {} }, updates.prepareInstall);
    const done = shutdown.quit();
    t.mock.timers.tick(3000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['stop', 'quit']);
    await done;
    late.resolve({ isUpdateAvailable: false });
    assert.equal(updates.staged.target, '1.2.3');
    assert.equal(updater.autoInstallOnAppQuit, false);
    assert.ok(!events.some(e => e.type === 'install_started'));
  });

  test('Mac checks installation eligibility before staging and again before native handoff', async () => {
    const { macInstallEligibility } = await import('../src/macInstall.ts');
    const ok = async () => {};
    for (const [dir, inApplications, expected] of [
      ['/Applications/中文 路径', true, 'applications'], ['/Users/me/Applications', true, 'applications'],
      ['/Volumes/OpenDesign TV', false, 'volume'], ['/private/var/AppTranslocation/id/d', false, 'translocated'],
      ['/Users/me/Downloads', false, 'outside'],
    ]) {
      assert.equal(await macInstallEligibility(dir + '/OpenDesign TV.app/Contents/MacOS/OpenTV', () => inApplications, ok), expected);
    }
    for (const code of ['EROFS', 'EACCES']) {
      assert.equal(await macInstallEligibility('/Applications/Studio.app/Contents/MacOS/OpenTV', () => true,
        async dir => { if (dir === '/Applications') throw Object.assign(new Error(), { code }); }), 'read_only');
    }
    const reports = [];
    let location = 'outside';
    const notices = [];
    const native = new EventEmitter();
    const updater = Object.assign(new EventEmitter(), { async checkForUpdates() { return readyOffer; } });
    const updates = createDesktopUpdates({
      packaged: true, platform: 'darwin', signed: async () => true, macLocation: async () => location, report: event => reports.push(event),
      nativeMacUpdater: native, load: async () => updater, notify: async value => notices.push(value), showReady() {},
    });
    await updates.check('manual');
    assert.deepEqual(notices, ['move']);
    assert.equal(updates.staged, undefined);
    location = 'applications';
    await updates.check('startup');
    assert.ok(updates.staged);
    location = 'read_only';
    const target = updates.staged.target;
    assert.equal((await updates.prepareInstall()).status, 'move');
    assert.deepEqual(reports.at(-1), { type: 'install_skipped', target, reason: 'location', install_location: 'read_only' });
    assert.equal(updater.autoInstallOnAppQuit, false);
  });

  test('native Mac errors are handled before updater load, without logging error text', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.native.emit('error', new Error('ENOSPC /Users/Secret'));
    const log = await readFile(path.join(f.logs, 'updater.log'), 'utf8');
    assert.match(log, /native_error.*disk/);
    assert.doesNotMatch(log, /Secret/);
  });

  test('closing the last Mac window only installs an idle staged update and respects reopen', async t => {
    for (const state of ['idle', 'busy', 'unavailable', 'reopened']) {
      const f = await readyFixture(t, 'darwin', 'unsupported', { readiness: [state === 'reopened' ? 'idle' : state] });
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      f.app.emit('window-all-closed');
      if (state === 'reopened') f.app.emit('activate');
      await tick();
      await tick();
      assert.equal(f.actions.includes('quit'), state === 'idle', state);
      assert.equal(f.actions.includes('stop'), state === 'idle', state);
      assert.ok(f.actions.includes('save'));
    }
  });

  test('automatic Mac preflight refreshes a superseded offer without quitting', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const checks = [];
    f.updater.checkForUpdates = async () => {
      checks.push(f.updater.autoDownload);
      return { ...readyOffer, updateInfo: { version: '0.1.2' } };
    };
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    await tick();
    assert.deepEqual(checks, [false, true]);
    assert.equal(f.updates.staged?.target, '0.1.2');
    assert.ok(!f.actions.includes('stop') && !f.actions.includes('quit'));
  });

  test('a running archive import prevents automatic Mac shutdown even after it leaves the queue', async t => {
    const started = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const f = await readyFixture(t, 'darwin', 'unsupported', { uploadBundle: () => {
      started.resolve();
      return finished.promise;
    } });
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const file = path.join(f.home, 'in-progress.odtv');
    await (await import('node:fs/promises')).writeFile(file, 'fixture');
    f.app.emit('open-file', { preventDefault() {} }, file);
    await started.promise;
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    await tick();
    finished.resolve({});
    assert.ok(!f.actions.includes('stop') && !f.actions.includes('quit'));
  });

  test('automatic Mac shutdown does not resume a dead supervisor after stop rejects', async t => {
    const stopping = Promise.withResolvers();
    const f = await readyFixture(t, 'darwin', 'unsupported', { stopping });
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    assert.ok(f.actions.includes('stop'));
    stopping.reject(new Error('stop failed'));
    await tick();
    assert.ok(f.actions.includes('quit'));
    assert.ok(!f.reports.some(e => e.type === 'install_started'));
  });

  test('automatic Mac quit leaves the sidecar running when work starts during verification', async t => {
    for (const state of ['busy', 'unavailable']) {
      const f = await readyFixture(t, 'darwin', 'unsupported', { readiness: ['idle', state] });
      const handoffs = [];
      f.native.on('update-downloaded', () => handoffs.push([...f.actions]));
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      f.app.emit('window-all-closed');
      await tick();
      await tick();
      assert.ok(!f.actions.includes('stop') && !f.actions.includes('quit'), state);
      assert.equal(f.updates.staged.updater.autoInstallOnAppQuit, false);
      assert.equal(handoffs.length, 0);
      assert.ok(!f.reports.some(e => e.type === 'install_started'));
      f.app.emit('window-all-closed');
      await tick();
      await tick();
      assert.ok(f.actions.includes('quit'));
      assert.equal(handoffs.length, 1);
      assert.ok(handoffs[0].includes('stop'));
    }
  });

  test('a Dock or project activation during automatic revalidation cancels before Squirrel and reopens', async t => {
    for (const project of [false, true, 'studio', 'second']) {
      let focus;
      const f = await readyFixture(t, 'darwin', 'unsupported', { onFocus: callback => { focus = callback; } });
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      const fresh = Promise.withResolvers();
      f.updater.checkForUpdates = () => fresh.promise;
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      f.app.emit('window-all-closed');
      await tick();
      if (project === 'second') f.app.emit('second-instance', {}, ['exe'], f.home);
      else if (project === 'studio') focus({ projectId: 'p2', activeClients: 0 });
      else if (project) f.app.emit('second-instance', {}, ['exe', '--open-project', 'p2'], f.home);
      else f.app.emit('activate');
      fresh.resolve(readyOffer);
      await tick();
      await tick();
      assert.ok(!f.actions.includes('stop') && !f.actions.includes('quit'));
      assert.equal(f.splashes.length, 2);
      if (project && project !== 'second') assert.ok(f.navigations.some(url => url.endsWith('/projects/p2/canvas')));
    }
  });

  test('an explicit quit survives cancellation of automatic offline revalidation', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const fresh = Promise.withResolvers();
    f.updater.checkForUpdates = () => fresh.promise;
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    f.app.quit();
    fresh.reject(new Error('offline'));
    await tick();
    await tick();
    assert.equal(f.actions.filter(action => action === 'quit').length, 1);
    assert.ok(!f.reports.some(e => e.type === 'install_started'));
  });

  test('a late activation after committing the Mac quit requests a native relaunch', async t => {
    for (const project of [false, true]) {
      const f = await readyFixture(t, 'darwin', 'unsupported');
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      const native = Promise.withResolvers();
      f.native.checkForUpdates = () => native.resolve();
      const closed = once(f.window, 'closed');
      f.window.close();
      await closed;
      f.app.emit('window-all-closed');
      await native.promise;
      assert.ok(f.actions.includes('stop'));
      const archive = path.join(f.home, 'demo project.opendESIGN-tv.zip');
      if (project) {
        await (await import('node:fs/promises')).writeFile(archive, 'fixture');
        f.app.emit('open-file', { preventDefault() {} }, archive);
        f.app.emit('open-url', { preventDefault() {} }, 'opendesign-tv://template?id=demo');
        f.app.emit('second-instance', {}, ['exe', '--open-project', 'p3'], f.home);
      }
      else f.app.emit('activate');
      f.native.emit('update-downloaded');
      await tick();
      assert.ok(f.actions.includes('restart'));
      if (project) {
        const imports = [];
        const startup = { previousHome: f.home, version: '0.1.1', uploadBundle: async (_, file) => {
          imports.push(file);
          return {};
        } };
        const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', startup);
        await tick();
        assert.deepEqual(imports, [archive]);
        assert.ok(reopened.navigations.some(url => url.endsWith('/?template=demo')));
        assert.ok(reopened.navigations.some(url => url.endsWith('/projects/p3/canvas')));
      }
    }
  });

  test('a late native error after automatic relaunch recovers exactly once on the current version', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.app.relaunch = () => f.actions.push('relaunch');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const native = Promise.withResolvers();
    f.native.checkForUpdates = () => native.resolve();
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await native.promise;
    f.app.emit('second-instance', {}, ['exe', '--open-project', 'canvas1'], f.home);
    f.native.emit('update-downloaded');
    await tick();
    f.updater.emit('error', new Error('installation failed'));
    f.updater.emit('error', new Error('another error'));
    await tick();
    assert.deepEqual(f.actions.slice(-3), ['restart', 'relaunch', 'quit']);
    const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', { previousHome: f.home });
    assert.ok(reopened.navigations.some(url => url.endsWith('/projects/canvas1/canvas')));
  });

  test('a failed native handoff relaunches the current version for a late open request', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.app.relaunch = () => f.actions.push('relaunch');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const native = Promise.withResolvers();
    f.native.checkForUpdates = () => native.resolve();
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await native.promise;
    f.app.emit('second-instance', {}, ['exe', '--open-view', 'plugins'], f.home);
    f.native.emit('error', new Error('signature'));
    await tick();
    assert.deepEqual(f.actions.slice(-2), ['relaunch', 'quit']);
    assert.ok(!f.reports.some(e => e.type === 'install_started'));
    const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', { previousHome: f.home });
    assert.ok(reopened.navigations.some(url => url.endsWith('/plugins')));
  });

  test('a cancelled manual restart drains queued requests and counts one offline failure', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const refresh = Promise.withResolvers();
    f.updater.checkForUpdates = () => refresh.promise;
    const restarting = f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
    await tick();
    f.app.emit('second-instance', {}, ['exe', '--open-project', 'queued'], f.home);
    refresh.reject(new Error('offline'));
    await restarting;
    await tick();
    assert.ok(f.navigations.some(url => url.endsWith('/projects/queued/canvas')));
    assert.deepEqual(f.reports.filter(e => e.type.startsWith('install_')).map(e => e.type), ['install_finished']);
    assert.equal(f.updates.staged.target, '0.1.1');
  });

  test('an explicit CLI target wins over a prior update activation', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const native = Promise.withResolvers();
    f.native.checkForUpdates = () => native.resolve();
    const restarting = f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
    await native.promise;
    f.app.emit('second-instance', {}, ['exe', '--open-project', 'old'], f.home);
    f.native.emit('update-downloaded');
    await restarting;
    await tick();
    const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system',
      { previousHome: f.home, version: '0.1.1', argv: ['exe', '--open-project', 'new'] });
    await tick();
    assert.ok(reopened.navigations.at(-1).endsWith('/projects/new/canvas'));
  });

  test('a rejected manual handoff recovers a queued project on the current version', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.app.relaunch = () => f.actions.push('relaunch');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const native = Promise.withResolvers();
    f.native.checkForUpdates = () => native.resolve();
    const restarting = f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
    await native.promise;
    f.app.emit('second-instance', {}, ['exe', '--open-project', 'requested'], f.home);
    f.native.emit('update-downloaded');
    await restarting;
    await tick();
    f.updater.emit('error', new Error('installation failed'));
    await tick();
    assert.deepEqual(f.actions.slice(-2), ['relaunch', 'quit']);
    const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', { previousHome: f.home });
    assert.ok(reopened.navigations.some(url => url.endsWith('/projects/requested/canvas')));
  });

  test('a project opened during manual restart takes priority over the old canvas', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.event.sender.mainFrame.url = 'http://localhost/projects/old/canvas';
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const native = Promise.withResolvers();
    f.native.checkForUpdates = () => native.resolve();
    const restarting = f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
    await native.promise;
    f.app.emit('second-instance', {}, ['exe', '--open-project', 'requested'], f.home);
    f.native.emit('update-downloaded');
    await restarting;
    await tick();
    const reopened = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system',
      { previousHome: f.home, version: '0.1.1' });
    assert.ok(reopened.navigations.some(url => url.endsWith('/projects/requested/canvas')));
  });

  test('update restart restores only the saved canvas path once and respects explicit CLI targets', async t => {
    for (const explicit of [false, true]) {
      const f = await readyFixture(t, 'darwin', 'unsupported');
      const route = '/projects/' + encodeURIComponent('中文 project') + '/canvas/c1';
      f.event.sender.mainFrame.url = 'http://localhost' + route + '?token=private#hash';
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      await tick();
      await f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
      await tick();
      const startup = { previousHome: f.home, version: '0.1.1', argv: explicit ? ['exe', '--open-project', 'other'] : [] };
      const relaunch = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', startup);
      assert.equal(relaunch.navigations.at(-1), 'http://localhost' + (explicit ? '/projects/other/canvas' : route));
      const again = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', { ...startup, argv: [] });
      assert.equal(again.navigations.at(-1), 'http://localhost/');
    }
  });

  test('update status replays progress and renders bounded failures across reloads', async t => {
    const f = await readyFixture(t, 'win32', 'unsupported');
    const download = Promise.withResolvers();
    const running = f.updates.check('startup');
    f.result.resolve({ ...readyOffer, downloadPromise: download.promise });
    await tick();
    f.updater.emit('download-progress', { percent: 35.2, transferred: 352, total: 1000 });
    const states = [];
    const stop = f.bridge.subscribeUpdateStatus(value => states.push(value));
    assert.deepEqual(states, [{ percent: 35 }]);
    download.reject(new Error('ENOSPC /Users/Secret'));
    await running;
    assert.deepEqual(states.at(-1), { failure: 'disk' });
    stop();
  });

  test('a cancelled close and Dock reopen cannot relaunch a later failed manual restart', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported');
    f.app.relaunch = () => f.actions.push('relaunch');
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    const fresh = Promise.withResolvers();
    f.updater.checkForUpdates = () => fresh.promise;
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    f.app.emit('activate');
    fresh.resolve(readyOffer);
    await tick();
    await tick();
    assert.equal(f.splashes.length, 2);
    f.native.checkForUpdates = () => f.native.emit('update-downloaded');
    f.updater.quitAndInstall = () => { throw new Error('install failed'); };
    await f.bridge.updateReadyAction('restart', '0.1.1', 'settings');
    await tick();
    assert.ok(f.actions.includes('error'));
    assert.ok(f.actions.includes('quit'));
    assert.ok(!f.actions.includes('relaunch'));
  });

  test('move notices name the Applications folder in the native title for all locales', async t => {
    const { nativeStrings } = await import('../src/i18n.ts');
    for (const [locale, word] of Object.entries({
      'en-US': 'Applications', 'zh-CN': '应用程序', 'ja-JP': 'アプリケーション', 'ko-KR': '응용 프로그램',
    })) {
      const f = await desktopFixture(t, 'darwin', false, 'unsupported', {}, locale, { location: 'volume' });
      f.result.resolve(readyOffer);
      await f.updates.check('startup');
      const notice = f.dialogs.at(-1);
      for (const text of [notice.message, notice.detail]) {
        assert.ok(text.includes(BRAND.displayName), text);
        assert.doesNotMatch(text, /OpenDesign TV|\{app\}/);
      }
      assert.ok(notice.detail.includes(word));
      assert.ok(notice.message.includes(word), notice.message);
      assert.notEqual(notice.message, nativeStrings[locale].checkFailed);
      assert.equal(f.updates.staged, undefined);
    }
  });

  test('automatic quit records one location skip if the app becomes read-only after download', async t => {
    const reports = [];
    const tracking = { promise: Promise.resolve({ createUpdateTracking: () => ({ report: e => reports.push(e) }) }) };
    const startup = { tracking, location: 'applications' };
    const f = await desktopFixture(t, 'darwin', false, 'unsupported', {}, 'system', startup);
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    startup.location = 'read_only';
    const closed = once(f.window, 'closed');
    f.window.close();
    await closed;
    f.app.emit('window-all-closed');
    await tick();
    await tick();
    assert.equal(reports.filter(e => e.type === 'install_skipped' && e.reason === 'location').length, 1);
    assert.equal(f.checks, 2);
    assert.ok(!f.actions.includes('stop'));
  });

  test('a mandatory update explains how to leave the disk image and keeps manual download available', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported', { location: 'volume', responses: [1] });
    f.result.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.4', minVersion: '0.1.3' } });
    await f.updates.check('scheduled');
    assert.match(f.dialogs[0].detail, /Applications/);
    assert.ok(f.actions.some(action => action.endsWith('.dmg')));
  });

  test('a test-channel build with Prod API uses the isolated consent profile', async t => {
    const homes = [];
    await readyFixture(t, 'darwin', 'unsupported', { channel: 'test', onTrackerHome: value => homes.push(value) });
    assert.equal(homes.length, 1);
    assert.ok(homes[0]?.endsWith(path.join('.opentv', 'desktop-candidate', 'prod')));
  });

  test('packaged test channel reports download facts and offline skips without reporting install start', async t => {
    const f = await readyFixture(t, 'darwin', 'unsupported', { channel: 'test' });
    f.result.resolve(readyOffer);
    await f.updates.check('startup');
    assert.equal(f.reports[0]?.install_location, 'applications');
    assert.ok(f.reports.some(e => e.type === 'download_finished'));
    f.updater.checkForUpdates = async () => { throw new Error('offline'); };
    await f.updates.prepareInstall('quit');
    assert.deepEqual(f.reports.at(-1), { type: 'install_skipped', target: '0.1.1', reason: 'offline' });
  });
}

test('ShipIt diagnostics only include categorized signals in the last 64 KiB', async t => {
  const { createDesktopArchive } = await import('../src/diagnostic-archive.ts');
  const { default: JSZip } = await import('jszip');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const logs = await mkdtemp(path.join(tmpdir(), 'shipit-'));
  t.after(() => rm(logs, { recursive: true, force: true }));
  const shipIt = path.join(logs, 'ShipIt_stderr.log');
  await writeFile(shipIt, 'signature error\n' + 'x'.repeat(65536) + '\nPermission denied /Users/Secret\nprivate key\n');
  const data = await createDesktopArchive({ logs, crashDumps: logs, shipIt, includeMemory: false, incidentId: 'test', version: '0.1.4', channel: 'stable' });
  const zip = await JSZip.loadAsync(data);
  assert.equal(await zip.file('logs/ShipIt_stderr.log')?.async('string'), 'permission');
});

test('enterprise proxy disconnects preserve a verified Mac download for the next retry', async () => {
  const native = Object.assign(new EventEmitter(), { checkForUpdates() { this.emit('update-downloaded'); } });
  for (const code of ['ERR_PROXY_CONNECTION_FAILED', 'ERR_INTERNET_DISCONNECTED', 'ERR_TUNNEL_CONNECTION_FAILED']) {
    let downloads = 0;
    let checks = 0;
    const updater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        if (++checks === 2) throw Object.assign(new Error(), { code });
        if (this.autoDownload) downloads++;
        return { isUpdateAvailable: true, updateInfo: { version: '0.1.4' }, downloadPromise: Promise.resolve() };
      },
    });
    const updates = createDesktopUpdates({ packaged: true, platform: 'darwin', signed: async () => true,
      load: async () => updater, nativeMacUpdater: native, showReady() {} });
    await updates.check('startup');
    assert.equal((await updates.prepareInstall()).status, 'offline');
    assert.equal(updater.autoInstallOnAppQuit, false);
    assert.equal((await updates.prepareInstall()).status, 'ready');
    assert.equal(downloads, 1);
  }
});

test('an ineligible Mac still checks the mandatory floor without arming or downloading', async () => {
  const prompts = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      assert.equal(this.autoDownload, false);
      assert.equal(this.autoInstallOnAppQuit, false);
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.4', minVersion: '0.1.3' } };
    },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', currentVersion: '0.1.2', signed: async () => true,
    macLocation: async () => 'volume', load: async () => updater,
    required: async (target, ready, url) => { prompts.push([target, ready, url]); },
  });
  await updates.check('scheduled');
  assert.equal(updates.mandatory, true);
  assert.deepEqual(prompts, [['0.1.4', false, 'https://releases.open-design.ai/opentv/desktop/stable/latest/' + BRAND.artifactPrefix + '-mac-' + process.arch + '.dmg']]);
  assert.equal(updates.staged, undefined);
});

test('location skips count only available updates, never a current or unreachable feed', async () => {
  const notices = [];
  const events = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { return { isUpdateAvailable: false, updateInfo: { version: '0.1.3' } }; },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', signed: async () => true, macLocation: async () => 'outside',
    report: event => events.push(event), load: async () => updater, notify: async notice => notices.push(notice),
  });
  await updates.check('scheduled');
  await updates.check('manual');
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  await updates.check('scheduled');
  await updates.check('manual');
  assert.deepEqual(notices, ['current', 'failed']);
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.4' } });
  await updates.check('scheduled');
  assert.deepEqual(events.filter(e => e.type === 'install_skipped'), [
    { type: 'install_skipped', target: '0.1.4', reason: 'location', install_location: 'outside' },
  ]);
});

test('one-shot handoff rejects a replaced archive, unsafe destinations and mismatched versions', async t => {
  const { save, consume } = await import('../src/updateRelaunch.ts');
  const { writeFile } = await import('node:fs/promises');
  const profile = await mkdtemp(path.join(os.tmpdir(), 'relaunch-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const file = path.join(profile, 'demo project.opendesign-tv.zip');
  await writeFile(file, 'old');
  const queue = [];
  const target = '0.1.4';
  save(profile, target, [{ file }, { route: '/?template=safe' }, { route: '/?template=x&token=bad' },
    { route: '/projects/%2e%2e/canvas' }, { route: 'https://invalid.test' }]);
  await writeFile(file, 'new contents');
  consume(profile, target, false, queue);
  consume(profile, target, false, queue);
  assert.deepEqual(queue, [{ route: '/?template=safe' }]);
  save(profile, target, [{ file }]);
  consume(profile, '0.1.3', false, queue);
  consume(profile, target, false, queue);
  assert.equal(queue.length, 1);
});

test('a failed full fallback clears differential bytes and progress before its first transfer', async () => {
  const events = [];
  const states = [];
  const promise = Promise.withResolvers();
  const downloaded = Promise.withResolvers();
  const updater = Object.assign(new EventEmitter(), {
    logger: { info() {}, warn() {}, error() {} },
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: promise.promise };
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', packaged: true, env: {}, load: async () => updater, report: event => events.push(event),
    status(state) { states.push(state); if (state?.percent === 0) downloaded.resolve(); },
  });
  const checking = updates.check('startup');
  await downloaded.promise;
  updater.logger.info('Differential download: fixture');
  updater.emit('download-progress', { percent: 80, transferred: 8, total: 10 });
  updater.logger.error('Cannot download differentially, fallback to full download');
  promise.reject(new Error('offline'));
  await checking;
  assert.deepEqual(states.slice(-3), [{ percent: 80 }, { percent: 0 }, { failure: 'network' }]);
  assert.equal(events.at(-1).type, 'download_finished');
  assert.equal(events.at(-1).transferred_bytes, undefined);
  assert.equal(events.at(-1).total_bytes, undefined);
});

test('a download finishing during exit still reports success without staging or prompting', async () => {
  const events = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: finish.promise };
    },
  });
  const updates = createDesktopUpdates({
    platform: 'win32', packaged: true, env: {}, load: async () => updater,
    report(event) {
      events.push(event);
      if (event.type === 'download_started') started.resolve();
    },
  });
  const checking = updates.check('startup');
  await started.promise;
  await updates.prepareInstall('quit');
  finish.resolve();
  await checking;
  assert.deepEqual(events.map(e => e.type), ['check_started', 'check_finished', 'download_started', 'download_finished']);
  assert.equal(events.at(-1).outcome, 'success');
  assert.equal(updates.staged, undefined);
});

test('update handoff restores a valid archive with a Windows drive prefix, spaces and Unicode', async t => {
  const { findActivation } = await import('../src/activation.ts');
  const { save, consume } = await import('../src/updateRelaunch.ts');
  const { writeFile } = await import('node:fs/promises');
  const profile = await mkdtemp(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const name = (process.platform === 'win32' ? '' : 'C:\\') + '中文 project.opendesign-tv.zip';
  const file = path.join(profile, name);
  await writeFile(file, 'archive');
  const activation = findActivation([process.platform === 'win32' ? file : name], false, profile);
  assert.deepEqual(activation, { file });
  save(profile, '0.1.4', [activation]);
  const queue = [];
  consume(profile, '0.1.4', false, queue);
  assert.deepEqual(queue, [activation]);
});

test('a local stop timeout after a successful Mac check is not an offline feed', async () => {
  const events = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: Promise.resolve() };
    },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', signed: async () => true, load: async () => updater,
    report: event => events.push(event), showReady() {},
  });
  await updates.check('startup');
  const result = await updates.prepareInstall('quit', async () => { throw new Error('ECONNRESET'); });
  assert.equal(result.status, 'failed');
  assert.ok(!events.some(e => e.type === 'install_skipped'));
  assert.equal(updater.autoInstallOnAppQuit, false);
});

test('automatic preflight reports non-network failures before restoring the running state', async () => {
  const events = [];
  const shutdown = createShutdown(assert.fail, assert.fail, assert.fail, {
    staged: () => ({ target: '1.2.3', updater: {} }), report: event => events.push(event), flush: async () => {},
  }, async () => ({ status: 'failed', error: new Error('signature') }));
  await shutdown.quit(async () => true);
  assert.equal(shutdown.active, false);
  assert.deepEqual(events, [{ type: 'install_finished', target: '1.2.3', mode: 'quit', outcome: 'failure', error_category: 'signature' }]);
});

test('the first check loads the update engine once, surfaces a failed import and retries on demand', async () => {
  let imports = 0;
  let checks = 0;
  const notices = [];
  const status = [];
  const logs = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      checks++;
      return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: Promise.resolve() };
    },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env: {}, load: async () => updater,
    logger: { error: text => logs.push(text), info() {}, warn() {} },
    status: value => status.push(value), notify: async notice => notices.push(notice), showReady() {},
  }, async () => {
    if (++imports === 1) throw new Error('missing chunk /Users/private');
    return import('../src/updateEngine.ts');
  });
  assert.equal(imports, 0);
  const first = updates.check('startup');
  assert.equal(updates.check('manual'), first);
  await first;
  assert.equal(imports, 1);
  assert.equal(checks, 0);
  assert.deepEqual(notices, ['failed']);
  assert.deepEqual(status.at(-1), { failure: 'other' });
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /private/);
  assert.equal(updates.manual, false);
  await updates.check('scheduled');
  assert.equal(updates.staged.target, '1.2.3');
  assert.equal((await updates.prepareInstall('quit')).status, 'ready');
  assert.equal(imports, 2);
  assert.equal(checks, 2);
  assert.equal(updater.autoInstallOnAppQuit, true);
});

test('shutdown during the first import cannot start a late download', async () => {
  for (const mode of ['quit', 'relaunch']) {
    const gate = Promise.withResolvers();
    let loads = 0;
    const updates = createDesktopUpdates({
      packaged: true, platform: 'win32', env: {}, load: async () => { loads++; return new EventEmitter(); },
    }, () => gate.promise);
    const first = updates.check('startup');
    if (mode === 'quit') assert.equal((await updates.prepareInstall('quit')).status, 'withdrawn');
    else updates.prepareRelaunch();
    gate.resolve(await import('../src/updateEngine.ts'));
    await first;
    assert.equal(loads, 0);
  }
});

test('a late response must not clear a newer feed check before installation', async t => {
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  let count = 0;
  const offer = { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: Promise.resolve() };
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { return [offer, first.promise, next.promise, offer][count++]; },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env: {}, load: async () => updater, showReady() {}, confirmRestart: async () => false,
  });
  await updates.check('startup');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timed = updates.prepareInstall();
  t.mock.timers.tick(10_000);
  assert.equal((await timed).status, 'offline');
  const manual = updates.check('manual');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 3);
  first.resolve(offer);
  await new Promise(resolve => setImmediate(resolve));
  const retry = updates.prepareInstall();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 3);
  next.resolve(offer);
  await manual;
  assert.equal((await retry).status, 'ready');
  assert.equal(count, 4);
});

test('scheduled offline metadata checks keep the staged UI clear while manual failures remain visible', async () => {
  const states = [];
  const notices = [];
  const events = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: Promise.resolve() }; },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env: {}, load: async () => updater, showReady() {},
    status: state => states.push(state), notify: async notice => notices.push(notice), report: event => events.push(event),
  });
  await updates.check('startup');
  updater.checkForUpdates = async () => { throw new Error('offline'); };
  await updates.check('scheduled');
  assert.equal(updates.staged.target, '1.2.3');
  assert.equal(events.at(-1).error_category, 'network');
  assert.equal(states.at(-1), null);
  assert.deepEqual(notices, []);
  await updates.check('manual');
  assert.deepEqual(states.at(-1), { failure: 'network' });
  assert.deepEqual(notices, ['failed']);
});

for (const delivery of ['confirmed', 'pending', 'throws', 'rejects', 'stalled']) {
  test('post-stop native rejection drains exactly once before automatic quit: ' + delivery, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const native = new EventEmitter();
    native.checkForUpdates = () => { native.emit('error', new Error('signature')); };
    const updates = createDesktopUpdates({
      packaged: true, platform: 'darwin', signed: async () => true, nativeMacUpdater: native,
      load: async () => Object.assign(new EventEmitter(), {
        async checkForUpdates() {
          return { isUpdateAvailable: true, updateInfo: { version: '1.2.3' }, downloadPromise: Promise.resolve() };
        },
      }),
      showReady() {},
    });
    await updates.check('startup');
    const shutdown = createShutdown(async () => { calls.push('stop'); }, stage => {
      calls.push(stage === null ? 'quit' : 'unexpected');
    }, assert.fail, {
      platform: 'darwin', staged: () => updates.staged,
      report(event) { calls.push([event.type, event.mode, event.error_category]); },
      flush: async () => { calls.push('pre'); },
      flushFailure() {
        calls.push('post');
        if (delivery === 'throws') throw new Error('offline');
        if (delivery === 'rejects') return Promise.reject(new Error('offline'));
        if (delivery === 'stalled') return new Promise(() => {});
        return Promise.resolve({ status: delivery });
      },
    }, updates.prepareInstall);
    const done = shutdown.quit(async () => true);
    await new Promise(resolve => setImmediate(resolve));
    await shutdown.quit();
    if (delivery === 'stalled') {
      assert.equal(calls.at(-1), 'post');
      t.mock.timers.tick(1500);
    }
    await done;
    assert.deepEqual(calls, ['pre', 'stop', ['install_finished', 'quit', 'signature'], 'post', 'quit']);
  });
}

test('preflight drain stays single on regular quit, restart, cancellation and successful automatic quit', async () => {
  for (const action of ['quit', 'restart', 'cancel', 'success']) {
    const calls = [];
    const staged = { target: '1.2.3', updater: new EventEmitter() };
    const shutdown = createShutdown(async () => { calls.push('stop'); }, () => calls.push('quit'),
      () => calls.push('dialog'), {
        staged: () => staged, report: e => calls.push(e.type), flush: async () => { calls.push('pre'); },
        flushFailure: async () => { calls.push('post'); },
      }, async (_, guard) => {
        if (guard && !await guard()) return { status: 'cancelled' };
        return action === 'success' ? { status: 'ready' } : { status: 'failed', error: new Error('signature') };
      });
    if (action === 'restart') await shutdown.restartAndInstall(staged.updater, staged.target);
    else await shutdown.quit(action === 'quit' ? undefined : async () => action !== 'cancel');
    assert.deepEqual(calls, {
      quit: ['install_finished', 'pre', 'stop', 'quit'], restart: ['install_finished', 'dialog'],
      cancel: [], success: ['pre', 'stop', 'install_started', 'quit'],
    }[action]);
  }
});
