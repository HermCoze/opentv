import { sameLocalEndpoint } from '../shared/local-video-engine.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getModelPresentation } from '../shared/model-presentation.ts';
import { sanitizeUserErrorMessage } from '../shared/media-limit.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { formatProviderTestFailureMessage } from '../shared/provider-errors.ts';

test('only local H3 video drops the cloud cost comparison', () => {
  const local = { id: 'local/minimax-h3-fl2va', name: 'H3', displayName: 'H3', providerId: 'local',
    providerKind: 'local-video', modality: 'video', categories: [], costTier: 'standard' } as const;
  const meta = getModelPresentation({ ...local, categories: [] });
  assert.match(meta.summaryZh, /本地/);
  assert.match(meta.summaryEn, /local/i);
  assert.doesNotMatch(meta.summaryZh + meta.summaryEn, /1\/10|成本|cost/i);
  assert.match(getModelPresentation({ ...local, categories: [], id: 'cloud/h3', providerKind: 'openai-compatible' }).summaryEn, /1\/10/);
});

test('provider connection tests localize missing H3 weights', () => {
  const message = 'h3.c binary connected, but model weights are missing, empty, or failed verification.';
  assert.match(formatProviderTestFailureMessage({ message, isLocalEndpoint: true }, {
    providerKind: 'local-video', isZh: true,
  }), /下载权重并启用/);
});

for (const [engine, message] of [
  ['Vulkan', 'h3-ncnn-vulkan weights not found in "C:/Users/Demo". Download nihui-szyl/h3-ncnn or run setup-h3.sh'],
  ['Metal', 'Verify FL2VA weights in Local H3 settings.'],
]) {
  test(engine + ' missing weights localize node details and toast', () => {
    for (const zh of [true, false]) {
      const detail = sanitizeUserErrorMessage(message, zh)!;
      const locale = zh ? 'zh-CN' : 'en-US';
      assert.equal(formatUserError(message, locale), detail);
      assert.equal(formatUserError(detail, locale, { context: 'node' }), detail);
      assert.match(detail, zh ? /下载权重并启用/ : /Download Weights/);
      assert.ok(detail.includes(engine));
      assert.doesNotMatch(detail, zh ? /Users|\.sh|weights|settings/i : /Users|\.sh|\p{Script=Han}/u);
    }
  });
}

test('the connected badge accepts loopback aliases but distinguishes ports and prefixes', () => {
  const active = 'http://127.0.0.1:8188';
  assert.ok(sameLocalEndpoint('http://localhost:8188/', active));
  assert.ok(!sameLocalEndpoint('http://localhost:8189', active));
  assert.ok(!sameLocalEndpoint('http://localhost:8188/comfy', active));
  assert.ok(!sameLocalEndpoint('http://localhost.example:8188', active));
});
