import type { AspectRatio, CompatibleModelDeclaration, ModelCapabilities } from './types.ts';

export const legacySeedreamRatios: AspectRatio[] = ['1:1', '9:16', '16:9', '3:4', '4:3'];
export const fixedImageRatios: AspectRatio[] = [
  ...legacySeedreamRatios, '3:2', '2:3', '21:9', '9:21', '5:4', '4:5', '2:1', '1:2',
];

export function imageAspectRatio(ratio?: AspectRatio, projectRatio?: AspectRatio): AspectRatio {
  const value: string = ratio ?? projectRatio ?? '9:16';
  return value === 'adaptive' ? 'auto' : value as AspectRatio;
}

export function customGptSize(id: string) {
  return /^gpt-image-2(?:\.[56](?:-(?:flare|sunburst))?)?$/i.test(id);
}

export function standardGptImage(id: string) {
  return customGptSize(id) || /^gpt-image-1(?:-mini|\.5)?$/i.test(id);
}

const gptProfile = { ratios: fixedImageRatios, tiers: ['1K', '2K', '4K'], defaultTier: '1K' };

const sizes: Record<string, Record<string, string>> = {
  '1K': { '1:1': '1024x1024', '16:9': '1280x720', '9:16': '720x1280', '4:3': '1152x864', '3:4': '864x1152' },
  '1.5K': { '1:1': '1536x1536', '16:9': '2048x1152', '9:16': '1152x2048', '4:3': '1792x1344', '3:4': '1344x1792' },
  '2K': { '1:1': '2048x2048', '16:9': '2816x1584', '9:16': '1584x2816', '4:3': '2368x1776', '3:4': '1776x2368' },
  '3K': { '1:1': '3072x3072', '16:9': '4096x2304', '9:16': '2304x4096', '4:3': '3456x2592', '3:4': '2592x3456' },
  '4K': { '1:1': '4096x4096', '16:9': '5376x3024', '9:16': '3024x5376', '4:3': '4608x3456', '3:4': '3456x4608' },
};

// Retain the established Seedream dimensions. For other combinations, fit a
// whole number of reduced ratio units into the tier and the API's edge limit.
export function fixedImageSize(ratio: string, resolution: string, gpt: boolean) {
  if (!fixedImageRatios.some(value => value === ratio) || !Object.hasOwn(sizes, resolution)) return;
  const preset = sizes[resolution][ratio];
  if (preset && (!gpt || resolution === '1K' || resolution === '2K')) return preset;
  const [width, height] = ratio.split(':').map(Number);
  const divisor = ratio === '21:9' || ratio === '9:21' ? 3 : 1;
  const x = width / divisor;
  const y = height / divisor;
  const pixels = (Number.parseFloat(resolution) * 1024) ** 2;
  const step = gpt ? 16 : 8;
  const units = Math.sqrt(Math.min(pixels, gpt ? 8_294_400 : Infinity) / (x * y));
  const limit = gpt ? 3840 / Math.max(x, y) : Infinity;
  const scale = Math.floor(Math.min(units, limit) / step) * step;
  return `${x * scale}x${y * scale}`;
}

// Profiles only narrow a known sender's choices. A declaration cannot add a
// new size or grant permission to edit. Keep generation and edit lists separate.
export function relaySizeCapabilities(caps?: ModelCapabilities, row?: CompatibleModelDeclaration, profile = gptProfile): ModelCapabilities {
  const { ratios, tiers, defaultTier } = profile;
  const aspectRatios = ['auto', ...ratios];
  const combinations = ratios.flatMap(aspectRatio => tiers.map(resolution => ({ aspectRatio, resolution })));
  function allowed(key: 'imageProfiles' | 'imageEditProfiles') {
    const restrictions = [caps?.[key], row?.[key]];
    const matches = combinations.filter(p => (!caps?.aspectRatios?.length || caps.aspectRatios.includes(p.aspectRatio)) &&
      (!caps?.resolutions?.length || caps.resolutions.some(r => r.trim().toUpperCase() === p.resolution)) &&
      restrictions.every(list => !list || list.some(item =>
        item.aspectRatio === p.aspectRatio && item.resolution?.trim().toUpperCase() === p.resolution)));
    return matches.length === combinations.length ? undefined : matches;
  }
  const imageProfiles = allowed('imageProfiles');
  const imageEditProfiles = allowed('imageEditProfiles');
  return {
    strictImageSize: true, omitSizeOnAuto: true, aspectRatios, resolutions: [...tiers],
    defaultResolution: defaultTier, imageProfiles, imageEditProfiles,
  };
}

function imageTiers(caps: ModelCapabilities | undefined, editing: boolean, ratio: string, profile: typeof gptProfile) {
  const { tiers } = profile;
  const profiles = editing ? caps?.imageEditProfiles : caps?.imageProfiles;
  const preferred = editing ? caps?.defaultImageEditProfile : caps?.defaultImageProfile;
  const allowed = profiles ? tiers.filter(tier => profiles.some(p =>
    p.aspectRatio === ratio && p.resolution.trim().toUpperCase() === tier)) : tiers;
  const tier = preferred?.aspectRatio === ratio ? preferred.resolution?.trim().toUpperCase() : undefined;
  const fallback = allowed.includes(profile.defaultTier) ? profile.defaultTier : allowed[0];
  return { allowed, defaultTier: tier && allowed.includes(tier) ? tier : fallback };
}

export function profileImageSize(model: string, caps: ModelCapabilities | undefined, editing: boolean,
  ratio: string, requested?: string, profile = gptProfile): { size?: string; error?: string } {
  if (ratio === 'auto') return {};
  const { allowed, defaultTier } = imageTiers(caps, editing, ratio, profile);
  const resolution = requested?.trim().toUpperCase() || defaultTier || profile.defaultTier;
  const size = profile.ratios.some(value => value === ratio) && fixedImageSize(ratio, resolution, customGptSize(model));
  // Saved relay nodes may predate these local presets. Only explicit catalog
  // restrictions (and the existing GPT Image 2 contract) reject a request.
  if (profile !== gptProfile && (!size || !profile.tiers.includes(resolution))) return {};
  if (!size || !allowed.includes(resolution)) {
    return { error: `${model} does not support ${ratio} ${resolution} for ${editing ? 'edits' : 'generation'}.` };
  }
  return { size };
}
