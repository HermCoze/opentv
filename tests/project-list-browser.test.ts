import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

async function fixture(t: TestContext, restricted = false) {
  const executablePath = resolveChromeBinary();
  if (!executablePath) return t.skip('Requires Chrome');
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-list-'));
  const projectsDir = path.join(root, 'projects');
  const handle = await createServer({
    canAccessProject: restricted ? () => true : undefined,
    projectsDir, configPath: path.join(root, 'config.json'), webDistDir: path.resolve('web/dist'),
    prismCatalog: { env: 'off' }, enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const { project } = await handle.store.createProject({ id: 'intact', name: 'First cut' });
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  let requests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/projects' && request.method() === 'GET' && ++requests === 1) {
      void request.respond({ status: 503, body: '{}' });
    } else void request.continue();
  });
  const notice = '[data-testid="project-list-notice"]';
  const retry = notice + ' button';
  const card = '[data-testid="project-card-intact"]';
  const body = () => page.evaluate(() => document.body.innerText);
  return { handle, page, url, project, projectsDir, notice, retry, card, body, requests: () => requests };
}

test('project listing recovers from 503 and distinguishes partial, filtered and empty results', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { handle, page, url, project, projectsDir, notice, retry, card, body, requests } = setup;
  await page.goto(url + '/?lang=en-US');
  await page.waitForSelector(retry);
  assert.match(await body(), /Could not load projects/);
  assert.equal(await page.$('.otv-home-hero-grid ' + notice), null);
  await page.click('[data-testid="nav-projects"]');
  await page.waitForSelector('.otv-search-wrap input');
  assert.doesNotMatch(await body(), /No local projects yet/);
  await page.waitForSelector(retry);
  assert.match(await body(), /Could not load projects/);
  assert.match(await body(), /Retry/);
  assert.ok((await body()).includes(projectsDir));
  await page.click(retry);
  await page.waitForSelector(card);
  assert.equal(await page.$(notice), null);
  assert.equal(requests(), 2);
  await page.type('.otv-search-wrap input', 'no-such-title');
  assert.match(await body(), /No matching projects/);
  const broken = await handle.store.createProject({ id: 'broken', name: 'Broken' });
  await writeFile(path.join(broken.project.rootDir, 'project.json'), '{');
  await page.goto(url + '/?lang=en-US');
  await page.waitForSelector(notice);
  assert.match(await page.$eval(notice, el => el.textContent), /Damaged project metadata/);
  assert.equal(await page.$('.otv-home-hero-grid ' + notice), null);
  assert.match(await page.$eval('.otv-home-hero-grid .otv-recent-project', el => el.textContent), /First cut/);
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(window, '__OPENTV_DESKTOP__', { value: {
      storage: async (command: string, group: string) => {
        document.body.dataset.storageAction = command + '/' + group;
        return [];
      },
    } });
  });
  await page.goto(url + '/projects?lang=en-US');
  await page.waitForSelector(notice);
  assert.ok(await page.$(card));
  assert.match(await body(), /Damaged project metadata/);
  await page.click(notice + ' button:last-child');
  assert.equal(await page.evaluate(() => document.body.dataset.storageAction), 'reveal/projects');
  await rm(project.rootDir, { recursive: true });
  await page.click(retry);
  await page.waitForSelector(card, { hidden: true });
  await page.waitForSelector(retry);
  assert.doesNotMatch(await body(), /No local projects yet/);
  await rm(broken.project.rootDir, { recursive: true });
  await page.click(retry);
  await page.waitForFunction(() => document.body.innerText.includes('No local projects yet'));
  assert.equal(await page.$(notice), null);
});

test('restricted list failure hides host paths and retry isolates a string cost', async t => {
  const setup = await fixture(t, true);
  if (!setup) return;
  const { handle, page, url, projectsDir, notice, retry, card, body } = setup;
  const { project } = await handle.store.createProject({ id: 'bad-cost', name: 'Invalid cost' });
  await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify({ ...project, totalCostUsd: '1.5' }));
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(window, '__OPENTV_DESKTOP__', { value: { storage: async () => [] } });
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto(url + '/projects?lang=en-US', { waitUntil: 'networkidle2' });
  await page.waitForSelector(retry);
  assert.match(await body(), /Could not load projects/);
  assert.ok(!(await body()).includes(path.dirname(projectsDir)));
  assert.equal(await page.$(notice + ' code'), null);
  assert.equal((await page.$$(retry)).length, 1);
  await page.click(retry);
  await page.waitForSelector(card);
  assert.match(await page.$eval(card, el => el.textContent), /First cut/);
  assert.equal(await page.$('[data-testid="project-card-bad-cost"]'), null);
  const warning = await page.$eval(notice, el => el.textContent);
  assert.match(warning, /Invalid or unsupported project format/);
  assert.ok(!warning.includes(path.dirname(projectsDir)));
  assert.equal((await page.$$(retry)).length, 1);
  assert.deepEqual(errors, []);
});

test('an object aspect ratio leaves healthy and legacy cards available without a route error', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { handle, page, url, notice, retry, card } = setup;
  const { project } = await handle.store.createProject({ id: 'bad-ratio', name: 'Bad ratio' });
  await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify({ ...project, aspectRatio: { bad: true } }));
  const { project: legacy } = await handle.store.createProject({ id: 'legacy', name: 'Legacy' });
  await writeFile(path.join(legacy.rootDir, 'project.json'), JSON.stringify({
    id: legacy.id, name: legacy.name, updatedAt: legacy.updatedAt,
  }));
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => {
    if (/#31\b|Objects are not valid as a React child/.test(message.text())) errors.push(message.text());
  });
  await page.goto(url + '/projects?lang=en-US', { waitUntil: 'networkidle2' });
  await page.waitForSelector(retry);
  await page.click(retry);
  await page.waitForSelector(card);
  assert.match(await page.$eval(notice, el => el.textContent), /Invalid or unsupported project format/);
  assert.match(await page.$eval(card, el => el.textContent), /First cut/);
  assert.ok(await page.$('[data-testid="project-card-legacy"]'));
  assert.equal(await page.$('[data-testid="project-card-bad-ratio"], .otv-route-error'), null);
  await page.click(card + ' .otv-project-open');
  await page.waitForFunction(() => location.pathname.startsWith('/projects/intact/canvas'));
  assert.deepEqual(errors, []);
});
