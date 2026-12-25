import type { ProjectMetadata } from './types.ts';

export interface ProjectListIssue {
  code: 'corrupt_metadata' | 'invalid_schema' | 'permission_denied' | 'linked_registry_corrupt'
    | 'linked_missing' | 'read_error';
  entry?: string;
}

export interface ProjectListResponse {
  projects: ProjectMetadata[];
  warnings?: string[];
  issues?: ProjectListIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}

// Older files can omit card fields. Validate their types before sorting, linking or rendering.
export function hasValidProjectMetadata(value: unknown) {
  if (!isRecord(value)) return false;
  const { id, name, updatedAt, totalCostUsd, tags, canvases, adaptationMeta, videoOrders } = value;
  return typeof id === 'string' && !!id.trim() && typeof name === 'string' &&
    typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) &&
    (totalCostUsd === undefined || Number.isFinite(totalCostUsd)) &&
    [value.aspectRatio, value.kind, value.description, value.activeCanvasId, value.createdAt,
      value.coverImage, value.coverAssetPath, value.sourceTemplateId, value.rootDir].every(optionalString) &&
    (tags === undefined || (Array.isArray(tags) && tags.every(tag => typeof tag === 'string'))) &&
    (canvases === undefined || (Array.isArray(canvases) && canvases.every(canvas =>
      isRecord(canvas) && typeof canvas.id === 'string' && optionalString(canvas.name)))) &&
    (adaptationMeta === undefined || (isRecord(adaptationMeta) &&
      [adaptationMeta.sourceTitle, adaptationMeta.sourceAnalysisId, adaptationMeta.runId].every(optionalString))) &&
    (videoOrders === undefined || (Array.isArray(videoOrders) && videoOrders.every(isRecord)));
}

export function normalizeProjectList(data: ProjectListResponse | ProjectMetadata[]) {
  const { projects, issues, warnings } = Array.isArray(data) ? { projects: data } : data;
  if (!Array.isArray(projects)) throw new Error('Invalid project list');
  const diagnostics = issues?.length ? [...issues] : warnings?.map((): ProjectListIssue => ({ code: 'read_error' })) ?? [];
  const readable = projects.filter(project => {
    if (hasValidProjectMetadata(project)) return true;
    diagnostics.push({ code: 'invalid_schema' });
    return false;
  });
  return { projects: readable, issues: diagnostics };
}
