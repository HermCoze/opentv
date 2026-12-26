import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eventBus } from '../server/events.ts';
import { createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

test('hidden standalone home receives studio:open while host chrome and remake release SSE', async t => {
  const chrome = resolveChromeBinary();
  if (!chrome || !existsSync('web/dist/index.html')) return t.skip('Requires Chrome and built web/dist');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-root-visibility-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), webDistDir: path.resolve('web/dist'),
    prismCatalog: { env: 'off' }, enableWatcher: false, writeRuntimeState: false,
  });
  const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox'] });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const other = await browser.newPage();
  const timeout = { timeout: 7000 };
  const subscribers = (count: number) => t.waitFor(() => assert.equal(eventBus.subscriberCount, count), timeout);
  for (const route of ['/', '/?hostChrome=1', '/remake']) {
    const page = await browser.newPage();
    await page.goto(url + route, { waitUntil: 'domcontentloaded' });
    await subscribers(1);
    await other.bringToFront();
    await t.waitFor(async () => assert.equal(await page.evaluate(() => document.hidden), true), timeout);
    if (route === '/') {
      eventBus.emitType('studio:open', { payload: { view: 'projects' } });
      await t.waitFor(() => assert.equal(new URL(page.url()).pathname, '/projects'), timeout);
    } else {
      await subscribers(0);
      await page.bringToFront();
      await subscribers(1);
    }
    await page.close();
    await subscribers(0);
  }
});
