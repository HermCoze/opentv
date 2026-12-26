import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { ApiError } from '../web/src/api/job-poll.ts';
import { formatProgress } from '../web/src/i18n/job-progress.ts';
import { localMediaMessage } from '../web/src/i18n/local-media.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { adaptationMediaError, formatUserError } from '../web/src/utils/errorDisplay.ts';
import { classifyNodeError, nodeErrorHookId } from '../web/src/utils/monetization.ts';

const summary = '1 个节点失败，跳过 0 个依赖节点。请重试 Shot · ';

for (const status of [401, 403]) {
  test('ComfyUI history ' + status + ' keeps the accepted prompt and reports local access denial', async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(init.method + ' ' + path);
      if (path === '/object_info') return Response.json({ MiniMaxH3Loader: {}, MiniMaxH3Sampler: {}, SaveVideo: {} });
      if (path === '/prompt') return Response.json({ prompt_id: 'accepted' });
      return new Response('private upstream detail', { status });
    });
    await assert.rejects(generateLocalVideo({
      baseUrl: 'http://localhost:8188', notes: 'engine=comfyui', model: 'local/minimax-h3-fl2va', prompt: 'rain',
    }), (error: Error) => {
      assert.deepEqual(calls, ['GET /object_info', 'POST /prompt', 'GET /history/accepted']);
      assert.equal(error.message, 'Local ComfyUI/FreeVideo /history failed (HTTP ' + status + ')');
      for (const input of [error.message, summary + error.message, new ApiError(error.message, 500)]) {
        assert.equal(classifyNodeError(input), undefined);
        assert.match(formatUserError(input, 'zh-CN'), /本地 ComfyUI.*拒绝.*队列/);
        assert.match(formatUserError(input, 'en-US'), /Local ComfyUI.*denied.*queue/);
        for (const locale of locales) {
          const text = formatUserError(input, locale, { context: 'node' });
          assert.match(text, /ComfyUI/);
          assert.doesNotMatch(text, /OpenDesign|API Key|retry|重试|private|\/history/i);
          assert.equal(formatProgress(error.message, locale), text);
          assert.equal(adaptationMediaError(error.message, locale), text);
          assert.equal(formatUserError(text, locale), text);
        }
      }
      return true;
    });
  });
}

for (const status of [400, 401, 402, 403, 429, 500]) {
  test('saved ComfyUI upload ' + status + ' ignores legacy response details', () => {
    const current = 'ComfyUI /upload/image failed (HTTP ' + status + ')';
    const legacy = current + ': private upstream detail\nHTTP 401 invalid API key';
    for (const raw of [legacy, current, summary + legacy]) {
      const code = classifyNodeError(raw);
      assert.equal(nodeErrorHookId(code, false), null);
      assert.equal(code, undefined);
      for (const locale of locales) {
        const expected = formatUserError(current, locale, { context: 'node' });
        assert.equal(formatUserError(raw, locale, { context: 'node' }), expected);
        assert.equal(formatProgress(raw, locale), expected);
        assert.equal(adaptationMediaError(raw, locale), expected);
        assert.doesNotMatch(expected, /private|API key|OpenDesign|\/upload/i);
      }
    }
  });
}

test('provider names and quoted ComfyUI errors do not override cloud failures', () => {
  for (const raw of [
    'Other /upload/image failed (HTTP 403): details',
    'OpenDesign HTTP 403 · ComfyUI /upload/image failed (HTTP 403): details',
    'OpenDesign HTTP 403 · ComfyUI /upload/image failed (HTTP 403)',
    'Other /history failed (HTTP 403)',
    'OpenDesign HTTP 403: Local ComfyUI/FreeVideo /history failed (HTTP 403)',
  ]) {
    assert.equal(localMediaMessage(raw, 'en-US'), undefined);
    assert.equal(classifyNodeError(raw), 'tier_limit_exceeded');
  }
});

const labeled = '1 个节点失败，跳过 0 个依赖节点。请重试 分镜 1 视频 · H3 · ';
const historyError = (status: number) => 'Local ComfyUI/FreeVideo /history failed (HTTP ' + status + ')';
const uploadError = (status: number) => 'ComfyUI /upload/image failed (HTTP ' + status + ')';

for (const raw of [
  ...[401, 403].map(historyError),
  ...[401, 402, 403, 429, 500].flatMap(status => [uploadError(status), uploadError(status) + ': detail · HTTP 401']),
]) {
  test('workflow label with separators preserves ' + raw, () => {
    const wrapped = labeled + raw;
    assert.equal(classifyNodeError(wrapped), undefined);
    for (const locale of locales) {
      const expected = formatUserError(raw, locale, { context: 'node' });
      assert.equal(formatUserError(wrapped, locale, { context: 'node' }), expected);
      assert.equal(formatProgress(wrapped, locale), expected);
      assert.equal(adaptationMediaError(wrapped, locale), expected);
    }
  });
}

for (const raw of [historyError(403), uploadError(403)]) {
  test('cloud failures retain their classification when quoting translations of ' + raw, () => {
    for (const source of locales) {
      const hint = formatUserError(raw, source);
      for (const locale of locales) {
        assert.equal(localMediaMessage(hint, locale), formatUserError(raw, locale));
        for (const prefix of ['', labeled]) {
          const cloud = prefix + 'OpenDesign HTTP 403 · ' + hint;
          assert.equal(localMediaMessage(cloud, locale), undefined);
          assert.equal(classifyNodeError(cloud), 'tier_limit_exceeded');
        }
      }
    }
  });
}

test('workflow parsing stops at a provider failure before a quoted ComfyUI operation', () => {
  for (const provider of ['OpenDesign HTTP 403', 'Other failed (HTTP 403)', 'AtlasCloud: plan_required']) {
    for (const quote of [historyError(403), uploadError(403), uploadError(403) + ': detail']) {
      const cloud = labeled + provider + ' · ' + quote;
      assert.equal(classifyNodeError(cloud), 'tier_limit_exceeded');
      for (const locale of locales) assert.equal(localMediaMessage(cloud, locale), undefined);
    }
  }
});

test('saved video node errors retain their label and generation-specific translation', () => {
  const saved = 'MiniMaxH3Loader · Missing node. Install the node in ComfyUI and restart the engine.';
  assert.equal(localMediaMessage(saved, 'zh-CN'), 'MiniMaxH3Loader · 缺少此节点。请在 ComfyUI 中安装该节点并重启引擎。');
});
