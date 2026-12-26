import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCompatibleImage } from '../server/providers/compatible.ts';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { makeValidPng } from './fixtures/media.ts';

const relay = { providerId: 'relay', baseUrl: 'https://relay.invalid/v1' };
const png = makeValidPng(1, 2, 3, 32, 32);
const ratios = ['1:1', '16:9', '9:16', '4:3', '3:4', '21:9'];

for (const model of ['gpt-image-1', 'gpt-image-1.5', 'gpt-image-1-mini', 'doubao-seedream-4-5', 'gemini-2.5-flash-image', 'nano-banana-pro']) {
  test(`relay sends fixed dimensions for ${model} on generations and both edit encodings`, async t => {
    const [entry] = compatibleCatalog(relay, readCompatibleCatalog([{ id: model }]));
    const calls: Request[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      calls.push(new Request(url, init));
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    });
    for (const protocol of ['images', 'openai-images-edit', 'openai-images-edit-json'] as const) {
      const editing = protocol !== 'images';
      const descriptor = editing ? compatibleCatalog({ ...relay, customModels: [{
        ...entry, supportsReferenceImages: true, supportedModes: ['image-to-image'],
        compatible: { source: 'manual', protocol, declared: { protocol } }, capabilities: { maxInputImages: 1 },
      }] }, new Map())[0] : entry;
      for (const aspectRatio of [...ratios, 'auto']) {
        const [result] = await generateCompatibleImage({ ...relay, model, descriptor, prompt: 'light', aspectRatio,
          referenceImages: editing ? [png] : [] });
        assert.deepEqual(result.buffer, png);
        const call = calls.pop()!;
        assert.equal(call.url, relay.baseUrl + (editing ? '/images/edits' : '/images/generations'));
        const body = protocol === 'openai-images-edit' ? Object.fromEntries(await call.formData()) : await call.json();
        assert.equal(body.aspect_ratio, undefined);
        if (aspectRatio === 'auto') assert.equal(body.size, undefined);
        else {
          const [x, y] = aspectRatio.split(':').map(Number);
          if (model.startsWith('gpt-image-1')) {
            assert.equal(body.size, x === y ? '1024x1024' : x > y ? '1536x1024' : '1024x1536');
          } else {
            assert.ok(body.size, aspectRatio);
            const [w, h] = body.size.split('x').map(Number);
            assert.equal(w * y, h * x);
          }
        }
      }
    }
  });
}

test('relay size restrictions are checked before dispatch without granting edit access', async () => {
  for (const model of ['seedream-4.5', 'vendor/nano_banana_pro', 'gemini-nano-banana-3']) {
    const [descriptor] = compatibleCatalog(relay, readCompatibleCatalog([{ id: model, capabilities: {
      profiles: { generations: { profiles: [{ aspect_ratio: '4:3', resolution: '2K' }] } },
    } }]));
    assert.deepEqual(descriptor.supportedModes, ['text-to-image']);
    const request = { ...relay, descriptor, model, prompt: 'light', beforeDispatch: async () => assert.fail('unexpected dispatch') };
    await assert.rejects(generateCompatibleImage({ ...request, aspectRatio: '16:9' }), /does not support 16:9/);
    await assert.rejects(generateCompatibleImage({ ...request, aspectRatio: '4:3', resolution: '4K' }), /does not support 4:3/);
    await assert.rejects(generateCompatibleImage({ ...request, referenceImages: [png] }), /does not support image-to-image/);
  }
});
