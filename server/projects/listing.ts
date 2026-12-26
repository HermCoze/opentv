import { LibraryError } from './library-lock.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from 'hono';
import type { ProjectListIssue } from '../../shared/project-list.ts';
import type { ProjectMetadata } from '../../shared/types.ts';
import type { ProjectStore } from './store.ts';
import { MalformedProjectFileError, ProjectSchemaError } from './schema.ts';

export function readIssueCode(error: unknown): ProjectListIssue['code'] {
  if (error instanceof LibraryError) throw error;
  if (error instanceof MalformedProjectFileError) return 'corrupt_metadata';
  if (error instanceof ProjectSchemaError) return 'invalid_schema';
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'read_error';
}

interface LinkedProjectRecord {
  id: string;
  rootDir: string;
}

export async function readRegistry(
  file: string, validId: (id: unknown) => boolean,
  onIssue?: (issue: ProjectListIssue) => void,
): Promise<LinkedProjectRecord[]> {
  try {
    const records = JSON.parse(await readFile(file, 'utf8')) as unknown;
    const valid = Array.isArray(records) ? records.filter(record =>
      validId(record?.id) && typeof record.rootDir === 'string' && path.isAbsolute(record.rootDir)) : [];
    if (!Array.isArray(records) || valid.length !== records.length) onIssue?.({ code: 'linked_registry_corrupt' });
    return valid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      onIssue?.({ code: error instanceof SyntaxError ? 'linked_registry_corrupt' : readIssueCode(error) });
    }
    return [];
  }
}

export async function projectListResponse(
  c: Context, store: ProjectStore, clientProject: (project: ProjectMetadata) => unknown,
) {
  const warnings = new Set<string>();
  const issues: ProjectListIssue[] = [];
  try {
    const projects = await store.listProjects(message => warnings.add(message), issue => issues.push(issue));
    return c.json({ projects: projects.map(clientProject), warnings: warnings.size ? [...warnings] : undefined, issues });
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    return c.json({ error: 'Could not load projects' }, 500);
  }
}
