import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import type { LocalH3DoctorReport, LocalH3HardwareInfo, LocalH3ServiceInfo } from '../shared/types.ts';
import { createServer } from '../server/index.ts';
import {
  formatLocalH3HardwareBadge,
  formatLocalH3Summary,
  getLocalH3SystemRequirementsCopy,
  resolveLocalH3RecommendationCode,
} from '../web/src/i18n/local-h3.ts';
import { storageText } from '../shared/storage.ts';
import { settingsNav } from '../web/src/i18n/settings-nav.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => existsSync(p)) ?? null;
}

function makeServices(
  overrides?: Partial<Record<LocalH3ServiceInfo['engine'], Partial<LocalH3ServiceInfo>>>,
): LocalH3ServiceInfo[] {
  const engines: LocalH3ServiceInfo['engine'][] = ['freevideo', 'comfyui', 'sglang', 'h3c'];
  return engines.map((engine) => ({
    engine,
    running: false,
    installed: false,
    ...overrides?.[engine],
  }));
}

function makeReport(
  hardware: LocalH3HardwareInfo,
  overrides: Partial<LocalH3DoctorReport> = {},
): LocalH3DoctorReport {
  return {
    checkedAt: '2026-12-16T07:00:00.000Z',
    hardware,
    services: makeServices(),
    recommendedEngine: 'cloud-fallback',
    canRunLocally: false,
    summary: 'English fallback summary',
    setupCommand: 'bash scripts/local-h3/setup-h3.sh',
    startCommand: 'bash scripts/local-h3/start-h3.sh',
    cnSetupCommand: 'bash scripts/local-h3/setup-h3.sh --mirror cn',
    ...overrides,
  };
}

interface LocaleExpectation {
  localeValue: 'zh-CN' | 'en-US';
  emptyTitle: string;
  clearLabel: string;
  forbidUntranslatedEnglish: boolean;
}

const LOCALE_EXPECTATIONS: Record<'zh-CN' | 'en-US', LocaleExpectation> = {
  'zh-CN': {
    localeValue: 'zh-CN',
    emptyTitle: settingsNav['zh-CN'].noMatchingSettings,
    clearLabel: settingsNav['zh-CN'].clearSearch,
    forbidUntranslatedEnglish: true,
  },
  'en-US': {
    localeValue: 'en-US',
    emptyTitle: settingsNav['en-US'].noMatchingSettings,
    clearLabel: settingsNav['en-US'].clearSearch,
    forbidUntranslatedEnglish: false,
  },
};

describe('OPEND-7329 & OPEND-7330: Settings nav empty state & Local H3 i18n', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('localizes all Local H3 hardware & disk branches in zh-CN and en-US (with and without recommendationCode)', () => {
    // 1. Apple Silicon with low disk (< 140 GB) — exact OPEND-7330 scenario
    const appleLowDiskHw: LocalH3HardwareInfo = {
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M5 Pro',
      totalRamGb: 48,
      freeDiskGb: 70.7,
      gpuVendor: 'apple',
      gpuName: 'Apple M5 Pro',
      appleSilicon: true,
    };
    const appleLowDisk = makeReport(appleLowDiskHw, {
      recommendedEngine: 'h3c',
      recommendationCode: 'apple_h3c_low_disk',
      canRunLocally: true,
    });
    const zhLowDisk = formatLocalH3Summary(appleLowDisk, 'zh-CN');
    const enLowDisk = formatLocalH3Summary(appleLowDisk, 'en-US');
    assert.ok(zhLowDisk.includes('Apple M5 Pro（48 GB 统一内存）'), zhLowDisk);
    assert.ok(zhLowDisk.includes('135 GB'), zhLowDisk);
    assert.ok(zhLowDisk.includes('70.7 GB'), zhLowDisk);
    assert.ok(zhLowDisk.includes('外接 SSD'), zhLowDisk);
    assert.ok(!zhLowDisk.includes('supports native Metal'), zhLowDisk);
    assert.ok(!zhLowDisk.includes('weights require'), zhLowDisk);
    assert.ok(enLowDisk.includes('Apple M5 Pro (48 GB unified RAM) supports native Metal h3.c.'), enLowDisk);
    assert.ok(enLowDisk.includes('70.7 GB free'), enLowDisk);

    // Legacy report without recommendationCode derives the exact same code & copy
    const legacyAppleLowDisk = { ...appleLowDisk, recommendationCode: undefined };
    assert.equal(resolveLocalH3RecommendationCode(legacyAppleLowDisk), 'apple_h3c_low_disk');
    assert.equal(formatLocalH3Summary(legacyAppleLowDisk, 'zh-CN'), zhLowDisk);

    // 2. Apple Silicon with sufficient disk (>= 140 GB)
    const appleEnoughDisk = makeReport(
      { ...appleLowDiskHw, freeDiskGb: 260 },
      { recommendedEngine: 'h3c', canRunLocally: true },
    );
    assert.equal(resolveLocalH3RecommendationCode(appleEnoughDisk), 'apple_h3c_recommended');
    const zhEnough = formatLocalH3Summary(appleEnoughDisk, 'zh-CN');
    const enEnough = formatLocalH3Summary(appleEnoughDisk, 'en-US');
    assert.ok(zhEnough.includes('推荐使用原生 Metal h3.c'), zhEnough);
    assert.ok(!zhEnough.includes('135 GB'), zhEnough);
    assert.ok(enEnough.includes('Native Metal h3.c (headless C binary'), enEnough);

    // 3. Apple Silicon with h3.c + weights ready
    const appleH3cReady = makeReport(appleLowDiskHw, {
      services: makeServices({ h3c: { running: true, installed: true, endpoint: 'h3c:///models/MiniMax-H3' } }),
      recommendedEngine: 'h3c',
      canRunLocally: true,
      activeEngine: 'h3c',
      activeEndpoint: 'h3c:///models/MiniMax-H3',
    });
    assert.equal(resolveLocalH3RecommendationCode(appleH3cReady), 'apple_h3c_ready');
    assert.ok(formatLocalH3Summary(appleH3cReady, 'zh-CN').includes('模型权重均已就绪'));
    assert.ok(formatLocalH3Summary(appleH3cReady, 'en-US').includes('weights ready'));

    // 4. NVIDIA CUDA strong GPU (recommended + running branches + no duplicate NVIDIA prefix)
    const nvidiaHw: LocalH3HardwareInfo = {
      platform: 'linux',
      arch: 'x64',
      totalRamGb: 64,
      freeDiskGb: 500,
      gpuVendor: 'nvidia',
      gpuName: 'NVIDIA GeForce RTX 4090',
      vramGb: 24,
      appleSilicon: false,
      computeCapability: '8.9',
    };
    const nvidiaRec = makeReport(nvidiaHw, { recommendedEngine: 'freevideo', canRunLocally: true });
    assert.equal(resolveLocalH3RecommendationCode(nvidiaRec), 'nvidia_freevideo_recommended');
    const zhNvidia = formatLocalH3Summary(nvidiaRec, 'zh-CN');
    const enNvidia = formatLocalH3Summary(nvidiaRec, 'en-US');
    assert.ok(zhNvidia.includes('NVIDIA GeForce RTX 4090（24 GB 显存，SM 8.9）'), zhNvidia);
    assert.ok(!zhNvidia.includes('NVIDIA NVIDIA'), zhNvidia);
    assert.ok(zhNvidia.includes('推荐使用 FreeVideo'), zhNvidia);
    assert.ok(enNvidia.includes('FreeVideo is recommended.'), enNvidia);

    const nvidiaComfy = makeReport(nvidiaHw, {
      services: makeServices({ comfyui: { running: true, installed: true, endpoint: 'http://127.0.0.1:8188' } }),
      recommendedEngine: 'comfyui',
      canRunLocally: true,
    });
    assert.equal(resolveLocalH3RecommendationCode(nvidiaComfy), 'nvidia_comfyui_running');
    assert.ok(formatLocalH3Summary(nvidiaComfy, 'zh-CN').includes('ComfyUI 正在运行'));

    const nvidiaSglang = makeReport(nvidiaHw, {
      services: makeServices({ sglang: { running: true, installed: true, endpoint: 'http://127.0.0.1:30000' } }),
      recommendedEngine: 'sglang',
      canRunLocally: true,
    });
    assert.equal(resolveLocalH3RecommendationCode(nvidiaSglang), 'nvidia_sglang_running');
    assert.ok(formatLocalH3Summary(nvidiaSglang, 'zh-CN').includes('SGLang 服务正在运行'));

    const nvidiaFreeVideo = makeReport(nvidiaHw, {
      services: makeServices({ freevideo: { running: true, installed: true, endpoint: 'http://127.0.0.1:8188' } }),
      recommendedEngine: 'freevideo',
      canRunLocally: true,
    });
    assert.equal(resolveLocalH3RecommendationCode(nvidiaFreeVideo), 'nvidia_freevideo_running');
    assert.ok(formatLocalH3Summary(nvidiaFreeVideo, 'zh-CN').includes('FreeVideo 正在运行'));

    // 5. Unsupported / below-threshold chips (Apple < 24GB, old NVIDIA, CPU-only)
    const apple16 = makeReport({
      ...appleLowDiskHw,
      gpuName: 'Apple M2',
      totalRamGb: 16,
    });
    assert.equal(resolveLocalH3RecommendationCode(apple16), 'hardware_below_threshold');
    const zhApple16 = formatLocalH3Summary(apple16, 'zh-CN');
    assert.ok(zhApple16.includes('Apple M2（16 GB 统一内存）'), zhApple16);
    assert.ok(zhApple16.includes('暂未达到本地推荐运行门槛'), zhApple16);

    const cpuOnly = makeReport({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'Intel Core i7-13700K',
      totalRamGb: 32,
      freeDiskGb: 300,
      gpuVendor: 'unknown',
      appleSilicon: false,
    });
    const zhCpuOnly = formatLocalH3Summary(cpuOnly, 'zh-CN');
    const enCpuOnly = formatLocalH3Summary(cpuOnly, 'en-US');
    assert.ok(zhCpuOnly.includes('无 CUDA 显卡'), zhCpuOnly);
    assert.ok(enCpuOnly.includes('no CUDA GPU'), enCpuOnly);

    // 6. Active service detected on below-threshold hardware
    const fallbackRunning = makeReport(cpuOnly.hardware, {
      services: makeServices({ sglang: { running: true, installed: true, endpoint: 'http://127.0.0.1:30000' } }),
      recommendedEngine: 'sglang',
      canRunLocally: true,
      activeEngine: 'sglang',
      activeEndpoint: 'http://127.0.0.1:30000',
    });
    assert.equal(resolveLocalH3RecommendationCode(fallbackRunning), 'running_service_detected');
    assert.ok(formatLocalH3Summary(fallbackRunning, 'zh-CN').includes('http://127.0.0.1:30000'));

    // 7. Hardware badge localization
    assert.equal(formatLocalH3HardwareBadge(appleLowDiskHw, 'zh-CN'), 'Apple M5 Pro · 48 GB 统一内存');
    assert.equal(formatLocalH3HardwareBadge(appleLowDiskHw, 'en-US'), 'Apple M5 Pro · 48 GB Unified RAM');
    assert.equal(formatLocalH3HardwareBadge(nvidiaHw, 'zh-CN'), 'NVIDIA GeForce RTX 4090 · 24 GB 显存 (SM 8.9)');
    assert.equal(formatLocalH3HardwareBadge(nvidiaHw, 'en-US'), 'NVIDIA GeForce RTX 4090 · 24 GB VRAM (SM 8.9)');
    assert.equal(formatLocalH3HardwareBadge(cpuOnly.hardware, 'zh-CN'), 'Intel Core i7-13700K · 32 GB 内存');
    assert.equal(formatLocalH3HardwareBadge(cpuOnly.hardware, 'en-US'), 'Intel Core i7-13700K · 32 GB RAM');

    // 7b. Low-VRAM Vulkan GPU (RTX 2060 6GB / AMD RX 9060 XT) recommends h3-ncnn-vulkan
    const amdHw: LocalH3HardwareInfo = {
      platform: 'win32',
      arch: 'x64',
      totalRamGb: 16,
      freeDiskGb: 300,
      gpuVendor: 'amd',
      gpuName: 'AMD Radeon RX 9060 XT',
      vramGb: 16,
      appleSilicon: false,
    };
    const amdRec = makeReport(amdHw, { recommendedEngine: 'h3-ncnn', canRunLocally: true });
    assert.equal(resolveLocalH3RecommendationCode(amdRec), 'vulkan_h3ncnn_recommended');
    assert.ok(formatLocalH3Summary(amdRec, 'zh-CN').includes('h3-ncnn-vulkan'));
    assert.ok(formatLocalH3Summary(amdRec, 'en-US').includes('4 GB RAM + 6 GB VRAM'));
    assert.equal(formatLocalH3HardwareBadge(amdHw, 'zh-CN'), 'AMD Radeon RX 9060 XT · 16 GB 显存 · Vulkan');
    assert.equal(formatLocalH3HardwareBadge(amdHw, 'en-US'), 'AMD Radeon RX 9060 XT · 16 GB VRAM · Vulkan');

    // 8. System requirements table localization across all 4 supported locales
    const reqExpectations = [
      { locale: 'zh-CN', title: '系统配置要求', specHeader: '配置项', minHeader: '最低（可运行）', recHeader: '推荐（流畅）', linuxTab: 'Linux / 远程' },
      { locale: 'en-US', title: 'System Requirements', specHeader: 'Component', minHeader: 'Minimum', recHeader: 'Recommended', linuxTab: 'Linux / Remote' },
      { locale: 'ja-JP', title: 'システム要件', specHeader: '項目', minHeader: '最小（動作可能）', recHeader: '推奨（快適）', linuxTab: 'Linux / リモート' },
      { locale: 'ko-KR', title: '시스템 요구 사항', specHeader: '항목', minHeader: '최소(실행 가능)', recHeader: '권장(원활)', linuxTab: 'Linux / 원격' },
    ] as const;

    for (const item of reqExpectations) {
      const copy = getLocalH3SystemRequirementsCopy(item.locale);
      assert.equal(copy.title, item.title);
      assert.equal(copy.columns.item, item.specHeader);
      assert.equal(copy.columns.minimum, item.minHeader);
      assert.equal(copy.columns.recommended, item.recHeader);
      assert.deepEqual(
        copy.platforms.map((p) => p.platform),
        ['darwin', 'win32', 'linux'],
      );
      assert.equal(copy.platforms[2]?.tabLabel, item.linuxTab);
      for (const platform of copy.platforms) {
        assert.equal(platform.rows.length, 5, `${item.locale}/${platform.platform} should expose 5 structured rows`);
        assert.ok(platform.rows.every((r) => r.label.length > 0 && r.minimum.length > 0));
      }
      assert.ok(copy.cloudNote.includes('minimax/h3-developer'), `${item.locale} cloud fallback note`);
    }

    // Unknown locale falls back cleanly to en-US
    assert.equal(getLocalH3SystemRequirementsCopy('fr-FR').title, 'System Requirements');
    assert.equal(getLocalH3SystemRequirementsCopy(undefined).title, 'System Requirements');
  });

  it('keeps storage errors in the current Settings language after an update action fails', async t => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires Chrome and web/dist');
    const root = await makeTempDir('opentv-storage-i18n-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' }, enableWatcher: false, tracking: { spmA: null },
    });
    t.after(() => handle.close());
    const { url } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, {
      executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: {
        platform: 'win32',
        async storage(command: string) {
          if (command !== 'scan') throw new Error('busy');
          return [{ group: 'updates', bytes: 42, reclaimable: 42, available: true, partial: false }];
        },
      } });
    });
    await page.goto(url + '/settings/general');
    const panel = '[data-testid="storage-panel"]';
    const language = async (locale: 'zh-CN' | 'en-US') => {
      await page.locator('[data-testid="settings-language-select"]').click();
      await page.locator(`[data-testid="settings-language-select-option-${locale}"]`).click();
      await page.waitForFunction((selector, title) => document.querySelector(selector)?.textContent?.includes(title),
        {}, panel, storageText[locale].title);
    };
    const status = () => page.$eval(panel + ' [role="status"]', el => el.textContent);
    await language('en-US');
    for (const [selector, key] of [['button:last-child', 'updateFailure'], ['button:first-of-type', 'openUpdateFailure']] as const) {
      await page.locator(panel + ' .otv-sc-row:last-child ' + selector).click();
      await page.waitForFunction((selector, expected) => document.querySelector(selector)?.textContent === expected,
        {}, panel + ' [role="status"]', storageText['en-US'][key]);
      await language('zh-CN');
      assert.equal(await status(), storageText['zh-CN'][key]);
      await language('en-US');
      assert.equal(await status(), storageText['en-US'][key]);
    }
  });

  it('reopens the saved Local H3 endpoint with the matching engine for Test & Connect', async t => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) return t.skip('Requires Chrome and web/dist');
    const root = await makeTempDir('opentv-h3-reconnect-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' }, enableWatcher: false, tracking: { spmA: null },
    });
    t.after(() => handle.close());
    const { url } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, {
      executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });
    const report = makeReport({
      platform: 'linux', arch: 'x64', gpuVendor: 'unknown', totalRamGb: 16, freeDiskGb: 100, appleSilicon: false,
    });
    // A different local video provider must not supply the H3 reconnect target.
    await handle.providers.upsertProvider({
      id: 'local-other', kind: 'local-video', enabled: true, baseUrl: 'http://127.0.0.1:8188',
    });
    for (const engine of ['comfyui', 'sglang', 'tela', 'freevideo'] as const) {
      const baseUrl = 'http://192.168.1.21:8189/comfy';
      const provider = await handle.providers.upsertProvider({
        id: 'local-minimax-h3', kind: 'local-video', enabled: true, baseUrl, notes: 'engine=' + engine,
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 900 });
      await page.setRequestInterception(true);
      page.on('request', req => {
        const { origin, pathname: route } = new URL(req.url());
        if (origin !== url) return void req.abort();
        if (route === '/api/providers/local-minimax-h3/test') {
          const result = { ok: true, missingVideoNodes: ['MiniMaxH3Loader', 'MiniMaxH3Sampler'] };
          return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
        }
        if (route === '/api/local-h3/status' || route === '/api/local-h3/connect') {
          const result = route.endsWith('/status') ? report : { provider, report };
          return void req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
        }
        void req.continue();
      });
      await page.goto(url + '/settings/local-h3?lang=en-US', { waitUntil: 'networkidle2' });
      const toggle = '[data-testid="local-h3-external-toggle"]';
      await page.waitForSelector(toggle);
      await page.click(toggle);
      const selected = await page.$eval('[data-testid="local-h3-external-server"] [aria-selected="true"]',
        el => el.getAttribute('data-testid'));
      if (engine === 'comfyui' || engine === 'freevideo') {
        await page.click('[data-testid="local-h3-external-preset-comfyui"]');
        await page.waitForFunction(() => document.querySelector('[data-testid="local-h3-summary"]')
          ?.textContent?.includes('MiniMaxH3Loader, MiniMaxH3Sampler'));
      }
      const [request] = await Promise.all([
        page.waitForRequest(req => req.url() === url + '/api/local-h3/connect'),
        page.click('[data-testid="local-h3-external-connect-btn"]'),
      ]);
      assert.deepEqual(JSON.parse(request.postData()!), { baseUrl, engine, verify: true });
      assert.equal(selected, 'local-h3-external-preset-' + (engine === 'freevideo' ? 'comfyui' : engine));
      if (engine === 'comfyui') {
        const key = '[data-testid="local-h3-external-apikey"]';
        await page.waitForSelector(key + ':enabled');
        const address = '[data-testid="local-h3-external-url"]';
        await page.type(key, 'fixture-only');
        await page.type(address, '/v1');
        assert.equal(await page.$eval(key, el => (el as HTMLInputElement).value), '');
        await page.type(key, 'fixture-only');
        await page.click('[data-testid="local-h3-external-preset-tela"]');
        assert.equal(await page.$eval(key, el => (el as HTMLInputElement).value), '');
        assert.equal(await page.$eval(address, el => (el as HTMLInputElement).value), 'http://127.0.0.1:8765');
      }
      await page.close();
    }
  });

  it('verifies Settings search empty state, clear controls, and Local H3 i18n in headless Chrome (light + dark, zh + en)', async (t) => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Chrome binary or web/dist not available');
      return;
    }

    const root = await makeTempDir('opentv-7329-7330-e2e-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      tracking: { spmA: null },
    });
    const addr = await handle.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const browser = await launchBrowser(t, {
      executablePath: chrome,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });

    t.after(() => handle.close());
    {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      let mockedDoctorReport: LocalH3DoctorReport | null = null;
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (mockedDoctorReport && req.url().includes('/api/local-h3/status')) {
          void req.respond({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(mockedDoctorReport),
          });
          return;
        }
        void req.continue();
      });

      await page.goto(`${baseUrl}/settings/appearance`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 15_000 });

      const switchThemeAndLocale = async (locale: 'zh-CN' | 'en-US' | 'ja-JP' | 'ko-KR', theme: 'light' | 'dark') => {
        await page.click('[data-testid="settings-nav-appearance"]');
        await page.waitForSelector(`[data-testid="settings-theme-${theme}"]`, { timeout: 5_000 });
        await page.click(`[data-testid="settings-theme-${theme}"]`);

        await page.click('[data-testid="settings-nav-general"]');
        await page.waitForSelector('[data-testid="settings-language-select"]', { timeout: 5_000 });
        await page.click('[data-testid="settings-language-select"]');
        const optionSel = `[data-testid="settings-language-select-option-${locale}"]`;
        await page.waitForSelector(optionSel, { timeout: 5_000 });
        await page.click(optionSel);

        await page.click('[data-testid="settings-nav-local-h3"]');
        await page.waitForSelector('[data-testid="local-h3-summary"]', { timeout: 15_000 });
        await page.waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="local-h3-summary"]');
            return Boolean(el && el.textContent && !el.textContent.includes('正在检测') && !el.textContent.includes('Probing'));
          },
          { timeout: 15_000 },
        );
      };

      const runCase = async (locale: 'zh-CN' | 'en-US' | 'ja-JP' | 'ko-KR', theme: 'light' | 'dark') => {
        const expected = LOCALE_EXPECTATIONS[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
        await switchThemeAndLocale(locale, theme);

        // Verify OPEND-7330 on live or mocked report
        const summaryText = await page.$eval('[data-testid="local-h3-summary"]', (el) => el.textContent || '');
        const gpuBadgeText = await page.$eval('[data-testid="local-h3-gpu-badge"]', (el) => el.textContent || '');
        assert.ok(summaryText.length > 15, `Expected non-empty summary, got: ${summaryText}`);
        if (expected.forbidUntranslatedEnglish) {
          assert.ok(
            !/supports native Metal|weights require|meets local MiniMax|below the recommended/i.test(summaryText),
            `Unexpected untranslated English in zh-CN summary: ${summaryText}`,
          );
          assert.ok(!/Unified RAM/i.test(gpuBadgeText), `Unexpected English badge in zh-CN: ${gpuBadgeText}`);
        }

        // Verify system requirements table renders localized copy across all 4 locales
        const reqCopy = getLocalH3SystemRequirementsCopy(locale);
        await page.waitForSelector('[data-testid="local-h3-requirements"]', { timeout: 5_000 });
        const reqText = await page.$eval('[data-testid="local-h3-requirements"]', (el) => el.textContent || '');
        assert.ok(reqText.includes(reqCopy.title), `Expected requirements title "${reqCopy.title}" for ${locale}`);
        assert.ok(reqText.includes(reqCopy.columns.item), `Expected spec header "${reqCopy.columns.item}" for ${locale}`);
        assert.ok(reqText.includes(reqCopy.columns.minimum), `Expected min header "${reqCopy.columns.minimum}" for ${locale}`);
        assert.ok(reqText.includes(reqCopy.columns.recommended), `Expected rec header "${reqCopy.columns.recommended}" for ${locale}`);
        assert.ok(reqText.includes(reqCopy.cloudNote), `Expected cloud note for ${locale}`);

        // Switch OS tabs (Windows -> Linux -> macOS) and verify table updates without overflow
        await page.click('[data-testid="local-h3-reqs-tab-win32"]');
        const winText = await page.$eval('[data-testid="local-h3-requirements"]', (el) => el.textContent || '');
        assert.ok(winText.includes('RTX 4090'), `Expected Windows GPU spec in ${locale}`);
        await page.click('[data-testid="local-h3-reqs-tab-linux"]');
        const linuxText = await page.$eval('[data-testid="local-h3-requirements"]', (el) => el.textContent || '');
        assert.ok(linuxText.includes('SGLang'), `Expected Linux engine spec in ${locale}`);
        await page.click('[data-testid="local-h3-reqs-tab-darwin"]');
        const macText = await page.$eval('[data-testid="local-h3-requirements"]', (el) => el.textContent || '');
        assert.ok(macText.includes('Apple Silicon'), `Expected macOS chip spec in ${locale}`);

        // Verify collapse/expand toggle works
        await page.click('[data-testid="local-h3-requirements-toggle"]');
        assert.equal(await page.$('[data-testid="local-h3-requirements"] table'), null);
        await page.click('[data-testid="local-h3-requirements-toggle"]');
        assert.ok(await page.$('[data-testid="local-h3-requirements"] table'));

        // Verify OPEND-7329: search clear button + empty state + DOM bounds
        const inputSel = '[data-testid="settings-nav-search-input"]';
        const clearBtnSel = '[data-testid="settings-nav-search-clear"]';
        const emptySel = '[data-testid="settings-nav-empty"]';
        const emptyClearSel = '[data-testid="settings-nav-empty-clear"]';

        assert.equal(await page.$(clearBtnSel), null);
        assert.equal(await page.$(emptySel), null);

        await page.click(inputSel);
        await page.type(inputSel, 'xyz');
        await page.waitForSelector(emptySel, { timeout: 5_000 });
        await page.waitForSelector(clearBtnSel, { timeout: 5_000 });

        const emptyText = await page.$eval(emptySel, (el) => el.textContent || '');
        assert.ok(emptyText.includes(expected.emptyTitle), emptyText);
        assert.ok(emptyText.includes(expected.clearLabel), emptyText);

        // DOM boundary assertions: clear button inside search wrap without overlapping input; empty state inside nav rail
        const bounds = await page.evaluate(() => {
          const rect = (sel: string) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            };
          };
          return {
            nav: rect('.otv-sc-nav'),
            wrap: rect('.otv-sc-search-wrap'),
            input: rect('[data-testid="settings-nav-search-input"]'),
            clear: rect('[data-testid="settings-nav-search-clear"]'),
            empty: rect('[data-testid="settings-nav-empty"]'),
            emptyClear: rect('[data-testid="settings-nav-empty-clear"]'),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.ok(bounds.nav && bounds.wrap && bounds.input && bounds.clear && bounds.empty && bounds.emptyClear);
        assert.ok(bounds.scrollWidth <= bounds.innerWidth + 1, 'No horizontal overflow');
        assert.ok(bounds.clear.right <= bounds.wrap.right + 1, 'Clear button stays inside search wrap');
        assert.ok(
          bounds.clear.top >= bounds.wrap.top - 1 && bounds.clear.bottom <= bounds.wrap.bottom + 1,
          'Clear button vertically contained',
        );
        assert.ok(bounds.input.right <= bounds.clear.left + 1, 'Search input does not overlap clear button');
        assert.ok(
          bounds.empty.left >= bounds.nav.left - 1 && bounds.empty.right <= bounds.nav.right + 1,
          'Empty state stays within nav rail',
        );
        assert.ok(
          bounds.emptyClear.right <= bounds.empty.right + 1 && bounds.emptyClear.bottom <= bounds.empty.bottom + 1,
          'Empty clear CTA inside empty card',
        );

        // Clicking empty-state clear button restores full nav
        await page.click(emptyClearSel);
        await page.waitForFunction(
          () =>
            !document.querySelector('[data-testid="settings-nav-empty"]') &&
            document.querySelectorAll('[data-testid^="settings-nav-"]').length >= 10,
          { timeout: 5_000 },
        );
        const valAfterEmptyClear = await page.$eval(inputSel, (el) => (el as HTMLInputElement).value);
        assert.equal(valAfterEmptyClear, '');

        // Typing matching query shows filtered items & inline clear button restores full list
        for (const query of ['h3', 'Tela', 'tela serve', 'Tela :8765', '8765']) {
          await page.type(inputSel, query);
          await page.waitForSelector(clearBtnSel, { timeout: 5_000 });
          assert.equal(await page.$(emptySel), null, query);
          assert.ok(await page.$('[data-testid="settings-nav-local-h3"]'), query);
          await page.click(clearBtnSel);
          await page.waitForSelector(clearBtnSel, { hidden: true, timeout: 5_000 });
        }

        // Escape clears search without closing settings
        await page.click(inputSel);
        await page.type(inputSel, 'xyz');
        await page.waitForSelector(emptySel, { timeout: 5_000 });
        await page.keyboard.press('Escape');
        await page.waitForFunction(
          () =>
            !document.querySelector('[data-testid="settings-nav-empty"]') &&
            Boolean(document.querySelector('[data-testid="settings-modal"]')),
          { timeout: 5_000 },
        );
      };

      // Live doctor report on host machine (zh-CN light & en-US dark)
      await runCase('zh-CN', 'light');
      await runCase('en-US', 'dark');
      // Settings navigation and H3 use English until their translations are available.
      await runCase('ja-JP', 'light');
      await runCase('ko-KR', 'dark');

      // Also verify mocked Apple Silicon low-disk report explicitly in zh-CN dark mode
      mockedDoctorReport = makeReport(
        {
          platform: 'darwin',
          arch: 'arm64',
          cpuModel: 'Apple M5 Pro',
          totalRamGb: 48,
          freeDiskGb: 70.7,
          gpuVendor: 'apple',
          gpuName: 'Apple M5 Pro',
          appleSilicon: true,
        },
        {
          recommendedEngine: 'h3c',
          recommendationCode: 'apple_h3c_low_disk',
          canRunLocally: true,
        },
      );
      await switchThemeAndLocale('zh-CN', 'dark');
      await page.click('[data-testid="local-h3-rescan-btn"]');
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="local-h3-summary"]')?.textContent?.includes('70.7 GB')),
        { timeout: 10_000 },
      );
      const zhMockSummary = await page.$eval('[data-testid="local-h3-summary"]', (el) => el.textContent || '');
      assert.ok(zhMockSummary.includes('Apple M5 Pro（48 GB 统一内存）'), zhMockSummary);
      assert.ok(zhMockSummary.includes('70.7 GB'), zhMockSummary);

      // Even a stale report with an installed helper must not advertise a
      // weights button on an unsupported Mac. Each mock has a distinct summary.
      const rescan = async (report: LocalH3DoctorReport, text: string) => {
        mockedDoctorReport = report;
        await page.click('[data-testid="local-h3-rescan-btn"]');
        await page.waitForFunction((needle: string) =>
          document.querySelector('[data-testid="local-h3-summary"]')?.textContent?.includes(needle),
          { timeout: 10_000 }, text);
      };
      const apple = mockedDoctorReport.hardware;
      for (const [arch, ram, code, text] of [
        ['x64', 32, 'hardware_below_threshold', 'Intel Mac'],
        ['arm64', 16, 'hardware_below_threshold', '16 GB'],
        ['arm64', 48, 'apple_h3c_os_unsupported', 'macOS 15'],
      ] as const) {
        await rescan(makeReport({
          ...apple, arch, totalRamGb: ram, cpuModel: 'Intel Mac', appleSilicon: arch === 'arm64',
        }, {
          recommendationCode: code, services: makeServices({ h3c: { installed: true, weightsReady: false } }),
        }), text);
        const cardText = await page.$eval('[data-testid="local-h3-card"]', el => el.textContent);
        assert.match(cardText, /推荐使用云端/);
        assert.doesNotMatch(cardText, /缺模型权重|下载权重并启用/);
        for (const selector of ['start-btn', 'guidance', 'cn-mirror-toggle']) {
          assert.equal(await page.$('[data-testid="local-h3-' + selector + '"]'), null);
        }
      }
      await rescan(makeReport({
        ...apple, platform: 'win32', arch: 'x64', appleSilicon: false,
        gpuVendor: 'nvidia', gpuName: 'NVIDIA RTX 4090', vramGb: 24, computeCapability: '8.9',
      }, {
        recommendedEngine: 'freevideo', recommendationCode: 'nvidia_freevideo_recommended', canRunLocally: true,
      }), 'RTX 4090');
      const mirrorSelector = '[data-testid="local-h3-cn-mirror-toggle"]';
      const checked = () => page.$eval(mirrorSelector, el => (el as HTMLInputElement).checked);
      const previous = await checked();
      await page.click(mirrorSelector);
      assert.equal(await checked(), !previous);
      assert.equal(await page.$('[data-testid="local-h3-folder"]'), null);
      assert.ok(await page.$('[data-testid="local-h3-start-btn"]'));

      // Verify narrow viewport (<= 720px): search bar stays un-squished and empty-state row keeps icon beside title
      await page.setViewport({ width: 640, height: 800 });
      await page.click('[data-testid="settings-nav-search-input"]');
      await page.type('[data-testid="settings-nav-search-input"]', 'xyz');
      await page.waitForSelector('[data-testid="settings-nav-empty"]', { timeout: 5_000 });
      const narrowBounds = await page.evaluate(() => {
        const rect = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          };
        };
        return {
          nav: rect('.otv-sc-nav'),
          wrap: rect('.otv-sc-search-wrap'),
          clear: rect('[data-testid="settings-nav-search-clear"]'),
          empty: rect('[data-testid="settings-nav-empty"]'),
          emptyIcon: rect('.otv-sc-nav-empty-icon'),
          emptyStatus: rect('.otv-sc-nav-empty-status'),
          emptyClear: rect('[data-testid="settings-nav-empty-clear"]'),
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      assert.ok(
        narrowBounds.nav &&
          narrowBounds.wrap &&
          narrowBounds.clear &&
          narrowBounds.empty &&
          narrowBounds.emptyIcon &&
          narrowBounds.emptyStatus &&
          narrowBounds.emptyClear,
      );
      assert.ok(narrowBounds.scrollWidth <= narrowBounds.innerWidth + 1, 'No horizontal overflow at 640px');
      assert.ok(narrowBounds.wrap.height >= 30, `Search wrap must not collapse at 640px, got ${narrowBounds.wrap.height}px`);
      assert.ok(
        narrowBounds.clear.top >= narrowBounds.wrap.top - 1 && narrowBounds.clear.bottom <= narrowBounds.wrap.bottom + 1,
        'Clear button stays vertically inside search wrap at 640px',
      );
      assert.ok(
        narrowBounds.emptyStatus.left - narrowBounds.emptyIcon.right <= 20,
        'Empty-state icon stays adjacent to title at 640px',
      );
      assert.ok(
        narrowBounds.emptyClear.right <= narrowBounds.empty.right + 1 &&
          narrowBounds.empty.bottom <= narrowBounds.nav.bottom + 1,
        'Empty-state row fits inside narrow nav rail without clipping',
      );

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    }
  });
});
