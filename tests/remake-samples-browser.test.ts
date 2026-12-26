import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { creationFailure } from '../web/src/i18n/creation-failure.ts';
import { zhRemakeInput } from '../web/src/i18n/remake-input.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const markers = ['MOCK_KEY_MARKER', '/fixture/private/input.txt', 'PROMPT_MARKER'];
const failedResponse = {
  status: 500, contentType: 'application/json',
  body: JSON.stringify({ error: markers.join(' '), code: 'UNKNOWN_MARKER' }),
};

async function openStudio(context: TestContext) {
  const executablePath = process.env.CHROME_PATH;
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    context.skip('Requires CHROME_PATH and a built web UI');
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'remake-covers-'));
  const fixture = manageOpenDesignFixture(context, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, PATH: '/usr/bin:/bin', OPENTV_TELEMETRY: '0',
    OPENTV_VELA_BIN: path.join(home, 'no-vela'),
  });
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const studio = await createServer({
    port: 0, host: '127.0.0.1', webDistDir, enableWatcher: false, writeRuntimeState: false,
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'),
  });
  fixture.trackStudio(studio);
  const { url } = await studio.listen();
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.setCacheEnabled(false);
  return { page, url };
}

test('remake keeps independent source drafts through navigation, failure and successful analysis', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(8000);
  let succeed = false;
  let knownError = false;
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.url().endsWith('/regenerate-suggestions')) return void request.respond(failedResponse);
    if (request.url().endsWith('/api/remake/adapt/analyze')) {
      if (!succeed) return void request.respond(knownError ? {
        ...failedResponse, body: JSON.stringify({ code: 'VIDEO_TOO_LONG', error: markers.join(' ') }),
      } : failedResponse);
      const analysis = {
        id: 'draft-test', sourceKind: 'story', sourceTitle: 'Title', aspectRatio: '9:16',
        characters: [], relationships: [], beats: [], suggestions: [], viralFormula: {},
      };
      return void request.respond({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ analysis }),
      });
    }
    if (request.url().startsWith(url + '/') || request.url().startsWith('data:')) return void request.continue();
    void request.abort();
  });
  const tab = (name: string) => page.locator('::-p-aria(' + name + '[role="tab"])').click();
  const value = (selector: string) => page.$eval(selector, el => (el as HTMLInputElement).value);
  const link = '[data-testid="adapt-link-input"]';
  const title = '.adp-story-title';
  const story = '[data-testid="adapt-story-input"]';
  const submit = '[data-testid="adapt-analyze-btn"]:enabled';
  const body = 'A lighthouse keeper finds a letter from tomorrow.';
  await page.goto(url + '/remake?lang=zh');
  await page.locator(link).fill('share https://example.org/movie');
  await tab('短篇故事');
  await page.locator(title).fill('Title');
  await page.locator(story).fill(body);
  await page.locator('a[href="/assets"]').click();
  await page.waitForFunction(() => location.pathname === '/assets');
  await page.goBack();
  await page.waitForSelector(story);
  assert.equal(await value(title), 'Title');
  assert.equal(await value(story), body);
  await Promise.all([
    page.waitForResponse(res => res.url().endsWith('/api/remake/adapt/analyze') && res.status() === 500),
    page.click(submit),
  ]);
  await page.waitForSelector(submit);
  await checkFailure(page, creationFailure['zh-CN'].analysis, true);
  for (const locale of locales.slice(1)) {
    await page.goto(url + '/remake?lang=' + locale);
    await page.locator(submit).click();
    await checkFailure(page, creationFailure[locale].analysis, true);
  }
  knownError = true;
  await page.goto(url + '/remake?lang=zh');
  await page.locator(submit).click();
  await checkFailure(page, zhRemakeInput.linkErrors.VIDEO_TOO_LONG, true);
  await page.reload();
  await page.waitForSelector(story);
  assert.equal(await value(story), body);
  assert.equal(await value(title), 'Title');
  await page.click('[data-testid="adapt-clear-draft"]');
  await page.locator('[data-testid="adapt-clear-dialog-cancel"]').click();
  assert.equal(await value(story), body);
  succeed = true;
  await page.click(submit);
  await page.locator('[data-testid="adapt-regenerate-btn"]').click();
  await checkFailure(page, creationFailure['zh-CN'].analysis, false);
  await page.locator('[data-testid="adapt-back-to-hub"]').click();
  await page.waitForSelector(story);
  assert.equal(await value(title), '');
  assert.equal(await value(story), '');
  await tab('视频链接');
  assert.equal(await value(link), 'share https://example.org/movie');
});

test('examples protect user drafts and restore paired story fields', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(6000);
  const value = (selector: string) => page.$eval(selector, el => (el as HTMLInputElement).value);
  const home = '[data-testid="home-composer-input"]';
  const pills = '.otv-composer-query-pill[aria-pressed]';
  const pill = async (i: number) => {
    await page.waitForSelector(pills);
    await (await page.$$(pills))[i].click();
  };
  const click = (text: string) => page.locator('::-p-text(' + text + ')').click();
  const undo = async () => {
    await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
    await page.keyboard.press('z');
    await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
  };
  await page.goto(url + '/?lang=zh');
  await pill(0);
  const sample = await value(home);
  assert.ok(sample.length);
  await pill(1);
  assert.notEqual(await value(home), sample);
  await page.locator(home).fill('My draft');
  await pill(0);
  await page.waitForSelector('[role="menu"]');
  await page.keyboard.press('Escape');
  assert.equal(await value(home), 'My draft');
  await pill(0);
  await click('追加到末尾');
  assert.equal(await value(home), 'My draft\n' + sample);
  await click('撤销追加');
  await pill(0);
  await click('替换内容');
  await pill(1);
  await page.focus(home);
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await undo();
  assert.notEqual(await value(home), 'My draft');
  await undo();
  assert.equal(await value(home), 'My draft');
  await page.goto(url + '/remake?lang=zh');
  await page.locator('::-p-aria(短篇故事[role="tab"])').click();
  const title = '.adp-story-title';
  const body = '.adp-story-text';
  await page.locator(title).fill('Title only');
  await pill(0);
  await page.waitForSelector('[data-testid="adapt-example-preview"]');
  await page.keyboard.press('Escape');
  assert.equal(await value(title), 'Title only');
  assert.equal(await value(body), '');
  await page.locator(body).fill('Original story');
  await pill(0);
  await page.locator('[data-testid="adapt-example-preview-confirm"]').click();
  const firstStory = await value(body);
  await pill(1);
  assert.notEqual(await value(body), firstStory);
  assert.ok(await value(body));
  assert.equal(await page.$('::-p-aria(撤销替换[role="button"])'), null);
  await page.focus(body);
  await undo();
  assert.equal(await value(title), 'Title only');
  assert.equal(await value(body), 'Original story');
  await page.reload();
  await page.waitForSelector(title);
  assert.equal(await value(body), 'Original story');
});

test('remake has three sources and previews a paste without any installer or paid analysis', async t => {
  const studio = await openStudio(t);
  if (!studio) return;
  const { page, url } = studio;
  page.setDefaultTimeout(7000);
  const input = '[data-testid="adapt-link-input"]';
  const button = '[data-testid="adapt-analyze-btn"]';
  const actions: string[] = [];
  let samples = 0;
  let charged = '';
  await page.setRequestInterception(true);
  page.on('request', req => {
    const route = req.url().split('/api/remake/')[1];
    const reply = (data: object, status = 200) => req.respond({
      status, body: JSON.stringify(data), contentType: 'application/json',
    });
    if (route === 'samples') samples++;
    if (route === 'adapt/link-tool') actions.push('unexpected-setup');
    if (route === 'adapt/link-preview') {
      actions.push('preview');
      if (req.postData()?.includes('blocked')) return void reply({ code: 'VIDEO_RESTRICTED' }, 422);
      return void reply({ id: 'test-receipt', title: 'First episode', durationSec: 196.952 });
    }
    if (route === 'adapt/analyze') {
      actions.push('analyze');
      charged = req.postData() ?? '';
      return void reply({ code: 'PREVIEW_EXPIRED', error: 'expired' }, 422);
    }
    if (req.url().startsWith(url + '/') || req.url().startsWith('data:')) return void req.continue();
    void req.abort();
  });
  await page.goto(url + '/remake?lang=zh');
  await page.waitForSelector(input);
  assert.deepEqual(await page.$$eval('.adp-composer [role="tab"]', tabs =>
    tabs.map(tab => tab.textContent?.trim())), ['视频链接', '本地视频', '短篇故事']);
  assert.equal(await page.$eval('.adp-composer [role="tab"][aria-selected="true"]', tab => tab.textContent?.trim()), '视频链接');
  assert.equal(await page.$eval('.adp-hub-sub', el => el.textContent?.trim()), '粘贴一条爆款短剧链接，AI 帮你拆解剧情、重构角色，创作属于你的短剧。');
  await page.$eval(input, el => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(el, 'share https://b23.tv/watch');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
  });
  await page.waitForSelector('[data-testid="adapt-link-preview"]');
  assert.match(await page.$eval('[data-testid="adapt-link-preview"]', el => el.textContent), /First episode.*03:17/);
  assert.deepEqual(actions, ['preview']);
  await page.click(button);
  await page.waitForFunction(() => document.body.innerText.includes('视频预览已过期'));
  assert.equal(JSON.parse(charged).previewId, 'test-receipt');
  assert.equal(JSON.parse(charged).videoUrl, 'https://b23.tv/watch');
  await page.locator(input).fill('https://example.org/blocked.mp4');
  await page.click(button);
  await page.waitForFunction(() => document.body.innerText.includes('平台限制访问'));
  assert.deepEqual(actions, ['preview', 'analyze', 'preview']);
  assert.equal(samples, 0);
  assert.equal(await page.$('#adp-samples-title'), null);
});

async function checkFailure(page: import('puppeteer-core').Page, summary: string, hasStatus: boolean) {
  await page.waitForFunction(text => document.body.innerText.includes(text), {}, summary);
  const dom = await page.content();
  for (const marker of [...markers, 'UNKNOWN_MARKER']) assert.ok(!dom.includes(marker), marker);
  if (!hasStatus) {
    assert.equal(await page.$('details'), null);
  } else {
    const details = await page.waitForSelector('details');
    assert.equal(await details?.$eval('div', el => el.textContent), 'HTTP 500');
  }
}

for (const starter of [false, true]) {
  test('home retains ' + (starter ? 'edited examples' : 'typed prompts') + ' when storage is full', async context => {
    const studio = await openStudio(context);
    if (!studio) return;
    const { page, url } = studio;
    const home = '[data-testid="home-composer-input"]';
    await page.goto(url + '/?lang=zh');
    await page.waitForSelector(home + '[data-draft-ready="true"]');
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.includes('homeDraft')) throw new DOMException('full', 'QuotaExceededError');
        write.call(this, key, value);
      };
    });
    if (starter) await page.locator('.otv-composer-query-pill[aria-pressed]').click();
    const value = () => page.$eval(home, el => (el as HTMLTextAreaElement).value);
    if (starter) assert.ok(await value());
    await page.focus(home);
    await page.keyboard.sendCharacter('At sunrise');
    const draft = await value();
    assert.ok(draft.includes('At sunrise'));
    await page.locator('a[href="/assets"]').click();
    await page.waitForSelector(home, { hidden: true });
    await page.goBack();
    await page.waitForSelector(home);
    assert.equal(await value(), draft);
  });
}

test('featured template failures explain the next step and show only bounded details', async context => {
  const studio = await openStudio(context);
  if (!studio) return;
  const { page, url } = studio;
  let offline = false;
  await page.setRequestInterception(true);
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/templates') return void request.respond({
      contentType: 'application/json',
      body: JSON.stringify({ templates: [{
        id: 'tpl-test', name: 'Example', category: 'short-drama', description: 'Example', aspectRatio: '9:16',
        source: 'prism', featured: true, creationPrompt: 'A lighthouse', nodes: [], edges: [], tags: [], nodeCount: 0,
      }, {
        id: 'custom-test', name: 'Custom', builtin: false, nodes: [], edges: [], tags: [], nodeCount: 0,
      }] }),
    });
    if (['/api/projects', '/api/projects/from-template'].includes(pathname) && request.method() === 'POST') {
      if (offline) return void request.abort();
      return void request.respond(failedResponse);
    }
    if (request.url().startsWith(url + '/') || request.url().startsWith('data:')) return void request.continue();
    void request.abort();
  });
  for (const locale of locales) {
    await page.goto(url + '/?lang=' + locale);
    await page.locator('[data-testid="home-poster-tpl-test"]').click();
    await page.locator('[data-testid="use-preview-template"]').click();
    await checkFailure(page, creationFailure[locale].template, true);
  }
  offline = true;
  await page.goto(url + '/?lang=zh');
  await page.locator('[data-testid="home-poster-tpl-test"]').click();
  await page.locator('[data-testid="use-preview-template"]').click();
  await checkFailure(page, creationFailure['zh-CN'].template, false);
  offline = false;
  await page.goto(url + '/featured?lang=zh');
  await page.locator('[data-testid="remix-template-custom-test"]').click();
  await checkFailure(page, creationFailure['zh-CN'].template, false);
});
