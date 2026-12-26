import { lazy, Suspense } from 'react';
import { Button } from 'open-design-ui/button';
import { getHost, library, storage } from '../../host';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';

declare const __OPENTV_MOUNTED__: boolean;
const mounted = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

const LibraryHint = lazy(() => import('../settings/LibrarySettings').then(m => ({ default: m.LibrarySettings })));

export function ProjectListNotice() {
  const t = useI18n().projectList;
  const notice = useAppStore(s => s.projectListNotice);
  const loaded = useAppStore(s => s.projectsLoaded);
  const retry = useAppStore(s => s.refreshProjects);
  const projectsDir = useAppStore(s => mounted ? undefined : s.health?.projectsDir);
  const pushToast = useAppStore(s => s.pushToast);
  const empty = useAppStore(s => s.projects.length === 0);
  if (!notice) return !mounted && loaded && empty && getHost().available(library)
    ? <Suspense fallback={null}><LibraryHint mode="empty" /></Suspense> : null;

  const host = getHost();
  async function reveal() {
    try {
      const result = await host.invoke(storage, 'manage', { command: 'reveal', group: 'projects' });
      if (!result.ok) pushToast(t.unavailable, 'error');
    } catch {
      pushToast(t.unavailable, 'error');
    }
  }

  return (
    <div className="otv-card otv-card-pad" data-testid="project-list-notice" role="alert" aria-busy={!loaded}
      style={{ gap: 'var(--od-space-8)', overflowWrap: 'anywhere', textAlign: 'start' }}>
      <strong>{notice === 'failed' ? t.failed : t.partial.replace('{count}', String(notice.length))}</strong>
      {notice !== 'failed' && <span>{[...new Set(notice.map(issue => t[issue.code] ?? t.read_error))].join(' · ')}</span>}
      <span>{t.hint}</span>
      {projectsDir && <code style={{ userSelect: 'text' }}>{projectsDir}</code>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--od-space-8)' }}>
        <Button size="sm" disabled={!loaded} onClick={() => void retry()}>{t.retry}</Button>
        {projectsDir && host.available(storage) && (
          <Button size="sm" variant="secondary" onClick={() => void reveal()}>{t.folder}</Button>
        )}
      </div>
    </div>
  );
}
