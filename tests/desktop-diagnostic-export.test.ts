import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';

test('diagnostic export loads on demand, handles a missing chunk before prompting, and retries safely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'Open TV diagnostics '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, '诊断 export.zip');
  const electron = 'data:text/javascript,' + encodeURIComponent(`
    import { EventEmitter } from 'node:events';
    export const app = Object.assign(new EventEmitter(), { whenReady: async () => {}, getVersion: () => '1.0.0' });
    export const crashReporter = { start() {} };
    export const dialog = {}, powerMonitor = {}, shell = {};
    export const session = { defaultSession: { fetch: async () => new Response(null, { status: 200 }) } };
  `);
  let imports = 0, archives = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/diagnostic-archive.ts')) archives++;
      if (specifier === 'electron') return { shortCircuit: true, url: electron };
      if (specifier.endsWith('/diagnostic-export.ts') && ++imports === 1) throw new Error('missing chunk');
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { app, dialog } = await import(electron);
  // Root-only test runs do not install Electron. Resolve the shell under the mock above.
  const { startDiagnostics } = await import(new URL('../desktop/src/observability.ts', import.meta.url).href);
  // macOS resolves the ShipIt log under Electron's home before loading the exporter.
  app.getPath = () => root;
  const calls: string[] = [];
  dialog.showErrorBox = (_title: string, message: string) => calls.push(message);
  dialog.showMessageBox = async (options: { defaultId: number; cancelId: number; buttons: string[] }) => {
    calls.push(options.buttons[options.defaultId]);
    assert.equal(options.cancelId, 2);
    return { response: options.defaultId };
  };
  dialog.showSaveDialog = async () => { calls.push('save'); return { filePath: file, canceled: false }; };
  const diagnostics = startDiagnostics({
    logs: root, crashDumps: root, config: join(root, 'config.json'), dist: root, channel: 'stable',
    locale: () => 'en-US', window: () => null, stopping: () => false,
    archive: async () => { calls.push('sidecar'); throw new Error('offline'); },
  });
  t.after(() => app.emit('will-quit'));
  await writeFile(join(root, 'crash.dmp'), 'MDMPprivate');
  assert.equal(imports, 0);
  await diagnostics.exportArchive();
  assert.deepEqual(calls, ['Unable to save diagnostics.']);
  const save = dialog.showSaveDialog;
  dialog.showSaveDialog = async () => ({ canceled: true });
  await diagnostics.exportArchive();
  assert.deepEqual(calls.splice(1), ['Redacted only']);
  assert.equal(archives, 0);
  dialog.showSaveDialog = save;
  await Promise.all([diagnostics.exportArchive(), diagnostics.exportArchive()]);
  assert.deepEqual(calls.slice(1), ['Redacted only', 'save', 'sidecar']);
  assert.equal(archives, 1);
  const zip = await JSZip.loadAsync(await readFile(file));
  assert.equal(zip.file('crashes/1.dmp'), null);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  assert.deepEqual(manifest.errors, ['sidecar_unavailable']);
  assert.equal(manifest.incidentId, diagnostics.incidentId);
});
