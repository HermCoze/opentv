import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { LibraryCommand, LibraryInfo, LibraryResult } from '@shared/library-contract';
import text from '@shared/library-text.json';
import { formatStorage, storageText } from '@shared/storage';
import { getHost, library, storage } from '../../host';
import { useAppStore } from '../../store/useAppStore';
import { requestLibrary as request, useMigration, refreshMigration } from './libraryMigration';
import { ConfirmDialog } from '../common/ConfirmDialog';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;
const pathStyle = { overflowWrap: 'anywhere', userSelect: 'text' } as const;

export function LibrarySettings({ mode, refresh }: { mode: 'storage' | 'privacy' | 'empty'; refresh?: boolean }) {
  const locale = useAppStore(s => s.locale);
  const t = text[locale];
  const healthPath = useAppStore(s => s.health?.projectsDir);
  const selectSection = useAppStore(s => s.setSettingsSection);
  const canManage = !mounted && getHost().surface === 'desktop' && getHost().available(library);
  const unfinished = useMigration(s => !!s.status?.pending.length);
  const unavailable = useMigration(s => s.unavailable);
  const [info, setInfo] = useState<LibraryInfo>();
  const [state, setState] = useState<LibraryResult>({});
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<'choose' | 'back' | 'locate'>('choose');
  const active = useRef(false);
  const outstanding = useRef<string | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (outstanding.current) void request({ action: 'cancel', id: outstanding.current });
    };
  }, []);
  useEffect(() => {
    if (!canManage || refresh) return;
    let alive = true;
    void request({ action: 'info' }).then(result => { if (alive) setInfo(result.info); });
    return () => { alive = false; };
  }, [canManage, refresh]);

  if (mounted) return null;
  if (mode === 'privacy') {
    return (
      <div className="otv-sc-row">
        <div className="otv-sc-row-info">
          <div className="otv-sc-row-label">{t.label}</div>
          <code className="otv-sc-row-desc" style={pathStyle}>{(canManage ? info?.dir : healthPath) || t.unavailable}</code>
        </div>
        {canManage && getHost().available(storage) && (
          <Button size="sm" variant="secondary" data-testid="library-settings" onClick={() => {
            selectSection('general');
            requestAnimationFrame(() => document.getElementById('library-settings')?.scrollIntoView({ block: 'start' }));
          }}>{storageText[locale].title}</Button>
        )}
      </div>
    );
  }
  if (!canManage || (mode === 'empty' && !info?.previous)) return null;
  const { plan, error, tools } = state;
  const disabled = busy || !info || info.source === 'env' || info.source === 'explicit';

  async function run(command: LibraryCommand) {
    if (busy) return;
    if (command.action === 'choose' || command.action === 'back' || command.action === 'locate') setLast(command.action);
    setBusy(true);
    try {
      outstanding.current = undefined;
      const result = await request(command);
      const id = result.plan?.id ?? result.retry;
      if (!active.current) {
        if (id) await request({ action: 'cancel', id });
        return;
      }
      outstanding.current = id;
      setState(result);
    } catch {
      setState({ error: 'failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={mode === 'empty' ? 'otv-card otv-card-pad' : 'otv-sc-row-desc'}
      data-testid={'library-' + mode}
      style={{ ...pathStyle, display: 'grid', gap: 'var(--od-space-8)', textAlign: 'start' }}>
      {mode === 'empty' && <span className="otv-muted">{t.from}</span>}
      <code>{info?.dir || t.unavailable}</code>
      {mode === 'storage' && info && (
        <div>
          {t.source} · {t[info.source]}<br />
          {t.free} · {info.free === undefined ? t.unavailable : formatStorage(info.free, locale)}
        </div>
      )}
      {mode === 'storage' && !disabled && <div>{t.hint}</div>}
      {mode === 'empty' && info?.previous && <div>{t.previousProjects.replace('{path}', () => info.previous!)}</div>}
      {info?.draftDirs?.map(dir => <div key={dir} data-testid="library-unsaved">{t.unsaved.replace('{path}', () => dir)}</div>)}
      {error && <div role="alert">{t[error]} {tools?.join(' · ')}</div>}
      <div style={{ display: 'flex', gap: 'var(--od-space-8)', flexWrap: 'wrap' }}>
        {mode === 'storage' && info && (info.source === 'config' || info.source === 'default') && <>
          <Button size="sm" variant="primary" data-testid="library-migrate" disabled={busy}
            onClick={() => useMigration.setState({ open: 'plan' })}>{t.migrate}</Button>
          {unfinished && <Button size="sm" variant="secondary" data-testid="library-pending"
            onClick={async () => {
              await refreshMigration();
              if (useMigration.getState().status?.pending.length) useMigration.setState({ open: 'status' });
            }}>{t.pending}</Button>}
          {unavailable && <Button size="sm" variant="secondary" onClick={() => void refreshMigration(true)}>
            {t.pending} · {t.retry}
          </Button>}
        </>}
        {mode === 'storage' && (
          <Button size="sm" variant="secondary" data-testid="library-change" disabled={disabled}
            onClick={() => void run({ action: 'choose' })}>{t.change}</Button>
        )}
        {info?.previous && (
          <Button size="sm" variant="secondary" data-testid="library-back" disabled={disabled}
            onClick={() => void run({ action: 'back' })}>{t.back}</Button>
        )}
        {mode === 'storage' && info?.previous && (
          <Button size="sm" variant="secondary" data-testid="library-locate" disabled={disabled}
            onClick={() => void run({ action: 'locate' })}>{t.locatePrevious}</Button>
        )}
        {error && <Button size="sm" disabled={disabled} onClick={() => void run(state.retry ? { action: 'retry', id: state.retry } : { action: last })}>{t.retry}</Button>}
      </div>
      {plan && (
        <ConfirmDialog open title={t.confirm} confirmLabel={t.save} confirmVariant="primary" loading={busy}
          cancelLabel={t.cancel} closeLabel={t.cancel} testId="library-confirm"
          details={<div style={{ display: 'grid', gap: 'var(--od-space-8)', ...pathStyle }}>
            <span className="otv-muted">{t.from}</span><code>{plan.from}</code>
            <span className="otv-muted">{t.to}</span><code>{plan.to}</code>
            {plan.legacy && <strong>{t.verifyPath}</strong>}
            <strong>{t.hidden.replace('{projects}', String(plan.projects)).replace('{links}', String(plan.links))}</strong>
          </div>}
          description={t.warning} onConfirm={() => void run({ action: 'commit', id: plan.id })}
          onCancel={() => void run({ action: 'cancel', id: plan.id })} />
      )}
    </div>
  );
}
