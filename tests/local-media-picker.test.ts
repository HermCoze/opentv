import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLocalVideoModels } from '../server/providers/local-video-models.ts';
import { getModelPresentation } from '../shared/model-presentation.ts';
import { matchesDockSearch, dockModelLabel, findDockSelection } from '../web/src/components/canvas/dockModelDisplay.ts';

const provider = { id: 'custom-local', kind: 'local-video', name: 'Synthetic', enabled: true } as const;

for (const engine of ['freevideo', 'comfyui', 'sglang', 'tela', 'h3c', 'h3-ncnn'] as const) {
  const models = buildLocalVideoModels(provider, engine);
  test(`${engine} keeps local prices and engine capabilities`, () => {
    const image = models.find(m => m.modality === 'image');
    if (engine === 'h3c' || engine === 'h3-ncnn') {
      assert.equal(image, undefined);
      assert.ok(models.some(m => m.modality === 'video'));
    } else {
      assert.ok(image);
      assert.equal(image.supportedModes?.includes('image-to-image'), engine === 'tela');
    }
    for (const model of models) {
      assert.equal(getModelPresentation(model).tags.some(t => t.id === 'value'), false);
      assert.equal(model.priceLabel, 'Local · Free');
      assert.equal(model.costTier, 'budget-10x');
    }
  });
  test(`${engine} searches declared aliases within the selected modality`, () => {
    for (const model of models) {
      for (const alias of model.aliases!) {
        const hits = models.filter(m => m.modality === model.modality && matchesDockSearch(m, alias));
        assert.ok(hits.includes(model), alias);
      }
      assert.ok(matchesDockSearch(model, model.id));
      assert.ok(matchesDockSearch(model, model.displayName.toLowerCase()));
      assert.ok(matchesDockSearch(model, model.description!.toLowerCase()));
      assert.ok(!matchesDockSearch(model, 'unknown-alias'));
    }
  });
  test(`${engine} prefixes local selections and leaves lookalikes alone`, () => {
    for (const model of models) {
      for (const prefix of ['本地', 'Local']) {
        assert.equal(dockModelLabel(model, model.id, prefix, () => 'H3'), prefix + ' H3');
        assert.equal(dockModelLabel(undefined, 'legacy', prefix, id => id ?? ''), 'legacy');
        const copy = { ...model, providerKind: 'openai-compatible' as const };
        assert.equal(dockModelLabel(copy, 'H3', prefix, id => id ?? ''), 'H3');
        assert.ok(getModelPresentation(copy).tags.some(t => t.labelZh === '1/10价' && t.labelEn === '1/10 Cost'));
        assert.ok(!matchesDockSearch(copy, 'local-h3-image'));
      }
    }
  });
}

test('saved aliases respect provider scope, modality and exact ID priority', () => {
  for (const local of buildLocalVideoModels(provider, 'tela')) {
    for (const alias of local.aliases!) {
      const other = { ...local, id: alias, providerKind: 'openai-compatible' as const, providerId: 'other' };
      const models = [local, other];
      const saved = findDockSelection(models, local.modality, alias.toUpperCase(), local.providerId);
      assert.equal(saved, local);
      assert.equal(findDockSelection(models, local.modality, alias), other);
      assert.equal(findDockSelection(models, local.modality, alias, 'removed'), undefined);
      assert.equal(findDockSelection(models, 'audio', alias), undefined);
      assert.equal(findDockSelection([local], local.modality, alias), local);
    }
  }
});

test('local aliases use the canonical name exactly once in both languages', () => {
  for (const model of buildLocalVideoModels(provider, 'tela')) {
    const name = model.displayName.split(' · ')[0];
    for (const alias of model.aliases!) {
      const saved = findDockSelection([model], model.modality, alias);
      const format = (id?: string) => id === model.id ? name : 'Local H3';
      for (const prefix of ['本地', 'Local']) {
        assert.equal(dockModelLabel(saved, alias, prefix, format), prefix + ' ' + name);
      }
    }
  }
});

test('local alias search accepts prefixes and substrings', () => {
  const model = buildLocalVideoModels(provider, 'h3c').find(item => item.aliases?.length);
  assert.ok(model);
  const alias = model.aliases![0].toLowerCase();
  assert.ok(matchesDockSearch(model, alias.slice(0, Math.max(1, alias.length - 2))));
});

test('missing video nodes disable only the video row and show recovery guidance in the dock', async t => {
  const { loadCanvasStore } = await import('./helpers/canvas-store.ts');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { server: vite } = await loadCanvasStore(t);
  const { DockModelPickerContent, DockModelLabel } = await vite.ssrLoadModule('/src/components/canvas/DockModelPickerContent.tsx');
  const models = buildLocalVideoModels(provider, 'comfyui');
  const missing = ['MiniMaxH3Loader'];
  for (const modelTab of ['video', 'image']) {
    const model = models.find(m => m.modality === modelTab)!;
    const html = renderToStaticMarkup(createElement(DockModelPickerContent, {
      modelTab, filteredModels: [model], providers: [provider], modelSearch: '', videoWarnings: { [provider.id]: missing },
    }));
    if (modelTab === 'video') {
      assert.match(html, /<button[^>]*disabled=""[^>]*data-available="false"/);
      assert.match(html, /MiniMaxH3Loader.*OPENTV_LOCAL_H3_WORKFLOW/);
      const label = renderToStaticMarkup(createElement(DockModelLabel, { modelId: model.id, label: model.displayName, missing }));
      assert.match(label, /otv-badge-warning.*MiniMaxH3Loader/);
    } else {
      assert.match(html, /data-available="true"/);
      assert.doesNotMatch(html, /MiniMaxH3Loader/);
    }
  }
});
