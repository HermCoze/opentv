import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiArrowUpLine from 'open-design-ui/icons/arrow-up-line';
import RiAtLine from 'open-design-ui/icons/at-line';
import RiAttachment2 from 'open-design-ui/icons/attachment-2';
import RiBrainLine from 'open-design-ui/icons/brain-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiCompass3Line from 'open-design-ui/icons/compass-3-line';
import RiEqualizerLine from 'open-design-ui/icons/equalizer-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiFolderFill from 'open-design-ui/icons/folder-fill';
import RiFolderOpenLine from 'open-design-ui/icons/folder-open-line';
import RiFolderUploadLine from 'open-design-ui/icons/folder-upload-line';
import RiMagicLine from 'open-design-ui/icons/magic-line';
import RiShieldCheckLine from 'open-design-ui/icons/shield-check-line';
import RiSlashCommands2 from 'open-design-ui/icons/slash-commands-2';
import RiUpload2Line from 'open-design-ui/icons/upload-2-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useNavigate } from 'react-router';
import type { AgentPermissionMode } from '@shared/agent-types';
import { getAgentModelItems } from '@shared/agent-utils';
import {
  HOME_IMPORT_ACCEPT,
  PROJECT_IMPORT_ACCEPT,
  deriveImportProjectName,
  partitionHomeImportFiles,
} from '@shared/asset-drop';
import { normalizeTrackingAgentId, normalizeTrackingModelId } from '@shared/tracking-config';
import type { AgentExecutionMode, AspectRatio, MentionItem } from '@shared/types';
import { publicSkillTrackingId } from '@shared/skill-catalog';
import { buildWorkspacePath } from '../../router/paths';
import { useAgentTextModels } from '../../store/useAgentTextModels';
import { agentDraftScope, homeDraftKey, useAppStore } from '../../store/useAppStore';
import { useSkillsStore } from '../../store/useSkillsStore';
import { LazyStyle } from '@/components/common/LazyStyle';
import slashSkillsCss from './slash-skills.css?inline';
import { useI18n } from '../../store/useI18n';
import { createHomeDraftTracking } from '../../tracking/homeDraft';
import { trackDraftEdited, trackUiClick } from '../../tracking/tracert';
import { useElementViewed } from '../../tracking/useElementViewed';
import { spawnLocalFilesToCanvas } from '../../utils/importFilesToCanvas';
import { needsProviderSetupForAgent } from '../../utils/providerReadiness';
import { useExampleReplacement } from '../common/useExampleReplacement';
import { AgentModelPicker } from '../agent/AgentModelPicker';
import { GenerationModelMentions } from '../agent/GenerationModelMentions';
import { useProjectActions } from '../chrome/ProjectActions';
import { ComposerAttachmentTray, type ComposerAttachmentItem } from '../common/ComposerAttachmentTray';
import {
  MAX_COMPOSER_FILES,
  MAX_UPLOAD_FILE_BYTES,
  collectDroppedFiles,
  extractClipboardFiles,
  getFileVisualKind,
} from '../../utils/composerFiles';
import { FeaturedTemplateWall } from './FeaturedTemplateWall';
import { HomeImportMenu } from './HomeImportMenu';
import { HomeExamples } from './HomeExamples';
import { HomeSeedanceBanner } from './HomeSeedanceBanner';
import { ProjectListNotice } from './ProjectListNotice';
import { RecentProjects } from './RecentProjects';

interface StagedLocalFile extends ComposerAttachmentItem {
  file: File;
}

function canonicalAgentId(raw?: string): string {
  if (!raw || raw === 'builtin' || raw === 'native') return 'opentv-native';
  return raw;
}

export function HomeView() {
  const t = useI18n();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === 'zh-CN';
  const defaultAspectRatio = useAppStore((s) => s.defaultAspectRatio);
  const { projects, busy, setCreating, openingCaseId, setOpeningCaseId, handleQuickNew } = useProjectActions();
  const allLocalAgents = useAppStore((s) => s.allLocalAgents);
  const localAgents = useAppStore((s) => s.localAgents);
  const accountStatus = useAppStore((s) => s.accountStatus);
  const providers = useAppStore((s) => s.providers);
  const bootstrapped = useAppStore((s) => s.bootstrapped);
  const defaultAgentSetting = useAppStore((s) => s.userSettings.defaultAgent);
  const lastAgentSelection = useAppStore((s) => s.lastAgentSelection);
  const rememberAgentSelection = useAppStore((s) => s.rememberAgentSelection);
  const createProject = useAppStore((s) => s.createProject);
  const importing = useAppStore(s => s.jobs.find(j => j.kind === 'import' && !j.finishedAt));
  const importProjectZip = useAppStore((s) => s.importProjectZip);
  const pushToast = useAppStore((s) => s.pushToast);

  const discoveredAgents = allLocalAgents.length > 0 ? allLocalAgents : localAgents;
  const skills = useSkillsStore((s) => s.skills);
  const skillsLoaded = useSkillsStore((s) => s.skillsLoaded);
  const skillsLoading = useSkillsStore((s) => s.skillsLoading);
  const skillsError = useSkillsStore((s) => s.skillsError);
  const refreshSkills = useSkillsStore((s) => s.refreshSkills);
  const pendingSkillIds = useSkillsStore((s) => s.pendingSkillIds);
  const clearPendingSkills = useSkillsStore((s) => s.clearPendingSkills);
  const trackSkillMarketplaceAction = useSkillsStore((s) => s.trackSkillMarketplaceAction);

  const drafts = useAppStore((s) => s.preferences);
  const scope = agentDraftScope(accountStatus);
  const storageKey = homeDraftKey(accountStatus);
  const [texts, updateTexts] = useState<Record<string, string>>({});
  // Show the submitted draft while setup awaits confirmation without copying it to the signed-in account.
  const setupPrompt = useAppStore(s => s.modal?.kind === 'provider-setup' && s.modal.pendingAction?.kind === 'home-launch'
    ? s.modal.pendingAction.draft.content : undefined);
  const savedPrompt = useMemo(() => {
    try { return storageKey && drafts.get(storageKey); }
    catch { return null; }
  }, [drafts, storageKey]);
  const prompt = texts[scope] ?? savedPrompt ?? '';
  const [draftTracking] = useState(createHomeDraftTracking);
  const composingRef = useRef<boolean>(false);
  const setPrompt = useCallback((next: React.SetStateAction<string>) => {
    const value = typeof next === 'function' ? next(prompt) : next;
    // Acceptance may arrive after navigation unmounted the composer.
    try { if (storageKey) drafts.set(storageKey, value); }
    catch { /* Keep editing in memory if storage is full or disabled. */ }
    updateTexts(prev => ({ ...prev, [scope]: value }));
  }, [scope, storageKey, drafts, prompt]);
  const example = useExampleReplacement(scope, { title: '', text: prompt }, next => setPrompt(next.text));
  const markDraftEditedIfNeeded = (value: string) => {
    if (composingRef.current) return;
    const draftId = draftTracking.edit(scope, value, stagedFiles.length);
    if (draftId) trackDraftEdited('home_composer', 'text', { page: 'home', draft_id: draftId });
  };
  const [files, updateFiles] = useState<Record<string, StagedLocalFile[]>>({});
  const stagedFiles = files[scope] ?? [];
  useEffect(() => {
    draftTracking.filesChanged(scope, prompt, stagedFiles.length);
  }, [draftTracking, scope, prompt, stagedFiles.length]);
  const setStagedFiles = useCallback((next: React.SetStateAction<StagedLocalFile[]>) => {
    updateFiles(prev => ({ ...prev, [scope]: typeof next === 'function' ? next(prev[scope] ?? []) : next }));
  }, [scope]);
  const [composerDragging, setComposerDragging] = useState(false);
  const [isImportDragOver, setIsImportDragOver] = useState(false);
  const [executionMode, setExecutionMode] = useState<AgentExecutionMode>('auto');
  const [localPermissionMode, setLocalPermissionMode] = useState<AgentPermissionMode | null>(null);
  const userPermissionMode = useAppStore((s) => s.userSettings.permissionMode);
  const permissionMode: AgentPermissionMode = localPermissionMode ?? userPermissionMode ?? 'auto';
  const setPermissionMode = setLocalPermissionMode;
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>(() => defaultAspectRatio);
  const [references, updateReferences] = useState<Record<string, MentionItem[]>>({});
  const mentions = references[scope] ?? [];
  const setMentions = useCallback((next: React.SetStateAction<MentionItem[]>) => {
    updateReferences(prev => ({ ...prev, [scope]: typeof next === 'function' ? next(prev[scope] ?? []) : next }));
  }, [scope]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionTab, setMentionTab] = useState<'model' | 'file'>('model');
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  useElementViewed(
    settingsOpen,
    settingsOpen ? 'home_composer:settings_popover' : null,
    'home_composer',
    'settings_popover',
  );

  const persistedAgent = lastAgentSelection ?? defaultAgentSetting;
  const requestedAgentId = canonicalAgentId(persistedAgent?.agentId);
  const selectedAgentInfo =
    requestedAgentId === 'opentv-native'
      ? undefined
      : discoveredAgents.find((a) => a.id === requestedAgentId && a.installed);
  const selectedAgentId =
    requestedAgentId === 'opentv-native'
      ? 'opentv-native'
      : discoveredAgents.length === 0
        ? requestedAgentId
        : selectedAgentInfo
          ? selectedAgentInfo.id
          : 'opentv-native';

  const persistedModelId =
    canonicalAgentId(persistedAgent?.agentId) === selectedAgentId
      ? persistedAgent?.modelId
      : undefined;

  const { selectedModelId: nativeOrCliFallbackModelId, canUseModel } = useAgentTextModels(
    selectedAgentId,
    persistedModelId,
    undefined,
    'session',
  );
  const selectedModelId = useMemo(() => {
    if (selectedAgentId === 'opentv-native') {
      return bootstrapped && nativeOrCliFallbackModelId
        ? nativeOrCliFallbackModelId
        : persistedModelId || nativeOrCliFallbackModelId;
    }
    return (
      persistedModelId ||
      (selectedAgentInfo ? getAgentModelItems(selectedAgentInfo)[0]?.id : undefined) ||
      nativeOrCliFallbackModelId ||
      'default'
    );
  }, [
    selectedAgentId,
    bootstrapped,
    nativeOrCliFallbackModelId,
    persistedModelId,
    selectedAgentInfo,
  ]);

  const selectedReasoning = useMemo(() => {
    if (canonicalAgentId(persistedAgent?.agentId) !== selectedAgentId) {
      return undefined;
    }
    if (
      selectedAgentId === 'opentv-native' &&
      persistedModelId &&
      selectedModelId &&
      selectedModelId !== persistedModelId
    ) {
      return undefined;
    }
    return persistedAgent?.reasoning;
  }, [persistedAgent, selectedAgentId, persistedModelId, selectedModelId]);

  const handlePickerSelect = useCallback(
    (next: { agentId: string; modelId: string; reasoning?: string }) => {
      const targetId = canonicalAgentId(next.agentId);
      const safeAgent = normalizeTrackingAgentId(targetId);
      const safeModel = normalizeTrackingModelId(next.modelId);
      if (targetId !== selectedAgentId) {
        trackUiClick('home_composer', 'select_agent', {
          option_value: safeAgent,
          ...(safeModel ? { model_id: safeModel } : {}),
        });
      }
      if (next.modelId !== selectedModelId || targetId === selectedAgentId) {
        trackUiClick('home_composer', 'select_model', {
          option_value: safeAgent,
          ...(safeModel ? { model_id: safeModel } : {}),
        });
      }
      void rememberAgentSelection({
        agentId: targetId,
        modelId: next.modelId,
        reasoning: next.reasoning,
      });
    },
    [rememberAgentSelection, selectedAgentId, selectedModelId],
  );

  const modelsLoaded = useAppStore((s) => s.modelsLoaded);
  const modelsStatus = useAppStore((s) => s.modelsStatus);
  const modelsLoading = modelsStatus !== 'error' && (!modelsLoaded || modelsStatus === 'loading' || modelsStatus === 'idle');
  const noModels = isZh
    ? '暂无可用模型，请在设置中检查模型配置。'
    : 'No models available. Check model settings.';
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const attachFilesInputRef = useRef<HTMLInputElement | null>(null);
  const attachFolderInputRef = useRef<HTMLInputElement | null>(null);
  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const importDragDepthRef = useRef(0);
  const composerDragDepthRef = useRef(0);
  const filesByAccount = useRef(files);
  filesByAccount.current = files;
  const stagedFilesRef = useRef<StagedLocalFile[]>([]);
  stagedFilesRef.current = stagedFiles;

  // Dismiss Home composer popovers on outside click or Escape (parity with internal AgentPanel)
  useEffect(() => {
    if (!mentionOpen && !slashOpen && !settingsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (composerCardRef.current && !composerCardRef.current.contains(e.target as Node)) {
        setMentionOpen(false);
        setSlashOpen(false);
        setSettingsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMentionOpen(false);
        setSlashOpen(false);
        setSettingsOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [mentionOpen, slashOpen, settingsOpen]);

  const slashCommands = useMemo(
    () => [
      {
        cmd: '/plan',
        icon: <RiCompass3Line size={13} aria-hidden="true" />,
        label: isZh ? '切换方案规划模式' : 'Switch to Plan mode',
        action: 'mode:plan' as const,
      },
      {
        cmd: '/ask',
        icon: <RiShieldCheckLine size={13} aria-hidden="true" />,
        label: isZh ? '开启逐步确认操作模式' : 'Enable step-by-step approvals',
        action: 'perm:on-request' as const,
      },
      {
        cmd: '/story',
        icon: <RiFilmLine size={13} aria-hidden="true" />,
        label: isZh ? '创建古风短剧分镜工作流' : 'Create short-drama workflow',
        text: isZh
          ? '为我策划一部 4 个镜头的古风短剧分镜，先和我分步确认风格、节奏和配音方案，再搭建完整画布。'
          : 'Plan a 4-shot drama storyboard, walk me through style, pacing, and voiceover choices step by step, then build the workflow.',
      },
      {
        cmd: '/storyboard',
        icon: <RiMagicLine size={13} aria-hidden="true" />,
        label: isZh ? '策划多镜分镜并搭建链路' : 'Plan storyboard & wire pipeline',
        text: isZh
          ? '围绕我的创意拆解分镜与人物视觉设定，列出清晰步骤并逐步补全画面、视频与配音剪辑链路。'
          : 'Break down my idea into shots and character visual sheets, outline clear steps, and wire image, video, and audio nodes.',
      },
    ],
    [isZh],
  );

  const addMention = (item: MentionItem) => {
    const safeModel = item.kind === 'model' ? normalizeTrackingModelId(item.id) : undefined;
    trackUiClick('home_composer', 'select_mention', {
      option_value: item.kind,
      ...(safeModel ? { model_id: safeModel } : {}),
    });
    if (!mentions.some((m) => m.kind === item.kind && m.id === item.id)) {
      setMentions((prev) => [...prev, item]);
    }
    const token = `${item.value} `;
    setPrompt((prev) =>
      prev.endsWith('@') ? `${prev.slice(0, -1)}${token}` : `${prev}${prev ? ' ' : ''}${token}`,
    );
    setMentionOpen(false);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  // Load skills lazily when slash picker opens or a pending skill is mounted from Marketplace
  useEffect(() => {
    if ((slashOpen || pendingSkillIds.length > 0) && !skillsLoaded && !skillsLoading && !skillsError) {
      void refreshSkills();
    }
  }, [slashOpen, pendingSkillIds.length, skillsLoaded, skillsLoading, skillsError, refreshSkills]);

  useEffect(() => {
    if (pendingSkillIds.length === 0 || !skillsLoaded) return;
    setMentions((prev) => {
      const next = [...prev];
      for (const id of pendingSkillIds) {
        const skill = skills.find((s) => s.id === id && s.enabled);
        if (!skill || next.some((m) => m.kind === 'skill' && m.id === skill.id)) continue;
        next.push({
          kind: 'skill',
          id: skill.id,
          label: isZh ? skill.titleZh : skill.titleEn,
          sublabel: skill.slashCommand,
          value: skill.slashCommand,
        });
      }
      return next;
    });
    clearPendingSkills();
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [pendingSkillIds, skillsLoaded, skills, isZh, clearPendingSkills]);

  const filteredSlashSkills = useMemo(() => {
    const enabled = skills.filter((s) => s.enabled);
    const q = slashQuery.trim().toLowerCase();
    if (!q) return enabled;
    return enabled.filter(
      (s) =>
        s.slashCommand.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.titleZh.toLowerCase().includes(q) ||
        s.titleEn.toLowerCase().includes(q) ||
        s.tags.some((tag) => tag.toLowerCase().includes(q)),
    );
  }, [skills, slashQuery]);

  const applySlashSkill = (skill: (typeof skills)[number]) => {
    setMentions((prev) =>
      prev.some((m) => m.kind === 'skill' && m.id === skill.id)
        ? prev
        : [
            ...prev,
            {
              kind: 'skill',
              id: skill.id,
              label: isZh ? skill.titleZh : skill.titleEn,
              sublabel: skill.slashCommand,
              value: skill.slashCommand,
            },
          ],
    );
    trackSkillMarketplaceAction('mount_skill', {
      skill_id: publicSkillTrackingId(skill),
      source: 'home_slash',
    });
    setPrompt((prev) => prev.replace(/(^|\s)\/[a-z0-9-]*$/i, '$1'));
    setSlashQuery('');
    setSlashOpen(false);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const applySlashCommand = (cmd: (typeof slashCommands)[number]) => {
    trackUiClick('home_composer', 'select_slash', {
      option_value: cmd.cmd.replace(/^\//, ''),
    });
    setSlashOpen(false);
    setSlashQuery('');
    if ('action' in cmd && cmd.action === 'mode:plan') {
      setExecutionMode('plan');
      setPrompt((prev) => (prev.trim() === '/' ? '' : prev));
      return;
    }
    if ('action' in cmd && cmd.action === 'perm:on-request') {
      setPermissionMode('on-request');
      setPrompt((prev) => (prev.trim() === '/' ? '' : prev));
      return;
    }
    if ('text' in cmd && cmd.text) {
      setPrompt(cmd.text);
      requestAnimationFrame(() => composerInputRef.current?.focus());
    }
  };

  const hasModeChip = executionMode !== 'auto' || permissionMode === 'on-request';
  const hasNonDefaultSettings = hasModeChip || aspectRatio !== defaultAspectRatio;

  useEffect(() => {
    if (attachFolderInputRef.current) {
      attachFolderInputRef.current.setAttribute('webkitdirectory', '');
    }
  }, []);

  useEffect(() => {
    return () => {
      for (const item of Object.values(filesByAccount.current).flat()) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const stageComposerFiles = (fileList: FileList | File[] | null) => {
    const incoming = fileList ? Array.from(fileList) : [];
    if (!incoming.length) return;
    const isZh = locale === 'zh-CN';
    const next = [...stagedFilesRef.current];
    let skippedEmpty = 0;
    let skippedTooLarge = 0;
    let skippedCap = 0;

    for (const file of incoming) {
      if (next.length >= MAX_COMPOSER_FILES) {
        skippedCap += 1;
        continue;
      }
      if (!file.size) {
        skippedEmpty += 1;
        continue;
      }
      if (file.size > MAX_UPLOAD_FILE_BYTES) {
        skippedTooLarge += 1;
        continue;
      }
      const dupKey = `${file.name}:${file.size}:${file.lastModified}`;
      if (next.some((item) => item.id === dupKey)) continue;
      const isImage = getFileVisualKind(file.name, file.type) === 'image';
      next.push({
        id: dupKey,
        file,
        name: file.name,
        mimeType: file.type || undefined,
        sizeBytes: file.size,
        previewUrl: isImage ? URL.createObjectURL(file) : undefined,
      });
    }

    setStagedFiles(next);
    if (skippedTooLarge > 0) {
      pushToast(isZh ? '部分文件超过 50 MB 限制，已跳过' : 'Skipped files exceeding 50 MB limit', 'warning');
    } else if (skippedEmpty > 0) {
      pushToast(isZh ? '空文件无法上传，已跳过' : 'Skipped empty file(s)', 'warning');
    } else if (skippedCap > 0) {
      pushToast(
        isZh ? `最多可同时附加 ${MAX_COMPOSER_FILES} 个文件` : `Up to ${MAX_COMPOSER_FILES} files can be attached`,
        'warning',
      );
    }
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const removeStagedFile = (id: string) => {
    setStagedFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
  };

  const clearStagedFiles = () => {
    setStagedFiles((prev) => {
      for (const item of prev) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      return [];
    });
  };

  const handleComposerLaunch = async () => {
    const trimmedPrompt = prompt.trim();
    const filesToUpload = stagedFiles.map((s) => s.file);
    if (busy || (!trimmedPrompt && filesToUpload.length === 0)) return;
    const safeModel = normalizeTrackingModelId(selectedModelId);
    const draftId = draftTracking.id(scope);
    trackUiClick('home_composer', 'launch_prompt', {
      page: 'home',
      option_value: normalizeTrackingAgentId(selectedAgentId),
      draft_id: draftId,
      ...(filesToUpload.length > 0 ? { attachment_count: filesToUpload.length } : {}),
      ...(safeModel ? { model_id: safeModel } : {}),
    });
    const activeMentions = mentions.length > 0 ? mentions : undefined;
    const explicitSettings =
      lastAgentSelection && lastAgentSelection.agentId === selectedAgentId
        ? {
            agentId: selectedAgentId,
            modelId:
              lastAgentSelection.modelId === selectedModelId ? selectedModelId : undefined,
          }
        : undefined;
    const { userSettings } = useAppStore.getState();
    const effectivePermissionMode =
      localPermissionMode ?? userSettings.permissionMode ?? 'auto';
    const effectiveReasoning = selectedReasoning ?? userSettings.defaultAgent?.reasoning;
    if (needsProviderSetupForAgent(selectedAgentId, accountStatus, providers, bootstrapped)) {
      useAppStore.setState({
        modal: {
          kind: 'provider-setup',
          pendingAction: {
            kind: 'home-launch',
            draftId,
            draft: {
              content: trimmedPrompt,
              mode: executionMode,
              permissionMode: effectivePermissionMode,
              reasoning: effectiveReasoning,
              mentions: activeMentions,
              explicitSettings,
            },
            files: filesToUpload.length ? filesToUpload : undefined,
            agentId: selectedAgentId,
            modelId: selectedModelId || undefined,
            reasoning: effectiveReasoning,
            mode: executionMode,
            permissionMode: effectivePermissionMode,
            aspectRatio,
            mentions: activeMentions,
            onAccepted: () => {
              setPrompt('');
              draftTracking.reset(scope);
              setMentions([]);
              clearStagedFiles();
            },
          },
        },
      });
      return;
    }
    if (!canUseModel()) return;
    if (selectedAgentId === 'opentv-native' && !selectedModelId) {
      return pushToast(
        modelsLoading ? (isZh ? '正在加载模型…' : 'Loading models…') : noModels,
        'warning',
      );
    }
    setMentionOpen(false);
    setSlashOpen(false);
    setSettingsOpen(false);
    setCreating(true);
    try {
      const firstStem = filesToUpload[0]?.name.replace(/\.[^.]+$/, '') || '';
      const shortTitle = (trimmedPrompt || firstStem).replace(/\s+/g, ' ').slice(0, 18);
      const created = await createProject({
        name: shortTitle || (isZh ? 'AI 创作项目' : 'AI Studio Project'),
        kind: 'short-drama',
        aspectRatio,
        description: trimmedPrompt,
        initialPrompt: trimmedPrompt,
        draftId,
        initialFiles: filesToUpload.length ? filesToUpload : undefined,
        launchAgent: true,
        agentId: selectedAgentId,
        modelId: selectedModelId || 'default',
        explicitSettings,
        reasoning: effectiveReasoning,
        mode: executionMode,
        permissionMode: effectivePermissionMode,
        mentions: activeMentions,
      });
      setPrompt('');
      draftTracking.reset(scope);
      setMentions([]);
      clearStagedFiles();
      const cid =
        useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
      void navigate(buildWorkspacePath(created.id, 'canvas', cid));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to launch project', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleZipChange = async (file: File | undefined) => {
    if (!file || busy) return;
    setCreating(true);
    try {
      const imported = await importProjectZip(file);
      const cid =
        useAppStore.getState().activeCanvasId ??
        imported.activeCanvasId ??
        imported.canvases?.[0]?.id;
      void navigate(buildWorkspacePath(imported.id, 'canvas', cid));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleImportFiles = async (fileList: FileList | File[] | null) => {
    const files = fileList ? Array.from(fileList) : [];
    if (busy || files.length === 0) return;

    const { zipFile, validEntries, unsupportedNames } = partitionHomeImportFiles(files);
    if (zipFile) {
      await handleZipChange(zipFile);
      return;
    }

    if (validEntries.length === 0) {
      const preview = unsupportedNames.slice(0, 3).join(locale === 'zh-CN' ? '、' : ', ');
      pushToast(
        locale === 'zh-CN'
          ? `不支持的文件格式：${preview}${unsupportedNames.length > 3 ? ' 等' : ''}（支持图片、视频、音频、文本、3D 模型）`
          : `Unsupported format: ${preview} (supports image, video, audio, text, 3D)`,
        'warning',
      );
      return;
    }

    setCreating(true);
    try {
      const projectName = deriveImportProjectName(validEntries, locale);
      const created = await createProject({
        name: projectName,
        kind: 'short-drama',
        aspectRatio: defaultAspectRatio,
      });
      const cid =
        useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
      if (!cid) {
        throw new Error(locale === 'zh-CN' ? '无法创建画布' : 'Failed to initialize canvas');
      }

      let resolveGate!: () => void;
      const createdGate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      const importPromise = spawnLocalFilesToCanvas({
        projectId: created.id,
        canvasId: cid,
        files: validEntries.map((entry) => entry.file),
        flowOrigin: { x: 300, y: 210 },
        isZh: locale === 'zh-CN',
        onNodesCreated: (ids) => {
          void navigate(buildWorkspacePath(created.id, 'canvas', cid));
          if (ids.length > 0) {
            pushToast(
              locale === 'zh-CN'
                ? `已导入 ${ids.length} 个文件为画布节点`
                : `Imported ${ids.length} file(s) as canvas nodes`,
              'success',
            );
          }
          resolveGate();
        },
      })
        .catch((err) => {
          pushToast(
            err instanceof Error
              ? err.message
              : locale === 'zh-CN'
                ? '导入文件失败'
                : 'Failed to import files',
            'error',
          );
        })
        .finally(() => {
          resolveGate();
        });
      void importPromise;
      await createdGate;
    } catch (err) {
      pushToast(
        err instanceof Error
          ? err.message
          : locale === 'zh-CN'
            ? '导入文件失败'
            : 'Failed to import files',
        'error',
      );
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="otv-home-view" data-testid="home-view">
      <section className="otv-home-hero-grid" data-projects={projects.length} aria-label={t.app.home}>
        <Button
          type="button"
          variant="plain"
          className="otv-hero-card otv-hero-card--canvas"
          disabled={busy}
          onClick={() => {
            trackUiClick('project_create', 'create_blank', { trigger: 'home_quick_new' });
            void handleQuickNew();
          }}
          data-testid="new-canvas-card"
        >
          <span className="otv-hero-plus-tile" aria-hidden="true"><RiAddLine size={22} /></span>
          <span className="otv-hero-title">{t.home.newCanvasTitle}</span>
        </Button>

        <div
          className="otv-hero-drop-wrap"
          data-drag-over={isImportDragOver || undefined}
          onDragEnter={(e) => {
            if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
            e.preventDefault();
            importDragDepthRef.current += 1;
            setIsImportDragOver(true);
          }}
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!isImportDragOver) setIsImportDragOver(true);
          }}
          onDragLeave={() => {
            importDragDepthRef.current = Math.max(0, importDragDepthRef.current - 1);
            if (importDragDepthRef.current === 0) setIsImportDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            importDragDepthRef.current = 0;
            setIsImportDragOver(false);
            void handleImportFiles(e.dataTransfer?.files ?? null);
          }}
        >
          <Button
            type="button"
            variant="plain"
            className="otv-hero-card otv-hero-card--import"
            disabled={busy}
            onClick={() => {
              trackUiClick('home_composer', 'import_files_to_canvas', { trigger: 'hero_card' });
              filesInputRef.current?.click();
            }}
            title={t.home.importFilesHint}
            data-testid="import-files-card"
          >
            <span className="otv-hero-folder-icon" aria-hidden="true">
              <RiFolderFill size={32} />
              <span className="otv-hero-folder-sheets" />
            </span>
            <span className="otv-hero-title">
              {isImportDragOver ? t.home.importFilesDropHint : (
                <>
                  <span className="otv-hero-long-title">{t.home.importFilesTitle}</span>
                  <span className="otv-hero-short-title">{isZh ? '导入文件' : 'Import'}</span>
                </>
              )}
            </span>
          </Button>
          <input
            ref={filesInputRef}
            type="file"
            multiple
            accept={HOME_IMPORT_ACCEPT}
            hidden
            data-testid="home-import-files-input"
            onChange={(e) => {
              void handleImportFiles(e.currentTarget.files);
              e.currentTarget.value = '';
            }}
          />
        </div>
        <RecentProjects projects={projects} />
      </section>
      <ProjectListNotice />

      <section className="otv-home-agent-band" aria-label={t.home.composerAgentBadge}>
        <div className="otv-home-agent-inner">
          <div
            ref={composerCardRef}
            className="otv-composer-card"
            data-dragging={composerDragging || undefined}
            onDragEnter={(e) => {
              if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
              e.preventDefault();
              composerDragDepthRef.current += 1;
              setComposerDragging(true);
            }}
            onDragOver={(e) => {
              if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (!composerDragging) setComposerDragging(true);
            }}
            onDragLeave={() => {
              composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
              if (composerDragDepthRef.current === 0) setComposerDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              composerDragDepthRef.current = 0;
              setComposerDragging(false);
              void collectDroppedFiles(e.dataTransfer).then((files) => stageComposerFiles(files));
            }}
          >
            {composerDragging && (
              <div className="otv-composer-drop-overlay" aria-hidden="true">
                <RiUpload2Line size={20} />
                <span>{t.home.composerDropHint}</span>
              </div>
            )}
            <ComposerAttachmentTray
              items={stagedFiles}
              isZh={isZh}
              onRemove={removeStagedFile}
              onClear={clearStagedFiles}
            />
              <div className="otv-agent-chips-row otv-home-chips-row">
                <Button
                  variant="plain"
                  type="button"
                  data-permission-mode={permissionMode}
                  className={`otv-mode-status-chip${permissionMode === 'on-request' ? ' is-confirm' : ''}`}
                  onClick={() => {
                    setSettingsOpen((v) => !v);
                    setMentionOpen(false);
                    setSlashOpen(false);
                  }}
                  title={t.agentStatus.change}
                >
                  <RiShieldCheckLine size={11} />
                  <span>{permissionMode === 'on-request' ? t.agentStatus.step : t.agentStatus.auto}</span>
                </Button>
                {executionMode !== 'auto' && (
                  <Button
                    variant="plain"
                    type="button"
                    className="otv-mode-status-chip"
                    onClick={() => {
                      setSettingsOpen((v) => !v);
                      setMentionOpen(false);
                      setSlashOpen(false);
                    }}
                    title={isZh ? '点击切换工作模式' : 'Click to change mode'}
                  >
                    <span>
                      {executionMode === 'plan'
                        ? isZh
                          ? '规划模式'
                          : 'Plan mode'
                        : isZh
                          ? '仅搭画布'
                          : 'Canvas only'}
                    </span>
                  </Button>
                )}
                {mentions.map((m) => (
                  <span
                    key={`${m.kind}:${m.id}`}
                    className="otv-user-mention-tag"
                    data-testid={m.kind === 'skill' ? `home-mounted-skill-${m.id}` : undefined}
                  >
                    {m.kind === 'skill' ? (
                      <RiMagicLine size={10} aria-hidden="true" />
                    ) : (
                      <RiBrainLine size={10} aria-hidden="true" />
                    )}
                    <span>{m.label}</span>
                    <Button
                      variant="plain"
                      type="button"
                      className="otv-chip-remove-btn"
                      aria-label={isZh ? '移除引用' : 'Remove mention'}
                      onClick={() =>
                        setMentions((prev) =>
                          prev.filter((x) => !(x.kind === m.kind && x.id === m.id)),
                        )
                      }
                    >
                      <RiCloseLine size={10} />
                    </Button>
                  </span>
                ))}
              </div>
            <textarea
              ref={composerInputRef}
              rows={1}
              aria-label={t.home.composerPlaceholder}
              placeholder={t.home.composerPlaceholder}
              value={setupPrompt ?? prompt}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                markDraftEditedIfNeeded(e.currentTarget.value);
              }}
              onChange={(e) => {
                const val = e.target.value;
                example.recordEdit({ title: '', text: val });
                setPrompt(val);
                markDraftEditedIfNeeded(val);
                if (val.endsWith('@')) {
                  setMentionOpen(true);
                  setSlashOpen(false);
                  setSlashQuery('');
                  setSettingsOpen(false);
                } else {
                  const slashMatch = /(?:^|\s)\/([a-z0-9-]*)$/i.exec(val);
                  if (slashMatch) {
                    setSlashQuery(slashMatch[1] ?? '');
                    setSlashOpen(true);
                    setMentionOpen(false);
                    setSettingsOpen(false);
                  } else if (slashOpen) {
                    setSlashOpen(false);
                    setSlashQuery('');
                  }
                }
              }}
              onPaste={(e) => {
                const pasted = extractClipboardFiles(e.clipboardData);
                if (pasted.length > 0) {
                  e.preventDefault();
                  stageComposerFiles(pasted);
                }
              }}
              onKeyDown={(e) => {
                example.onKeyDown(e);
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleComposerLaunch();
                }
              }}
              data-testid="home-composer-input" data-draft-ready={Boolean(storageKey)}
            />
            <div className="otv-composer-controls">
              <div
                className="otv-composer-settings"
                role="group"
                aria-label={t.home.creationSettings}
              >
                <HomeImportMenu key={scope} busy={busy} filesInputRef={filesInputRef} zipInputRef={zipInputRef}
                  attachFilesInputRef={attachFilesInputRef} attachFolderInputRef={attachFolderInputRef}
                  onInsert={text => setPrompt(previous => previous ? previous + '\n' + text : text)} />
                <input
                  ref={attachFilesInputRef}
                  type="file"
                  multiple
                  hidden
                  data-testid="home-attach-files-input"
                  onChange={(e) => {
                    stageComposerFiles(e.currentTarget.files);
                    e.currentTarget.value = '';
                  }}
                />
                <input
                  ref={attachFolderInputRef}
                  type="file"
                  multiple
                  hidden
                  data-testid="home-attach-folder-input"
                  onChange={(e) => {
                    stageComposerFiles(e.currentTarget.files);
                    e.currentTarget.value = '';
                  }}
                />
                <input
                  ref={zipInputRef}
                  type="file"
                  accept={PROJECT_IMPORT_ACCEPT}
                  hidden
                  onChange={(e) => {
                    void handleZipChange(e.currentTarget.files?.[0]);
                    e.currentTarget.value = '';
                  }}
                />
                <IconButton
                  variant="plain"
                  className="otv-icon-action otv-editor-toggle"
                  aria-expanded={mentionOpen}
                  disabled={busy}
                  onClick={() => {
                    if (!mentionOpen) trackUiClick('home_composer', 'open_mention');
                    setMentionOpen((v) => !v);
                    setSlashOpen(false);
                    setSettingsOpen(false);
                  }}
                  title={isZh ? '引用生成模型或附加本地文件' : 'Reference a generation model or attach a file'}
                  aria-label={isZh ? '引用生成模型或附加本地文件' : 'Reference a generation model or attach a file'}
                  data-testid="home-mention-btn"
                  icon={<RiAtLine size={14} />}
                />
                <IconButton
                  variant="plain"
                  className="otv-icon-action otv-editor-toggle"
                  aria-expanded={slashOpen}
                  disabled={busy}
                  onClick={() => {
                    if (!slashOpen) trackUiClick('home_composer', 'open_slash');
                    setSlashQuery('');
                    setSlashOpen((v) => !v);
                    setMentionOpen(false);
                    setSettingsOpen(false);
                  }}
                  title={isZh ? '快捷指令' : 'Quick commands'}
                  aria-label={isZh ? '快捷指令' : 'Quick commands'}
                  data-testid="home-slash-btn"
                  icon={<RiSlashCommands2 size={14} />}
                />
                <AgentModelPicker
                  agentId={selectedAgentId}
                  modelId={selectedModelId || 'default'}
                  reasoning={selectedReasoning}
                  side="bottom"
                  align="start"
                  disabled={busy}
                  isZh={isZh}
                  testId="home-agent-picker"
                  trackingArea="home_composer"
                  onOpen={() => void useAppStore.getState().refreshAgents()}
                  onSelect={handlePickerSelect}
                />
              </div>

              <div className="otv-composer-right">
                <Button
                  variant="plain"
                  type="button"
                  className={`otv-composer-settings-btn ${settingsOpen ? 'is-open' : ''}`}
                  data-has-badge={hasNonDefaultSettings || undefined}
                  data-testid="home-composer-settings-btn"
                  disabled={busy}
                  onClick={() => {
                    if (!settingsOpen) trackUiClick('home_composer', 'open_settings');
                    setSettingsOpen((v) => !v);
                    setMentionOpen(false);
                    setSlashOpen(false);
                  }}
                  title={isZh ? '确认策略、工作模式与画面比例' : 'Confirmation, workflow mode & ratio'}
                  aria-label={isZh ? '确认策略、工作模式与画面比例' : 'Confirmation, workflow mode & ratio'}
                  aria-expanded={settingsOpen}
                >
                  <RiEqualizerLine size={14} />
                </Button>
                <IconButton
                  type="button"
                  variant="primary"
                  size="sm"
                  className="rounded-full"
                  disabled={busy || (!prompt.trim() && stagedFiles.length === 0)}
                  onClick={() => void handleComposerLaunch()}
                  title={t.home.composerLaunch}
                  aria-label={t.home.composerLaunch}
                  icon={<RiArrowUpLine size={17} aria-hidden="true" />}
                  data-testid="home-composer-launch"
                />
              </div>
            </div>

            {/* @ Mention popover (downward on Home) */}
            {mentionOpen && (
              <div className="otv-mention-popover otv-home-popover" data-testid="home-mention-popover">
                <div className="otv-mention-tabs">
                  <Button
                    variant="plain"
                    type="button"
                    className={`otv-mention-tab ${mentionTab === 'model' ? 'is-active' : ''}`}
                    onClick={() => setMentionTab('model')}
                  >
                    <RiBrainLine size={12} aria-hidden="true" />
                    <span>{isZh ? '生成模型' : 'Generation models'}</span>
                  </Button>
                  <Button
                    variant="plain"
                    type="button"
                    className={`otv-mention-tab ${mentionTab === 'file' ? 'is-active' : ''}`}
                    onClick={() => setMentionTab('file')}
                  >
                    <RiFolderOpenLine size={12} aria-hidden="true" />
                    <span>{isZh ? '本地文件' : 'Local files'}</span>
                  </Button>
                </div>
                <div className="otv-mention-list">
                  {mentionTab === 'file' ? (
                    <>
                      <Button
                        variant="plain"
                        type="button"
                        className="otv-picker-row"
                        onClick={() => {
                          setMentionOpen(false);
                          trackUiClick('home_composer', 'attach_files', { trigger: 'mention_popover' });
                          attachFilesInputRef.current?.click();
                        }}
                      >
                        <span className="otv-home-mention-lead">
                          <RiAttachment2 size={13} aria-hidden="true" />
                          <span className="otv-truncate">{t.home.attachFilesMenuItem}</span>
                        </span>
                      </Button>
                      <Button
                        variant="plain"
                        type="button"
                        className="otv-picker-row"
                        onClick={() => {
                          setMentionOpen(false);
                          trackUiClick('home_composer', 'attach_folder', { trigger: 'mention_popover' });
                          attachFolderInputRef.current?.click();
                        }}
                      >
                        <span className="otv-home-mention-lead">
                          <RiFolderUploadLine size={13} aria-hidden="true" />
                          <span className="otv-truncate">{t.home.attachFolderMenuItem}</span>
                        </span>
                      </Button>
                    </>
                  ) : (
                    <GenerationModelMentions isZh={isZh} onSelect={addMention} />
                  )}
                </div>
              </div>
            )}

            {/* Slash command popover (downward on Home) */}
            {slashOpen && (
              <div
                className="otv-mention-popover otv-slash-popover otv-home-popover"
                data-testid="home-slash-popover"
              >
                <LazyStyle id="otv-slash-skills" css={slashSkillsCss} />
                {slashCommands.map((cmd) => (
                  <Button
                    variant="plain"
                    key={cmd.cmd}
                    type="button"
                    className="otv-picker-row"
                    onClick={() => applySlashCommand(cmd)}
                  >
                    <span className="otv-home-mention-lead">
                      {cmd.icon}
                      <span className="otv-truncate">{cmd.label}</span>
                    </span>
                  </Button>
                ))}
                {filteredSlashSkills.length > 0 && (
                  <>
                    <div className="otv-slash-section-label">{t.app.skills}</div>
                    {filteredSlashSkills.map((skill) => (
                      <Button
                        variant="plain"
                        key={skill.id}
                        type="button"
                        className="otv-picker-row"
                        data-testid={`home-slash-skill-${skill.id}`}
                        onClick={() => applySlashSkill(skill)}
                      >
                        <span className="otv-home-mention-lead">
                          <RiMagicLine size={13} aria-hidden="true" />
                          <span className="otv-truncate">
                            {isZh ? skill.titleZh : skill.titleEn}
                          </span>
                        </span>
                        <span className="otv-mention-sublabel">{skill.slashCommand}</span>
                      </Button>
                    ))}
                  </>
                )}
              </div>
            )}

            {/* Confirmation & workflow settings popover (downward on Home, parity with internal AgentPanel) */}
            {settingsOpen && (
              <div
                className="otv-composer-settings-popover otv-home-popover otv-home-popover--end"
                role="dialog"
                aria-label={isZh ? '执行与确认设置' : 'Execution & confirmation settings'}
                data-testid="home-composer-settings-popover"
              >
                <div className="otv-composer-settings-group">
                  <div className="otv-composer-settings-label">
                    {isZh ? '操作确认方式' : 'Confirmation mode'}
                  </div>
                  <div className="otv-composer-seg">
                    <Button
                      variant="plain"
                      type="button"
                      className="otv-composer-seg-btn"
                      data-active={permissionMode === 'on-request' || undefined}
                      onClick={() => {
                        trackUiClick('home_composer', 'toggle_permission', { option_value: 'on-request' });
                        setPermissionMode('on-request');
                      }}
                    >
                      {t.agentStatus.step}
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className="otv-composer-seg-btn"
                      data-active={permissionMode === 'auto' || undefined}
                      onClick={() => {
                        trackUiClick('home_composer', 'toggle_permission', { option_value: 'auto' });
                        setPermissionMode('auto');
                      }}
                    >
                      {t.agentStatus.auto}
                    </Button>
                  </div>
                  <p className="otv-composer-settings-hint">
                    {permissionMode === 'on-request'
                      ? isZh
                        ? '搭建节点、修改画布或生成素材前逐一展示详情并等待确认。'
                        : 'Pause and show a plain-language summary before each canvas or media action.'
                      : isZh
                        ? '按计划连续自动执行所有工具步骤，无需中途弹窗确认。'
                        : 'Run all canvas and media actions continuously without pausing.'}
                  </p>
                </div>

                <div className="otv-composer-settings-group">
                  <div className="otv-composer-settings-label">
                    {isZh ? '工作模式' : 'Workflow mode'}
                  </div>
                  <div className="otv-composer-seg">
                    {(
                      [
                        { id: 'auto', label: isZh ? '完整执行' : 'Full' },
                        { id: 'plan', label: isZh ? '仅做规划' : 'Plan only' },
                        { id: 'canvas-only', label: isZh ? '仅搭画布' : 'Canvas only' },
                      ] as const
                    ).map((item) => (
                      <Button
                        key={item.id}
                        variant="plain"
                        type="button"
                        className="otv-composer-seg-btn"
                        data-active={executionMode === item.id || undefined}
                        onClick={() => {
                          trackUiClick('home_composer', 'switch_agent_mode', { option_value: item.id });
                          setExecutionMode(item.id);
                        }}
                      >
                        {item.label}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="otv-composer-settings-group">
                  <div className="otv-composer-settings-label">
                    {isZh ? '画面比例' : 'Aspect ratio'}
                  </div>
                  <div className="otv-composer-seg">
                    {(['9:16', '16:9', '1:1'] as const).map((ratio) => (
                      <Button
                        key={ratio}
                        variant="plain"
                        type="button"
                        className="otv-composer-seg-btn"
                        data-active={aspectRatio === ratio || undefined}
                        onClick={() => {
                          trackUiClick('home_composer', 'select_aspect_ratio', { option_value: ratio });
                          setAspectRatio(ratio);
                        }}
                      >
                        {ratio}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <HomeExamples prompt={prompt} inputRef={composerInputRef} example={example} busy={busy} />
        </div>
      </section>

      <HomeSeedanceBanner busy={busy} openingCaseId={openingCaseId} onOpeningChange={setOpeningCaseId} />
      <FeaturedTemplateWall busy={busy} openingCaseId={openingCaseId} onOpeningChange={setOpeningCaseId} />
    </div>
  );
}
