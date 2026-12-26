import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { confirmedShortfall, previewDirectorFunding } from '../server/agents/director-funding.ts';
import { empty, fundingFixture } from './director-funding-fixture.ts';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';

test('only an explicit, current shortfall for this model and workspace blocks a turn', () => {
  const blocked = (patch: object) => confirmedShortfall({ ...empty, ...patch }, 'studio', 'director');
  assert.ok(blocked({}));
  assert.ok(blocked({ balanceUsd: '-0.02' }));
  for (const field of Object.keys(empty)) assert.equal(blocked({ [field]: undefined }), false, field);
  for (const patch of [
    { balanceUsd: '0.0001' }, { balanceUsd: '' }, { workspaceId: 'other' }, { modelId: 'other' },
    { funding: 'coding_plan' }, { fundingCheck: 'available' }, { taskCheck: 'ready' },
    { taskCheck: 'requires_recovery' }, { fundingSnapshot: { validUntil: '2020-01-01T00:00:00Z' } },
  ]) assert.equal(blocked(patch), false);
});

test('an explicit platform model checks funds even when the catalog takes over 800 ms', async t => {
  const { handle, upstream, queries } = await fundingFixture(t);
  upstream.slowCatalog = true;
  const start = performance.now();
  const result = await previewDirectorFunding(handle.providers, true, 'opendesign:director', true);
  t.diagnostic('elapsed ms=' + (performance.now() - start).toFixed(1) + ', checks=' + queries.length);
  assert.equal(result.blocked, true);
  assert.equal(queries.length, 1);
});

test('automatic selection reuses the scoped picker catalog when Link slows down', async t => {
  const { handle, upstream, queries } = await fundingFixture(t);
  await handle.providers.listModels({ providerId: 'opendesign-account', modality: 'text' });
  upstream.slowCatalog = true;
  const result = await previewDirectorFunding(handle.providers, true, 'default', true);
  assert.equal(result.blocked, true);
  assert.match(queries.at(-1)!, /modelId=director$/);
});

test('funding follows the current route on every send', async t => {
  const { home, handle, apiUrl, queries, workspaces, upstream } = await fundingFixture(t);
  const providers = handle.providers;
  const preview = (model = 'director', scope?: string) =>
    previewDirectorFunding(providers, true, 'opendesign:' + model, true, scope);
  const automatic = () => previewDirectorFunding(providers, true, 'default', true);
  assert.ok((await automatic()).blocked);
  assert.ok((await preview()).blocked);
  await t.test('switching model ignores the prior model shortfall', async () => {
    assert.equal((await preview('second')).blocked, false);
    assert.match(queries.at(-1)!, /modelId=second$/);
  });
  await t.test('switching account rejects the previous account scope', async () => {
    const prior = (await providers.getAccountStatus()).accountScope;
    assert.ok(prior);
    await writeFile(path.join(home, '.amr', 'config.json'), JSON.stringify({
      profiles: { prod: { controlKey: 'second', runtimeKey: 'second-runtime', user: { id: 'other' }, apiUrl, linkUrl: apiUrl } },
    }));
    upstream.defaultModel = 'second-account';
    const current = await providers.getAccountStatus(true);
    assert.notEqual(current.accountScope, prior);
    const count = queries.length;
    assert.equal((await preview('director', prior)).blocked, false);
    assert.equal(queries.length, count);
    assert.ok((await preview('director', current.accountScope)).blocked);
    assert.equal((await automatic()).blocked, false);
    assert.match(queries.at(-1)!, /modelId=second-account$/);
  });
  await t.test('switching workspace ignores the prior workspace shortfall', async () => {
    upstream.defaultModel = 'second-workspace';
    workspaces.push({ ...workspaces[0], workspaceId: 'other', isDefault: false });
    const current = await providers.setActiveOpenDesignWorkspace('other');
    assert.equal(current.workspaceId, 'other');
    assert.equal((await preview('director', current.accountScope)).blocked, false);
    assert.equal((await automatic()).blocked, false);
    assert.match(queries.at(-1)!, /modelId=second-workspace$/);
    assert.match(queries.at(-1)!, /workspaces\/other\/billing/);
  });
});

test('the 800 ms deadline releases a stalled funding lookup', async t => {
  const { handle } = await fundingFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookup = Promise.withResolvers<never>();
  t.mock.method(handle.providers, 'getAgentLinkProfile', () => lookup.promise);
  const pending = previewDirectorFunding(handle.providers, true, 'opendesign:director', true);
  t.mock.timers.tick(800);
  assert.equal((await pending).blocked, false);
});

test('director admission and session API work without a browser or built UI', async t => {
  const { home, handle, url, upstream, queries } = await fundingFixture(t);
  for (upstream.mode of ['failure', 'timeout']) {
    assert.equal((await previewDirectorFunding(handle.providers, true, 'opendesign:director', true)).blocked, false);
  }
  assert.equal(queries.length, 2);
  upstream.mode = 'empty';
  assert.equal((await previewDirectorFunding(handle.providers, true, 'byok:custom:director', true)).blocked, false);
  assert.equal((await previewDirectorFunding(handle.providers, true, 'opendesign:director', true, 'old-scope')).blocked, false);
  assert.equal((await previewDirectorFunding(handle.providers, false, 'opendesign:director', false)).blocked, false);
  assert.equal(queries.length, 2);
  queries.length = 0;
  await t.test('legacy default resolves to the saved text model', async t => {
    t.mock.method(handle.providers, 'getUserSettings', async () => ({ defaultModels: { text: 'opendesign:director' } }));
    t.mock.method(handle.providers, 'resolveModel', async (id: string) => {
      if (id !== 'opendesign:director') throw new Error('Wrong target');
      return { model: { id }, provider: { kind: 'opendesign-account' } };
    });
    assert.ok((await previewDirectorFunding(handle.providers, true, 'default', false)).blocked);
  });
  await t.test('blocking precedes local file import', async t => {
    const { project, canvas } = await handle.store.createProject({ name: 'File import' });
    const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id, modelId: 'opendesign:director' });
    const file = path.join(home, 'example.txt');
    await writeFile(file, 'test');
    const imports = t.mock.method(handle.store, 'importAssetFile');
    const res = await fetch(url + '/api/projects/' + project.id + '/agent/sessions/' + session.id + '/turn', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'import "' + file + '"' }),
    });
    assert.equal((await res.json()).code, 'director_insufficient_balance');
    assert.equal(imports.mock.callCount(), 0);
  });
  upstream.mode = 'funded';
  const durations: number[] = [];
  queries.length = 0;
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    assert.equal((await previewDirectorFunding(handle.providers, true, 'opendesign:director', true)).blocked, false);
    durations.push(performance.now() - start);
  }
  assert.equal(queries.length, 20);
  durations.sort((a, b) => a - b);
  t.diagnostic('Local funded preview n=20 median=' + ((durations[9] + durations[10]) / 2).toFixed(2) +
    'ms p95=' + durations[18].toFixed(2) + 'ms');
  upstream.mode = 'empty';
  await t.test('invalid firstTurn metadata returns 400 without creating sessions', async () => {
    const { project, canvas } = await handle.store.createProject({ name: 'Validate' });
    for (const firstTurn of [null, true, {}, { models: 3 }, { models: '', mentions: {} },
      { models: '', mentions: [null] }, { models: '', mentions: [{ kind: 'model', id: 4 }] }]) {
      const response = await fetch(url + '/api/projects/' + project.id + '/agent/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ canvasId: canvas.id, firstTurn }),
      });
      assert.equal(response.status, 400);
    }
    assert.deepEqual(await handle.agentRuntime.listSessions(project.id), []);
  });
  await t.test('a BYOK session rejects an inline platform override before checking funds', async t => {
    const { project, canvas } = await handle.store.createProject({ name: 'Conflicting model' });
    t.mock.method(handle.providers, 'listModels', async () => [{ id: 'opendesign:director', modality: 'text' }]);
    queries.length = 0;
    const response = await fetch(url + '/api/projects/' + project.id + '/agent/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canvasId: canvas.id, modelId: 'byok:Mini-A:gpt-4o', firstTurn: { models: '@model:opendesign:director' } }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'session_provider_mismatch');
    assert.equal(queries.length, 0);
    assert.deepEqual(await handle.agentRuntime.listSessions(project.id), []);
  });
});

async function fundingBrowser(t: TestContext) {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    t.skip('Requires browser and built UI');
    return;
  }
  const testServer = await fundingFixture(t, webDistDir);
  const browser = await testServer.fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  return { ...testServer, browser };
}

test('director retains a blocked home draft and checks fresh funding once on double Continue', { timeout: 90000 }, async t => {
  const setup = await fundingBrowser(t);
  if (!setup) return;
  const { home, handle, url, queries, browser } = setup;
  for (const origin of ['home', 'canvas', 'files']) await t.test(origin + ' recovers an unfunded draft', async t => {
    const homeLaunch = origin === 'home';
    const filesOnly = origin === 'files';
    let signedIn = filesOnly;
    const text = filesOnly ? '' : 'Plan a sunrise after sign-in';
    await handle.providers.updateUserSettings({ locale: 'en-US' });
    const initial = homeLaunch ? undefined : await handle.store.createProject({ name: 'Sunrise' });
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(9000);
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    queries.length = 0;
    let turns = 0;
    let projectsCreated = 0;
    page.on('request', req => {
      const target = new URL(req.url());
      if (target.origin !== url) return req.abort();
      const reply = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
      const route = target.pathname;
      if (route.endsWith('/turn')) turns++;
      if (route === '/api/projects' && req.method() === 'POST') projectsCreated++;
      if (route === '/api/account/login') signedIn = true;
      if (route.startsWith('/api/account/')) return reply({ account: { signedIn, connectorInstalled: true } });
      if (route === '/api/providers') return reply({ providers: [
        { id: 'opendesign-account', kind: 'opendesign-account', name: 'Cloud', enabled: true },
        { id: 'atlascloud', kind: 'atlascloud', name: 'Atlas', enabled: true, hasApiKey: false },
      ] });
      if (route === '/api/models') {
        const providerId = signedIn ? 'opendesign-account' : 'atlascloud';
        return reply({ models: [{ id: signedIn ? 'opendesign:director' : 'deepseek-ai/deepseek-v4.1-flash',
          name: 'Director', displayName: 'Director', modality: 'text', available: signedIn,
          providerKind: providerId, providerId, categories: [], isDefault: true }] });
      }
      if (route === '/api/skills') return reply({ source: { stale: false }, hosts: [], skills: [{
        id: 'storyboard-script-breakdown', titleEn: 'Storyboard', titleZh: '分镜', slashCommand: '/storyboard', enabled: true,
      }] });
      return req.continue();
    });
    await page.goto(initial ? url + '/projects/' + initial.project.id + '/canvas/' + initial.canvas.id : url,
      { waitUntil: 'domcontentloaded' });
    const composer = '.otv-agent-composer textarea';
    const input = homeLaunch ? '[data-testid="home-composer-input"]' : composer;
    const fileInput = homeLaunch ? 'input[data-testid="home-attach-files-input"]' : 'input[data-testid="agent-file-input"]';
    const upload = async (name: string) => {
      const file = path.join(home, name);
      await writeFile(file, 'Sunrise');
      await (await page.waitForSelector(fileInput))!.uploadFile(file);
      await page.waitForFunction(name => document.body.innerText.includes(name), {}, name);
    };
    await page.waitForSelector(input + ':enabled');
    await page.type(input, '/');
    await page.locator('[data-testid="' + (homeLaunch ? 'home' : 'agent') + '-slash-skill-storyboard-script-breakdown"]').click();
    await upload('sunrise.txt');
    await page.click(input);
    if (text) await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    if (!filesOnly) {
      await page.locator('[data-testid="provider-setup-signin-btn"]').click();
      await page.locator('[data-testid="provider-setup-continue-btn"]:enabled').click();
    }
    const card = '[data-testid="director-funding"]';
    await page.waitForSelector(card, { visible: true });
    await page.waitForSelector('[data-testid="provider-setup-modal"]', { hidden: true });
    const id = new URL(page.url()).pathname.split('/')[2];
    assert.ok(id);
    assert.equal(projectsCreated, homeLaunch ? 1 : 0);
    assert.equal((await handle.agentRuntime.listSessions(id)).length, 0);
    assert.equal(turns, 0);
    assert.equal(queries.length, 1);
    if (filesOnly) {
      await upload('second.txt');
      await page.click('[aria-label="Remove attachment"]');
      await page.$eval(card, element => [...element.querySelectorAll('button')].find(b => b.textContent === 'Use my API key')!.click());
      await page.waitForSelector('[data-testid="settings-providers-panel"]');
      await page.goBack();
      await page.waitForSelector(card);
    }
    await page.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('.otv-agent-composer textarea')?.value === text, {}, text);
    const retained = await page.$eval('.otv-agent-composer', el => (el as HTMLElement).innerText);
    assert.match(retained ?? '', /Storyboard/);
    assert.match(retained ?? '', filesOnly ? /second.txt/ : /sunrise.txt/);
    if (browserTestConfig.screenshots) await page.screenshot({ path: path.join(browserTestConfig.screenshots, origin + '-recovery.png') });
  });
  for (const modelId of ['', 'default', 'opendesign:director']) await t.test('empty conversation ' + (modelId || 'implicit'), async t => {
    const { project, canvas } = await handle.store.createProject({ name: 'Empty conversation' });
    const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id, modelId });
    if (!modelId) await handle.agentRuntime.saveSession({ ...session, modelId: '', textTarget: undefined });
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', req => {
      const { origin, pathname } = new URL(req.url());
      if (origin !== url) return req.abort();
      if (pathname === '/api/models') return req.respond({ contentType: 'application/json', body: JSON.stringify([
        { id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text', isDefault: true,
          providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [] },
      ]) });
      return req.continue();
    });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="agent-composer-model-picker"][data-value="opendesign:director"]');
    const composer = '.otv-agent-composer textarea';
    await page.type(composer, 'New draft');
    const response = page.waitForResponse(r => r.url().endsWith(session.id + '/turn'));
    await page.keyboard.press('Enter');
    assert.equal((await response).status(), 409);
    await page.waitForSelector('[data-testid="director-funding"]', { timeout: 3000 });
    await page.click(composer);
    // Headless macOS Chrome does not apply the native Select All shortcut.
    await page.$eval(composer, el => (el as HTMLTextAreaElement).select());
    await page.keyboard.press('Backspace');
    await page.waitForSelector('[data-testid="director-funding"]', { hidden: true, timeout: 3000 });
  });
});

const admissionCases = ['stop', 'timeout', 'offline', 'available', 'shortfall700', 'shortfall1500'] as const;
for (const group of ['admission', 'recovery'] as const) test('director home ' + group, { timeout: 90000 }, async t => {
  const setup = await fundingBrowser(t);
  if (!setup) return;
  const { home, handle, url, apiUrl, upstream, queries, received, browser, funding } = setup;
  const mini = { id: 'gpt-4o', name: 'gpt-4o', displayName: 'gpt-4o', modality: 'text',
    providerKind: 'openai-compatible', providerId: 'Mini-A', categories: [] };
  const byokId = 'byok:Mini-A:gpt-4o';
  const cases = group === 'admission'
    ? admissionCases.map(mode => ['en-US', 'Keep the sunrise scene', 'Insufficient balance', '', '', mode] as const)
    : [
    ['en-US', 'Keep the sunrise scene', 'Insufficient balance', 'Use a local agent', 'Use my API key', 'late'],
    ['zh-CN', '保留海边日出分镜', '余额不足', '用本机 Agent', '用自己的密钥', 'late'],
    ['en-US', 'Plan a sunrise scene by the sea', 'Insufficient balance', 'Use a local agent', 'Use my API key', 'funded'],
    ['zh-CN', '为海边日出设计一组分镜', '余额不足', '用本机 Agent', '用自己的密钥', 'funded'],
    ['en-US', 'Plan a scene with my own model', 'Insufficient balance', 'Use a local agent', 'Use my API key', 'byok'],
    ['en-US', 'Wait for the new model', 'Insufficient balance', 'Use a local agent', 'Use my API key', 'race'],
    ['zh-CN', '切换失败后重试', '余额不足', '用本机 Agent', '用自己的密钥', 'retry'],
    ['en-US', 'Try a local agent', 'Insufficient balance', 'Use a local agent', 'Use my API key', 'local'],
  ] as const;
  for (const [locale, draft, title, local, key, route] of cases) {
    const byok = route === 'byok' || route === 'race' || route === 'retry';
    received.length = 0;
    await handle.providers.updateUserSettings({ locale });
    upstream.delay = route === 'shortfall700' ? 700 : route === 'shortfall1500' ? 1500 : 0;
    upstream.mode = route === 'stop' ? 'timeout' : route === 'late' || route === 'timeout' || route === 'offline' ? route :
      route === 'available' ? 'funded' : 'empty';
    upstream.completions = 0;
    queries.length = 0;
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(20000);
    await page.setRequestInterception(true);
    const switching = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdSelection = false;
    let attempts = 0;
    const turns: string[] = [];
    const payloads: Array<{ mentions: unknown[]; attachments: unknown[]; skillIds?: string[] }> = [];
    page.on('request', req => {
      const { origin, pathname } = new URL(req.url());
      if (origin !== url) return req.abort();
      if (holdSelection && pathname.endsWith('/agent/sessions') && req.method() === 'POST') {
        attempts++;
        if (route === 'retry' && attempts === 1) {
          return req.respond({ status: 503, contentType: 'application/json', body: '{}' });
        }
        switching.resolve();
        return release.promise.then(() => req.continue());
      }
      if (route === 'local' && pathname === '/api/agents') return req.respond({
        contentType: 'application/json', body: JSON.stringify({ agents: [{
          id: 'codex', label: 'Codex', installed: true, models: ['quick'],
          modelItems: [{ id: 'quick', label: 'Quick', reasoning: ['low', 'high'] }],
        }] }),
      });
      if (pathname.endsWith('/turn')) {
        turns.push(req.url());
        payloads.push(JSON.parse(req.postData()!));
        if (route === 'local') return req.respond({ status: 409, contentType: 'application/json', body: '{}' });
      }
      if (pathname === '/api/skills') return req.respond({ contentType: 'application/json', body: JSON.stringify({
        source: { stale: false }, hosts: [], skills: [{ id: 'storyboard-script-breakdown', titleEn: 'Storyboard', titleZh: '分镜',
          slashCommand: '/storyboard', enabled: true }],
      }) });
      if (pathname === '/api/models') {
        const model = { id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text',
          isDefault: true, providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [] };
        return req.respond({ contentType: 'application/json', body: JSON.stringify(byok ? [model, mini] : [model]) });
      }
      return req.continue();
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="home-agent-picker"][data-value="opendesign:director"]');
    await page.keyboard.press('Escape');
    await page.type('[data-testid="home-composer-input"]', '/');
    await page.locator('[data-testid="home-slash-skill-storyboard-script-breakdown"]').click();
    const file = path.join(home, 'scene.txt');
    await writeFile(file, 'Sunrise');
    const upload = await page.waitForSelector('input[data-testid="home-attach-files-input"]');
    await upload!.uploadFile(file);
    await page.type('[data-testid="home-composer-input"]', draft);
    await page.keyboard.press('Enter');
    if (route === 'stop') {
      await t.test('Stop during home admission restores the draft without starting a turn', async () => {
        await funding.started.promise;
        await page.locator('.otv-composer-stop-btn').click();
        await funding.closed.promise;
        await page.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('.otv-agent-composer textarea')?.value === text, {}, draft);
        assert.match(await page.$eval('.otv-agent-composer', el => el.textContent ?? ''), /scene.txt/);
        assert.equal(turns.length, 0);
        assert.equal(upstream.completions, 0);
        assert.equal((await handle.agentRuntime.listSessions(new URL(page.url()).pathname.split('/')[2])).length, 0);
      });
      await page.close();
      continue;
    }
    if (route === 'late' || route === 'timeout' || route === 'offline' || route === 'available') {
      await t.test(locale + ' ' + route + ' retains sent text and attachment', async () => {
        if (route === 'available') await page.waitForFunction(() => document.body.innerText.includes('Scene 1'));
        else await page.waitForSelector('[data-hook-id="agent_topup"]');
        assert.equal(turns.length, 1);
        assert.equal(payloads[0].attachments.length, 1);
        assert.equal(queries.length, 1);
        if (browserTestConfig.screenshots) await page.screenshot({ path: path.join(browserTestConfig.screenshots, locale + '-' + route + '.png') });
        assert.ok((await page.evaluate(() => document.body.innerText)).includes(draft));
        assert.match(await page.$eval('.otv-user-attachments', el => el.textContent ?? ''), /scene.txt/);
        assert.equal(upstream.completions, 1);
      });
      await page.close();
      continue;
    }
    const card = '[data-testid="director-funding"]';
    await page.waitForSelector(card);
    assert.equal(upstream.completions, 0);
    const projectId = new URL(page.url()).pathname.split('/')[2];
    await t.test(locale + ' ' + route + ' no empty session', async () => {
      assert.equal((await handle.agentRuntime.listSessions(projectId)).length, 0);
      assert.equal(turns.length, 0);
    });
    assert.deepEqual(queries, ['/api/v1/workspaces/studio/billing/funding-check?modelId=director']);

    assert.equal(await page.$eval('.otv-agent-composer textarea', el => (el as HTMLTextAreaElement).value), draft);
    const capture = async (name: string) => {
      if (browserTestConfig.screenshots) await page.screenshot({ path: path.join(browserTestConfig.screenshots, locale + '-' + name + '.png') });
    };
    assert.match(await page.$eval('.otv-agent-composer', el => el.textContent ?? ''), /scene.txt/);
    assert.ok(await page.$eval(card, (el, text) => el.textContent?.includes(text), title));
    if (route === 'shortfall700' || route === 'shortfall1500') {
      await page.close();
      continue;
    }
    if (route === 'funded') {
      await capture('blocked');
      const href = await page.$eval(card + ' a', el => (el as HTMLAnchorElement).href);
      t.diagnostic(href);
      assert.equal(href, 'https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=studio');
    }
    const action = (label: string) => page.$eval('[data-testid="director-funding"]', (el, name) => {
      const button = [...el.querySelectorAll('button')].find(item => item.textContent === name);
      if (!button) throw new Error('Missing recovery action');
      button.click();
    }, label);
    await action(local);
    await page.waitForSelector('[data-testid="agent-composer-model-picker"][aria-expanded="true"]');
    const composer = '.otv-agent-composer textarea';
    if (route === 'local') {
      await t.test('a reasoning picker closes during transfer and accepts a level after reopening', async () => {
        const picker = '[data-testid="agent-composer-model-picker"]';
        holdSelection = true;
        await page.locator('[data-picker-agent="codex"]').click();
        await page.locator('[data-picker-model="quick"]').click();
        await switching.promise;
        try {
          await page.waitForSelector(picker + ':disabled');
          await capture('reasoning-transfer');
          assert.equal(await page.$eval(picker, el => el.getAttribute('aria-expanded')), 'false');
          assert.equal(await page.$('.otv-picker-popover'), null);
        } finally {
          release.resolve();
        }
        await page.waitForSelector(picker + '[data-agent="codex"]:enabled');
        assert.equal(await page.$('.otv-picker-popover'), null);
        await page.click(picker);
        await page.locator('[data-picker-thinking="high"]').click();
        await page.waitForSelector(picker + '[data-reasoning="high"]');
        assert.equal((await handle.agentRuntime.listSessions(projectId))[0].reasoning, 'high');
      });
      await page.waitForSelector(card, { hidden: true });
      await page.locator(composer).fill('Unrelated message');
      const sent = page.waitForResponse(r => r.url().endsWith('/turn'));
      await page.keyboard.press('Enter');
      await sent;
      assert.equal(queries.length, 1);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].skillIds, undefined);
      assert.deepEqual(payloads[0].mentions, []);
      await page.close();
      continue;
    }
    await page.keyboard.press('Escape');
    await page.click(composer);
    await page.$eval(composer, el => { const field = el as HTMLTextAreaElement; field.setSelectionRange(field.value.length, field.value.length); });
    await page.keyboard.type(' 2');
    await action(key);
    await page.waitForSelector('[data-testid="settings-providers-panel"]');
    if (byok) {
      await handle.providers.upsertProvider({
        id: 'Mini-A', name: 'Mini-A', kind: 'openai-compatible', enabled: true, apiKey: 'fixture',
        baseUrl: apiUrl + '/mini', defaultTextModel: 'gpt-4o',
      });
    }
    await page.goBack();
    await page.waitForSelector(card);
    await page.waitForFunction(() => document.querySelector('.otv-agent-composer')?.textContent?.includes('scene.txt'));
    await t.test(locale + ' ' + route + ' edits survive settings', async () => {
      assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), draft + ' 2');
    });
    assert.equal(upstream.completions, 0);
    if (byok) {
      holdSelection = route === 'race' || route === 'retry';
      const picker = '.otv-agent-composer .otv-picker-trigger';
      const send = '[data-testid="agent-composer-send-btn"]';
      const select = async () => {
        await page.click(picker);
        await page.locator('.otv-picker-model-select[data-model="' + byokId + '"]').click();
      };
      if (route === 'retry') {
        const failure = page.waitForResponse(r => r.url().endsWith('/agent/sessions') && r.status() === 503);
        await select();
        await failure;
        await page.waitForSelector(picker + ':enabled');
        await page.waitForSelector(send + ':enabled');
        assert.ok(await page.$(card));
        assert.equal((await handle.agentRuntime.listSessions(projectId)).length, 0);
        assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), draft + ' 2');
      }
      await select();
      if (holdSelection) {
        await switching.promise;
        await capture('switching');
        assert.ok(await page.$(picker + ':disabled'));
        assert.ok(await page.$(send + ':disabled'));
        assert.match(await page.$eval(picker, el => el.textContent ?? ''), /Switching|正在切换/);
        await page.click(picker, { count: 3 });
        assert.equal(await page.$('.otv-picker-model-select'), null);
        await page.click(send);
        await page.click(composer);
        await page.keyboard.press('Enter');
        assert.equal(turns.length, 0);
        release.resolve();
      }
      await page.waitForSelector('[data-testid="agent-composer-model-picker"][data-value="' + byokId + '"]:enabled');
      await page.waitForSelector(send + ':enabled');
      await page.waitForFunction(() => document.querySelector('.otv-agent-composer')?.textContent?.includes('scene.txt'));
      assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), draft + ' 2');
      assert.equal(turns.length, 0);
      if (holdSelection) {
        assert.equal(attempts, route === 'retry' ? 2 : 1);
        assert.equal((await handle.agentRuntime.listSessions(projectId)).length, 1);
        await capture('switched');
      }
      await page.click(composer);
      await page.keyboard.press('Enter');
      assert.equal(await page.$('.otv-text-service'), null);
      await page.waitForFunction(() => document.body.innerText.includes('Mini received'));
      assert.equal(queries.length, 1);
      assert.equal(upstream.completions, 0);
      await page.waitForSelector(composer + ':enabled');
      assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), '');
      assert.doesNotMatch(await page.$eval('.otv-agent-composer', el => el.textContent ?? ''), /scene.txt/);
      assert.equal(received.length, 1);
      assert.ok(received[0].tools?.length);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].attachments.length, 1);
      assert.equal((payloads[0].mentions[0] as { kind: string }).kind, 'skill');
      if (!holdSelection) await capture('byok');
      await page.close();
      continue;
    }
    upstream.mode = 'funded';
    await page.$eval(card + ' button:last-child', el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
    await page.waitForFunction(() => document.body.innerText.includes('Scene 1')).catch(async error => { await capture('failed'); throw error; });
    await page.waitForSelector(card, { hidden: true });
    assert.equal(queries.length, 2);
    assert.equal(turns.length, 1);
    assert.equal(upstream.completions, 1);
    assert.equal(payloads[0].attachments.length, 1);
    assert.equal(payloads[0].mentions.length, 1);
    assert.equal((payloads[0].mentions[0] as { kind: string }).kind, 'skill');

    await capture('continued');
    upstream.mode = 'empty';
    await page.type(composer, 'Next');
    const followUp = page.waitForResponse(r => r.url().endsWith('/turn'));
    await page.keyboard.press('Enter');
    assert.equal((await followUp).status(), 200);
    assert.equal(queries.length, 2, 'subsequent turns skip funding');
    await page.waitForFunction(() => document.body.innerText.split('Scene 1').length >= 3);
    await page.close();
  }

  if (group === 'admission') return;
  await t.test('a bound empty session stays intact when switching services', async t => {
    const { project, canvas } = await handle.store.createProject({ name: 'Bound draft' });
    const session = await handle.agentRuntime.createSession(project.id, { canvasId: canvas.id, modelId: 'opendesign:director' });
    assert.equal(session.textTarget?.providerId, 'opendesign-account');
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', req => {
      const { origin, pathname } = new URL(req.url());
      if (origin !== url) return req.abort();
      if (pathname === '/api/models') return req.respond({ contentType: 'application/json', body: JSON.stringify([
        { id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text', isDefault: true,
          providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [] }, mini,
      ]) });
      return req.continue();
    });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="agent-composer-model-picker"][data-value="opendesign:director"]');
    const composer = '.otv-agent-composer textarea';
    await page.type(composer, 'Keep this draft');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="director-funding"]');
    await page.click('.otv-agent-composer .otv-picker-trigger');
    await page.locator('.otv-picker-model-select[data-model="' + byokId + '"]').click();
    await page.waitForSelector('[data-testid="agent-composer-model-picker"][data-value="' + byokId + '"]');
    assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), 'Keep this draft');
    const sessions = await handle.agentRuntime.listSessions(project.id);
    assert.equal(sessions.length, 2);
    assert.equal(sessions.find(item => item.id === session.id)?.textTarget?.id, session.textTarget.id);
    assert.ok(sessions.some(item => item.modelId === byokId && !item.textOnly));
  });
});
