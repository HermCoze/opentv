import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from '../projects/project-files.ts';
import { LibraryError } from '../projects/library-lock.ts';
import path from 'node:path';
import type { ScultaStatus } from '../../shared/types.ts';

const hints = {
  storage: 'Cannot write to the project. Check folder permissions and free disk space, then retry.',
  files: 'Sculta files are missing or damaged. Repair the desktop installation and retry.',
  blocked: 'Check file permissions and security software for blocked Sculta files, then retry.',
  version: 'Incompatible Sculta version. Reinstall the desktop app and retry.',
  runtime: 'Sculta could not start. Check security software and repair the desktop installation before retrying.',
};

type Issue = keyof typeof hints;

export class ScultaSetupError extends Error {
  code = 'SCULTA_UNAVAILABLE';
  issue: Issue;

  constructor(issue: Issue) {
    super(`Sculta setup [${issue}]: ${hints[issue]}`);
    this.issue = issue;
  }
}

export async function probeBundledSculta(dir: string, signal: AbortSignal | undefined,
  run: (cli: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>) {
  const cli = path.join(dir, 'bin', 'sculta.mjs');
  try {
    const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    if (pkg?.name !== 'sculta-3d' || pkg.version !== '0.4.7') throw new ScultaSetupError('version');
    const result = await run(cli);
    if (result.exitCode !== 0) {
      if (/EACCES|EPERM|access denied/i.test(result.stderr)) throw new ScultaSetupError('blocked');
      if (/ENOENT|MODULE_NOT_FOUND|CompileError/.test(result.stderr)) throw new ScultaSetupError('files');
      throw new ScultaSetupError('runtime');
    }
    let output;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new ScultaSetupError('runtime');
    }
    if (output?.ok !== true) throw new ScultaSetupError('runtime');
    return { mode: 'bundled' as const, command: process.execPath, prefixArgs: [cli], binaryPath: cli, version: String(pkg.version) };
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    signal?.throwIfAborted();
    if (error instanceof ScultaSetupError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') throw new ScultaSetupError('blocked');
    throw new ScultaSetupError(code === 'ENOENT' || error instanceof SyntaxError ? 'files' : 'runtime');
  }
}

export function unavailableStatus(error: ScultaSetupError): ScultaStatus {
  return { available: false, mode: 'missing', npxAvailable: false, issue: error.issue, hint: error.message };
}

export async function prepareScultaFolders(root: string, folders: string[]) {
  try {
    for (const name of folders) {
      const folder = path.join(root, 'assets', name);
      await mkdir(folder, { recursive: true });
      // Windows access checks do not reliably reflect ACLs.
      const probe = path.join(folder, '.sculta-' + randomUUID());
      const handle = await open(probe, 'wx');
      try {
        await handle.close();
      } finally {
        await rm(probe, { force: true, maxRetries: 3 });
      }
    }
  } catch (cause) {
    throw scultaStorageError(cause);
  }
}

export function scultaStorageError(cause: unknown) {
  if (cause instanceof LibraryError) return cause;
  const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : 'SCULTA_STORAGE';
  return Object.assign(new ScultaSetupError('storage'), { code, cause });
}
