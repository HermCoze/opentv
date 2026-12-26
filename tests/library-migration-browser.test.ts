import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createMaintenance } from '../desktop/src/maintenance.ts';
import { confirmLibrary, manageLibrary, prepareLibrary, type Options } from '../desktop/src/libraryService.ts';
import { requireProjectsLocation } from '../server/projects/location.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import type { LibraryCommand, LibraryResult } from '../shared/library-contract.ts';
import type { MigrationStatus } from '../shared/library-migration.ts';
import common from '../shared/library-text.json' with { type: 'json' };
import copy from '../web/src/i18n/library-migration.json' with { type: 'json' };
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { createServer } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const selector = (id: string) => '[data-testid="' + id + '"]';

test('library migration previews, cancellation, recovery choices and restart results on narrow desktop screens', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath) return t.skip('Requires Chrome');
  const home = await realpath(await mkdtemp(join(os.tmpdir(), 'migration-ui-')));
  t.mock.method(os, 'homedir', () => home);
  const fixture = manageOpenDesignFixture(t, home);
  const env = { HOME: home, USERPROFILE: home, OPENTV_HOME: join(home, '.opentv'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off', PATH: '', SystemRoot: rawProcessEnv().SystemRoot };
  fixture.setEnvironment(env);
  const studio = await createServer({
    projectsDir: join(home, 'fixtures'), configPath: join(home, 'config.json'), webDistDir: resolve('web/dist'),
    prismCatalog: { env: 'off' }, enableWatcher: false, writeRuntimeState: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const settings = url + '/settings/general';
  const web = await browser.newPage();
  await web.goto(settings);
  await web.waitForSelector(selector('settings-modal'));
  assert.equal(await web.$(selector('library-migrate')), null);
  await web.close();

  const from = 'C:\\Studio\\OpenTVProjects';
  const to = 'D:\\Studio Projects\\OpenTV\\Documentaries and archive footage\\2026';
  const id = randomUUID();
  const item = { id, from, to };
  const GiB = 2 ** 30;
  for (const [locale, exerciseEngine] of [['zh-CN', false], ['en-US', true]] as const) {
    const t = copy[locale];
    const labels = common[locale];
    await studio.providers.updateUserSettings({ locale, theme: 'light' });
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.setViewport({ width: 520, height: 710 });
    let status: MigrationStatus = { pending: [] };
    let attempt = 0;
    let cancel: () => void;
    let override = true;
    const opened = new EventEmitter();
    let real: ((command: LibraryCommand) => Promise<LibraryResult>) | undefined;
    await page.exposeFunction('libraryRequest', async (command: LibraryCommand): Promise<LibraryResult> => {
      if (real) return real(command);
      switch (command.action) {
        case 'info': return { info: { dir: from, source: override ? 'env' : 'default', free: 2 * GiB } };
        case 'copyStatus': return { migration: status };
        case 'copyPlan': return { preview: { ...item, projects: 12, files: 1879, links: 2, bytes: 16 * GiB,
          required: 17 * GiB, free: 128 * GiB, conflicts: ['desktop.ini'],
          problems: attempt++ ? [] : [{ code: 'asset', file: 'film/canvas.json', missing: 'film/assets/shot.mov' },
            { code: 'futureError', file: 'film/take.wav' }] } };
        case 'copyProgress': return { progress: { phase: 'copying', bytes: 6 * GiB, total: 16 * GiB, reused: 0 } };
        case 'start':
          assert.equal(command.id, id);
          await new Promise<void>(resolve => { cancel = resolve; });
          status = { pending: [{ ...item, actions: ['resume', 'abandon', 'forget'] }] };
          return { outcome: { status: 'cancelled', problems: [] } };
        case 'copyCancel': cancel(); return {};
        case 'resume': case 'abandon': case 'forget':
          assert.equal(command.id, id);
          status = { pending: [] };
          return { outcome: { status: command.action === 'resume' ? 'pendingRestart'
            : command.action === 'abandon' ? 'abandoned' : 'forgotten', retained: true, problems: [] } };
        case 'openPrevious': opened.emit('open', command.id); return {};
        case 'copyDismiss': status = { pending: status.pending }; return {};
        default: throw new Error('Unexpected command');
      }
    });
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'win32', library: { manage: (command: unknown) => Reflect.get(window, 'libraryRequest')(command) },
        storage: async () => [{ group: 'projects', bytes: 16 * 2 ** 30, available: true, partial: false, reclaimable: 0 }],
      } });
    });
    const click = (id: string) => page.locator(selector(id)).click();
    const title = (label: string) => page.waitForFunction((sel, expected) => document.querySelector(sel)?.textContent === expected,
      {}, selector('migration-title'), label);
    const body = () => page.$eval(selector('migration-dialog'), el => el.textContent);
    async function shot(name: string) {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations === 1)
          .map(a => a.finished.catch(() => 'cancelled')));
      });
      const overflow = await page.$$eval('.otv-copy, .otv-copy *, [data-testid="library-storage"]',
        nodes => nodes.filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map(n => n.className));
      assert.deepEqual(overflow, []);
      if (browserTestConfig.screenshots) await page.screenshot({
        path: join(browserTestConfig.screenshots, locale + '-' + name + '.png'),
      });
    }
    await page.goto(settings);
    await page.waitForFunction(() => document.body.innerText.includes('OPENTV_PROJECTS_DIR'));
    assert.equal(await page.$(selector('library-migrate')), null);
    override = false;
    await page.reload();
    await page.waitForSelector(selector('library-migrate'));
    await page.$eval(selector('library-migrate'), n => n.scrollIntoView({ block: 'center' }));
    assert.ok((await page.$eval(selector('library-storage'), el => el.textContent)).includes(labels.change));
    await shot('settings');
    await click('library-migrate');
    await title(t.preview);
    assert.equal(await page.$(selector('migration-start')), null);
    for (const value of ['film/canvas.json', 'film/assets/shot.mov', t.fallback, 'film/take.wav']) assert.ok((await body()).includes(value));
    await shot('blocked');
    await click('migration-choose');
    await page.waitForSelector(selector('migration-start'));
    for (const value of [from, to, '12', '16 GiB', '17 GiB', '128 GiB', 'desktop.ini', t.linked, t.keep, t.pause]) assert.ok((await body()).includes(value));
    await shot('preview');
    await click('migration-start');
    await title(t.copying);
    await page.keyboard.press('Escape');
    assert.ok((await body()).includes('37%'));
    await shot('progress');
    await click('migration-cancel');
    await title(t.cancelled);
    await click('migration-close');
    await page.reload();
    await title(labels.pending);
    await shot('pending');
    await click('migration-resume');
    assert.ok((await body()).includes(t.keep));
    await click('migration-confirm');
    await title(t.restarting);
    status = { pending: [], last: { copy: id, result: 'completed', previous: from } };
    await page.reload();
    await title(t.completed);
    await shot('completed');
    // The request crosses from the page to Node after the click resolves.
    const request = once(opened, 'open', { signal: AbortSignal.timeout(12000) });
    await click('migration-open');
    assert.deepEqual(await request, [id]);
    await click('migration-close');
    await page.reload();
    await page.waitForSelector(selector('library-migrate'));
    assert.equal(await page.$(selector('migration-dialog')), null);
    status = { pending: [{ ...item, actions: ['abandon', 'forget'] }],
      last: { copy: id, result: 'rolledBack', reason: { code: 'changed', file: 'film/assets/shot.mov' } } };
    await page.reload();
    await title(t.rolledBack);
    assert.ok((await body()).includes(t.changed));
    assert.equal(await page.$(selector('migration-resume')), null);
    await shot('rollback');
    await click('migration-abandon');
    assert.ok((await body()).includes(t.confirmAbandon));
    await click('migration-confirm');
    await title(t.abandoned);
    assert.ok((await body()).includes(t.kept));
    status = { pending: [{ ...item, actions: ['forget'], problem: { code: 'library_missing' } }] };
    await page.reload();
    await title(labels.pending);
    assert.equal(await page.$(selector('migration-abandon')), null);
    await click('migration-forget');
    assert.ok((await body()).includes(t.confirmForget));
    await click('migration-confirm');
    await title(t.forgotten);

    if (exerciseEngine) {
      const location = requireProjectsLocation(env);
      const target = join(home, 'new library');
      const project = join(location.dir, 'film');
      await mkdir(project, { recursive: true });
      await mkdir(target);
      await writeFile(join(project, 'project.json'), JSON.stringify({ id: 'film', name: 'Film', updatedAt: new Date().toISOString(),
        rootDir: project, canvases: [{ id: 'one', file: 'one.canvas.json' }] }));
      await writeFile(join(project, 'one.canvas.json'), JSON.stringify({ id: 'one', projectId: 'film', nodes: [], edges: [] }));
      const snapshot = async () => Promise.all((await readdir(project)).sort().map(name => readFile(join(project, name), 'utf8')));
      const before = await snapshot();
      let relaunched = false;
      const options: Options = {
        env, maintenance: createMaintenance(), protectedDirs: [], trusted: () => true, pick: async () => target,
        detect: async () => 'fixed', save: work => work(), checkDrafts() {}, relaunch() { relaunched = true; },
        async restore() {}, sidecar: { async quiesce() {
          return { state: 'idle', async resume() {}, async stopForSwitch() { return true; } };
        } },
      };
      let owner = {};
      real = command => manageLibrary(requireProjectsLocation(env), owner, command, options);
      await page.reload();
      await click('library-migrate');
      await click('migration-start');
      await title(t.restarting);
      assert.ok(relaunched);
      await confirmLibrary(await prepareLibrary(location.configPath, env), env);
      owner = {};
      await page.reload();
      await title(t.completed);
      assert.equal(requireProjectsLocation(env).dir, target);
      assert.deepEqual(await snapshot(), before);
    }
    await page.close();
  }
});
