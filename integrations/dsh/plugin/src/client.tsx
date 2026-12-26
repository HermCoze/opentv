import { BRAND } from '../../../../shared/brand.ts';
import React, { useEffect, useRef, useState } from 'react';
import styleText from './style.css';
import {
  DEFAULT_STUDIO_ORIGIN,
  OPENTV_RIGHT_TAB_KIND,
  OpenTvStudioPane,
  buildStandaloneStudioUrl,
  buildStudioIframeUrl,
  postThemeToStudioFrame,
  registerEditingWorkspace,
  useHostTheme,
  validateLoopbackOrigin,
  type DshEditingContextLike,
  type DshSlotDescriptor,
  type DshSlotsLike,
  type SidebarRightServiceLike,
  type SidebarRightTabsServiceLike,
  type StudioDeepLink,
} from './editing.tsx';
import { TemplateRecommendationCard, type TemplateRecommendationItem } from './TemplateRecommendationCard.tsx';
import {
  OpenTv3DResultCard,
  OpenTvMediaResultCard,
  OpenTvPanelPill,
  OpenTvPickTakeCard,
  OpenTvProgressCapsuleCard,
  OpenTvQuickBriefCard,
  OpenTvStoryboardReviewCard,
  type DshToolViewProps,
} from './ChatCards.tsx';

export const name = 'opentv-dsh';
export const inject = ['slots'];
export const OPENTV_TEMPLATE_ACTION = 'opentv-template-recommendation';

interface OpenTvStatusSnapshot {
  ok: boolean;
  studioOrigin: string;
  toolCount: number;
}

export interface OpenTvProjectItem {
  id: string;
  name: string;
  description?: string;
  kind: string;
  aspectRatio: string;
  canvasCount: number;
  totalCostUsd: number;
  tags: string[];
  updatedAt: string;
  coverUrl?: string;
}

interface WorkspaceState {
  fallbackOpen: boolean;
  expanded: boolean;
  studioOrigin: string;
  status: 'loading' | 'online' | 'offline';
  toolCount: number;
  deepLink: StudioDeepLink | null;
  reloadNonce: number;
  activeView: string;
  projectCount: number;
  pendingNavigate: { view: string; projectId?: string; canvasId?: string; seq: number } | null;
}

export interface ActionCardRegistration {
  action: string;
  locale: string;
  Body: React.ComponentType<any>;
}

interface ClientActionCardsLike {
  register?: (entry: ActionCardRegistration) => (() => void) | void;
  registerRenderer?: (
    kind: string,
    component: React.ComponentType<any>,
  ) => (() => void) | void;
}

interface UiWorkspaceServiceLike {
  startSession?: (options?: {
    prompt?: string;
    initialMessage?: string;
    message?: string;
  }) => string | void | Promise<string | void>;
  openSession?: (sessionId?: string) => void | Promise<void>;
  selectPanel?: (panelId: string) => void;
  activeSessionId?: string;
  currentSessionId?: string;
}

interface ConversationServiceLike {
  start?: (prompt?: string) => void | Promise<void>;
  send?: (prompt: string) => void | Promise<void>;
  sendMessage?: (prompt: string) => void | Promise<void>;
  open?: (sessionId?: string) => void | Promise<void>;
  createSession?: () => string | void | Promise<string | void>;
  activeSessionId?: string;
}

interface SidebarServiceLike {
  select?: (id: string) => void;
  setActive?: (id: string) => void;
  activePanel?: string;
}

export interface DshClientContextLike extends DshEditingContextLike {
  slots?: DshSlotsLike;
  sidebar?: SidebarServiceLike;
  sidebarRight?: SidebarRightServiceLike;
  sidebarRightTabs?: SidebarRightTabsServiceLike;
  uiWorkspace?: UiWorkspaceServiceLike;
  conversation?: ConversationServiceLike;
  actionCards?: ClientActionCardsLike;
  on?: (event: string, listener: () => void) => (() => void) | void;
  effect?: (callback: () => (() => void) | void) => (() => void) | void;
  inject?: (
    deps: string[],
    callback: (ctx: DshClientContextLike) => (() => void) | void,
  ) => (() => void) | void;
}

export interface OpenTvDashboardInjectedProps {
  begin: (prompt: string, extra?: StudioDeepLink) => void | Promise<void>;
  openConversation: (sessionId?: string) => void | Promise<void>;
  openProject: (projectId: string) => void | Promise<void>;
  openTemplate: (templateId: string, clone?: boolean) => void | Promise<void>;
}

const DEFAULT_FALLBACK_TEMPLATES: TemplateRecommendationItem[] = [
  {
    id: 'tpl-short-drama-9x16',
    name: '9:16 都市悬疑短剧模板',
    description:
      '从一句话梗概自动拆解 3 幕分镜，串联 Nano Banana 3 关键帧、MiniMax H3 1/10 价视频、Gemini TTS 对白与竖屏成片。',
    category: 'short-drama',
    aspectRatio: '9:16',
    estimatedCost: '$0.30 · Local H3 Free',
    promptStarter:
      '用 9:16 都市悬疑短剧模板开拍：雨夜便利店里失忆外卖员收到一封来自明天自己的语音，拆解 3 幕反转分镜并生成关键帧、视频与配音成片。',
    tags: ['短剧', 'AI导演', '1/10成本'],
    nodeCount: 6,
    pipeline: ['剧情梗概', 'AI 导演台', '关键帧', 'H3 视频', 'TTS 配音', '竖屏成片'],
  },
  {
    id: 'tpl-motion-comic-16x9',
    name: '16:9 赛博漫剧 / 预告片模板',
    description:
      '适用于游戏宣发、漫剧 PV 与高燃预告：角色定妆图 → 批量关键帧 → 多镜头视频生成 → 混音字幕导出。',
    category: 'motion-comic',
    aspectRatio: '16:9',
    estimatedCost: '$0.35 · MiniMax H3',
    promptStarter:
      '用 16:9 赛博漫剧模板开拍：霓虹雨城中的机甲少女唤醒沉睡的地下都市，锁定主角一致性并批量生成 4 镜头预告片分镜。',
    tags: ['漫剧', '角色锁定', '横屏成片'],
    nodeCount: 6,
    pipeline: ['脚本拆解', '角色一致性', '分镜关键帧', '批量视频', '旁白配音', '成片剪辑'],
  },
  {
    id: 'tpl-3d-blocking-stage-16x9',
    name: '16:9 3D 镜头调度与分镜预演模板',
    description:
      '在 3D 场景中布置机位并设计运镜，先锁定空间透视与运镜轨迹，再图生视频直出电影级质感。',
    category: '3d-stage',
    aspectRatio: '16:9',
    estimatedCost: '$0.18 · 3D Stage + H3',
    promptStarter:
      '用 3D Blocking Stage 模板在雨夜天台搭建双人对峙 3D 机位调度（推轨 + 过肩反打），导出深度参考帧并生成电影感实拍视频。',
    tags: ['3D Stage', '机位运镜', '电影预演'],
    nodeCount: 5,
    pipeline: ['3D 场景摆拍', '多机位渲染', '风格转绘', '图生视频', '成片剪辑'],
  },
  {
    id: 'tpl-game-ua-ad-9x16',
    name: '9:16 游戏买量广告快剪模板',
    description:
      'Game + TV 联动专属：接入 OpenGame 实机画面或角色立绘，3 秒黄金钩子 + 核心卖点分镜 + 竖屏口播广告导出。',
    category: 'commercial',
    aspectRatio: '9:16',
    estimatedCost: '$0.22 · Game+TV Combo',
    promptStarter:
      '结合 OpenGame 实机演示和主角立绘，用 9:16 买量广告模板制作 15 秒高转化竖屏广告（3 秒强钩子 + 核心卖点 + 口播 CTA）。',
    tags: ['Game+TV', '买量广告', '竖屏'],
    nodeCount: 5,
    pipeline: ['卖点脚本', '实机/角色参考', '钩子分镜', '口播 TTS', '买量成片'],
  },
];

const QUICK_PROMPTS: Array<{ label: string; prompt: string; templateId?: string }> = [
  {
    label: '都市悬疑 3 幕短剧',
    prompt:
      '新建 9:16 都市悬疑短剧：雨夜便利店里失忆外卖员收到明天自己发来的语音警告，拆解 3 幕分镜并生成关键帧、视频与配音。',
    templateId: 'tpl-short-drama-9x16',
  },
  {
    label: '赛博漫剧 PV 预告',
    prompt:
      '新建 16:9 赛博漫剧预告片：霓虹雨城中的机甲少女唤醒沉睡地下都市，先做角色定妆锁脸，再生成 4 镜头关键帧与混音预告。',
    templateId: 'tpl-motion-comic-16x9',
  },
  {
    label: '3D Blocking 机位预演',
    prompt:
      '使用 3D Blocking Stage 搭建雨夜天台双人对峙场景，输出 3 个机位（广角建立、推轨近景、过肩反打）并转绘成电影级视频。',
    templateId: 'tpl-3d-blocking-stage-16x9',
  },
  {
    label: 'OpenGame 买量短视频',
    prompt:
      'Game + TV 联动：根据我当前 OpenGame 原型制作 15 秒 9:16 买量短视频广告，前 3 秒强反差钩子 + 实机高光 + 竖屏口播。',
    templateId: 'tpl-game-ua-ad-9x16',
  },
];

function createWorkspaceStore() {
  let state: WorkspaceState = {
    fallbackOpen: false,
    expanded: false,
    studioOrigin: DEFAULT_STUDIO_ORIGIN,
    status: 'loading',
    toolCount: 0,
    deepLink: null,
    reloadNonce: 0,
    activeView: 'canvas',
    projectCount: 0,
    pendingNavigate: null,
  };
  let navSeq = 0;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (patch: Partial<WorkspaceState>) => {
    state = { ...state, ...patch };
    emit();
  };

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setDeepLink: (deepLink?: StudioDeepLink | null) =>
      setState({
        deepLink: deepLink ?? null,
        activeView: deepLink?.view ?? state.activeView,
        reloadNonce: deepLink ? state.reloadNonce + 1 : state.reloadNonce,
      }),
    openFallback: (deepLink?: StudioDeepLink | null) =>
      setState({
        fallbackOpen: true,
        deepLink: deepLink ?? state.deepLink,
        activeView: deepLink?.view ?? (deepLink?.projectId ? 'canvas' : state.activeView),
        reloadNonce: deepLink ? state.reloadNonce + 1 : state.reloadNonce,
      }),
    navigateView: (view: string, projectId?: string, canvasId?: string) => {
      if (!state.fallbackOpen) {
        const nextLink: StudioDeepLink = {
          ...(projectId ? { projectId } : {}),
          ...(canvasId ? { canvasId } : {}),
          view,
        };
        setState({
          fallbackOpen: true,
          deepLink: nextLink,
          activeView: view === 'pricing' || view === 'new-project' ? 'canvas' : view,
          reloadNonce: state.reloadNonce + 1,
        });
        return;
      }
      navSeq += 1;
      setState({
        activeView:
          view === 'pricing'
            ? state.activeView
            : view === 'new-project'
              ? 'canvas'
              : view,
        pendingNavigate: { view, projectId, canvasId, seq: navSeq },
      });
    },
    syncViewFromStudio: (view: string) => {
      if (!view || view === state.activeView) return;
      setState({ activeView: view });
    },
    setProjectCount: (projectCount: number) => {
      if (projectCount === state.projectCount) return;
      setState({ projectCount });
    },
    closeFallback: () => setState({ fallbackOpen: false }),
    toggleExpanded: () => setState({ expanded: !state.expanded }),
    reload: () => setState({ reloadNonce: state.reloadNonce + 1 }),
    updateStatus: (snapshot: OpenTvStatusSnapshot) =>
      setState({
        studioOrigin: validateLoopbackOrigin(snapshot.studioOrigin),
        status: snapshot.ok ? 'online' : 'offline',
        toolCount: snapshot.toolCount,
      }),
  };
}

function injectPluginStyles(): () => void {
  if (typeof document === 'undefined') return () => {};
  const existing = document.querySelector('style[data-opentv-dsh="1"]');
  if (existing) return () => {};
  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-opentv-dsh', '1');
  styleEl.textContent = styleText;
  document.head.appendChild(styleEl);
  return () => {
    styleEl.remove();
  };
}

function formatKindLabel(kind: string): string {
  switch (kind) {
    case 'short-drama':
      return '短剧';
    case 'comic-drama':
      return '漫剧';
    case 'video':
      return '视频';
    default:
      return kind || '项目';
  }
}

function formatUpdatedAt(iso: string): string {
  if (!iso) return '刚刚';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffMin = Math.max(0, Math.floor((Date.now() - parsed) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return new Date(parsed).toLocaleDateString();
}

export function OpenTvMark(): React.ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 291 291"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M145.5 0C225.857 0 291 65.1426 291 145.5C291 225.857 225.857 291 145.5 291H19.3581C8.64385 291 0.000681982 282.358 0.000616442 271.644C0.000417939 239.193 1.50624e-09 174.523 0 145.5C0 65.1426 65.1426 5.2069e-06 145.5 0ZM145.501 29.1004C81.2147 29.1004 29.1004 81.2147 29.1004 145.501C29.1005 209.786 81.2147 261.9 145.501 261.9C209.786 261.9 261.9 209.786 261.9 145.501C261.9 81.2147 209.786 29.1004 145.501 29.1004Z"
      />
      <path d="M116.4 92L199.6 139.5Q210 145.5 199.6 151.5L116.4 199Q106 205 106 193V98Q106 86 116.4 92Z" />
    </svg>
  );
}

export function OpenTvDashboard({
  begin,
  openConversation,
  openProject,
  openTemplate,
  store,
  onRefreshStatus,
}: OpenTvDashboardInjectedProps & {
  store: ReturnType<typeof createWorkspaceStore>;
  onRefreshStatus: () => Promise<void>;
}): React.ReactElement {
  const [state, setState] = useState<WorkspaceState>(() => store.getState());
  const [projects, setProjects] = useState<OpenTvProjectItem[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<TemplateRecommendationItem[]>(DEFAULT_FALLBACK_TEMPLATES);
  const [prompt, setPrompt] = useState('');
  const [launching, setLaunching] = useState(false);

  useEffect(() => store.subscribe(() => setState(store.getState())), [store]);

  const loadDashboardData = async () => {
    setProjectsLoading(true);
    setProjectsError(null);
    try {
      const [projRes, tplRes] = await Promise.all([
        fetch('/opentv-dsh/projects', { headers: { Accept: 'application/json' } }).catch(() => null),
        fetch('/opentv-dsh/templates?limit=4', { headers: { Accept: 'application/json' } }).catch(
          () => null,
        ),
      ]);

      if (projRes && projRes.ok) {
        const body = (await projRes.json().catch(() => ({}))) as {
          projects?: OpenTvProjectItem[];
        };
        setProjects(Array.isArray(body.projects) ? body.projects : []);
      } else {
        setProjects([]);
        setProjectsError(`本地 ${BRAND.displayName} Studio 暂未返回项目列表，请确认本地服务已就绪。`);
      }

      if (tplRes && tplRes.ok) {
        const body = (await tplRes.json().catch(() => ({}))) as {
          templates?: TemplateRecommendationItem[];
        };
        if (Array.isArray(body.templates) && body.templates.length > 0) {
          setTemplates(body.templates);
        }
      }
    } finally {
      setProjectsLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboardData();
  }, []);

  const handleLaunchPrompt = async (text: string, extra?: StudioDeepLink) => {
    const clean = text.trim();
    if (!clean || launching) return;
    setLaunching(true);
    try {
      await begin(clean, extra);
      setPrompt('');
    } finally {
      setLaunching(false);
    }
  };

  const standaloneUrl = buildStandaloneStudioUrl(state.studioOrigin, null);

  return (
    <div className="opentv-dsh-dashboard" data-opentv-dashboard="1">
      <div className="opentv-dsh-dashboard-inner">
        <header className="opentv-dsh-dash-hero">
          <div className="opentv-dsh-dash-brand">
            <div className="opentv-dsh-dash-logo">
              <OpenTvMark />
            </div>
            <div>
              <div className="opentv-dsh-dash-title-row">
                <h1 className="opentv-dsh-dash-title">{BRAND.displayName} Studio</h1>
                <span className="opentv-dsh-conn-pill" data-status={state.status}>
                  <span className="opentv-dsh-status-dot" data-status={state.status} />
                  <span>Local {BRAND.displayName} Studio</span>
                </span>
                {state.toolCount > 0 ? (
                  <span className="opentv-dsh-badge">{state.toolCount} MCP Tools</span>
                ) : null}
              </div>
              <p className="opentv-dsh-dash-subtitle">
                AI 短剧 · 漫剧 · 3D 镜头调度 · 游戏买量视频无限画布（原生分屏接入 DeepSeek Harness）
              </p>
            </div>
          </div>

          <div className="opentv-dsh-dash-top-actions">
            <button
              type="button"
              className="opentv-dsh-icon-btn"
              onClick={() => {
                void onRefreshStatus();
                void loadDashboardData();
              }}
            >
              刷新状态
            </button>
            <button
              type="button"
              className="opentv-dsh-icon-btn"
              onClick={() => void openConversation()}
            >
              返回对话
            </button>
            <a
              className="opentv-dsh-icon-btn"
              href={standaloneUrl}
              target="_blank"
              rel="noreferrer"
            >
              独立窗口 ↗
            </a>
          </div>
        </header>

        <section className="opentv-dsh-director-box" aria-label="Director Prompt Launcher">
          <div className="opentv-dsh-director-head">
            <span className="opentv-dsh-director-label">🎬 一句话开拍短漫剧</span>
            <span className="opentv-dsh-director-hint">
              {`启动 DSH 1214 会话并自动在右屏打开 ${BRAND.displayName} 无限画布`}
            </span>
          </div>
          <form
            className="opentv-dsh-director-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleLaunchPrompt(prompt);
            }}
          >
            <input
              type="text"
              className="opentv-dsh-director-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="例如：雨夜便利店里失忆外卖员收到明天自己发来的语音，拍一部 9:16 悬疑三幕短剧..."
            />
            <button
              type="submit"
              className="opentv-dsh-primary-btn"
              disabled={launching || !prompt.trim()}
            >
              {launching ? '正在开拍...' : '开拍并打开右屏画布'}
            </button>
          </form>
          <div className="opentv-dsh-starter-chips">
            {QUICK_PROMPTS.map((item) => (
              <button
                key={item.label}
                type="button"
                className="opentv-dsh-starter-chip"
                onClick={() =>
                  void handleLaunchPrompt(
                    item.prompt,
                    item.templateId ? { templateId: item.templateId, clone: true } : undefined,
                  )
                }
              >
                <span>✦</span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="opentv-dsh-section">
          <div className="opentv-dsh-section-head">
            <div>
              <h2 className="opentv-dsh-section-title">爆款模板一键起飞</h2>
              <p className="opentv-dsh-section-sub">
                短剧 / 漫剧 / 3D Blocking Stage / Game+TV 买量广告 —— 一键复刻到 DSH 右侧原生分屏画布
              </p>
            </div>
          </div>

          <div className="opentv-dsh-template-grid">
            {templates.map((tpl) => (
              <article key={tpl.id} className="opentv-dsh-dash-card">
                <div className="opentv-dsh-tpl-badges">
                  {tpl.aspectRatio ? (
                    <span className="opentv-dsh-tpl-ratio">{tpl.aspectRatio}</span>
                  ) : null}
                  <span className="opentv-dsh-tpl-cost">
                    {tpl.estimatedCost ?? '$0.30 · Local H3 Free'}
                  </span>
                </div>
                <h3 className="opentv-dsh-dash-card-title">{tpl.name}</h3>
                <p className="opentv-dsh-tpl-desc">{tpl.description}</p>
                {tpl.pipeline?.length ? (
                  <div className="opentv-dsh-tpl-pipeline">
                    {tpl.pipeline.slice(0, 4).map((step, i) => (
                      <React.Fragment key={`${tpl.id}-p-${step}-${i}`}>
                        {i > 0 ? <span className="opentv-dsh-tpl-arrow">→</span> : null}
                        <span className="opentv-dsh-tpl-step">{step}</span>
                      </React.Fragment>
                    ))}
                  </div>
                ) : null}
                <div className="opentv-dsh-dash-card-actions">
                  <button
                    type="button"
                    className="opentv-dsh-clone-btn"
                    onClick={() => void openTemplate(tpl.id, true)}
                  >
                    一键复刻并在右屏打开
                  </button>
                  {tpl.promptStarter ? (
                    <button
                      type="button"
                      className="opentv-dsh-secondary-btn"
                      onClick={() =>
                        void handleLaunchPrompt(tpl.promptStarter!, {
                          templateId: tpl.id,
                          clone: true,
                        })
                      }
                    >
                      AI 导演开拍
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="opentv-dsh-section">
          <div className="opentv-dsh-section-head">
            <div>
              <h2 className="opentv-dsh-section-title">{`本地 ${BRAND.displayName} 项目`}</h2>
              <p className="opentv-dsh-section-sub">
                点击任意项目即刻进入对话并在右屏打开对应无限画布（实时同步本地 `{state.studioOrigin}`）
              </p>
            </div>
            <span className="opentv-dsh-count-pill">{projects.length} 个项目</span>
          </div>

          {projectsLoading ? (
            <div className="opentv-dsh-empty">{`正在读取本地 ${BRAND.displayName} 项目列表...`}</div>
          ) : projectsError ? (
            <div className="opentv-dsh-empty">
              <span>{projectsError}</span>
              <button
                type="button"
                className="opentv-dsh-icon-btn"
                onClick={() => void loadDashboardData()}
              >
                重试
              </button>
            </div>
          ) : projects.length === 0 ? (
            <div className="opentv-dsh-empty">
              <span>还没有本地项目，点击上方任一爆款模板或输入一句话立即开拍！</span>
            </div>
          ) : (
            <div className="opentv-dsh-project-grid">
              {projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  className="opentv-dsh-project-card"
                  onClick={() => void openProject(project.id)}
                >
                  <div className="opentv-dsh-project-top">
                    <span className="opentv-dsh-project-kind">{formatKindLabel(project.kind)}</span>
                    <span className="opentv-dsh-tpl-ratio">{project.aspectRatio}</span>
                  </div>
                  <div className="opentv-dsh-project-name">{project.name}</div>
                  {project.description ? (
                    <p className="opentv-dsh-project-desc">{project.description}</p>
                  ) : null}
                  <div className="opentv-dsh-project-foot">
                    <span>{project.canvasCount} 画布</span>
                    <span>${project.totalCostUsd.toFixed(2)}</span>
                    <span>{formatUpdatedAt(project.updatedAt)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <footer className="opentv-dsh-combo-banner">
          <div>
            <strong>OpenGame + {BRAND.displayName} 双分屏联动</strong>
            <span>
              {`在同一 DSH 对话右侧栏同时开启 OpenGame 实机预览 Tab 与 ${BRAND.displayName} 无限画布 Tab，直接把游戏立绘与实机录屏做成买量短视频。`}
            </span>
          </div>
          <button
            type="button"
            className="opentv-dsh-icon-btn"
            onClick={() => void openTemplate('tpl-game-ua-ad-9x16', true)}
          >
            打开 Game+TV 模板 →
          </button>
        </footer>
      </div>
    </div>
  );
}

const VIEW_LABELS: Record<string, string> = {
  canvas: '无限画布',
  projects: '项目与模板',
  assets: '资产与 3D',
  plugins: '插件与 MCP',
  featured: '社区发现',
  academy: '学院',
  challenge: '创作者挑战赛',
  usage: '积分与成本',
  settings: '设置',
  home: '首页',
};

function SidebarNavIcon({ kind }: { kind: string }): React.ReactElement {
  const props = {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (kind) {
    case 'canvas':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
          <path d="M10 6.5h4M17.5 10v4" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case 'projects':
      return (
        <svg {...props}>
          <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
      );
    case 'assets':
      return (
        <svg {...props}>
          <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
          <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
        </svg>
      );
    case 'plugins':
      return (
        <svg {...props}>
          <path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8h12z" />
        </svg>
      );
    case 'featured':
      return (
        <svg {...props}>
          <path d="M12 3l2.2 5.2L19.5 10l-4 3.6 1.2 5.4L12 16.2 7.3 19l1.2-5.4-4-3.6 5.3-1.8L12 3z" />
        </svg>
      );
    case 'usage':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 8v8M9.5 10.5c0-1 1.1-1.5 2.5-1.5s2.5.6 2.5 1.5-1 1.4-2.5 1.5-2.5.6-2.5 1.5 1.1 1.5 2.5 1.5 2.5-.6 2.5-1.5" />
        </svg>
      );
    default:
      return <OpenTvMark />;
  }
}

export function OpenTvWorkspacePanel({
  store,
}: {
  store: ReturnType<typeof createWorkspaceStore>;
}): React.ReactElement | null {
  const [state, setState] = useState<WorkspaceState>(() => store.getState());
  const [splitWidthPx, setSplitWidthPx] = useState<number>(() => {
    if (typeof window === 'undefined') return 680;
    return Math.max(460, Math.min(820, Math.round(window.innerWidth * 0.48)));
  });
  const [dragging, setDragging] = useState(false);
  const theme = useHostTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastNavSeqRef = useRef<number>(0);

  useEffect(() => store.subscribe(() => setState(store.getState())), [store]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { source?: string; type?: string; view?: string } | null;
      if (data && data.source === 'opentv-studio' && data.type === 'opentv:state' && data.view) {
        store.syncViewFromStudio(data.view);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [store]);

  useEffect(() => {
    if (!state.fallbackOpen || !state.pendingNavigate) return;
    if (state.pendingNavigate.seq === lastNavSeqRef.current) return;
    lastNavSeqRef.current = state.pendingNavigate.seq;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          source: 'opentv-dsh',
          type: 'opentv:navigate',
          view: state.pendingNavigate.view,
          projectId: state.pendingNavigate.projectId,
          canvasId: state.pendingNavigate.canvasId,
        },
        validateLoopbackOrigin(state.studioOrigin),
      );
    } catch {
      // Ignore cross-origin errors while iframe boots
    }
  }, [state.fallbackOpen, state.pendingNavigate, state.studioOrigin]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!state.fallbackOpen) {
      delete root.dataset.opentvSplit;
      root.style.removeProperty('--opentv-split-width');
      return;
    }
    const effectiveWidth = state.expanded
      ? typeof window !== 'undefined'
        ? window.innerWidth
        : 1440
      : splitWidthPx;
    root.dataset.opentvSplit = '1';
    root.style.setProperty('--opentv-split-width', `${effectiveWidth}px`);
    return () => {
      delete root.dataset.opentvSplit;
      root.style.removeProperty('--opentv-split-width');
    };
  }, [state.fallbackOpen, state.expanded, splitWidthPx]);

  useEffect(() => {
    if (!state.fallbackOpen) return;
    postThemeToStudioFrame(iframeRef.current, theme, state.studioOrigin);
  }, [state.fallbackOpen, state.studioOrigin, theme]);

  if (!state.fallbackOpen) return null;

  const iframeSrc = buildStudioIframeUrl(state.studioOrigin, theme, state.deepLink);
  const currentViewLabel = VIEW_LABELS[state.activeView] ?? '无限画布';

  const onStartResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (state.expanded) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = splitWidthPx;
    setDragging(true);

    const onMove = (ev: PointerEvent) => {
      const dx = startX - ev.clientX;
      const maxW = Math.max(540, window.innerWidth - 360);
      setSplitWidthPx(Math.max(420, Math.min(maxW, Math.round(startW + dx))));
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <aside
      className="opentv-dsh-split-dock"
      data-opentv-workspace="1"
      data-expanded={state.expanded ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : 'false'}
    >
      {!state.expanded && (
        <div
          className="opentv-dsh-resize-handle"
          onPointerDown={onStartResize}
          title="拖动调整左聊右画布比例"
        />
      )}
      <header className="opentv-dsh-workspace-header">
        <div className="opentv-dsh-workspace-title">
          <OpenTvMark />
          <span>{BRAND.displayName}</span>
          <span className="opentv-dsh-workspace-sep">/</span>
          <span className="opentv-dsh-workspace-view">{currentViewLabel}</span>
          <span className="opentv-dsh-status-dot" data-status={state.status} />
          {state.toolCount > 0 ? (
            <span className="opentv-dsh-badge">{state.toolCount} MCP</span>
          ) : null}
        </div>
        <div className="opentv-dsh-header-actions">
          <button
            type="button"
            className="opentv-dsh-strip-btn"
            onClick={() => store.reload()}
            title="刷新"
          >
            刷新
          </button>
          <button
            type="button"
            className="opentv-dsh-strip-btn"
            onClick={() => store.toggleExpanded()}
            title="切换分屏/全屏"
          >
            {state.expanded ? '恢复分屏' : '全屏'}
          </button>
          <a
            className="opentv-dsh-strip-btn"
            href={buildStandaloneStudioUrl(state.studioOrigin, state.deepLink)}
            target="_blank"
            rel="noreferrer"
          >
            新窗口 ↗
          </a>
          <button
            type="button"
            className="opentv-dsh-strip-btn"
            onClick={() => store.closeFallback()}
            aria-label={`Close ${BRAND.displayName} Studio`}
          >
            收起
          </button>
        </div>
      </header>
      <iframe
        key={`${iframeSrc}#${state.reloadNonce}`}
        ref={iframeRef}
        className="opentv-dsh-iframe"
        src={iframeSrc}
        title={`${BRAND.displayName} Studio Workspace`}
        allow="clipboard-read; clipboard-write"
        style={dragging ? { pointerEvents: 'none' } : undefined}
        onLoad={() => {
          postThemeToStudioFrame(iframeRef.current, theme, state.studioOrigin);
          if (typeof window !== 'undefined' && typeof Event === 'function') {
            window.dispatchEvent(new Event('opentv:studio-ready'));
          }
        }}
      />
    </aside>
  );
}

function registerNativeSlot(
  ctx: DshClientContextLike,
  descriptor: DshSlotDescriptor,
  component: React.ComponentType<any>,
  disposers: Array<() => void>,
): void {
  const slots = ctx.slots;
  if (!slots?.register) return;
  try {
    if (typeof slots.inject === 'function') {
      const cleanup = slots.inject(descriptor.name, () => {
        try {
          return slots.register!(descriptor, component);
        } catch {
          return undefined;
        }
      });
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
    } else {
      const cleanup = slots.register(descriptor, component);
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
    }
  } catch {
    // Slot not declared in this DSH host version; skip gracefully.
  }
}

function safeReadService<T>(ctx: DshClientContextLike, key: keyof DshClientContextLike): T | undefined {
  // Never probe uninjected properties on a real Cordis ctx proxy (which throws
  // `cannot get property "<key>" without inject`); only read directly on plain
  // non-Cordis test doubles that lack `ctx.inject`.
  if (typeof ctx.inject === 'function') {
    return undefined;
  }
  try {
    return ctx[key] as T | undefined;
  } catch {
    return undefined;
  }
}

export function apply(ctx: DshClientContextLike): void {
  const removeStyles = injectPluginStyles();
  const store = createWorkspaceStore();
  const disposers: Array<() => void> = [removeStyles];

  const services: {
    sidebar?: SidebarServiceLike;
    sidebarRight?: SidebarRightServiceLike;
    sidebarRightTabs?: SidebarRightTabsServiceLike;
    uiWorkspace?: UiWorkspaceServiceLike;
    conversation?: ConversationServiceLike;
  } = {
    sidebar: safeReadService<SidebarServiceLike>(ctx, 'sidebar'),
    sidebarRight: safeReadService<SidebarRightServiceLike>(ctx, 'sidebarRight'),
    sidebarRightTabs: safeReadService<SidebarRightTabsServiceLike>(ctx, 'sidebarRightTabs'),
    uiWorkspace: safeReadService<UiWorkspaceServiceLike>(ctx, 'uiWorkspace'),
    conversation: safeReadService<ConversationServiceLike>(ctx, 'conversation'),
  };

  if (typeof ctx.inject === 'function') {
    const watchOptional = (serviceName: keyof typeof services) => {
      if (services[serviceName]) return;
      const cleanup = ctx.inject!([serviceName], (subCtx) => {
        try {
          const resolved = subCtx[serviceName];
          if (resolved) {
            (services as Record<string, unknown>)[serviceName] = resolved;
          }
        } catch {
          // Ignore unavailable optional service.
        }
      });
      if (typeof cleanup === 'function') {
        disposers.push(cleanup);
      }
    };
    watchOptional('sidebar');
    watchOptional('sidebarRight');
    watchOptional('sidebarRightTabs');
    watchOptional('uiWorkspace');
    watchOptional('conversation');
  }

  const refreshStatus = async () => {
    try {
      const cfgRes = await fetch('/opentv-dsh/config', { headers: { Accept: 'application/json' } });
      if (cfgRes.ok) {
        const cfg = (await cfgRes.json()) as { studioOrigin?: string };
        if (cfg.studioOrigin) {
          store.updateStatus({
            ok: store.getState().status === 'online',
            studioOrigin: cfg.studioOrigin,
            toolCount: store.getState().toolCount,
          });
        }
      }
    } catch {
      // Ignore config probe failure before server is ready.
    }

    try {
      const res = await fetch('/opentv-dsh/status', { headers: { Accept: 'application/json' } });
      const data = (await res.json()) as Partial<OpenTvStatusSnapshot>;
      store.updateStatus({
        ok: Boolean(res.ok && data.ok),
        studioOrigin: data.studioOrigin ?? store.getState().studioOrigin,
        toolCount: typeof data.toolCount === 'number' ? data.toolCount : 0,
      });
    } catch {
      store.updateStatus({
        ok: false,
        studioOrigin: store.getState().studioOrigin,
        toolCount: 0,
      });
    }

    try {
      const projRes = await fetch('/opentv-dsh/projects', { headers: { Accept: 'application/json' } });
      if (projRes.ok) {
        const projJson = (await projRes.json()) as { projects?: OpenTvProjectItem[] };
        if (Array.isArray(projJson.projects)) {
          store.setProjectCount(projJson.projects.length);
        }
      }
    } catch {
      // Ignore project count probe failure
    }
  };

  void refreshStatus();
  const pollTimer = setInterval(() => {
    void refreshStatus();
  }, 15_000);
  if (typeof pollTimer === 'object' && pollTimer && 'unref' in pollTimer) {
    (pollTimer as { unref?: () => void }).unref?.();
  }
  disposers.push(() => clearInterval(pollTimer));

  // Subscribe to DSH host-scoped UI commands triggered by `opentv_dsh_open_panel`.
  if (typeof EventSource === 'function') {
    try {
      const uiSource = new EventSource('/opentv-dsh/ui-events');
      uiSource.addEventListener('ui', (event) => {
        try {
          const cmd = JSON.parse((event as MessageEvent).data || '{}') as {
            action?: 'open' | 'close';
            view?: string;
            projectId?: string;
            canvasId?: string;
          };
          if (cmd.action === 'close') {
            if (typeof services.sidebarRight?.closeTab === 'function') {
              void services.sidebarRight.closeTab(OPENTV_RIGHT_TAB_KIND);
            } else {
              store.closeFallback();
            }
            return;
          }
          const targetView = cmd.view || (cmd.projectId ? 'canvas' : 'canvas');
          if (typeof services.sidebarRight?.openTab === 'function') {
            void openRightStudioTab({
              view: targetView,
              ...(cmd.projectId ? { projectId: cmd.projectId } : {}),
              ...(cmd.canvasId ? { canvasId: cmd.canvasId } : {}),
            });
          } else {
            store.navigateView(targetView, cmd.projectId, cmd.canvasId);
          }
          void refreshStatus();
        } catch {
          // Ignore malformed SSE payload
        }
      });
      disposers.push(() => uiSource.close());
    } catch {
      // Ignore EventSource errors in non-browser unit tests
    }
  }

  const ensureSessionMounted = async (initialPrompt?: string): Promise<string | undefined> => {
    const workspace = services.uiWorkspace;
    const conversation = services.conversation;
    const existingSession =
      workspace?.activeSessionId ?? workspace?.currentSessionId ?? conversation?.activeSessionId;

    if (initialPrompt?.trim()) {
      const text = initialPrompt.trim();
      if (typeof workspace?.startSession === 'function') {
        const created = await workspace.startSession({
          prompt: text,
          initialMessage: text,
          message: text,
        });
        if (typeof created === 'string' && created) return created;
      } else if (typeof conversation?.start === 'function') {
        await conversation.start(text);
      } else if (typeof conversation?.sendMessage === 'function') {
        await conversation.sendMessage(text);
      } else if (typeof conversation?.send === 'function') {
        await conversation.send(text);
      }
      return existingSession;
    }

    if (!existingSession) {
      if (typeof workspace?.startSession === 'function') {
        const created = await workspace.startSession();
        if (typeof created === 'string' && created) return created;
      } else if (typeof conversation?.createSession === 'function') {
        const created = await conversation.createSession();
        if (typeof created === 'string' && created) return created;
      }
    } else if (typeof workspace?.openSession === 'function') {
      await workspace.openSession(existingSession);
    } else if (typeof workspace?.selectPanel === 'function') {
      workspace.selectPanel('conversation');
    } else if (typeof services.sidebar?.select === 'function') {
      services.sidebar.select('conversation');
    }

    return existingSession;
  };

  const openRightStudioTab = async (
    params?: StudioDeepLink,
    sessionId?: string,
  ): Promise<void> => {
    if (params) {
      store.setDeepLink(params);
    }
    const sidebarRight = services.sidebarRight;
    if (typeof sidebarRight?.openTab === 'function') {
      await sidebarRight.openTab(OPENTV_RIGHT_TAB_KIND, {
        params: params ?? store.getState().deepLink ?? undefined,
        focus: true,
        ...(sessionId ? { sessionId } : {}),
      });
      return;
    }
    store.openFallback(params ?? null);
  };

  const begin = async (promptText: string, extra?: StudioDeepLink): Promise<void> => {
    const sessionId = await ensureSessionMounted(promptText);
    await openRightStudioTab(extra ?? {}, sessionId);
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onStudioAgentPrompt = (event: MessageEvent) => {
      const data = event.data as {
        source?: string;
        type?: string;
        prompt?: string;
        projectId?: string;
        canvasId?: string;
      } | null;
      if (!data || data.source !== 'opentv-studio' || data.type !== 'opentv:agent-prompt') return;
      const promptText = typeof data.prompt === 'string' ? data.prompt.trim() : '';
      if (!promptText) return;
      try {
        const expectedOrigin = validateLoopbackOrigin(store.getState().studioOrigin);
        if (event.origin && event.origin !== expectedOrigin) return;
      } catch {
        return;
      }
      if (store.getState().expanded) {
        store.toggleExpanded();
      }
      void begin(promptText, {
        ...(data.projectId ? { projectId: data.projectId } : {}),
        ...(data.canvasId ? { canvasId: data.canvasId } : {}),
      });
    };
    window.addEventListener('message', onStudioAgentPrompt);
    disposers.push(() => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('message', onStudioAgentPrompt);
      }
    });
  }

  const openConversation = async (sessionId?: string): Promise<void> => {
    if (sessionId && typeof services.uiWorkspace?.openSession === 'function') {
      await services.uiWorkspace.openSession(sessionId);
      return;
    }
    if (sessionId && typeof services.conversation?.open === 'function') {
      await services.conversation.open(sessionId);
      return;
    }
    await ensureSessionMounted();
  };

  const openProject = async (projectId: string): Promise<void> => {
    const sessionId = await ensureSessionMounted();
    await openRightStudioTab({ projectId }, sessionId);
  };

  const openTemplate = async (templateId: string, clone = true): Promise<void> => {
    const sessionId = await ensureSessionMounted();
    await openRightStudioTab({ templateId, clone }, sessionId);
  };

  // 1. Left navigation rail entry (`sidebar.panellist`)
  registerNativeSlot(
    ctx,
    { name: 'sidebar.panellist', id: 'opentv', order: -90, label: BRAND.displayName },
    () => <OpenTvMark />,
    disposers,
  );

  // 2. Full-page Creative Dashboard (`main`, key: "opentv")
  const BoundDashboard: React.FC<Partial<OpenTvDashboardInjectedProps>> = (injectedProps) => (
    <OpenTvDashboard
      begin={injectedProps.begin ?? begin}
      openConversation={injectedProps.openConversation ?? openConversation}
      openProject={injectedProps.openProject ?? openProject}
      openTemplate={injectedProps.openTemplate ?? openTemplate}
      store={store}
      onRefreshStatus={refreshStatus}
    />
  );

  registerNativeSlot(
    ctx,
    {
      name: 'main',
      key: 'opentv',
      inject: () => ({ begin, openConversation, openProject, openTemplate }),
    },
    BoundDashboard,
    disposers,
  );

  // 3. Native right-hand split-screen pane (`sidebarRightTabs` + `sidebar.right.pane.tab`)
  const disposeEditing = registerEditingWorkspace(ctx, {
    getSnapshot: () => {
      const s = store.getState();
      return {
        studioOrigin: s.studioOrigin,
        status: s.status,
        deepLink: s.deepLink,
        reloadNonce: s.reloadNonce,
      };
    },
    subscribe: store.subscribe,
  });
  disposers.push(disposeEditing);

  // 4. Chat header 1-click split-screen toggle (`conversation.session.header.actions`)
  const OpenTvHeaderToggle: React.FC<{ sessionId?: string }> = ({ sessionId }) => {
    const [state, setState] = useState<WorkspaceState>(() => store.getState());
    useEffect(() => store.subscribe(() => setState(store.getState())), []);

    return (
      <button
        type="button"
        className="opentv-dsh-header-toggle"
        data-status={state.status}
        data-open={state.fallbackOpen ? 'true' : 'false'}
        onClick={() => {
          if (state.fallbackOpen) {
            store.closeFallback();
          } else {
            void openRightStudioTab(undefined, sessionId);
          }
        }}
        title={`在右侧分屏切换 ${BRAND.displayName} 无限画布`}
      >
        <OpenTvMark />
        <span>{BRAND.displayName} 画布</span>
        <span className="opentv-dsh-status-dot" data-status={state.status} />
      </button>
    );
  };

  registerNativeSlot(
    ctx,
    {
      name: 'conversation.session.header.actions',
      id: 'opentv.studio.toggle',
      order: -20,
    },
    OpenTvHeaderToggle,
    disposers,
  );

  // Native collapsible OpenTV Studio section fused directly into DSH's own left sidebar (`sidebar.footer.action`).
  // Replaces the old awkward pill and houses every OpenTV surface (Canvas, Projects, Assets, Plugins, Community, Billing)
  // natively inside DSH's sidebar with zero duplicate columns.
  const OpenTvSidebarSection: React.FC<{ wide?: boolean }> = ({ wide = true }) => {
    const [state, setState] = useState<WorkspaceState>(() => store.getState());
    const [collapsed, setCollapsed] = useState(false);

    useEffect(() => store.subscribe(() => setState(store.getState())), []);

    const navigateOrToggle = (view: string) => {
      if (typeof services.sidebarRight?.openTab === 'function') {
        void openRightStudioTab({ view });
        return;
      }
      const isCommunity = view === 'featured' && ['featured', 'academy', 'challenge'].includes(state.activeView);
      if (state.fallbackOpen && (state.activeView === view || isCommunity)) {
        store.closeFallback();
        return;
      }
      store.navigateView(view);
    };

    if (!wide) {
      return (
        <button
          type="button"
          className="opentv-dsh-rail-btn"
          data-active={state.fallbackOpen ? 'true' : 'false'}
          onClick={() => navigateOrToggle('canvas')}
          title={`${BRAND.displayName} Studio`}
          aria-label={`${BRAND.displayName} Studio`}
        >
          <span className="opentv-dsh-rail-mark">
            <OpenTvMark />
          </span>
          <span className="opentv-dsh-rail-dot" data-status={state.status} />
        </button>
      );
    }

    const navItems: Array<{
      id: string;
      label: string;
      badge?: string;
      actionLabel?: string;
      actionView?: string;
    }> = [
      { id: 'canvas', label: '无限画布' },
      {
        id: 'projects',
        label: '项目与模板',
        badge: state.projectCount > 0 ? String(state.projectCount) : undefined,
      },
      { id: 'assets', label: '资产与 3D' },
      {
        id: 'plugins',
        label: '插件与 MCP',
        badge: state.toolCount > 0 ? String(state.toolCount) : undefined,
      },
      { id: 'featured', label: '社区发现' },
      {
        id: 'usage',
        label: '积分与成本',
        actionLabel: '会员',
        actionView: 'pricing',
      },
    ];

    return (
      <section className="opentv-dsh-sidebar-group" aria-label={`${BRAND.displayName} Studio`}>
        <div className="opentv-dsh-sidebar-head">
          <button
            type="button"
            className="opentv-dsh-sidebar-head-toggle"
            onClick={() => setCollapsed((v) => !v)}
            aria-expanded={!collapsed}
          >
            <span className="opentv-dsh-sidebar-logo">
              <OpenTvMark />
            </span>
            <span className="opentv-dsh-sidebar-brand">{BRAND.displayName}</span>
            <span className="opentv-dsh-status-dot" data-status={state.status} />
            <svg
              className="opentv-dsh-sidebar-chevron"
              data-collapsed={collapsed ? 'true' : 'false'}
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
          <div className="opentv-dsh-sidebar-head-actions">
            <button
              type="button"
              className="opentv-dsh-sidebar-quick-add"
              data-active={state.fallbackOpen && state.activeView === 'settings' ? 'true' : 'false'}
              title={`${BRAND.displayName} 设置（模型、本地 H3、Agent）`}
              aria-label={`${BRAND.displayName} 设置`}
              onClick={() => navigateOrToggle('settings')}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.41 1.09H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
              </svg>
            </button>
            <button
              type="button"
              className="opentv-dsh-sidebar-quick-add"
              title="新建短剧画布"
              aria-label="新建短剧画布"
              onClick={() => store.navigateView('new-project')}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>
        </div>

        {!collapsed && (
          <div className="opentv-dsh-sidebar-list">
            {navItems.map((item) => {
              const isCommunityActive =
                item.id === 'featured' &&
                ['featured', 'academy', 'challenge'].includes(state.activeView);
              const isActive = state.fallbackOpen && (state.activeView === item.id || isCommunityActive);
              return (
                <div
                  key={item.id}
                  className="opentv-dsh-sidebar-row"
                  data-active={isActive ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    className="opentv-dsh-sidebar-item"
                    onClick={() => navigateOrToggle(item.id)}
                  >
                    <span className="opentv-dsh-sidebar-icon">
                      <SidebarNavIcon kind={item.id} />
                    </span>
                    <span className="opentv-dsh-sidebar-label">{item.label}</span>
                    {item.badge ? (
                      <span className="opentv-dsh-sidebar-count">{item.badge}</span>
                    ) : null}
                  </button>
                  {item.actionLabel && item.actionView ? (
                    <button
                      type="button"
                      className="opentv-dsh-sidebar-member-pill"
                      onClick={(e) => {
                        e.stopPropagation();
                        store.navigateView(item.actionView!);
                      }}
                    >
                      {item.actionLabel}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  registerNativeSlot(
    ctx,
    {
      name: 'sidebar.footer.action',
      id: 'opentv.sidebar.studio.section',
      order: -10,
    },
    OpenTvSidebarSection,
    disposers,
  );

  // 5. Inline Chat Template Recommendation Action Card (`ctx.actionCards.register`)
  const ActionCardBody: React.FC<{
    payload?: {
      title?: string;
      subtitle?: string;
      templates?: TemplateRecommendationItem[];
    };
    data?: {
      title?: string;
      subtitle?: string;
      templates?: TemplateRecommendationItem[];
    };
    card?: {
      payload?: {
        title?: string;
        subtitle?: string;
        templates?: TemplateRecommendationItem[];
      };
      data?: {
        title?: string;
        subtitle?: string;
        templates?: TemplateRecommendationItem[];
      };
    };
  }> = ({ payload, data, card }) => {
    const body = payload ?? data ?? card?.payload ?? card?.data;
    const provided = Array.isArray(body?.templates) ? body.templates : [];
    const [fallbackTemplates, setFallbackTemplates] = useState<TemplateRecommendationItem[]>(
      DEFAULT_FALLBACK_TEMPLATES.slice(0, 3),
    );

    useEffect(() => {
      if (provided.length > 0) return;
      let cancelled = false;
      void fetch('/opentv-dsh/templates?limit=3', { headers: { Accept: 'application/json' } })
        .then((res) => (res.ok ? res.json() : null))
        .then((json: { templates?: TemplateRecommendationItem[] } | null) => {
          if (!cancelled && Array.isArray(json?.templates) && json.templates.length > 0) {
            setFallbackTemplates(json.templates);
          }
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }, [provided.length]);

    const templates = provided.length > 0 ? provided : fallbackTemplates;

    return (
      <TemplateRecommendationCard
        title={body?.title}
        subtitle={body?.subtitle}
        templates={templates}
        onOpenStudio={() => void openRightStudioTab({})}
        onCloneTemplate={(tpl) => void openTemplate(tpl.id, true)}
      />
    );
  };

  let actionCardMounted = false;
  const mountActionCardRenderer = (ac: ClientActionCardsLike | undefined) => {
    if (!ac || actionCardMounted) return;
    actionCardMounted = true;
    const registerFn = () =>
      typeof ac.register === 'function'
        ? ac.register({
            action: OPENTV_TEMPLATE_ACTION,
            locale: 'opentvTemplateRecommendations',
            Body: ActionCardBody,
          })
        : typeof ac.registerRenderer === 'function'
          ? ac.registerRenderer(OPENTV_TEMPLATE_ACTION, ActionCardBody)
          : undefined;

    if (typeof ctx.effect === 'function') {
      const cleanup = ctx.effect(registerFn);
      if (typeof cleanup === 'function') disposers.push(cleanup);
    } else {
      const cleanup = registerFn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    }
  };

  const directActionCards = safeReadService<ClientActionCardsLike>(ctx, 'actionCards');
  if (directActionCards) {
    mountActionCardRenderer(directActionCards);
  } else if (typeof ctx.inject === 'function') {
    const cleanup = ctx.inject(['actionCards'], (acCtx) => {
      try {
        mountActionCardRenderer(acCtx.actionCards);
      } catch {
        // Ignore unavailable actionCards service.
      }
    });
    if (typeof cleanup === 'function') {
      disposers.push(cleanup);
    }
  }

  // 6. Native Inline Conversation Tool Cards (`tool.call.toolview` keyed by tool name)
  const injectCardStudioContext = () => ({
    studioOrigin: store.getState().studioOrigin,
    onOpenStudio: (deepLink?: StudioDeepLink | null) => {
      void openRightStudioTab(deepLink ?? {});
    },
  });

  const toolViewRegistrations: Array<[string, React.ComponentType<DshToolViewProps>]> = [
    ['mcp__opentv__opentv_run_node', OpenTvMediaResultCard],
    ['mcp__opentv__opentv_stitch_video', OpenTvMediaResultCard],
    ['mcp__opentv__opentv_run_workflow', OpenTvProgressCapsuleCard],
    ['mcp__opentv__opentv_local_h3_status', OpenTvProgressCapsuleCard],
    ['mcp__opentv__opentv_build_3d_sculta', OpenTv3DResultCard],
    ['mcp__opentv__opentv_render_3d_views', OpenTv3DResultCard],
    ['opentv_dsh_quick_brief', OpenTvQuickBriefCard],
    ['opentv_dsh_storyboard_review', OpenTvStoryboardReviewCard],
    ['opentv_dsh_pick_take', OpenTvPickTakeCard],
    ['opentv_dsh_open_panel', OpenTvPanelPill],
  ];

  for (const [toolKey, CardComponent] of toolViewRegistrations) {
    registerNativeSlot(
      ctx,
      {
        name: 'tool.call.toolview',
        key: toolKey,
        inject: injectCardStudioContext,
      },
      CardComponent,
      disposers,
    );
  }

  // Fallback slide-over workspace panel for hosts lacking native `sidebarRight` (e.g., DSH 0.1.x).
  // Renders null unless `store.openFallback()` is triggered (which only runs when `sidebarRight` is absent).
  const FallbackOverlay: React.FC = () => <OpenTvWorkspacePanel store={store} />;
  registerNativeSlot(
    ctx,
    { name: 'shell.overlay', id: 'opentv-dsh-fallback', order: 30 },
    FallbackOverlay,
    disposers,
  );

  ctx.on?.('dispose', () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose?.();
      } catch {
        // Ignore dispose errors
      }
    }
  });
}

export {
  OpenTv3DResultCard,
  OpenTvMediaResultCard,
  OpenTvPanelPill,
  OpenTvPickTakeCard,
  OpenTvProgressCapsuleCard,
  OpenTvQuickBriefCard,
  OpenTvStoryboardReviewCard,
  OpenTvStudioPane,
  TemplateRecommendationCard,
  buildStandaloneStudioUrl,
  buildStudioIframeUrl,
  registerEditingWorkspace,
};
export type { StudioDeepLink };
