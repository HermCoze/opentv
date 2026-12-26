import type { Issue, Plan, Progress } from '@shared/library-migration';
import { formatStorage } from '@shared/storage';
import common from '@shared/library-text.json';
import text from '../../i18n/library-migration.json';
import { useAppStore } from '../../store/useAppStore';

type Messages = typeof text['en-US'];
const messages: Record<string, keyof Messages> = {
  ENOSPC: 'space', EDQUOT: 'space', nonempty: 'notEmpty', network: 'network', list: 'list', nested: 'destination',
  EACCES: 'access', EPERM: 'access', EROFS: 'access', unreadable: 'access', permissions: 'access', write: 'access',
  project: 'document', canvas: 'document', schema: 'document', invalidJson: 'document', metadataTooLarge: 'document',
  registry: 'document', binding: 'document', asset: 'media', nameCollision: 'name', unsupportedName: 'name',
  unsupported: 'special', attributes: 'special', changed: 'changed', corrupt: 'changed', missing: 'changed',
  unowned: 'changed', unverified: 'changed', watch: 'changed', startup: 'startup', library_tools: 'toolSync',
  invalid: 'offline', library_missing: 'offline', library_replaced: 'offline', library_unavailable: 'offline',
  ENOENT: 'offline', stale: 'stale', library_stale: 'stale', moreProblems: 'more',
};
const shared = ['removable', 'cloud', 'root', 'protected', 'writable', 'unknown',
  'diskCheck', 'replaced', 'drafts', 'busy', 'restart'] as const;

export function Problems({ issues }: { issues: Issue[] }) {
  const locale = useAppStore(s => s.locale);
  const t = text[locale];
  if (!issues.length) return null;
  return <div className="otv-copy-issues" role="alert">
    {issues.map(({ code, file, missing }, i) => {
      const key = shared.find(k => k === (code === 'library_busy' ? 'busy' : code));
      const message = key ? common[locale][key] : Object.hasOwn(messages, code) ? t[messages[code]] : t.fallback;
      return <div key={i}>
        {message}
        {file && <code>{file}</code>}
        {missing && <code>{t.missing} · {missing}</code>}
      </div>;
    })}
  </div>;
}

export function Folders({ from, to }: { from?: string; to?: string }) {
  const t = text[useAppStore(s => s.locale)];
  return <div className="otv-copy-folders">
    {from && <div><span>{t.source}</span><code>{from}</code></div>}
    {to && <div><span>{t.target}</span><code>{to}</code></div>}
  </div>;
}

export function Preview({ plan }: { plan: Plan }) {
  const locale = useAppStore(s => s.locale);
  const t = text[locale];
  const labels = common[locale];
  const scanned = plan.required > 0;
  return <>
    <Folders {...plan} />
    {scanned && <div className="otv-copy-stats">
      <div><span>{t.projects}</span><strong>{plan.projects.toLocaleString(locale)}</strong></div>
      <div><span>{t.files}</span><strong>{plan.files.toLocaleString(locale)} · {formatStorage(plan.bytes, locale)}</strong></div>
      <div><span>{t.required}</span><strong>{formatStorage(plan.required, locale)}</strong></div>
      <div><span>{labels.free}</span><strong>{formatStorage(plan.free, locale)}</strong></div>
    </div>}
    {scanned && plan.links > 0 && <div>{t.linked} · {plan.links.toLocaleString(locale)}</div>}
    {scanned && <div>{t.conflicts} · {plan.conflicts.length ? t.preserve : t.none}
      {plan.conflicts.map(file => <code key={file}>{file}</code>)}</div>}
    {plan.problems.length ? <><strong>{t.blocked}</strong><Problems issues={plan.problems} /></> :
      <><div>{t.pause}</div><div className="otv-copy-note">{t.keep}</div></>}
  </>;
}

export function CopyProgress({ value }: { value: Progress }) {
  const locale = useAppStore(s => s.locale);
  const t = text[locale];
  const { phase, bytes, total } = value;
  const percent = total && (phase === 'copying' || phase === 'verifying')
    ? Math.min(100, Math.floor(bytes * 100 / total)) : undefined;
  return <div className="otv-copy-meter">
    {percent !== undefined && <div>{formatStorage(bytes, locale)} / {formatStorage(total, locale)}<strong>{percent}%</strong></div>}
    <progress max={100} value={percent} aria-label={t[phase]} />
  </div>;
}
