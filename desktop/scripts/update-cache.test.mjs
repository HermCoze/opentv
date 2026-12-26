import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createDesktopUpdates } from '../src/updates.ts';

export function testUpdateCache(nsisFixture) {
  test('feed checks flush stale netSession connections before checking and fail open on reset errors', async () => {
    const calls = [];
    let failReset = false;
    const updater = Object.assign(new EventEmitter(), {
      netSession: {
        async closeAllConnections() {
          calls.push('close');
          if (failReset) throw new Error('session disposed');
        },
      },
      async checkForUpdates() {
        calls.push('check');
        return { isUpdateAvailable: false };
      },
    });
    const updates = createDesktopUpdates({
      platform: 'darwin', env: {}, packaged: true,
      signed: async () => true, load: async () => updater,
      notify: async notice => { calls.push(notice); },
    });
    await updates.check('startup');
    failReset = true;
    await updates.check('manual');
    assert.deepEqual(calls, ['close', 'check', 'close', 'check', 'current']);

    const throwingCalls = [];
    const throwingUpdater = Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        throwingCalls.push('check');
        return { isUpdateAvailable: false };
      },
    });
    Object.defineProperty(throwingUpdater, 'netSession', {
      get() { throw new Error('no electron session'); },
    });
    const fallbackUpdates = createDesktopUpdates({
      platform: 'win32', env: {}, packaged: true,
      load: async () => throwingUpdater,
      notify: async notice => { throwingCalls.push(notice); },
    });
    await fallbackUpdates.check('manual');
    assert.deepEqual(throwingCalls, ['check', 'current']);
  });

  test('cache cleanup and update checks exclude each other and preserve the staged installer', async t => {
    const { updates, checks } = await nsisFixture(t);
    assert.equal(updates.canCleanCache(), true);
    const release = updates.reserveCache();
    assert.equal(updates.canCleanCache(), false);
    assert.throws(() => updates.reserveCache(), /busy/);
    const waiting = updates.check('startup');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checks, []);
    release();
    await waiting;
    assert.equal(updates.staged.target, '1.2.3');
    assert.equal(updates.canCleanCache(), false);
    assert.throws(() => updates.reserveCache(), /busy/);
    assert.equal(updates.staged.updater.autoInstallOnAppQuit, true);
  });

  test('manual intent is visible while waiting for cleanup and clears when the check finishes', async t => {
    const { updates, checks } = await nsisFixture(t);
    const release = updates.reserveCache();
    const waiting = updates.check('manual');
    try {
      assert.equal(updates.manual, true);
      assert.deepEqual(checks, []);
    } finally {
      release();
      await waiting;
    }
    assert.equal(updates.manual, false);
    assert.deepEqual(checks, ['1.2.3']);
  });

  test('an in-flight update prevents cleanup even before the installer is staged', async t => {
    const { updates } = await nsisFixture(t);
    const check = updates.check('manual');
    try {
      assert.equal(updates.canCleanCache(), false);
      assert.throws(() => updates.reserveCache(), /busy/);
    } finally {
      await check;
    }
  });
}

export function testStorageIpc(desktopFixture) {
  test('storage rejects subframes, off-origin windows, raw paths and project deletion', async t => {
    const { handlers, event, bridge } = await desktopFixture(t, 'linux', false);
    const handle = handlers.get('opentv:storage');
    assert.equal(handle({ ...event, senderFrame: {} }, 'scan'), undefined);
    await assert.rejects(bridge.storage('clean', '../projects'), /Invalid storage/);
    await assert.rejects(bridge.storage('clean', 'projects'), /Read-only/);
    event.senderFrame.url = 'https://other.invalid';
    assert.equal(await bridge.storage('scan'), undefined);
  });

  test('a missing storage chunk only fails the request, logs safely and permits retry', async t => {
    let attempts = 0;
    const { bridge, logs } = await desktopFixture(t, 'linux', false, undefined, {}, 'system', {
      loadStorage() {
        if (!attempts++) throw new Error('private chunk path');
      },
    });
    assert.equal(attempts, 0);
    await assert.rejects(bridge.storage('scan'), /Storage unavailable/);
    const log = await readFile(path.join(logs, 'main.log'), 'utf8');
    assert.match(log, /storage_load_failed/);
    assert.doesNotMatch(log, /private chunk path/);
    assert.ok((await bridge.storage('scan')).some(row => row.group === 'projects'));
  });
}
