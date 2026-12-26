// Run after build.mjs. Exercise the compiled bootstrap, lazy recovery window
// and staged server modules before any sidecar or renderer can start.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import copy from '../../shared/library-text.json' with { type: 'json' };

const electron = `
  import { EventEmitter } from 'node:events';
  export const calls = [];
  let ready;
  export const release = () => ready();
  const waiting = new Promise(r => { ready = r; });
  export const app = {
    isPackaged: true, getPath: () => process.resourcesPath, getVersion: () => '0.0.0', getLocale: () => 'en-US',
    setPath() {}, setName() {}, setAppUserModelId() {}, commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true, on(event) { calls.push(event); }, whenReady: () => waiting,
    quit() { throw Error('Unexpected quit'); }, relaunch({ args }) { calls.push(['relaunch', ...args]); }, exit() { calls.push('exit'); },
  };
  export const nativeTheme = {};
  export const dialog = { showErrorBox() { throw Error('Unexpected dialog'); } };
  export class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = fn => { this.popup = fn; };
    }
    isDestroyed() { return false; }
    loadURL(url) { this.url = url; calls.push(this); }
  }
  export let crashReporter, autoUpdater, desktopCapturer, Notification, ipcMain, Menu,
    nativeImage, powerMonitor, powerSaveBlocker, safeStorage, screen, session, shell, systemPreferences;
`;

async function check(state, home) {
  await symlink(join(import.meta.dirname, '../.stage'), join(home, 'app-server'), 'junction');
  process.resourcesPath = home;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_CONFIG_PATH: join(home, 'config.json'),
    OPENTV_TELEMETRY: '0', OPENTV_PROJECTS_DIR: '',
  });
  const name = copy['zh-CN'].label;
  const dir = join(home, 'synthetic & ' + name);
  const preference = JSON.stringify({
    schemaVersion: 1, revision: 3, active: { path: dir, id: 'other', ...(state !== 'partial' && { volumeId: 'other' }) },
    knownRoots: [{ path: join(home, 'old'), id: 'old', volumeId: 'old' }],
  });
  if (state === 'replaced') await mkdir(dir);
  for (const root of [home, ...['prod', 'test'].map(env => join(home, '.opentv', 'desktop-candidate', env))]) {
    await mkdir(root, { recursive: true });
    const file = join(root, 'projects-location.json');
    await writeFile(state === 'previous' ? file + '.previous' : file, state === 'corrupt' ? '{' : preference);
  }
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'electron') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(electron) };
    },
  });
  process.argv.push('--open-project', 'unconsumed', '--open-canvas=first');
  const { calls, release } = await import('electron');
  await import('../dist/main.mjs');
  assert.deepEqual(calls.splice(0), ['open-file', 'open-url', 'second-instance']);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const [win] = calls;
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.popup().action, 'deny');
  const html = decodeURIComponent(win.url);
  assert.ok(html.includes('library.invalid/retry'));
  if (state === 'corrupt') assert.ok(!html.includes('library.invalid/back'));
  else assert.ok(html.includes('library.invalid/back') && html.includes('synthetic &amp; ' + name));
  if (state === 'partial') {
    assert.ok(html.includes(copy['en-US'].legacy));
    assert.ok(!html.includes('library.invalid/locate'));
  }
  if (state === 'previous') assert.ok(html.includes('previous setting'));
  if (state === 'replaced') assert.deepEqual(await readdir(dir), []);
  else await assert.rejects(stat(dir), { code: 'ENOENT' });
  let denied = 0;
  for (const url of ['https://untrusted.invalid/', 'https://library.invalid/locate?path=elsewhere', 'https://library.invalid/retry']) {
    win.webContents.emit('will-navigate', { url, preventDefault() { denied++; } });
  }
  assert.equal(denied, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(1), [['relaunch', ...process.argv.slice(1)], 'exit']);
}

if (process.argv[2]) {
  const home = await mkdtemp(join(tmpdir(), 'library-boot-'));
  try {
    await check(process.argv[2], home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  for (const state of ['missing', 'replaced', 'corrupt', 'previous', 'partial']) {
    execFileSync(process.execPath, [import.meta.filename, state], { stdio: 'inherit', timeout: 20000 });
    console.log('Recovery passed:', state);
  }
}
