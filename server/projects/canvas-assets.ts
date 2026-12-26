import { isExternalAssetUrl } from '../../shared/asset-urls.ts';
import type { AssetRef, CanvasNode, EditorTimelineClip } from '../../shared/types.ts';

// Enumerate the current node separately from historical takes. Archive import
// resets a completed node only when a current reference is missing.
export function visitCanvasMedia(data: CanvasNode['data'], visit: {
  path(relativePath?: string): void;
  ref(asset: AssetRef): void;
  clip(clip: EditorTimelineClip): void;
  render(relativePath?: string): void;
}) {
  visit.path(data.imageMask?.relativePath);
  data.inputAssets?.forEach(visit.ref);
  data.outputAssets?.forEach(visit.ref);
  const stage = data.stage3d;
  visit.path(stage?.glbRelativePath);
  visit.path(stage?.backdropImagePath);
  stage?.props?.forEach(prop => visit.path(prop.glbRelativePath));
  stage?.cameras?.forEach(cam => {
    if (!isExternalAssetUrl(cam.lastCaptureUrl)) visit.path(cam.lastCapturePath);
  });
  stage?.snapshots?.forEach(snap => visit.path(snap.assetPath));
  visit.render(data.editorTimeline?.lastRenderedAssetPath);
  data.editorTimeline?.clips?.forEach(visit.clip);
}
