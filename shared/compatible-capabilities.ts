import { isSyncHost } from './sync-lipsync.ts';
import { videoUpscaleCapabilities, videoUpscaleProtocol } from './video-upscale.ts';
import { referenceProtocol } from './video-references.ts';
import { arkImageFeatures, relaySizeProfile, standardImageFeatures } from './ark-image.ts';
import { agnesVideoFeatures, arkVideoModes, compatibleVideoProtocol, isArkProvider, isManualCompatibleModel, permitsOpenAIVideo, runwayFrameCapabilities } from './compatible-provider.ts';
import { canonicalizeImageMode, canonicalizeVideoMode } from './model-capabilities.ts';
import { customGptSize, relaySizeCapabilities } from './image-ratios.ts';
import { compatibleProtocols } from './model-types.ts';
import type { CompatibleModelDeclaration, CompatibleModelInfo, ModelDescriptor, ModelModality, VideoAudioCapability } from './types.ts';

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function token(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replaceAll('_', '-') : '';
}

function modality(value: unknown): ModelModality | undefined {
  switch (token(value)) {
    case 'llm': case 'chat': case 'text': return 'text';
    case 'image': case 'text-to-image': case 'image-to-image': return 'image';
    case 'video': case 'text-to-video': case 'image-to-video': case 'video-to-video': return 'video';
    case 'audio': return 'audio';
    default: return audioTask(value) ? 'audio' : undefined;
  }
}

export function audioTask(value: unknown): CompatibleModelDeclaration['audioTask'] {
  switch (token(value)) {
    case 'speech': case 'tts': case 'text-to-speech': return 'speech';
    case 'music': case 'text-to-music': return 'music';
    case 'sound-effects': case 'sfx': case 'text-to-sound-effects': case 'text-to-sfx': return 'sound-effects';
    case 'speech-to-text': case 'transcribe': case 'transcription': case 'asr': case 'stt': return 'transcription';
  }
}

function flag(...values: unknown[]): boolean | undefined {
  return values.includes(false) ? false : values.includes(true) ? true : undefined;
}

function audioControl(...values: unknown[]): VideoAudioCapability | undefined {
  const modes = new Set(values
    .filter(value => value != null && (typeof value !== 'string' || value.trim() !== ''))
    .map(token));
  if (!modes.size) return;
  if (modes.has('unsupported')) return 'unsupported';
  if (modes.size === 1 && modes.has('toggle')) return 'toggle';
  if (modes.size === 1 && modes.has('always-on')) return 'always-on';
  return 'unknown';
}

function resolveAudioControl(id: string, { protocol, declared }: CompatibleModelInfo): VideoAudioCapability {
  if (protocol === 'runway-video' || protocol === 'sync-lipsync' || declared.supportsAudioOutput === false) return 'unsupported';
  if (protocol === 'ark-video') {
    const family = id.replace(/^(?:doubao|dreamina)-/i, '');
    if (/^seedance[-.]1[-.]0(?:-|$)/i.test(family)) return 'unsupported';
    if (declared.audioControl) return declared.audioControl;
    if (/^seedance[-.](?:1[-.]5|2[-.][056])(?:-|$)/i.test(family)) return 'toggle';
  }
  // Output metadata alone says nothing about accepting a generate_audio parameter.
  if (protocol === 'openai-videos') return declared.audioControl ?? 'unknown';
  return 'unknown';
}

function limit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function compatibleInputLimit(first?: number, second?: number): number | undefined {
  const a = limit(first);
  const b = limit(second);
  return a === undefined || b === undefined ? a ?? b : Math.min(a, b);
}

function imageProfiles(group: unknown) {
  // Null metadata is common on relays. Keep explicit empty arrays as route exclusions.
  if (group == null) return;
  const list = fields(group).profiles;
  if (list == null) return;
  if (!Array.isArray(list)) return [];
  return list.flatMap(value => {
    const { aspect_ratio, resolution } = fields(value);
    return typeof aspect_ratio === 'string' && typeof resolution === 'string'
      ? [{ aspectRatio: aspect_ratio.trim(), resolution: resolution.trim().toUpperCase() }] : [];
  });
}

function outputModalities(row: Fields): unknown[] {
  return [row.output_modalities, fields(row.architecture).output_modalities].flatMap(value => Array.isArray(value) ? value : []);
}

export function readTranscriptionDeclaration(value: unknown): CompatibleModelDeclaration {
  const row = fields(value);
  // A transcript normally has text output. Explicit model types and other outputs can still veto it.
  const outputs = outputModalities(row).map(item => fields(item).type ?? item).filter(item => token(item) !== 'text');
  for (const item of [row.modality, row.type, row.task, ...outputs]) {
    const kind = modality(item);
    const task = audioTask(item);
    if ((kind && kind !== 'audio') || (task && task !== 'transcription')) return { available: false };
  }
  return readCompatibleDeclaration({ ...row, architecture: undefined, output_modalities: outputs });
}

// Read only recognized output metadata. Vision inputs do not imply image generation.
export function readCompatibleDeclaration(value: unknown): CompatibleModelDeclaration {
  const row = fields(value);
  const caps = fields(row.capabilities);
  const outputs = outputModalities(row);
  const output = outputs.map(modality).find(Boolean);
  // A non-speech output must veto TTS even for known IDs or a conflicting speech claim.
  const tasks = [row.task, row.type, row.modality, ...outputs].map(audioTask);
  const task = tasks.find(value => value && value !== 'speech') ?? tasks.find(Boolean);
  const modes = caps.supported_modes ?? row.supported_modes ?? caps.supportedModes ?? row.supportedModes;
  const taskMode = [row.modality, row.type, row.task].map(token).find(mode =>
    canonicalizeImageMode(mode) || canonicalizeVideoMode(mode));
  const protocol = token(caps.protocol ?? row.protocol);
  const references = limit(caps.max_reference_images);
  const mixed = row.id === 'seedance2' || row.id === 'bytedance/seedance-2.0';
  const inputs = mixed && Array.isArray(row.input_modalities) ? row.input_modalities.map(item => token(fields(item).type ?? item)) : undefined;
  const images = limit(caps.max_input_images ?? caps.maxInputImages);
  return {
    protocol: compatibleProtocols.find(name => name === protocol),
    modality: modality(row.modality) ?? modality(row.type) ?? modality(row.task) ?? output,
    audioTask: task,
    available: flag(row.available, row.enabled, caps.available, caps.enabled,
      row.disabled === true || caps.disabled === true ? false : undefined),
    supportedModes: Array.isArray(modes) ? modes.map(token).filter(Boolean) : taskMode ? [taskMode] : undefined,
    imageProfiles: imageProfiles(fields(caps.profiles).generations),
    imageEditProfiles: imageProfiles(fields(caps.profiles).edits),
    supportsImageEdits: flag(caps.image_edits, caps.edits, caps.supportsImageEdits),
    supportsFirstFrame: flag(caps.first_frame, caps.input_reference, caps.supportsFirstFrame),
    supportsFirstLastFrame: flag(caps.first_last_frame, caps.supportsFirstLastFrame),
    supportsReferenceImages: flag(caps.reference_images, caps.supportsReferenceImages,
      references === undefined ? undefined : references > 0),
    supportsVideoEdits: protocol && protocol !== 'openai-videos' ? false : flag(caps.video_edits, caps.supportsVideoEdits),
    supportsVideoEditImages: flag(caps.edit_reference_images, caps.supportsVideoEditImages),
    supportsAudioOutput: flag(caps.audio_output, caps.supportsAudioOutput),
    audioControl: audioControl(caps.audio_control, caps.audioControl),
    maxInputImages: inputs && !inputs.includes('image') ? 0 : references ? Math.min(images ?? references, references) : images,
    maxInputVideos: inputs && !inputs.includes('video') || caps.reference_videos === false ? 0 : compatibleInputLimit(limit(caps.max_input_videos ?? caps.maxInputVideos), limit(row.max_input_videos ?? row.maxInputVideos)),
    maxInputAudio: inputs && !inputs.includes('audio') || caps.reference_audio === false ? 0 : compatibleInputLimit(limit(caps.max_input_audio ?? caps.maxInputAudio), limit(row.max_input_audio ?? row.maxInputAudio)),
    maxInputAudios: limit(caps.max_input_audios ?? caps.maxInputAudios),
  };
}

const standardVoices = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'];
const miniVoices = [...standardVoices, 'ballad', 'verse', 'marin', 'cedar'];
const nonSpeech = /whisper|transcrib|transcription|recognition|(?:^|[-_/])(?:asr|stt|realtime)(?:[-_/]|$)|seed-audio|gpt-(?:4o-)?audio/i;

export function readCompatibleCatalog(data: readonly unknown[]) {
  const rows = new Map<string, CompatibleModelDeclaration>();
  for (const value of data) {
    const { id } = fields(value);
    if (typeof id !== 'string' || !id.trim()) continue;
    const key = id.trim();
    const declaration = readCompatibleDeclaration(value);
    const prior = rows.get(key);
    if (!prior) rows.set(key, declaration);
    else rows.set(key, mergeCatalogClaims(key, prior, declaration));
  }
  return rows;
}

export function mergeCatalogClaims(key: string, existing: CompatibleModelDeclaration, declaration: CompatibleModelDeclaration) {
  const prior = { ...existing };
  if (videoUpscaleProtocol(key) && ((declaration.protocol && prior.protocol !== declaration.protocol) ||
      (declaration.modality && declaration.modality !== 'video') ||
      (declaration.supportedModes && !declaration.supportedModes.includes('upscale')))) prior.available = false;
  if (declaration.available === false) prior.available = false;
  if ([prior.protocol, declaration.protocol].includes('sync-lipsync') &&
      [prior, declaration].some(d => (d.protocol && d.protocol !== 'sync-lipsync') ||
        (d.modality && d.modality !== 'video') || d.supportedModes?.every(mode => canonicalizeVideoMode(mode) !== 'lipsync'))) {
    prior.available = false;
  }
  prior.maxInputAudios = compatibleInputLimit(prior.maxInputAudios, declaration.maxInputAudios);
  if (declaration.supportsVideoEdits === false) prior.supportsVideoEdits = false;
  if (declaration.supportsVideoEditImages === false) prior.supportsVideoEditImages = false;
  if (declaration.supportsReferenceImages === false) prior.supportsReferenceImages = false;
  prior.maxInputImages = compatibleInputLimit(prior.maxInputImages, declaration.maxInputImages);
  prior.maxInputAudio = compatibleInputLimit(prior.maxInputAudio, declaration.maxInputAudio);
  if (key === 'seedance2' || key === 'bytedance/seedance-2.0') {
    if ([prior, declaration].some(row => (row.modality && row.modality !== 'video') ||
        (row.supportedModes && !row.supportedModes.some(m => canonicalizeVideoMode(m) === 'reference-to-video')))) prior.available = false;
    if (prior.protocol && declaration.protocol && prior.protocol !== declaration.protocol) prior.available = false;
    prior.protocol ??= declaration.protocol;
  }
  prior.maxInputVideos = compatibleInputLimit(prior.maxInputVideos, declaration.maxInputVideos);
  if (declaration.supportsAudioOutput === false) prior.supportsAudioOutput = false;
  if (declaration.audioControl) prior.audioControl = audioControl(prior.audioControl, declaration.audioControl);
  return prior;
}

type Channel = { providerId: string; baseUrl: string; customModels?: ModelDescriptor[] };

function elevenLabsEndpoint(baseUrl: string, route: 'music' | 'sound-generation') {
  const url = URL.parse(baseUrl);
  if (!url || url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) return;
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = (path.endsWith('/v1') ? path : path + '/v1') + '/' + route;
  return url.href;
}

export function compatibleSfxEndpoint(baseUrl: string) {
  return elevenLabsEndpoint(baseUrl, 'sound-generation');
}

export function compatibleMusicEndpoint(baseUrl: string) {
  return elevenLabsEndpoint(baseUrl, 'music');
}

export function isElevenLabsMusicModel(id: string) {
  return ['music_v1', 'music_v2', 'music_v2_5'].includes(id);
}

function isElevenLabsSfx(id: string) {
  return id === 'eleven_text_to_sound_v2' || id === 'eleven_text_to_sound_v3';
}

function classify(id: string, knownVideo: boolean, manual?: ModelDescriptor, row?: CompatibleModelDeclaration):
  [ModelModality, CompatibleModelInfo['source']] {
  if (manual?.modality) return [manual.modality, 'manual'];
  if (row?.modality) return [row.modality, 'catalog'];
  if (row?.protocol === 'elevenlabs-sfx' || row?.protocol === 'elevenlabs-music') return ['audio', 'catalog'];
  if (isElevenLabsSfx(id)) return ['audio', 'known'];
  if (row?.protocol === 'openai-speech') return ['audio', 'catalog'];
  if (knownVideo) return ['video', 'known'];
  if (/^(?:tts-1(?:-hd)?|gpt-4o-mini-tts(?:-2025-12-15)?|whisper-1)$/.test(id)) return ['audio', 'known'];
  if (/^(?:gpt-image-[\d.]+(?:-mini)?|dall-e-[23])$/i.test(id)) return ['image', 'known'];
  if (/(?:^|[-_/])(?:text-to-video|image-to-video|t2v|i2v|seedance|agnes-video)(?:[-_./]|$)/i.test(id)) return ['video', 'name'];
  if (/tts|speech|audio|(?:^|[-_/])(?:music|sfx|sound[-_]effects)(?:[-_./]|$)/i.test(id) || nonSpeech.test(id)) return ['audio', 'name'];
  if (/dall-e|image|flux|sdxl|nano[-_]?banana|(?:^|\/)(?:doubao-)?seedream(?:[-.]|$)/i.test(id)) return ['image', 'name'];
  if (/(?:^|\/)(?:gpt-\d|claude-|gemini-\d|deepseek-|doubao-seed-)|(?:^|[-_/])(?:chat|llm)(?:[-_./]|$)/i.test(id)) return ['text', 'name'];
  return ['text', 'fallback'];
}

function manualProtocol(model?: ModelDescriptor) {
  return model?.compatible?.source === 'manual' ? model.compatible.declared?.protocol : undefined;
}

function mergeDeclaration(manual?: ModelDescriptor, row?: CompatibleModelDeclaration): CompatibleModelDeclaration {
  const caps = manual?.capabilities;
  const declared = manual?.compatible?.declared;
  // An explicit edit protocol describes the alias even when /models only returns an ID.
  // Keep sender support separate and honor explicit mode restrictions from the gateway.
  const protocol = manualProtocol(manual);
  const edit = protocol === 'openai-images-edit' || protocol === 'openai-images-edit-json';
  const modes = manual?.supportedModes?.length ? manual.supportedModes : declared?.supportedModes ?? row?.supportedModes ??
    (edit ? ['text-to-image', 'image-to-image'] : undefined);
  const images = compatibleInputLimit(caps?.maxInputImages, declared?.maxInputImages);
  const videos = compatibleInputLimit(caps?.maxInputVideos, declared?.maxInputVideos);
  return {
    protocol: declared?.protocol ?? row?.protocol,
    upscaleRange: row?.upscaleRange,
    modality: manual?.modality ?? row?.modality,
    available: flag(manual?.available, declared?.available, row?.available),
    supportedModes: modes?.map(token),
    supportsImageEdits: flag(caps?.supportsImageEdits, declared?.supportsImageEdits, row?.supportsImageEdits),
    supportsFirstFrame: flag(caps?.supportsFirstFrame, declared?.supportsFirstFrame, row?.supportsFirstFrame),
    supportsFirstLastFrame: flag(manual?.supportsFirstLastFrame, declared?.supportsFirstLastFrame, row?.supportsFirstLastFrame),
    supportsVideoEdits: flag(declared?.supportsVideoEdits, row?.supportsVideoEdits),
    supportsVideoEditImages: flag(declared?.supportsVideoEditImages, row?.supportsVideoEditImages),
    supportsReferenceImages: flag(manual?.supportsReferenceImages, declared?.supportsReferenceImages, row?.supportsReferenceImages),
    // Resolved descriptors also use false for unknown audio. Only raw manual entries declare it at the top level.
    supportsAudioOutput: flag(manual?.compatible ? undefined : manual?.supportsAudioOutput,
      declared?.supportsAudioOutput, row?.supportsAudioOutput),
    audioControl: audioControl(declared?.audioControl, row?.audioControl),
    maxInputImages: compatibleInputLimit(images, row?.maxInputImages),
    maxInputVideos: compatibleInputLimit(videos, row?.maxInputVideos),
    maxInputAudios: compatibleInputLimit(declared?.maxInputAudios, row?.maxInputAudios),
    maxInputAudio: compatibleInputLimit(compatibleInputLimit(caps?.maxInputAudio, declared?.maxInputAudio), row?.maxInputAudio),
    audioTask: declared?.audioTask ?? row?.audioTask,
  };
}

function resolveModel(
  { providerId, baseUrl }: Channel, ark: boolean, id: string, saved?: ModelDescriptor, row?: CompatibleModelDeclaration,
): ModelDescriptor {
  const manual = saved && isManualCompatibleModel(saved) ? saved : undefined;
  const video = compatibleVideoProtocol(providerId, baseUrl, id, manualProtocol(manual) ??
    (row?.protocol === 'sync-lipsync' ? row.protocol : undefined));
  const [inferred, source] = classify(id, !!videoUpscaleProtocol(id) || (video !== 'unsupported' && video !== 'openai-videos'), manual, row);
  // Keep an opaque ID in its last known section when discovery is unavailable.
  // This hint must never upgrade the source to a manual or live protocol claim.
  const modality = source === 'fallback' && saved?.modality ? saved.modality : inferred;
  const declared = mergeDeclaration(manual, row);
  const info: CompatibleModelInfo = { source, declared, protocol: 'unsupported' };
  const model: ModelDescriptor & { supportedModes: string[] } = {
    name: saved?.name || id, displayName: saved?.displayName || id, costTier: saved?.costTier ?? 'standard',
    aliases: saved?.aliases, ...manual, id, providerId, providerKind: 'openai-compatible',
    modality, compatible: info, categories: [], supportedModes: [],
    supportsReferenceImages: false, supportsFirstLastFrame: false, supportsAudioOutput: false,
    capabilities: {
      ...manual?.capabilities, maxInputImages: 0, maxInputVideos: 0, supportsFirstFrame: false,
      supportsImageEdits: false, supportsOmniReferenceExtend: false, imageEditProfiles: undefined,
    },
  };
  const requested = declared.supportedModes;
  const upscale = videoUpscaleProtocol(id);
  if (upscale) {
    const capabilities = videoUpscaleCapabilities(id, declared, row, manual);
    if (modality === 'video' && video === upscale && capabilities) {
      info.protocol = upscale;
      model.supportedModes = ['upscale'];
      model.capabilities = capabilities;
    } else model.available = false;
  } else if (modality !== 'video' && (isSyncHost(baseUrl) ||
      declared.protocol === 'sync-lipsync' || row?.protocol === 'sync-lipsync')) {
    declared.available = false;
  } else if (modality === 'text') {
    info.protocol = 'chat-completions';
    model.categories = ['LLM'];
  } else if (modality === 'image') {
    info.protocol = ark ? 'ark-images' : 'images';
    const modes = requested?.map(canonicalizeImageMode);
    const standard = !ark && standardImageFeatures(id, {
      ...declared, maxInputImages: Math.min(declared.maxInputImages ?? 16, row?.maxInputImages ?? 16),
    }, Boolean(manualProtocol(manual)));
    if (standard) info.protocol = standard.protocol;
    const features = standard || arkImageFeatures(id, {
      ...model, supportedModes: undefined, supportsReferenceImages: declared.supportsReferenceImages,
      capabilities: { ...model.capabilities, maxInputImages: declared.maxInputImages },
    });
    const profile = relaySizeProfile(id);
    const sizes = standard && (customGptSize(id) || profile) ? relaySizeCapabilities(manual?.capabilities, row, profile) : undefined;
    const supported = features ? features.supportedModes : ['text-to-image'];
    model.supportedModes = supported.filter(mode =>
      (!modes?.length || modes.includes(canonicalizeImageMode(mode))) &&
      (mode !== 'text-to-image' || sizes?.imageProfiles?.length !== 0) &&
      (mode !== 'image-to-image' || (declared.supportsImageEdits !== false && sizes?.imageEditProfiles?.length !== 0)));
    model.supportsReferenceImages = model.supportedModes.some(mode => mode !== 'text-to-image');
    model.capabilities = {
      ...model.capabilities, ...features?.capabilities, ...sizes,
      supportsImageEdits: model.supportedModes.includes('image-to-image'),
      maxInputImages: features && model.supportsReferenceImages ? features.capabilities.maxInputImages : 0,
    };
  } else if (modality === 'video' && (declared.protocol && declared.protocol !== video ||
      row?.protocol && row.protocol !== video)) {
    // A conflicting declaration cannot redirect a dedicated endpoint or unlock another sender.
    info.protocol = 'unsupported';
  } else if (modality === 'video' && video === 'ark-video') {
    info.protocol = 'ark-video';
    const modes = requested?.map(canonicalizeVideoMode);
    const max = declared.maxInputImages;
    model.supportedModes = arkVideoModes(id).filter(mode => {
      if (modes?.length && !modes.includes(canonicalizeVideoMode(mode))) return false;
      if (mode === 'text-to-video') return true;
      if (max === 0) return false;
      if (mode === 'reference-to-video') return declared.supportsReferenceImages !== false;
      return declared.supportsFirstFrame !== false &&
        (mode !== 'first-last-frame' || (max !== 1 && declared.supportsFirstLastFrame !== false));
    });
    model.supportsFirstLastFrame = model.supportedModes.includes('first-last-frame');
    model.supportsReferenceImages = model.supportedModes.includes('reference-to-video');
    model.capabilities = {
      aspectRatios: ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4'], ...model.capabilities,
      ...(/-(flash|fast|mini)-/i.test(id) && { resolutions: ['480p', '720p'] }),
      ...(/^dreamina-seedance-2-6(?:-\d{6})?$/i.test(id) && { resolutions: ['720p', '1080p'] }),
      supportsFirstFrame: model.supportedModes.includes('image-to-video'),
      maxInputImages: model.supportsReferenceImages ? max : model.supportsFirstLastFrame ? 2
        : model.supportedModes.includes('image-to-video') ? 1 : 0,
    };
  } else if (modality === 'video') {
    const categories = manual?.categories?.map(canonicalizeVideoMode).filter(Boolean);
    const modes = requested?.map(canonicalizeVideoMode) ?? (categories?.length ? categories : undefined);
    const permits = (mode: string) => !modes || modes.some(value => value === mode);
    if (video === 'sync-lipsync' && permits('lipsync') && declared.maxInputVideos !== 0 && declared.maxInputAudios !== 0 &&
        [manual?.compatible?.declared, row].every(d => (!d?.modality || d.modality === 'video') &&
          !d?.audioTask && (!d?.supportedModes || d.supportedModes.some(mode => canonicalizeVideoMode(mode) === 'lipsync')))) {
      info.protocol = video;
      model.supportedModes = ['lipsync'];
      model.capabilities = { maxInputVideos: 1, maxInputImages: 0 };
    } else if (referenceProtocol(video) && permits('reference-to-video') &&
        (!row?.modality || row.modality === 'video') && (!row?.supportedModes || row.supportedModes.some(m => canonicalizeVideoMode(m) === 'reference-to-video'))) {
      info.protocol = video;
      const images = declared.supportsReferenceImages === false ? 0 : Math.min(9, declared.maxInputImages ?? 9);
      const videos = Math.min(3, declared.maxInputVideos ?? 3);
      const audio = Math.min(3, declared.maxInputAudio ?? 3);
      if (images || videos || audio) model.supportedModes = ['reference-to-video'];
      model.supportsReferenceImages = images > 0;
      model.capabilities = {
        maxInputImages: images, maxInputVideos: videos, maxInputAudio: audio,
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], resolutions: ['480p', '720p', '1080p'],
        durations: Array.from({ length: 12 }, (_, i) => i + 4), defaultDuration: 5, defaultResolution: '720p',
      };
    } else if (video === 'runway-video' && permits('first-last-frame') &&
        declared.supportsFirstFrame !== false && declared.supportsFirstLastFrame !== false &&
        (declared.maxInputImages ?? 2) >= 2 && (row?.maxInputImages ?? 2) >= 2 &&
        (!row?.supportedModes || row.supportedModes.some(mode => canonicalizeVideoMode(mode) === 'first-last-frame'))) {
      info.protocol = video;
      model.supportedModes = ['first-last-frame'];
      model.supportsFirstLastFrame = true;
      model.capabilities = runwayFrameCapabilities();
    } else if (video === 'agnes-video' && permits('text-to-video')) {
      info.protocol = video;
      model.supportedModes = ['text-to-video'];
      model.capabilities = agnesVideoFeatures(baseUrl, id)!.capabilities;
    } else if (video === 'openai-videos' && (source === 'manual' || source === 'catalog') &&
        permitsOpenAIVideo(id, declared.protocol)) {
      info.protocol = video;
      if (permits('text-to-video')) model.supportedModes.push('text-to-video');
      const max = declared.maxInputImages;
      const first = max !== 0 && declared.supportsFirstFrame !== false && permits('image-to-video') &&
        (declared.supportsFirstFrame || !!modes);
      const refs = max !== 0 && declared.supportsReferenceImages !== false && permits('reference-to-video') &&
        (declared.supportsReferenceImages || !!modes);
      // A video input limit alone says nothing about the /videos/edits route.
      const edit = modes?.includes('video-to-video') === true && declared.supportsVideoEdits !== false &&
        declared.maxInputVideos !== 0 &&
        (!row?.supportedModes || row.supportedModes.some(mode => canonicalizeVideoMode(mode) === 'video-to-video'));
      const styles = edit && declared.supportsVideoEditImages === true && declared.supportsReferenceImages !== false && max !== 0;
      if (edit) model.supportedModes.push('video-to-video');
      if (first) model.supportedModes.push('image-to-video');
      if (refs) model.supportedModes.push('reference-to-video');
      model.supportsReferenceImages = refs || styles;
      model.capabilities = {
        ...model.capabilities, supportsFirstFrame: first, maxInputVideos: edit ? 1 : 0,
        maxInputImages: refs || styles ? max ?? 1 : first ? 1 : 0,
      };
    }
  } else if (modality === 'audio' && declared.protocol === 'elevenlabs-music') {
    // A saved declaration must not widen a speech-only catalog.
    if (!ark && isElevenLabsMusicModel(id) && compatibleMusicEndpoint(baseUrl) && declared.supportsAudioOutput !== false &&
        [declared, manual?.compatible?.declared, row].every(claim =>
          (!claim?.modality || claim.modality === 'audio') &&
          (!claim?.protocol || claim.protocol === 'elevenlabs-music') &&
          (!claim?.audioTask || claim.audioTask === 'music') &&
          (!claim?.supportedModes || claim.supportedModes.some(mode => audioTask(mode) === 'music')))) {
      info.protocol = 'elevenlabs-music';
      model.supportsAudioOutput = true;
      model.supportedModes = ['text-to-music'];
    }
  } else if (modality === 'audio' && (isElevenLabsSfx(id) || declared.protocol === 'elevenlabs-sfx')) {
    // A generic audio/SFX task does not establish the wire protocol. A
    // conflicting declaration must not fall through to the speech sender.
    if (!ark && compatibleSfxEndpoint(baseUrl) && declared.supportsAudioOutput !== false &&
        [declared, row].every(claim =>
          (!claim?.modality || claim.modality === 'audio') &&
          (!claim?.protocol || claim.protocol === 'elevenlabs-sfx') &&
          (!claim?.audioTask || claim.audioTask === 'sound-effects') &&
          (!claim?.supportedModes || claim.supportedModes.some(mode => audioTask(mode) === 'sound-effects')))) {
      info.protocol = 'elevenlabs-sfx';
      model.supportsAudioOutput = true;
      model.supportedModes = ['text-to-sfx'];
    }
  } else if (modality === 'audio') {
    const voices = /^tts-1(?:-hd)?$/.test(id) ? standardVoices
      : /^gpt-4o-mini-tts(?:-2025-12-15)?$/.test(id) ? miniVoices : undefined;
    // A gateway task or name alone must never activate the speech sender.
    const protocol = manualProtocol(manual);
    const savedSpeech = manual?.categories?.includes('TEXT-TO-SPEECH') ||
      manual?.supportedModes?.some(mode => audioTask(mode) === 'speech');
    const speech = row?.protocol === 'openai-speech' || protocol === 'openai-speech' || protocol === 'speech' || savedSpeech;
    const incompatible = nonSpeech.test(id) || /(?:^|[-_/])(?:music|bgm|sfx|sound[-_]effects|speech[-_]to[-_]text)(?:[-_./]|$)/i.test(id);
    const permitsSpeech = (claim?: CompatibleModelDeclaration) =>
      (!claim?.modality || claim.modality === 'audio') &&
      (!claim?.protocol || claim.protocol === 'openai-speech' || claim.protocol === 'speech') &&
      (!claim?.audioTask || claim.audioTask === 'speech') &&
      (!claim?.supportedModes?.length || claim.supportedModes.some(mode => audioTask(mode) === 'speech'));
    if (!ark && !incompatible && (voices || speech) && declared.supportsAudioOutput !== false &&
        permitsSpeech(declared) && permitsSpeech(row)) {
      info.protocol = 'openai-speech';
      model.supportedModes = ['text-to-speech'];
      const caps = manual?.capabilities;
      if (voices && !caps?.voices?.length && !caps?.defaultVoice && !caps?.acceptsVoiceId) {
        model.capabilities = { ...model.capabilities, voices: [...voices], defaultVoice: 'alloy' };
      }
    }
  }
  if (modality !== 'text') model.categories = model.supportedModes.map(mode => mode.toUpperCase());
  if (modality === 'video') {
    info.audioControl = upscale ? 'unsupported' : resolveAudioControl(id, info);
    model.supportsAudioOutput = info.audioControl === 'toggle' || info.audioControl === 'always-on';
  }
  if (modality === 'video' && manual?.categories) {
    model.categories.push(...manual.categories.filter(category => !canonicalizeVideoMode(category)));
  }
  if (declared.available === false || (modality !== 'text' && !model.supportedModes.length)) {
    model.available = false;
    const reason = declared.available === false ? 'Disabled by the provider or model configuration.'
      : declared.protocol === 'elevenlabs-music' || declared.audioTask === 'music'
        ? 'This channel does not support music generation with this model.'
      : isElevenLabsSfx(id) || declared.protocol === 'elevenlabs-sfx' || declared.audioTask === 'sound-effects'
        ? 'This channel does not support sound effects with this model.'
      : modality === 'audio' ? 'No compatible TTS endpoint. Choose a supported speech model.'
        : 'This channel does not support the requested generation modes.';
    model.disabledReason ??= reason;
    model.unavailableReason ??= model.disabledReason;
  }
  return model;
}

export function compatibleCatalog(channel: Channel, rows: ReadonlyMap<string, CompatibleModelDeclaration>): ModelDescriptor[] {
  const custom = new Map<string, ModelDescriptor>();
  for (const model of channel.customModels ?? []) {
    const id = model.id?.trim();
    const prior = custom.get(id);
    if (prior && isManualCompatibleModel(prior) && (prior.available === false || !isManualCompatibleModel(model))) continue;
    if (id) custom.set(id, model);
  }
  const ids = new Set([...custom.keys(), ...rows.keys()]);
  const ark = isArkProvider(channel.providerId, channel.baseUrl);
  return Array.from(ids, id => resolveModel(channel, ark, id, custom.get(id), rows.get(id)));
}
