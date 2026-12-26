import { BRAND } from '../../../../shared/brand.ts';
import React, { useEffect, useRef, useState } from 'react';
import { DEFAULT_OPENTV_PORT } from '../../../../shared/ports.ts';

export const DEFAULT_STUDIO_ORIGIN = `http://127.0.0.1:${DEFAULT_OPENTV_PORT}`;
export const OPENTV_RIGHT_TAB_ID = 'opentv.studio';
export const OPENTV_RIGHT_TAB_KIND = 'opentv-studio';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface StudioDeepLink {
  projectId?: string;
  canvasId?: string;
  templateId?: string;
  page?: string;
  view?: string;
  clone?: boolean;
}

export interface SidebarRightTabInfo {
  tab?: {
    id?: string;
    kind?: string;
    visible?: boolean;
    navigation?: {
      params?: StudioDeepLink;
    };
  };
}

export type UseTabInfoHook = () => SidebarRightTabInfo | undefined;

export interface SidebarRightTabGuideItem {
  id: string;
  order?: number;
  title: () => string;
  description: () => string;
}

export interface SidebarRightTabDescriptor {
  id: string;
  kind: string;
  title: () => string;
  guide?: SidebarRightTabGuideItem[];
}

export interface SidebarRightTabsServiceLike {
  register?: (tab: SidebarRightTabDescriptor) => (() => void) | void;
  useTabInfo?: UseTabInfoHook;
}

export interface SidebarRightServiceLike {
  openTab?: (
    kind: string,
    options?: {
      params?: StudioDeepLink;
      focus?: boolean;
      sessionId?: string;
    },
  ) => void | Promise<void>;
  closeTab?: (kind: string) => void | Promise<void>;
  toggleTab?: (
    kind: string,
    options?: {
      params?: StudioDeepLink;
      sessionId?: string;
    },
  ) => void | Promise<void>;
  useTabInfo?: UseTabInfoHook;
}

export interface DshSlotDescriptor {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: string;
  inject?: (...args: any[]) => Record<string, any>;
}

export interface DshSlotsLike {
  inject?: (
    slotName: string,
    callback: () => (() => void) | void,
  ) => (() => void) | void;
  register?: (
    descriptor: DshSlotDescriptor,
    component: React.ComponentType<any>,
  ) => (() => void) | void;
}

export interface DshEditingContextLike {
  slots?: DshSlotsLike;
  sidebarRight?: SidebarRightServiceLike;
  sidebarRightTabs?: SidebarRightTabsServiceLike;
  effect?: (callback: () => (() => void) | void) => (() => void) | void;
  inject?: (
    deps: string[],
    callback: (ctx: DshEditingContextLike) => (() => void) | void,
  ) => (() => void) | void;
}

export interface StudioPaneRuntimeSnapshot {
  studioOrigin: string;
  status: 'loading' | 'online' | 'offline';
  deepLink: StudioDeepLink | null;
  reloadNonce: number;
}

export interface RegisterEditingWorkspaceOptions {
  useTabInfo?: UseTabInfoHook;
  getSnapshot?: () => StudioPaneRuntimeSnapshot;
  subscribe?: (listener: () => void) => () => void;
}

export function validateLoopbackOrigin(raw: string | undefined): string {
  if (!raw) return DEFAULT_STUDIO_ORIGIN;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash
    ) {
      return parsed.origin;
    }
  } catch {
    // Fallback to default loopback origin.
  }
  return DEFAULT_STUDIO_ORIGIN;
}

export function buildStudioIframeUrl(
  studioOrigin: string,
  theme: 'dark' | 'light',
  deepLink?: StudioDeepLink | null,
): string {
  const safeOrigin = validateLoopbackOrigin(studioOrigin);
  const url = new URL(safeOrigin);
  url.searchParams.set('hostChrome', '1');
  url.searchParams.set('theme', theme);
  if (deepLink?.projectId) {
    url.searchParams.set('projectId', deepLink.projectId);
  }
  if (deepLink?.canvasId) {
    url.searchParams.set('canvasId', deepLink.canvasId);
  }
  if (deepLink?.templateId) {
    url.searchParams.set('templateId', deepLink.templateId);
  }
  if (deepLink?.page) {
    url.searchParams.set('page', deepLink.page);
  }
  if (deepLink?.view) {
    url.searchParams.set('view', deepLink.view);
  }
  if (deepLink?.clone) {
    url.searchParams.set('clone', '1');
  }
  return url.toString();
}

export function buildStandaloneStudioUrl(
  studioOrigin: string,
  deepLink?: StudioDeepLink | null,
): string {
  const safeOrigin = validateLoopbackOrigin(studioOrigin);
  const url = new URL(safeOrigin);
  if (deepLink?.projectId) {
    url.searchParams.set('projectId', deepLink.projectId);
  }
  if (deepLink?.canvasId) {
    url.searchParams.set('canvasId', deepLink.canvasId);
  }
  if (deepLink?.templateId) {
    url.searchParams.set('templateId', deepLink.templateId);
  }
  if (deepLink?.page) {
    url.searchParams.set('page', deepLink.page);
  }
  return url.toString();
}

export function detectHostTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark';
  const root = document.documentElement;
  const body = document.body;
  const attr =
    root.dataset?.theme ||
    root.getAttribute('data-theme') ||
    body?.dataset?.theme ||
    body?.getAttribute('data-theme') ||
    root.getAttribute('data-color-scheme') ||
    '';
  if (attr.toLowerCase().includes('light')) return 'light';
  if (attr.toLowerCase().includes('dark')) return 'dark';
  if (root.classList.contains('light') || body?.classList.contains('light')) return 'light';
  if (root.classList.contains('dark') || body?.classList.contains('dark')) return 'dark';
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches
  ) {
    return 'light';
  }
  return 'dark';
}

export function useHostTheme(): 'dark' | 'light' {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => detectHostTheme());

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
      return;
    }
    const sync = () => setTheme(detectHostTheme());
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-color-scheme', 'class'],
    });
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-color-scheme', 'class'],
      });
    }
    return () => observer.disconnect();
  }, []);

  return theme;
}

function postVisibilityToStudioFrame(iframe: HTMLIFrameElement | null, visible: boolean, safeOrigin: string) {
  iframe?.contentWindow?.postMessage({ type: 'opentv:visibility', source: 'opentv-dsh', visible }, safeOrigin);
}

export function postThemeToStudioFrame(
  iframe: HTMLIFrameElement | null,
  theme: 'dark' | 'light',
  studioOrigin: string,
): void {
  const targetWindow = iframe?.contentWindow;
  if (!targetWindow) return;
  try {
    targetWindow.postMessage(
      { type: 'opentv:theme', theme, source: 'opentv-dsh' },
      validateLoopbackOrigin(studioOrigin),
    );
  } catch {
    // Ignore cross-origin postMessage race before iframe finishes loading.
  }
}

function safeReadEditingService<T>(
  ctx: DshEditingContextLike | undefined,
  key: keyof DshEditingContextLike,
): T | undefined {
  if (!ctx || typeof ctx.inject === 'function') {
    return undefined;
  }
  try {
    return ctx[key] as T | undefined;
  } catch {
    return undefined;
  }
}

function resolveUseTabInfo(
  ctx?: DshEditingContextLike,
  explicitHook?: UseTabInfoHook,
): UseTabInfoHook {
  if (typeof explicitHook === 'function') {
    return explicitHook;
  }
  const sr = safeReadEditingService<DshEditingContextLike['sidebarRight']>(ctx, 'sidebarRight');
  if (typeof sr?.useTabInfo === 'function') {
    return sr.useTabInfo;
  }
  const srt = safeReadEditingService<DshEditingContextLike['sidebarRightTabs']>(ctx, 'sidebarRightTabs');
  if (typeof srt?.useTabInfo === 'function') {
    return srt.useTabInfo;
  }
  try {
    // Inside DSH Web, __ModuleLoader__ exposes host UI packages via CJS `require`.
    const dynamicRequire =
      typeof require === 'function'
        ? (require as (id: string) => { useTabInfo?: UseTabInfoHook } | undefined)
        : undefined;
    const mod = dynamicRequire?.('@deepseek-ai/dsh-client-ui-sidebar-right');
    if (typeof mod?.useTabInfo === 'function') {
      return mod.useTabInfo;
    }
  } catch {
    // Optional in standalone/mock hosts where sidebar-right client package isn't registered.
  }
  return () => undefined;
}

function runWithEffect(
  ctx: DshEditingContextLike,
  cb: () => (() => void) | void,
  disposers: Array<() => void>,
): void {
  if (typeof ctx.effect === 'function') {
    const cleanup = ctx.effect(cb);
    if (typeof cleanup === 'function') {
      disposers.push(cleanup);
    }
    return;
  }
  const cleanup = cb();
  if (typeof cleanup === 'function') {
    disposers.push(cleanup);
  }
}

export interface OpenTvStudioPaneProps {
  sessionId?: string;
  useTabInfo?: UseTabInfoHook;
  getSnapshot?: () => StudioPaneRuntimeSnapshot;
  subscribe?: (listener: () => void) => () => void;
}

const DEFAULT_SNAPSHOT: StudioPaneRuntimeSnapshot = {
  studioOrigin: DEFAULT_STUDIO_ORIGIN,
  status: 'online',
  deepLink: null,
  reloadNonce: 0,
};

export function OpenTvStudioPane({
  sessionId,
  useTabInfo: useTabInfoProp,
  getSnapshot,
  subscribe,
}: OpenTvStudioPaneProps): React.ReactElement {
  const tabHook = useTabInfoProp ?? (() => undefined);
  const tabInfo = tabHook();
  const theme = useHostTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const [snapshot, setSnapshot] = useState<StudioPaneRuntimeSnapshot>(() =>
    getSnapshot ? getSnapshot() : DEFAULT_SNAPSHOT,
  );

  useEffect(() => {
    if (!subscribe || !getSnapshot) return;
    setSnapshot(getSnapshot());
    return subscribe(() => setSnapshot(getSnapshot()));
  }, [getSnapshot, subscribe]);

  const visible = tabInfo?.tab?.visible ?? true;
  const navParams = tabInfo?.tab?.navigation?.params;
  const effectiveLink: StudioDeepLink | null =
    navParams && (navParams.projectId || navParams.templateId || navParams.page || navParams.clone)
      ? navParams
      : snapshot.deepLink;

  const safeOrigin = validateLoopbackOrigin(snapshot.studioOrigin);
  const iframeSrc = buildStudioIframeUrl(safeOrigin, theme, effectiveLink);
  const standaloneUrl = buildStandaloneStudioUrl(safeOrigin, effectiveLink);

  useEffect(() => {
    postVisibilityToStudioFrame(iframeRef.current, visible, safeOrigin);
    if (!visible) return;
    postThemeToStudioFrame(iframeRef.current, theme, safeOrigin);
  }, [safeOrigin, theme, visible]);

  const contextLabel = effectiveLink?.projectId
    ? `项目 · ${effectiveLink.projectId}`
    : effectiveLink?.templateId
      ? `模板 · ${effectiveLink.templateId}`
      : effectiveLink?.page
        ? effectiveLink.page
        : 'Studio Canvas';

  return (
    <section
      className="opentv-dsh-pane"
      data-opentv-pane="1"
      data-visible={visible ? 'true' : 'false'}
      data-session-id={sessionId ?? ''}
    >
      <header className="opentv-dsh-pane-strip">
        <div className="opentv-dsh-pane-meta">
          <span className="opentv-dsh-status-dot" data-status={snapshot.status} />
          <span className="opentv-dsh-pane-brand">{BRAND.displayName}</span>
          <span className="opentv-dsh-pane-context" title={contextLabel}>
            {contextLabel}
          </span>
        </div>
        <div className="opentv-dsh-pane-actions">
          <button
            type="button"
            className="opentv-dsh-strip-btn"
            onClick={() => setLocalReloadNonce((n) => n + 1)}
            title={`刷新 ${BRAND.displayName} 画布`}
          >
            刷新
          </button>
          <a
            className="opentv-dsh-strip-btn"
            href={standaloneUrl}
            target="_blank"
            rel="noreferrer"
            title={`在独立浏览器标签页打开 ${BRAND.displayName} Studio`}
          >
            独立打开 ↗
          </a>
        </div>
      </header>
      <iframe
        key={`${iframeSrc}#${snapshot.reloadNonce}:${localReloadNonce}`}
        ref={iframeRef}
        className="opentv-dsh-pane-iframe"
        src={iframeSrc}
        title={`${BRAND.displayName} Studio`}
        allow="clipboard-read; clipboard-write"
        onLoad={() => {
          postVisibilityToStudioFrame(iframeRef.current, visible, safeOrigin);
          if (visible) postThemeToStudioFrame(iframeRef.current, theme, safeOrigin);
          if (typeof window !== 'undefined' && typeof Event === 'function') {
            window.dispatchEvent(new Event('opentv:studio-ready'));
          }
        }}
      />
    </section>
  );
}

export function registerEditingWorkspace(
  ctx: DshEditingContextLike,
  options: RegisterEditingWorkspaceOptions = {},
): () => void {
  const disposers: Array<() => void> = [];
  const useTabInfo = resolveUseTabInfo(ctx, options.useTabInfo);
  let tabsRegistered = false;

  const registerRightTab = (tabsService: SidebarRightTabsServiceLike | undefined) => {
    if (!tabsService?.register || tabsRegistered) return;
    tabsRegistered = true;
    runWithEffect(
      ctx,
      () =>
        tabsService.register!({
          id: OPENTV_RIGHT_TAB_ID,
          kind: OPENTV_RIGHT_TAB_KIND,
          title: () => BRAND.displayName,
          guide: [
            {
              id: 'studio',
              order: -20,
              title: () => BRAND.displayName,
              description: () => 'Infinite-canvas AI video, 3D stage & short-drama studio',
            },
          ],
        }),
      disposers,
    );
  };

  const directRightTabs = safeReadEditingService<DshEditingContextLike['sidebarRightTabs']>(
    ctx,
    'sidebarRightTabs',
  );
  if (directRightTabs) {
    registerRightTab(directRightTabs);
  } else if (typeof ctx.inject === 'function') {
    const cleanup = ctx.inject(['sidebarRightTabs'], (subCtx) => {
      try {
        registerRightTab(subCtx.sidebarRightTabs);
      } catch {
        // Ignore unavailable sidebarRightTabs service.
      }
    });
    if (typeof cleanup === 'function') {
      disposers.push(cleanup);
    }
  }

  const BoundStudioPane: React.FC<{ sessionId?: string }> = ({ sessionId }) => (
    <OpenTvStudioPane
      sessionId={sessionId}
      useTabInfo={useTabInfo}
      getSnapshot={options.getSnapshot}
      subscribe={options.subscribe}
    />
  );

  if (ctx.slots?.register) {
    if (typeof ctx.slots.inject === 'function') {
      const cleanup = ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots!.register!(
          {
            name: 'sidebar.right.pane.tab',
            key: OPENTV_RIGHT_TAB_ID,
            inject: (sessionId: string) => ({ sessionId }),
          },
          BoundStudioPane,
        ),
      );
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
    } else {
      const cleanup = ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab',
          key: OPENTV_RIGHT_TAB_ID,
          inject: (sessionId: string) => ({ sessionId }),
        },
        BoundStudioPane,
      );
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
    }
  }

  return () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose?.();
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}
