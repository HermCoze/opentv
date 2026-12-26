import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from '../server/index.ts';
import { toAssetRef } from '../server/projects/asset-paths.ts';
import { imageInputKey } from '../shared/rejected-image.ts';
import type { CanvasNode } from '../shared/types.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

test('canvas run controls account for upstream images regenerated in the same workflow', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-image-workflow-'));
  const studio = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), webDistDir: path.resolve('web/dist'), enableWatcher: false,
  });
  t.after(async () => {
    await studio.close();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(studio.providers, 'listProviders', async () => [
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
  ]);
  t.mock.method(studio.providers, 'listModelsWithWarnings', async () => ({
    models: ['image', 'video'].map(modality => ({
      id: modality, name: modality, displayName: modality, providerId: 'atlascloud', providerKind: 'atlascloud',
      modality, supportedModes: [modality === 'image' ? 'text-to-image' : 'image-to-video'],
      categories: [modality === 'image' ? 'TEXT-TO-IMAGE' : 'IMAGE-TO-VIDEO'], costTier: 'standard', available: true,
    })),
    warnings: [],
  }));
  const { project, canvas } = await studio.store.createProject({ name: 'Workflow' });
  const asset = await studio.store.saveAssetBuffer(project.id, {
    filename: 'frame.png', kind: 'image', buffer: VALID_PNG_BUFFER,
  });
  const image: CanvasNode = {
    id: 'frame', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Frame', nodeType: 'image', status: 'completed', stale: true, outputAssets: [toAssetRef(asset)],
      model: 'image', providerId: 'atlascloud', prompt: 'Forest', mode: 'text-to-image' },
  };
  const video: CanvasNode = {
    id: 'shot', type: 'video', position: { x: 520, y: 0 },
    data: { label: 'Shot', nodeType: 'video', status: 'completed', stale: true,
      model: 'video', providerId: 'atlascloud', prompt: 'Pan', mode: 'image-to-video' },
  };
  const graph = { nodes: [image, video], edges: [{ id: 'edge', source: image.id, target: video.id }] };
  video.data.rejectedImage = { key: imageInputKey({ ...canvas, ...graph }, video) };
  assert.notEqual(video.data.rejectedImage.key, '[]');
  await studio.store.updateCanvas(project.id, canvas.id, graph);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
    await page.waitForSelector('.otv-bar-run-btn');
    const disabled = (selector: string) => page.$eval(selector, el => (el as HTMLButtonElement).disabled);
    const menu = async (target: string, selector: string) => {
      await page.$eval(target, el => el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, clientX: 620, clientY: 280, button: 2,
      })));
      await page.waitForSelector(selector);
      const result = await disabled(selector);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.otv-ctx-item', { hidden: true });
      return result;
    };
    const shot = '[data-id="shot"].react-flow__node';
    const frame = '[data-id="frame"].react-flow__node';
    await page.waitForSelector(shot);
    const downstream = '.otv-ctx-item:nth-of-type(2)';
    assert.equal(await menu(shot, downstream), true);
    const all = await disabled('.otv-bar-run-btn');
    const fromNode = await menu(frame, downstream);
    const stale = await menu('.react-flow__pane', '.otv-ctx-item.warning');
    await page.click(frame);
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.down(modifier);
    await page.click(shot);
    await page.keyboard.up(modifier);
    await page.waitForSelector('.otv-multiselect-bar');
    const selected = await page.$$eval('.otv-multiselect-bar button', buttons =>
      buttons.find(button => /批量运行|Run Selected/.test(button.innerText))?.disabled);
    assert.deepEqual({ fromNode, selected, all, stale }, { fromNode: false, selected: false, all: false, stale: false });
    await studio.store.updateProject(project.id, { tags: ['adaptation'] });
    video.data.status = 'error';
    await studio.store.updateCanvas(project.id, canvas.id, graph);
    const target = page.url();
    await page.close();
    page = await browser.newPage();
    await page.goto(target);
    await page.waitForSelector(frame);
    assert.equal(await menu(frame, downstream), false);
    assert.equal(await disabled('.otv-bar-run-btn'), true, 'Run All reuses the completed adaptation frame');
  } finally {
    await browser.close();
  }
});
