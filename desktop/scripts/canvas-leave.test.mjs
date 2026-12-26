import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { guardCanvasLeave, snapshotDrafts } from '../src/canvasLeave.ts';
import { createShutdown } from '../src/updates.ts';

function leaveFixture(flush, confirmDiscard) {
  const win = new EventEmitter();
  const web = new EventEmitter();
  let destroyed = false;
  let closed = 0;
  let shutdown = false;
  const veto = () => {
    let overridden = false;
    web.emit('will-prevent-unload', { preventDefault() { overridden = true; } });
    return overridden;
  };
  Object.assign(win, {
    webContents: Object.assign(web, { executeJavaScript: flush }),
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; },
    close: () => {
      let cancelled = false;
      win.emit('close', { preventDefault() { cancelled = true; } });
      if (!cancelled && veto()) closed++;
    },
  });
  const leave = guardCanvasLeave(win, () => shutdown, confirmDiscard);
  return { win, web, veto, leave, closed: () => closed, shutdown() { shutdown = true; } };
}

test('native close serializes checks, respects Stay, and overrides the renderer only after discard', async () => {
  let prompts = 0;
  const f = leaveFixture(async () => false, async () => ++prompts === 2);
  f.win.close();
  f.win.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts, 1);
  assert.equal(f.veto(), false);
  assert.equal(f.closed(), 0);
  f.win.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.closed(), 1);
  assert.ok(f.veto(), 'approval persists through asynchronous close events');
});

test('a confirmed flush timeout records the discard before forced window destruction', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const discarded = Promise.withResolvers();
  let requested = false;
  const f = leaveFixture(script => {
    if (script.includes('discardCanvasDrafts')) {
      requested = true;
      return discarded.promise;
    }
    return new Promise(() => {});
  }, async () => true);
  f.win.close();
  t.mock.timers.tick(7500);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(requested);
  assert.equal(f.win.isDestroyed(), false);
  discarded.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.win.isDestroyed(), true);
});

test('renderer timeout releases the guard and a confirmed fallback can destroy a stuck window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let prompts = 0;
  const f = leaveFixture(() => new Promise(() => {}), async () => ++prompts === 2);
  for (let i = 1; i <= 2; i++) {
    f.win.close();
    t.mock.timers.tick(7500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts, i);
    if (i === 2) {
      t.mock.timers.tick(300);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(f.win.isDestroyed(), i === 2);
  }
});

test('quit and update start shutdown only after approval, reload approval expires on load', async () => {
  for (const install of [false, true]) {
    const calls = [];
    const shutdown = createShutdown(async () => { calls.push('stop'); }, () => calls.push('quit'), assert.fail);
    let allow = false;
    const f = leaveFixture(async () => { throw new Error('renderer unavailable'); }, async () => allow);
    const proceed = () => install
      ? shutdown.restartAndInstall({ on() {}, quitAndInstall() { calls.push('install'); } })
      : shutdown.beforeQuit({ preventDefault() {} });
    await f.leave('quit', proceed);
    assert.deepEqual(calls, []);
    allow = true;
    await f.leave('quit', proceed);
    assert.deepEqual(calls, ['stop', install ? 'install' : 'quit']);
    assert.ok(f.veto());
  }
  const f = leaveFixture(async () => true, assert.fail);
  await f.leave('reload', () => assert.ok(f.veto()));
  f.web.emit('did-finish-load');
  assert.equal(f.veto(), false);
  f.shutdown();
  assert.equal(f.veto(), true);
});

for (const action of ['close', 'reload', 'quit']) {
  test('approved ' + action + ' awaits the draft deletion before leaving', async () => {
    const events = [];
    const removed = Promise.withResolvers();
    const f = leaveFixture(async code => {
      if (code.includes('discardCanvasDrafts')) {
        events.push('discard');
        await removed.promise;
        events.push('removed');
      }
      return false;
    }, async () => true);
    const done = f.leave(action, async () => {
      if (action === 'quit') await f.leave.beforeStop();
      events.push('leave');
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['discard']);
    removed.resolve();
    await done;
    assert.deepEqual(events, ['discard', 'removed', 'leave']);
  });
}

test('a vetoed restart keeps the draft even when the initial discard was approved', async () => {
  const calls = [];
  const f = leaveFixture(async script => { calls.push(script); return false; }, async () => true);
  await f.leave('quit', async () => false);
  await f.leave.beforeStop();
  assert.equal(calls.length, 1);
  assert.equal(f.veto(), false);
});

test('only the committed main document keeps draft access during a sidecar outage', async () => {
  const { watchDraftFrame, draftHandler } = await import('../src/canvasDraftFrame.ts');
  const { trackDrafts } = await import('../src/canvasDraftIpc.ts');
  let url = 'http://127.0.0.1:4444';
  const frame = { url: url + '/projects/p' };
  const web = Object.assign(new EventEmitter(), { mainFrame: frame });
  const win = { webContents: web, isDestroyed: () => false };
  watchDraftFrame(win, () => url);
  const records = new Map();
  const run = draftHandler(() => win, async () => trackDrafts(request => {
    if (request.action === 'put') records.set(request.key[3], request.payload);
    if (request.action === 'remove') records.delete(request.key[3]);
    return {};
  }));
  const event = { sender: web, senderFrame: frame };
  const put = { action: 'put', key: ['local', '/films', 'p', 'a', 'writer'], payload: 'edit', writeId: 'one' };
  await assert.rejects(run(event, put), /Untrusted/);
  web.emit('did-navigate', {}, frame.url);
  url = undefined;
  await run(event, put);
  assert.equal(records.get('a'), 'edit');
  await assert.rejects(run({ ...event, senderFrame: { ...frame } }, put), /Untrusted/);
  await assert.rejects(run({ ...event, sender: {} }, put), /Untrusted/);
  const discard = snapshotDrafts(win);
  await run(event, { ...put, payload: 'later' });
  discard();
  assert.equal(records.get('a'), 'later');
  snapshotDrafts(win)();
  assert.equal(records.size, 0);
  url = 'http://127.0.0.1:5555';
  await run(event, put);
  web.emit('did-navigate', {}, frame.url);
  await assert.rejects(run(event, put), /Untrusted/);
  frame.url = url + '/projects/p';
  web.emit('did-navigate', {}, frame.url);
  await run(event, put);
  web.emit('render-process-gone');
  await assert.rejects(run(event, put), /Untrusted/);
});

test('a timed-out quit joins the deletion already started by shutdown before destroying the window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const removed = Promise.withResolvers();
  let deletions = 0;
  const f = leaveFixture(script => {
    if (!script.includes('discardCanvasDrafts')) return new Promise(() => {});
    deletions++;
    return removed.promise;
  }, async () => true);
  const shutdown = createShutdown(async () => { await f.leave.beforeStop(); }, () => {}, assert.fail);
  const quit = f.leave('quit', () => shutdown.beforeQuit({ preventDefault() {} }));
  t.mock.timers.tick(7500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.win.isDestroyed(), false);
  removed.resolve(true);
  await quit;
  assert.equal(deletions, 1);
  assert.equal(f.win.isDestroyed(), true);
});

async function draftFixture(t, response, flush = async () => false) {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openDrafts } = await import('../src/canvasDrafts.ts');
  const { editors } = await import('../src/canvasDraftFrame.ts');
  const { trackDrafts } = await import('../src/canvasDraftIpc.ts');
  const { confirmDiscard } = await import('../src/canvasLeave.ts');
  const { nativeStrings } = await import('../src/i18n.ts');
  const dir = await mkdtemp(join(tmpdir(), 'leave-drafts-'));
  const file = join(dir, 'drafts.sqlite');
  const db = openDrafts(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const dialogs = [];
  const dialog = { async showMessageBox(_, options) { dialogs.push(options); return { response }; } };
  const f = leaveFixture(flush, () => confirmDiscard(f.win, dialog, nativeStrings['en-US']));
  const removals = new Map();
  editors.set(f.win, { removals });
  const key = ['local', '/films', 'p', 'a', 'writer'];
  const payload = JSON.stringify({ canvas: { projectId: 'p', id: 'a', name: 'Edit', nodes: [], edges: [] }, past: [], future: [] });
  const write = (data = payload) => trackDrafts(db.run)({ action: 'put', key, payload: data, writeId: 'one' }, removals);
  function read() {
    const reopened = openDrafts(file);
    try { return reopened.run({ action: 'read', key }).payload; } finally { reopened.close(); }
  }
  return { ...f, dialogs, write, read, payload, remove: () => db.run({ action: 'remove', key }) };
}

for (const response of [0, 1, 2]) {
  test('verified SQLite draft after flush failure, choice ' + response, async t => {
    const f = await draftFixture(t, response);
    f.write();
    let left = false;
    await f.leave('quit', async () => {
      assert.equal(f.read(), f.payload);
      await f.leave.beforeStop();
      left = true;
    });
    assert.equal(left, response !== 0);
    const [prompt] = f.dialogs;
    assert.equal(prompt.defaultId, 0);
    assert.equal(prompt.cancelId, 0);
    assert.deepEqual(prompt.buttons, ['Stay', 'Keep draft and leave', 'Discard permanently and leave']);
    assert.equal(f.read(), response === 2 ? undefined : f.payload);
  });
}

test('a timeout can keep the recovery draft through forced destruction', async t => {
  const f = await draftFixture(t, 1, () => new Promise(() => {}));
  f.write();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.win.close();
  t.mock.timers.tick(7500);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.win.isDestroyed());
  assert.equal(f.read(), f.payload);
});

test('absent, evicted and damaged drafts never offer recovery', async t => {
  const f = await draftFixture(t, 0);
  for (const write of [() => {}, () => { f.write(); f.remove(); }, () => f.write('broken')]) {
    write();
    await f.leave('reload', assert.fail);
    const prompt = f.dialogs.at(-1);
    assert.equal(prompt.buttons.length, 2);
    assert.doesNotMatch(prompt.buttons.join(' '), /keep/i);
    assert.match(prompt.detail, /cannot be recovered/);
    assert.equal(prompt.cancelId, 0);
    assert.equal(prompt.defaultId, 0);
  }
});

test('missing flush hook guards workspaces but allows the home page to close', async () => {
  for (const pathname of ['/projects/one/canvas/a', '/projects/one/storyboard', '/']) {
    const f = leaveFixture(async script => Function('window', 'location', 'return ' + script)({}, { pathname }), async () => false);
    f.win.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.closed(), pathname === '/' ? 1 : 0);
  }
});

test('switching distinguishes an unavailable editor from a rejected save', async () => {
  const f = leaveFixture(async () => false, async () => assert.fail('No discard prompt'));
  let available = false;
  const leave = guardCanvasLeave(f.win, () => false, async () => false, { canFlush: () => available });
  const run = () => leave('switch', () => assert.fail('Must not switch'));
  await assert.rejects(run(), { problem: 'busy' });
  available = true;
  await run();
});
