import { productMediaUrl } from '../../api/transport';
import { useEffect, useMemo, useState } from 'react';
import type { AssetItem, ProjectMetadata } from '@shared/types';
import { api } from '../../api/client';
import { FEATURED_CANVAS_CASES } from '../../data/featuredCases';
import { useAppStore } from '../../store/useAppStore';

const defaultCovers = [
  '/stills/project-studio.webp',
  '/stills/project-film.webp',
  '/stills/project-storyboard.webp',
];

export function defaultProjectCover(index: number) {
  return defaultCovers[index % defaultCovers.length];
}

type CoverImages = { generated?: AssetItem; other?: AssetItem };

export function useProjectCovers(projects: ProjectMetadata[]) {
  const [images, setImages] = useState(new Map<string, CoverImages>());
  const templates = useAppStore(s => s.templates);

  useEffect(() => {
    // Fetch image metadata once, including projects that haven't been opened in this session.
    let active = true;
    void api.listAssets(undefined, 'image').then(assets => {
      if (!active) return;
      const byProject = new Map<string, CoverImages>();
      for (const asset of assets) {
        if (asset.kind !== 'image') continue;
        const entry = byProject.get(asset.projectId) ?? {};
        const key = asset.source === 'generated' ? 'generated' : 'other';
        if (!entry[key] || asset.createdAt < entry[key].createdAt) entry[key] = asset;
        byProject.set(asset.projectId, entry);
      }
      setImages(byProject);
    }).catch(() => { /* Saved covers and template artwork are still available offline. */ });
    return () => { active = false; };
  }, []);

  return useMemo(() => {
    const covers = new Map<string, string[]>();
    // Allocate placeholders before filtering so search and sort don't change a project's cover.
    let nextPlaceholder = 0;
    const ordered = [...projects].sort((a, b) => (a.createdAt ?? a.updatedAt).localeCompare(b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id));
    for (const project of ordered) {
      const { generated, other } = images.get(project.id) ?? {};
      const saved = project.coverAssetPath;
      const source = templates.find(t => t.id === project.sourceTemplateId);
      // Older projects may have only the template title, sometimes without the genre suffix.
      const title = project.name.split(' · ')[0].replaceAll('’', "'");
      const template = FEATURED_CANVAS_CASES.find(item => project.sourceTemplateId
        ? item.serverTemplateId === project.sourceTemplateId
        : [item.titleZh, item.titleEn].some(name => name.split(' · ')[0] === title)
          || project.description?.includes(`《${item.titleZh}》`));
      const candidates = [
        generated && api.getAssetFileUrl(project.id, generated),
        saved && api.getAssetFileUrl(project.id, saved),
        other && api.getAssetFileUrl(project.id, other),
        source?.coverImageUrl,
        template?.coverImage,
      ].filter((url): url is string => !!url);
      const placeholder = defaultProjectCover(nextPlaceholder);
      if (!candidates.length) nextPlaceholder++;
      covers.set(project.id, [...new Set([...candidates, placeholder])]);
    }
    return covers;
  }, [projects, images, templates]);
}

export function ProjectCover({ sources }: { sources: string[] }) {
  const [failed, setFailed] = useState<string[]>([]);
  const src = sources.find(url => !failed.includes(url));
  if (!src) return null;
  const template = FEATURED_CANVAS_CASES.find(item => item.coverImage === src);
  return (
    <img key={src} src={productMediaUrl(src)} alt="" loading="lazy" decoding="async"
      style={{ objectPosition: template?.coverPosition }}
      onError={() => setFailed(previous => [...previous, src])} />
  );
}
