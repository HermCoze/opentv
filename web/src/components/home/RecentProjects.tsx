import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import RiArrowLeftSLine from 'open-design-ui/icons/arrow-left-s-line';
import RiArrowRightSLine from 'open-design-ui/icons/arrow-right-s-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { ProjectMetadata } from '@shared/types';
import { buildWorkspacePath } from '../../router/paths';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { ProjectCover, useProjectCovers } from './CardCover';

export function RecentProjects({ projects }: { projects: ProjectMetadata[] }) {
  return projects.length > 0 ? <RecentCards projects={projects} /> : null;
}

function RecentCards({ projects }: { projects: ProjectMetadata[] }) {
  const covers = useProjectCovers(projects);
  const recent = useMemo(() => [...projects]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    .slice(0, 8), [projects]);
  return (
    <RecentProjectTrack items={recent.map(project => ({
      id: project.id,
      name: project.name,
      updatedAt: project.updatedAt,
      sources: covers.get(project.id)!,
      to: buildWorkspacePath(project.id, 'canvas', project.activeCanvasId ?? project.canvases?.[0]?.id),
    }))} />
  );
}

type RecentItem = {
  id: string;
  name: string;
  updatedAt: string;
  sources: string[];
} & (
  | { to: string }
  | { onOpen: () => void; details: string; disabled: boolean; loading: boolean; testId: string }
);

export function RecentProjectTrack({ items }: { items: RecentItem[] }) {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const date = useMemo(() => new Intl.DateTimeFormat(locale, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }), [locale]);
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const el = track.current!;
    const update = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges(prev => prev.left === left && prev.right === right ? prev : { left, right });
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (!observer) update();
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      observer?.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, [items.length]);

  function scroll(direction: number) {
    const el = track.current!;
    const [first, second] = el.children;
    if (second) {
      const step = second.getBoundingClientRect().left - first.getBoundingClientRect().left;
      const index = direction > 0 ? Math.floor((el.scrollLeft + 1) / step) + 1 : Math.ceil((el.scrollLeft - 1) / step) - 1;
      el.scrollTo({ left: index * step });
    }
  }

  return (
    <div className="otv-recent-projects" role="group" aria-label={t.home.recentProjects}>
      <div className="otv-recent-track" ref={track} data-fade-right={edges.right || undefined}>
        {items.map(item => {
          const updated = Date.parse(item.updatedAt);
          const timestamp = Number.isFinite(updated) ? date.format(updated) : '';
          const label = `${t.app.open} ${item.name} ${timestamp}`;
          const content = (
            <>
              <ProjectCover sources={item.sources} />
              <span className="otv-recent-copy">
                <strong className="otv-truncate">{typeof item.name === 'string' && item.name}</strong>
                {timestamp && <time dateTime={item.updatedAt}>{timestamp}</time>}
              </span>
            </>
          );
          return 'to' in item ? (
            <Link key={item.id} className="otv-recent-project" to={item.to} title={item.name} aria-label={label}>
              {content}
            </Link>
          ) : (
            <Button
              key={item.id}
              type="button"
              variant="plain"
              className="otv-recent-project"
              title={`${item.name}\n${item.details}`}
              aria-label={`${label} · ${item.details}`}
              disabled={item.disabled}
              loading={item.loading}
              data-testid={item.testId}
              onClick={item.onOpen}
            >
              {content}
            </Button>
          );
        })}
      </div>
      {edges.left && (
        <IconButton type="button" variant="plain" className="otv-recent-arrow is-left"
          aria-label={t.home.scrollLeft} icon={<RiArrowLeftSLine size={16} />} onClick={() => scroll(-1)} />
      )}
      {edges.right && (
        <IconButton type="button" variant="plain" className="otv-recent-arrow is-right"
          aria-label={t.home.scrollRight} icon={<RiArrowRightSLine size={16} />} onClick={() => scroll(1)} />
      )}
    </div>
  );
}
