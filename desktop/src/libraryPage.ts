import copy from '../../shared/library-text.json' with { type: 'json' };
import type { LibraryResult } from '../../shared/library-contract.ts';
import type { NativeLocale } from './i18n.ts';

export function libraryPage(locale: NativeLocale, dir: string | undefined, back: string | undefined,
  issue: LibraryResult, override = false, backup = false, legacy = false) {
  const t = copy[locale];
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const button = (action: string, text: string, enabled = true) =>
    enabled ? `<a href="https://library.invalid/${action}">${text}</a>` : `<span aria-disabled="true">${text}</span>`;
  return `<!doctype html><html lang="${locale}"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>${t.recovery}</title><style>
    :root{color-scheme:light dark}body{margin:0;background:Canvas;color:CanvasText;font:15px/1.55 system-ui}
    main{margin:auto;padding:36px;max-width:600px}h1{margin:0 0 12px;font-size:24px}
    code{user-select:all;overflow-wrap:anywhere;display:block;background:color-mix(in srgb,CanvasText 6%,Canvas);padding:12px;border-radius:8px}
    p{margin:14px 0}nav{display:flex;gap:8px;flex-wrap:wrap;margin-top:24px}
    a,span{padding:8px 12px;border:1px solid GrayText;border-radius:8px;font-size:14px;text-decoration:none;color:inherit}
    a:first-child{background:CanvasText;color:Canvas;border-color:CanvasText}span{opacity:.5}
    </style><main><h1>${t.recovery}</h1><p>${override ? t.env : backup && dir ? t.backup : legacy ? t.legacy : dir ? t.reconnect : t.corrupt}</p>
    ${dir ? '<code>' + escape(dir) + '</code>' : ''}
    ${issue.error ? '<p role="alert">' + t[issue.error] + ' ' + (issue.tools ?? []).join(' · ') + '</p>' : ''}
    <nav>${button('retry', t.retry)}${button('locate', t.locate, !!dir && !legacy)}${button('back', t.back, !!back)}</nav></main></html>`;
}
