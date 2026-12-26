import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from 'open-design-ui/button';
import RiArrowRightLine from 'open-design-ui/icons/arrow-right-line';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import RiPauseFill from 'open-design-ui/icons/pause-fill';
import RiPlayFill from 'open-design-ui/icons/play-fill';
import RiShining2Fill from 'open-design-ui/icons/shining-2-fill';
import { BRAND } from '@shared/brand';
import cobaltBackdrop from '../../assets/seedance-banner/seedance-2-6-cobalt-bg.jpg';
import { LazyStyle } from '@/components/common/LazyStyle';
import { buildWorkspacePath } from '../../router/paths';
import { confirmCanvasLeave, useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { createTrackingEntryId, trackUiClick } from '../../tracking/tracert';
import { useElementViewed } from '../../tracking/useElementViewed';
import { watchBannerVideo } from './bannerVideo';
import bannerCss from './home-seedance-banner.css?inline';
import {
  buildSeedanceBannerNodeData,
  resolveSeedanceBannerModel,
  SEEDANCE_BANNER_CASE_ID,
  SEEDANCE_BANNER_MEDIA,
} from './seedanceBannerHelper';

const SEEDANCE_CAMPAIGN_ID = 'seedance_26_launch' as const;

interface HomeSeedanceBannerProps {
  readonly busy: boolean;
  readonly openingCaseId: string | null;
  readonly onOpeningChange: (id: string | null) => void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function HomeSeedanceBanner({ busy, openingCaseId, onOpeningChange }: HomeSeedanceBannerProps) {
  const opening = openingCaseId === SEEDANCE_BANNER_CASE_ID;
  const t = useI18n();
  const copy = t.seedanceBanner;
  const navigate = useNavigate();
  const createProject = useAppStore((s) => s.createProject);
  const addNode = useAppStore((s) => s.addNode);
  const requestFocusNode = useAppStore((s) => s.requestFocusNode);
  const setAgentDock = useAppStore((s) => s.setAgentDock);
  const saveActiveCanvas = useAppStore((s) => s.saveActiveCanvas);
  const refreshModels = useAppStore((s) => s.refreshModels);
  const pushToast = useAppStore((s) => s.pushToast);

  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [userPaused, setUserPaused] = useState(false);
  const [isInView, setIsInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [hasIntersected, setHasIntersected] = useState(() => typeof IntersectionObserver === 'undefined');
  const [entryId] = useState(createTrackingEntryId);
  const sectionRef = useRef<HTMLElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useElementViewed(
    hasIntersected,
    `home_banner:seedance_banner:${entryId}`,
    'home_banner',
    'seedance_banner',
    {
      option_value: SEEDANCE_CAMPAIGN_ID,
      entry_id: entryId,
    },
  );

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        const visible = entry.isIntersecting;
        setIsInView(visible);
        if (visible) setHasIntersected(true);
      },
      { threshold: 0.25 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const shouldPlay = !reducedMotion && !userPaused && isInView;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    return watchBannerVideo(video, reducedMotion ? undefined : SEEDANCE_BANNER_MEDIA.videoUrl, shouldPlay);
  }, [shouldPlay, reducedMotion]);

  const handleLaunchNode = async () => {
    if (busy || opening) return;
    if (!(await confirmCanvasLeave())) return;
    trackUiClick('home_banner', 'launch_seedance_banner', {
      nav_target: 'canvas',
      option_value: SEEDANCE_CAMPAIGN_ID,
      entry_id: entryId,
    });
    onOpeningChange(SEEDANCE_BANNER_CASE_ID);
    try {
      const preState = useAppStore.getState();
      if (!preState.modelsLoaded && preState.modelsStatus !== 'error') {
        await refreshModels();
      }
      const created = await createProject({
        name: copy.projectName,
        kind: 'short-drama',
        aspectRatio: '16:9',
        source: 'seedance_banner',
        entryId,
      });
      const state = useAppStore.getState();
      const match = resolveSeedanceBannerModel(state.models);
      const nodeData = buildSeedanceBannerNodeData({
        label: match.tier === 'exact-2-6' ? copy.nodeLabel : copy.nodeLabelFallback,
        prompt: copy.prompt,
        aspectRatio: '16:9',
        model: match.model,
      });
      const node = addNode('video', {
        position: { x: 240, y: 120 },
        data: nodeData,
      });
      if (!node) {
        throw new Error(copy.toastFailed);
      }
      setAgentDock('closed');
      requestFocusNode(node.id);
      await saveActiveCanvas(true);
      const cid = useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
      void navigate(buildWorkspacePath(created.id, 'canvas', cid));
      const toastText = match.tier === 'exact-2-6'
        ? copy.toastReady
        : match.tier === 'fallback-seedance'
          ? copy.toastFallback(match.model?.displayName || match.model?.name || 'Seedance')
          : copy.toastGeneric;
      pushToast(toastText, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : copy.toastFailed, 'error');
    } finally {
      onOpeningChange(null);
    }
  };

  const handleToggleMotion = () => {
    const nextPaused = !userPaused;
    setUserPaused(nextPaused);
    trackUiClick('home_banner', 'toggle_seedance_preview', {
      option_value: nextPaused ? 'pause' : 'play',
    });
  };

  return (
    <section
      ref={sectionRef}
      className="otv-sd26-wrap"
      aria-label={copy.regionLabel}
      data-testid="home-seedance-banner"
    >
      <LazyStyle id="otv-home-seedance-banner" css={bannerCss} />

      <Button
        variant="plain"
        type="button"
        className="otv-sd26-banner"
        disabled={busy || opening}
        data-testid="home-seedance-banner-cta"
        onClick={() => void handleLaunchNode()}
      >
        <img className="otv-sd26-bg" src={cobaltBackdrop} alt="" aria-hidden="true" />

        <span className="otv-sd26-stage" aria-hidden="true">
          <video
            ref={videoRef}
            className="otv-sd26-video"
            poster={SEEDANCE_BANNER_MEDIA.posterUrl}
            muted
            loop
            playsInline
            autoPlay={shouldPlay}
            preload={reducedMotion ? 'none' : 'metadata'}
            aria-hidden="true"
          />
        </span>

        <img className="otv-sd26-flare" src={cobaltBackdrop} alt="" aria-hidden="true" />
        <span className="otv-sd26-ref-tag">{copy.previewCaption}</span>

        <span className="otv-sd26-copy">
          <span className="otv-sd26-eyebrow">
            <RiShining2Fill size={12} className="otv-sd26-spark" aria-hidden="true" />
            <span>{`${BRAND.displayName} · ${copy.eyebrow}`}</span>
          </span>
          <span className="otv-sd26-wordmark">
            <span>{copy.wordmarkBrand}</span>
            <span className="otv-sd26-ver">{copy.wordmarkVersion}</span>
          </span>
          <span className="otv-sd26-tagline">{copy.tagline}</span>
          <span className="otv-sd26-actions">
            <span className="otv-sd26-cta">
              {opening ? <RiLoader4Line size={15} className="otv-sd26-spin" aria-hidden="true" /> : null}
              <span>{opening ? copy.ctaOpening : copy.cta}</span>
              {!opening ? <RiArrowRightLine size={15} className="otv-sd26-cta-arrow" aria-hidden="true" /> : null}
            </span>
            <span className="otv-sd26-spec">{copy.spec}</span>
          </span>
        </span>
      </Button>

      {!reducedMotion ? (
        <Button
          variant="plain"
          type="button"
          className="otv-sd26-motion-toggle"
          aria-pressed={userPaused}
          aria-label={userPaused ? copy.playPreview : copy.pausePreview}
          title={userPaused ? copy.playPreview : copy.pausePreview}
          data-testid="home-seedance-banner-motion-toggle"
          onClick={handleToggleMotion}
        >
          {userPaused ? (
            <RiPlayFill size={12} aria-hidden="true" />
          ) : (
            <RiPauseFill size={12} aria-hidden="true" />
          )}
        </Button>
      ) : null}
    </section>
  );
}
