import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import RiArrowRightLine from 'open-design-ui/icons/arrow-right-line';
import { CreationFailure } from '../common/CreationFailure';
import { FeaturedTemplateCard } from './FeaturedTemplateCard';
import { Button } from 'open-design-ui/button';
import { normalizeTrackingTemplateId } from '@shared/tracking-config';
import { trackUiClick } from '../../tracking/tracert';
import { useLocation, useNavigate } from 'react-router';
import { ensureNonOverlappingLayout } from '@shared/canvas-graph';
import type { WorkflowTemplateCategory } from '@shared/types';
import {
  FEATURED_CANVAS_CASES, FEATURED_CATEGORIES as CATEGORIES, remixMetaLine, type FeaturedCanvasCase, type FeaturedCategory,
} from '../../data/featuredCases';
import { buildWorkspacePath } from '../../router/paths';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { markCanvasPendingTemplateLayout } from '../canvas/useTemplateAutoLayout';
import {
  buildTemplateRemixPrompt,
  resolveTemplateMode,
  TemplateDetailModal,
} from './TemplateDetailModal';
import { filterVisibleCategories } from './templateHelpers';

interface FeaturedTemplateWallProps {
  variant?: 'home' | 'page';
  headerRight?: ReactNode;
  busy: boolean;
  openingCaseId: string | null;
  onOpeningChange: (id: string | null) => void;
}

type ModeFilter = 'all' | 'canvas' | 'agent-remix';

const HOME_VISIBLE_LIMIT = 18;

function mapTemplateCategory(cat: WorkflowTemplateCategory): Exclude<FeaturedCategory, 'recommended'> {
  switch (cat) {
    case 'short-drama':
    case 'comic-drama':
    case 'pet-ip':
    case 'game-ad':
    case 'commercial':
    case 'mv':
      return cat;
    case 'lipsync':
    case '3d-stage':
    case 'custom':
    default:
      return 'workflow';
  }
}

const OFFICIAL_ORDER = new Map(FEATURED_CANVAS_CASES.map((item, index) => [item.id, index]));

function rankTemplate(item: FeaturedCanvasCase): number {
  if (!item.coverImage) return 2000 + (OFFICIAL_ORDER.get(item.id) ?? 0);
  const officialIdx = OFFICIAL_ORDER.get(item.id);
  if (officialIdx !== undefined) return 1000 + officialIdx;
  return 0;
}

export function FeaturedTemplateWall({
  variant = 'home',
  headerRight,
  busy,
  openingCaseId,
  onOpeningChange,
}: FeaturedTemplateWallProps) {
  const t = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const locale = useAppStore((s) => s.locale);
  const templates = useAppStore((s) => s.templates);
  const createProject = useAppStore((s) => s.createProject);
  const createProjectFromTemplate = useAppStore((s) => s.createProjectFromTemplate);
  const setNodes = useAppStore((s) => s.setNodes);
  const setEdges = useAppStore((s) => s.setEdges);
  const pushToast = useAppStore((s) => s.pushToast);

  const zh = locale === 'zh-CN';
  const [category, setCategory] = useState<FeaturedCategory>('recommended');
  const [modeFilter, setModeFilter] = useState<ModeFilter>('all');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const handledQueryCategoryRef = useRef<string | null>(null);
  const handledQueryTemplateRef = useRef<string | null>(null);

  const featuredItems = useMemo<FeaturedCanvasCase[]>(() => {
    const serverById = new Map(templates.map((tpl) => [tpl.id, tpl]));
    const fallbackByServerId = new Map(
      FEATURED_CANVAS_CASES.filter((item) => item.serverTemplateId).map((item) => [item.serverTemplateId!, item]),
    );

    const toFeaturedCase = (tpl: (typeof templates)[number]): FeaturedCanvasCase => {
      const local = fallbackByServerId.get(tpl.id);
      const en = tpl.i18n?.['en-US'];
      const cn = tpl.i18n?.['zh-CN'];
      const mappedCategory = mapTemplateCategory(tpl.category);
      const kind: FeaturedCanvasCase['kind'] =
        tpl.kind ??
        (tpl.category === 'comic-drama'
          ? 'comic-drama'
          : tpl.category === 'short-drama'
            ? 'short-drama'
            : 'video');
      const coverImage = tpl.coverImageUrl ?? local?.coverImage;
      const sample =
        local?.sample ??
        (tpl.previewVideoUrl ? { poster: coverImage ?? '', video: tpl.previewVideoUrl } : undefined);
      return {
        id: local?.id ?? tpl.id,
        sample,
        serverTemplateId: tpl.id,
        category: mappedCategory,
        kind,
        aspectRatio: tpl.aspectRatio,
        titleZh: cn?.name?.trim() || tpl.name,
        titleEn: en?.name?.trim() || local?.titleEn || tpl.name,
        subtitleZh: cn?.description?.trim() || tpl.description,
        subtitleEn: en?.description?.trim() || local?.subtitleEn || tpl.description,
        badgeZh: cn?.badge || tpl.badge || '官方模板',
        badgeEn: en?.badge?.trim() || local?.badgeEn || tpl.badge || 'Featured',
        nodeCount: tpl.nodeCount ?? tpl.nodes.length,
        estCost: tpl.estCost ?? '~$0.25',
        posterGradient: tpl.posterGradient ?? 'var(--otv-elevated)',
        posterAccent: tpl.posterAccent ?? 'var(--od-brand-primary, var(--otv-brand-primary))',
        posterTagZh: cn?.posterTag || tpl.posterTag || tpl.tags[0] || '模板',
        posterTagEn: en?.posterTag?.trim() || local?.posterTagEn || tpl.posterTag || 'TEMPLATE',
        coverImage,
        coverPosition: tpl.coverImageUrl ? undefined : local?.coverPosition,
        durationLabel: tpl.durationLabel,
        episodesLabel: tpl.episodesLabel,
        sourceUrl: tpl.sourceUrl,
        creationPrompt: tpl.creationPrompt,
        models: tpl.models,
        beats: tpl.beats,
        workflowMode: tpl.workflowMode,
        nodes: tpl.nodes.length > 0 ? tpl.nodes : undefined,
        hasBundle: Boolean(tpl.bundleSha256),
        tags: tpl.tags,
        author: tpl.author,
        featured: tpl.featured,
        isOfficial: Boolean(local),
      };
    };

    const mappedPrism: FeaturedCanvasCase[] = templates
      .filter((tpl) => tpl.source === 'prism')
      .map(toFeaturedCase);

    // When Prism returns published templates, keep the catalog authoritative without appending
    // legacy repository or inline starter fallback cards (used only for offline/empty fallback).
    if (mappedPrism.length > 0) {
      return mappedPrism.sort((a, b) => rankTemplate(a) - rankTemplate(b));
    }

    const mappedRepoNew: FeaturedCanvasCase[] = templates
      .filter((tpl) => tpl.source === 'repository' && !fallbackByServerId.has(tpl.id))
      .map(toFeaturedCase);

    const fallbackItems = FEATURED_CANVAS_CASES.map((item): FeaturedCanvasCase => {
      const matched = item.serverTemplateId ? serverById.get(item.serverTemplateId) : undefined;
      if (!matched) return { ...item, isOfficial: true };
      const coverImage = matched.coverImageUrl ?? item.coverImage;
      const sample =
        item.sample ??
        (matched.previewVideoUrl ? { poster: coverImage ?? '', video: matched.previewVideoUrl } : undefined);
      return {
        ...item,
        isOfficial: true,
        category: mapTemplateCategory(matched.category),
        coverImage,
        sample,
        nodeCount: matched.nodeCount ?? (matched.nodes.length || item.nodeCount),
        creationPrompt: matched.creationPrompt ?? item.creationPrompt,
        durationLabel: matched.durationLabel ?? item.durationLabel,
        episodesLabel: matched.episodesLabel ?? item.episodesLabel,
        sourceUrl: matched.sourceUrl ?? item.sourceUrl,
        models: matched.models ?? item.models,
        beats: matched.beats ?? item.beats,
        workflowMode: matched.workflowMode ?? item.workflowMode,
        nodes: matched.nodes.length > 0 ? matched.nodes : item.nodes,
        hasBundle: Boolean(matched.bundleSha256),
        tags: matched.tags.length > 0 ? matched.tags : item.tags,
        author: matched.author ?? item.author,
      };
    });

    return [...mappedRepoNew, ...fallbackItems].sort((a, b) => {
      const diff = rankTemplate(a) - rankTemplate(b);
      return diff !== 0 ? diff : 0;
    });
  }, [templates]);

  // Resolve explicit modal previews/deep links (?template=...) against the visible catalog first,
  // then legacy inline cases so previously shared links still open while staying hidden from lists.
  const preview = useMemo(() => {
    if (!previewId) return null;
    const direct = featuredItems.find((item) => item.id === previewId || item.serverTemplateId === previewId);
    if (direct) return direct;
    const legacy = FEATURED_CANVAS_CASES.find((item) => item.id === previewId || item.serverTemplateId === previewId);
    return legacy ? { ...legacy, isOfficial: true } : null;
  }, [featuredItems, previewId]);

  useEffect(() => {
    const catParam = new URLSearchParams(location.search).get('category');
    if (catParam === handledQueryCategoryRef.current) return;
    handledQueryCategoryRef.current = catParam;
    if (catParam && CATEGORIES.some((c) => c.id === catParam)) {
      setCategory(catParam as FeaturedCategory);
    }
  }, [location.search]);

  useEffect(() => {
    const tplParam = new URLSearchParams(location.search).get('template');
    if (!tplParam || handledQueryTemplateRef.current === tplParam) return;
    const found =
      featuredItems.find((item) => item.id === tplParam || item.serverTemplateId === tplParam) ??
      FEATURED_CANVAS_CASES.find((item) => item.id === tplParam || item.serverTemplateId === tplParam);
    if (found) {
      handledQueryTemplateRef.current = tplParam;
      setPreviewId(found.id);
    }
  }, [featuredItems, location.search]);

  useEffect(() => {
    setModeFilter('all');
  }, [category]);

  const categoryItems = useMemo(
    () => (category === 'recommended'
      ? featuredItems
      : featuredItems.filter((item) => item.category === category)),
    [category, featuredItems],
  );

  const modeCounts = useMemo(() => {
    let canvas = 0;
    let remix = 0;
    for (const item of categoryItems) {
      const mode = resolveTemplateMode(item);
      if (mode === 'agent-remix') remix += 1;
      else canvas += 1;
    }
    return { all: categoryItems.length, canvas, remix };
  }, [categoryItems]);

  const items = useMemo(() => {
    const filtered = variant !== 'page' || modeFilter === 'all'
      ? categoryItems
      : categoryItems.filter((item) => {
          const mode = resolveTemplateMode(item);
          return modeFilter === 'agent-remix' ? mode === 'agent-remix' : mode !== 'agent-remix';
        });
    const visible = [...filtered];
    const title = (item: FeaturedCanvasCase) => (zh ? item.titleZh : item.titleEn).trim().toLowerCase();
    // Only move a nearby alternative forward. Small catalogs can still show repeats.
    for (let i = 1; i < visible.length; i++) {
      const previous = visible[i - 1];
      const different = (item: FeaturedCanvasCase) =>
        (!previous.coverImage || previous.coverImage !== item.coverImage) && title(previous) !== title(item);
      if (different(visible[i])) continue;
      const offset = visible.slice(i + 1, i + 4).findIndex(different);
      if (offset >= 0) visible.splice(i, 0, ...visible.splice(i + 1 + offset, 1));
    }
    return visible;
  }, [categoryItems, modeFilter, variant, zh]);

  const displayedItems = variant === 'home'
    ? items.slice(0, HOME_VISIBLE_LIMIT)
    : items;
  const remainingCount = items.length - displayedItems.length;

  const [openFailure, setOpenFailure] = useState<{ error: unknown } | null>(null);
  const onOpenCanvas = async (
    item: FeaturedCanvasCase,
    trigger: 'card_direct' | 'detail_modal' = 'card_direct',
    position?: number,
  ) => {
    if (item.route) {
      void navigate(item.route);
      return;
    }
    if (busy) return;
    const mode = resolveTemplateMode(item);
    const trackedTemplateId = normalizeTrackingTemplateId(item.serverTemplateId ?? item.id, true);
    trackUiClick(trigger === 'detail_modal' ? 'template_detail' : 'featured_wall', 'use_template', {
      ...(trackedTemplateId ? { template_id: trackedTemplateId } : {}),
      option_value: mode,
      trigger,
      ...(typeof position === 'number' ? { position } : {}),
    });
    setOpenFailure(null);
    onOpeningChange(item.id);
    try {
      const title = zh ? item.titleZh : item.titleEn;
      let created;
      if (item.serverTemplateId && mode === 'canvas') {
        created = await createProjectFromTemplate(item.serverTemplateId, title);
        const targetCid = useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
        markCanvasPendingTemplateLayout(created.id, targetCid);
      } else if (item.buildGraph) {
        created = await createProject({
          name: title,
          kind: item.kind,
          aspectRatio: item.aspectRatio,
          description: zh ? item.subtitleZh : item.subtitleEn,
        });
        const graph = item.buildGraph();
        const { nodes: laidOutNodes } = ensureNonOverlappingLayout(graph.nodes, graph.edges);
        const targetCid = useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
        markCanvasPendingTemplateLayout(created.id, targetCid);
        setNodes(laidOutNodes, false);
        setEdges(graph.edges, true);
      } else {
        const prompt = buildTemplateRemixPrompt(item, zh);
        created = await createProject({
          name: title,
          kind: item.kind,
          aspectRatio: item.aspectRatio,
          description: zh ? item.subtitleZh : item.subtitleEn,
          initialPrompt: prompt,
          launchAgent: false,
        });
      }
      const cid = useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
      void navigate(buildWorkspacePath(created.id, 'canvas', cid), {
        state: { remixedTemplateId: item.serverTemplateId },
      });
      pushToast(
        mode === 'canvas'
          ? (zh ? `已打开「${title}」，可直接微调或运行` : `Opened "${title}" in canvas`)
          : (zh ? `已基于「${title}」创建复刻项目，提示词已写入 AI 导演台` : `Created remix project for "${title}"`),
        'success',
      );
    } catch (err) {
      setOpenFailure({ error: err });
    } finally {
      onOpeningChange(null);
    }
  };

  const visibleCategories = useMemo(
    () => filterVisibleCategories(CATEGORIES, featuredItems, category),
    [featuredItems, category],
  );

  const openDetail = (item: FeaturedCanvasCase, position?: number) => {
    const trackedTemplateId = normalizeTrackingTemplateId(item.serverTemplateId ?? item.id, true);
    trackUiClick('featured_wall', 'open_template_detail', {
      ...(trackedTemplateId ? { template_id: trackedTemplateId } : {}),
      option_value: resolveTemplateMode(item),
      ...(typeof position === 'number' ? { position } : {}),
    });
    setPreviewId(item.id);
  };

  return (
    <section
      className={variant === 'home' ? 'otv-home-templates' : 'otv-featured-section'}
      data-testid={variant === 'home' ? 'home-featured-wall' : 'featured-wall'}
    >
      {variant === 'page' ? (
        <div className="otv-featured-page-header">
          <div>
            <h1 className="otv-page-title">{t.community.featuredTitle}</h1>
            <div className="otv-muted otv-featured-page-subtitle">
              {t.community.featuredSubtitle}
              {featuredItems.length > 0 && ` · ${zh ? `共 ${featuredItems.length} 套` : `${featuredItems.length} total`}`}
            </div>
          </div>
          {headerRight}
        </div>
      ) : (
        <div className="otv-featured-header">
          <h1>{t.home.featuredTemplates}</h1>
          <Button
            type="button"
            variant="ghost"
            className="otv-template-link"
            size="md"
            onClick={() => {
              trackUiClick('featured_wall', 'view_all_templates');
              void navigate('/featured');
            }}
          >
            {zh
              ? (featuredItems.length > 8 ? `全部模板 (${featuredItems.length})` : '全部模板')
              : (featuredItems.length > 8 ? `All templates (${featuredItems.length})` : 'All templates')}
            <RiArrowRightLine size={13} aria-hidden="true" />
          </Button>
        </div>
      )}
      <div className="otv-featured-toolbar">
        <div className="otv-featured-tabs">
          {visibleCategories.map((tab) => (
            <Button
              key={tab.id}
              type="button"
              variant="plain"
              className={`otv-featured-tab ${category === tab.id ? 'active' : ''}`}
              aria-pressed={category === tab.id}
              onClick={() => {
                setCategory(tab.id);
                trackUiClick('featured_wall', 'filter_category', { option_value: tab.id });
              }}
            >
              {zh ? tab.zh : tab.en}
            </Button>
          ))}
        </div>

        {variant === 'page' && (modeCounts.canvas > 0 && modeCounts.remix > 0) && (
          <div className="otv-featured-mode-filters" role="group" aria-label={zh ? '按模式筛选' : 'Filter by mode'}>
            {(
              [
                { id: 'all', label: zh ? `全部 ${modeCounts.all}` : `All ${modeCounts.all}` },
                { id: 'canvas', label: zh ? `含画布 ${modeCounts.canvas}` : `Canvas ${modeCounts.canvas}` },
                { id: 'agent-remix', label: zh ? `AI 复刻 ${modeCounts.remix}` : `AI Remix ${modeCounts.remix}` },
              ] as const
            ).map((opt) => (
              <Button
                key={opt.id}
                type="button"
                variant="plain"
                className={`otv-featured-mode-btn ${modeFilter === opt.id ? 'active' : ''}`}
                aria-pressed={modeFilter === opt.id}
                data-testid={`featured-mode-${opt.id}`}
                onClick={() => {
                  setModeFilter(opt.id);
                  trackUiClick('featured_wall', 'filter_mode', { option_value: opt.id });
                }}
              >
                {opt.label}
              </Button>
            ))}
          </div>
        )}
      </div>

      {openFailure !== null && <CreationFailure message={t.creationFailure.template} error={openFailure.error} />}
      {displayedItems.length === 0 ? (
        <div className="otv-featured-empty">
          {zh ? '当前分类暂无模板' : 'No templates in this category yet'}
        </div>
      ) : (
        <div className="otv-featured-grid" data-category={category}>
          {displayedItems.map((item, idx) => {
            const position = idx + 1;
            const title = zh ? item.titleZh : item.titleEn;
            const subtitle = zh ? item.subtitleZh : item.subtitleEn;
            const sample = item.sample;
            const mode = resolveTemplateMode(item);
            const metaLine =
              mode === 'canvas'
                ? `${zh ? '含画布' : 'Canvas'} · ${item.nodeCount} ${zh ? '节点' : 'nodes'} · ${item.durationLabel || item.estCost}${subtitle ? ` · ${subtitle}` : ''}`
                : mode === 'reference'
                  ? `${zh ? '画布参考' : 'Blueprint'} · ${item.nodeCount} ${zh ? '节点' : 'nodes'}${item.durationLabel ? ` · ${item.durationLabel}` : ''}${subtitle ? ` · ${subtitle}` : ''}`
                  : remixMetaLine(zh, item.category, item.aspectRatio, item.durationLabel || item.episodesLabel);

            return (
              <FeaturedTemplateCard
                key={item.id}
                mode={mode}
                title={title}
                subtitle={subtitle}
                metaLine={metaLine}
                coverImage={item.coverImage}
                coverPosition={item.coverPosition}
                posterGradient={item.posterGradient}
                hasSample={!!sample}
                preview={{
                  label: `${t.home.previewSample} ${title}`,
                  testId: `home-poster-${item.id}`,
                  showPlay: variant === 'page' && !!sample,
                  onOpen: () => openDetail(item, position),
                }}
                actionTestId={variant === 'page' && item.serverTemplateId
                  ? `remix-template-${item.serverTemplateId}`
                  : `featured-case-${item.id}`}
                actionLabel={`${t.home.useTemplate} ${title}`}
                disabled={busy}
                loading={openingCaseId === item.id}
                onUse={() => void onOpenCanvas(item, 'card_direct', position)}
              />
            );
          })}
        </div>
      )}

      {variant === 'home' && remainingCount > 0 && (
        <div className="otv-featured-more">
          <Button
            type="button"
            variant="secondary"
            className="otv-template-link"
            size="md"
            onClick={() => {
              const target = category === 'recommended' ? '/featured' : `/featured?category=${encodeURIComponent(category)}`;
              void navigate(target);
            }}
          >
            {zh ? `查看全部 ${items.length} 个模板` : `View all ${items.length} templates`}
            <RiArrowRightLine size={13} aria-hidden="true" />
          </Button>
        </div>
      )}

      <TemplateDetailModal
        item={preview}
        categories={CATEGORIES}
        allItems={featuredItems}
        busy={busy}
        openingCaseId={openingCaseId}
        onClose={() => setPreviewId(null)}
        onSelect={(next) => setPreviewId(next.id)}
        onSelectCategory={(nextCat) => setCategory(nextCat)}
        onRemix={(target) => void onOpenCanvas(target, 'detail_modal')}
      />
    </section>
  );
}
