import { useRef, useState } from 'react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiClapperboardLine from 'open-design-ui/icons/clapperboard-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiFolderAddLine from 'open-design-ui/icons/folder-add-line';
import RiSearchLine from 'open-design-ui/icons/search-line';
import RiStackLine from 'open-design-ui/icons/stack-line';
import RiUpload2Line from 'open-design-ui/icons/upload-2-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from 'open-design-ui/tabs';
import { Link, useNavigate } from 'react-router';
import { isZipArchiveFile, PROJECT_IMPORT_ACCEPT } from '@shared/asset-drop';
import { useProjectActions } from '../chrome/ProjectActions';
import { ProjectDownload } from '../ProjectDownload';
import { buildWorkspacePath } from '../../router/paths';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { ProjectCover, useProjectCovers } from './CardCover';
import { ProjectListNotice } from './ProjectListNotice';

export function ProjectsView() {
  const t = useI18n();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const { projects, busy, handleQuickNew } = useProjectActions();
  const notice = useAppStore(s => s.projectListNotice);
  const projectsLoaded = useAppStore((s) => s.projectsLoaded);
  const deleteProject = useAppStore((s) => s.deleteProject);
  const importing = useAppStore(s => s.jobs.find(j => j.kind === 'import' && !j.finishedAt));
  const importProjectZip = useAppStore((s) => s.importProjectZip);
  const openModal = useAppStore((s) => s.openModal);
  const pushToast = useAppStore((s) => s.pushToast);

  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleImportZipFile = async (f: File) => {
    try {
      const imported = await importProjectZip(f);
      const cid =
        useAppStore.getState().activeCanvasId ??
        imported.activeCanvasId ??
        imported.canvases?.[0]?.id;
      void navigate(buildWorkspacePath(imported.id, 'canvas', cid));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
    }
  };

  const covers = useProjectCovers(projects);
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', hour12: false });

  const counts = {
    all: projects.length,
    'short-drama': projects.filter((p) => p.kind === 'short-drama').length,
    'comic-drama': projects.filter((p) => p.kind === 'comic-drama').length,
    video: projects.filter((p) => p.kind === 'video').length,
  };

  const filtered = projects.filter((p) => {
    if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return p.name.toLowerCase().includes(q) || (p.rootDir ?? '').toLowerCase().includes(q);
  });

  return (
    <div
      className="otv-projects-drop-wrap"
      data-drag-over={isDragOver || undefined}
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-18)' }}
      data-testid="projects-view"
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDragOver(true);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!isDragOver) setIsDragOver(true);
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragOver(false);
      }}
      onDrop={(e) => {
        const files = Array.from(e.dataTransfer?.files ?? []);
        dragDepthRef.current = 0;
        setIsDragOver(false);
        if (files.length === 1 && isZipArchiveFile(files[0].name)) {
          e.preventDefault();
          e.stopPropagation();
          void handleImportZipFile(files[0]);
        }
      }}
    >
      {isDragOver && (
        <div className="otv-bundle-drop-overlay" aria-hidden="true">
          <div className="otv-bundle-drop-pill">
            <RiUpload2Line size={16} aria-hidden="true" />
            <span>{locale === 'zh-CN' ? '松开以导入 .opendesign-tv.zip 项目包' : 'Drop .opendesign-tv.zip bundle to import'}</span>
          </div>
        </div>
      )}
      <div className="otv-page-header">
        <h1 className="otv-page-title">{t.home.allProjects}</h1>

        <div className="otv-project-header-actions">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-description={t.home.linkFolder}
            icon={<RiFolderAddLine size={14} aria-hidden="true" />}
            onClick={() => {
              trackUiClick('project_import', 'link_folder', { page: 'projects' });
              openModal('link-folder');
            }}
          >
            <span>{t.home.projectActions.linkFolder}</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-description={importing ? undefined : t.home.projectActions.importHint}
            icon={<RiUpload2Line size={14} aria-hidden="true" />}
            disabled={!!importing}
            onClick={() => {
              trackUiClick('project_import', 'import_zip', { page: 'projects' });
              fileRef.current?.click();
            }}
          >
            <span>{importing ? `ZIP · ${importing.progress}%` : t.home.projectActions.importBundle}</span>
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept={PROJECT_IMPORT_ACCEPT}
            style={{ display: 'none' }}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.currentTarget.value = '';
              if (!f) return;
              await handleImportZipFile(f);
            }}
          />
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="projects-new-btn"
            aria-description={t.app.newProject}
            icon={<RiAddLine size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={() => {
              trackUiClick('project_create', 'create_blank', { page: 'projects', trigger: 'projects_new_btn' });
              void handleQuickNew();
            }}
          >
            <span>{t.home.projectActions.newProject}</span>
          </Button>
        </div>
      </div>

      <div className="otv-filter-bar">
        <Tabs
          variant="pill"
          size="sm"
          value={kindFilter}
          onValueChange={(value) => setKindFilter(String(value))}
          className="otv-od-tabs-scroll"
        >
          <TabsList aria-label={t.home.allProjects}>
            <TabsIndicator />
            {(
              [
                { id: 'all', label: t.assets.all, count: counts.all },
                { id: 'short-drama', label: t.home.shortDrama, count: counts['short-drama'] },
                { id: 'comic-drama', label: t.home.comicDrama, count: counts['comic-drama'] },
                { id: 'video', label: t.home.video, count: counts.video },
              ] as const
            ).map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id}>
                <span>{tab.label}</span>
                <span className="otv-pill-count">{tab.count}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="otv-search-wrap" style={{ width: 'min(240px, 100%)', maxWidth: '100%' }}>
          <RiSearchLine size={14} className="otv-subtle" />
          <input
            type="text"
            placeholder={t.home.searchProjects}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <ProjectListNotice />
      {notice && projects.length === 0 ? null : !projectsLoaded && projects.length === 0 ? (
        <div className="otv-grid-3" aria-busy="true">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="otv-project-skeleton">
              <div className="otv-project-skeleton-thumb" />
              <div className="otv-project-skeleton-line" style={{ width: '62%' }} />
              <div className="otv-project-skeleton-line" style={{ width: '38%', height: 10 }} />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="otv-card otv-card-pad" style={{ padding: 'var(--od-space-48)', alignItems: 'center', gap: 'var(--od-space-10)' }}>
          <RiClapperboardLine size={24} className="otv-subtle" />
          <p className="otv-muted" style={{ margin: 0 }}>{projects.length ? t.home.noMatches : t.home.noProjects}</p>
        </div>
      ) : (
        <div className="otv-grid-3">
          {filtered.map((p) => {
            const timestamp = dateFormat.format(new Date(p.updatedAt));
            const label = `${p.name} · ${timestamp}`;
            return (
              <article key={p.id} data-testid={`project-card-${p.id}`} className="otv-card otv-project-card">
                <Link
                  className="otv-project-open"
                  to={buildWorkspacePath(p.id, 'canvas', p.activeCanvasId ?? p.canvases?.[0]?.id)}
                  title={`${p.name}\n${p.rootDir}`}
                  aria-label={`${t.app.open} ${label}`}
                >
                  <div className="otv-media-stage">
                    <ProjectCover sources={covers.get(p.id)!} />
                    {typeof p.aspectRatio === 'string' && <span className="otv-media-badge">{p.aspectRatio}</span>}
                  </div>
                  <div className="otv-asset-body">
                    <div className="otv-project-title">
                      <strong>{typeof p.name === 'string' && p.name}</strong>
                      {typeof p.totalCostUsd === 'number' && Number.isFinite(p.totalCostUsd) && p.totalCostUsd > 0 && (
                        <span className="otv-project-cost">${p.totalCostUsd.toFixed(3)}</span>
                      )}
                    </div>
                    <div className="otv-project-meta">
                      <time dateTime={p.updatedAt} title={p.rootDir}>
                        {locale === 'zh-CN' ? '更新于' : 'Updated'} {timestamp}
                      </time>
                      {p.canvases?.length > 1 && (
                        <span><RiStackLine size={12} aria-hidden="true" /> {p.canvases.length} {locale === 'zh-CN' ? '个画布' : 'canvases'}</span>
                      )}
                    </div>
                  </div>
                </Link>
                {p.adaptationMeta?.sourceAnalysisId && (
                  <Link className="otv-project-meta" data-testid="project-adaptation-link"
                    to={'/remake?session=' + encodeURIComponent(p.adaptationMeta.sourceAnalysisId) +
                      (p.adaptationMeta.runId ? '&run=' + encodeURIComponent(p.adaptationMeta.runId) : '')}>
                    {locale === 'zh-CN' ? '改编自' : 'Adapted from '}{typeof p.adaptationMeta.sourceTitle === 'string' && p.adaptationMeta.sourceTitle}
                  </Link>
                )}
                <div className="otv-project-actions">
                  <ProjectDownload projectId={p.id} projectLabel={label} />
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void deleteProject(p.id)}
                    title={t.app.delete}
                    aria-label={`${t.app.delete} ${label}`}
                    icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
