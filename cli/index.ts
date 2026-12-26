#!/usr/bin/env node
import { identifyLibrary, isLibraryPath, LibraryWriter } from '../server/projects/library-lock.ts';
import { requireProjectsLocation } from '../server/projects/location.ts';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { OPENTV_INSTALLER_APP_VERSION } from '../server/mcp/hosts.ts';
import {
  CLI_EXIT,
  getBoolFlag,
  getStringFlag,
  parseArgv,
  type CliExitCode,
  type ParsedArgv,
} from './args.ts';
import { isStudioEndpoint } from '../server/mcp/session.ts';
import { CliClient, formatExitError } from './client.ts';
import { type BindingTarget, findProjectBindingFile, pinBinding, PROJECT_BINDING_FILENAME } from './context.ts';
import { dispatchCommand, renderMainHelp } from './commands.ts';

export interface RunCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  forceLocal?: boolean;
  projectsRoot?: string;
  configPath?: string;
  serverUrl?: string;
  stdinReader?: () => Promise<string>;
}

export interface RunCliResult {
  exitCode: CliExitCode;
  stdout: string;
  stderr: string;
  payload?: Record<string, unknown>;
}

function formatHumanSummary(payload: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof payload.studioUrl === 'string') lines.push(`Canvas: ${payload.studioUrl}`);
  if (typeof payload.projectId === 'string') lines.push(`Project: ${payload.projectId}`);
  if (typeof payload.projectsDir === 'string') lines.push(`Library: ${payload.projectsDir}`);
  if (typeof payload.canvasId === 'string') lines.push(`Canvas ID: ${payload.canvasId}`);
  if (typeof payload.nodeId === 'string') lines.push(`Node: ${payload.nodeId}`);
  if (typeof payload.absolutePath === 'string') lines.push(`Output: ${payload.absolutePath}`);
  if (typeof payload.copiedTo === 'string') lines.push(`Copied: ${payload.copiedTo}`);
  if (typeof payload.shimPath === 'string') lines.push(`CLI Shim: ${payload.shimPath}`);
  if (typeof payload.pathHint === 'string') lines.push(`Hint: ${payload.pathHint}`);
  if (lines.length === 0) {
    return JSON.stringify(payload, null, 2);
  }
  return lines.join('\n');
}

function offlineCommand(parsed: ParsedArgv) {
  const [cmd, sub] = parsed.positionals;
  return getBoolFlag(parsed, 'schema') ||
    (['image', 'video', 'audio'].includes(cmd) && getBoolFlag(parsed, 'dry-run')) ||
    (cmd === 'tool' && (sub === 'list' || sub === 'schema')) ||
    (cmd === 'skills' && (!sub || sub === 'list'));
}

// Only register commands that write a local output after a tool call.
function localWriteTarget(parsed: ParsedArgv, cwd: string) {
  const [cmd, sub] = parsed.positionals;
  if (['image', 'video', 'audio'].includes(cmd)) {
    const output = getStringFlag(parsed, 'out', 'output');
    return output ? { path: path.resolve(cwd, output) } : undefined;
  }
  const command = cmd + ' ' + sub;
  const use = command === 'project use' || (getBoolFlag(parsed, 'use', false) &&
    ['project create', 'project import', 'canvas create', 'template use'].includes(command));
  const file = use ? path.resolve(cwd, PROJECT_BINDING_FILENAME)
    : command === 'project unuse' ? findProjectBindingFile(cwd) : null;
  if (file) return { path: file, binding: pinBinding(file) };
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<RunCliResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  let human = false;
  let quiet = false;

  try {
    const parsed = parseArgv(argv);
    human = getBoolFlag(parsed, 'human', false);
    quiet = getBoolFlag(parsed, 'quiet', false);

    if (getBoolFlag(parsed, 'version', false)) {
      const version = env.OPENTV_APP_VERSION?.trim() || OPENTV_INSTALLER_APP_VERSION;
      const payload = { ok: true, version };
      return {
        exitCode: CLI_EXIT.OK,
        stdout: human ? `opentv ${version}\n` : JSON.stringify(payload, null, 2) + '\n',
        stderr: '',
        payload,
      };
    }

    if (getBoolFlag(parsed, 'help', false) || parsed.positionals.length === 0) {
      return {
        exitCode: CLI_EXIT.OK,
        stdout: renderMainHelp() + '\n',
        stderr: '',
      };
    }

    const forceLocal = options.forceLocal || getBoolFlag(parsed, 'local', false);
    const serverUrl = options.serverUrl || getStringFlag(parsed, 'server-url');
    const directory = getStringFlag(parsed, 'projects-dir');
    const projectsRoot = options.projectsRoot ?? (directory?.trim() ? path.resolve(cwd, directory) : undefined);
    const offline = offlineCommand(parsed);
    const output = offline ? undefined : localWriteTarget(parsed, cwd);
    const target = output?.path;
    const client = await CliClient.connect({
      forceLocal: forceLocal || offline,
      previewOnly: parsed.positionals[0] === 'open' && env.OPENTV_HOST === 'dsh',
      serverUrl,
      projectsRoot,
      configPath: options.configPath,
      env,
    });

    try {
      let binding: BindingTarget | undefined = output?.binding;
      let writer: LibraryWriter | undefined;
      if (target) {
        const serverDir = client.mode === 'http' ? client.localProjectsDir : undefined;
        const reported = serverDir && isLibraryPath(serverDir, target);
        const location = requireProjectsLocation(env, { projectsRoot: reported ? serverDir : projectsRoot });
        client.checkLocalLibrary(location.dir);
        const localLibrary = reported || isLibraryPath(location.dir, target);
        binding?.assertCurrent?.();
        if (binding && !localLibrary && client.origin && !isStudioEndpoint(client.origin + '/mcp')) {
          // A remote server cannot identify a local project library.
          binding = { filePath: binding.filePath };
        }
        if (localLibrary) {
          writer = new LibraryWriter(location);
          // A listening server already opened this library. Never initialize it again.
          if (reported) identifyLibrary(location.dir);
        }
      }
      const dispatch = () => dispatchCommand(parsed, {
        cwd, binding,
        env: projectsRoot ? { ...env, OPENTV_PROJECTS_DIR: projectsRoot, OPENTV_PROJECTS_DIR_SOURCE: 'explicit' } : env,
        client,
        stdinReader: options.stdinReader,
        writeStderr: chunk => writeAll(process.stderr, chunk),
      });
      const data = writer ? await writer.run(dispatch) : await dispatch();
      const envelope = { ok: true, data };
      const out = quiet
        ? ''
        : human
          ? formatHumanSummary(data) + '\n'
          : JSON.stringify(envelope, null, 2) + '\n';
      return {
        exitCode: CLI_EXIT.OK,
        stdout: out,
        stderr: '',
        payload: envelope,
      };
    } finally {
      await client.close();
    }
  } catch (error) {
    const formatted = formatExitError(error);
    const envelope = {
      ok: false,
      error: {
        code: formatted.code,
        message: formatted.message,
        ...(formatted.hint ? { hint: formatted.hint } : {}),
        ...(formatted.details ? { details: formatted.details } : {}),
      },
    };
    const stdout = human ? '' : JSON.stringify(envelope, null, 2) + '\n';
    const stderr = human
      ? `[opentv] ${formatted.message}${formatted.hint ? `\nHint: ${formatted.hint}` : ''}\n`
      : '';
    return {
      exitCode: formatted.exitCode,
      stdout,
      stderr,
      payload: envelope,
    };
  }
}

function canonicalEntryPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function isDirectCliEntry(
  entryArg: string | undefined = process.argv[1],
  moduleFilename: string = fileURLToPath(import.meta.url),
): boolean {
  if (!entryArg) return false;
  return canonicalEntryPath(entryArg) === canonicalEntryPath(moduleFilename);
}

export async function writeAll(stream: Writable, chunk: string): Promise<void> {
  if (!chunk) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let written = false;
  let drained = false;
  const onDrain = () => {
    drained = true;
    if (written) resolve();
  };
  const onClose = () => reject(new Error('Output stream closed before the write completed'));
  stream.once('error', reject);
  stream.once('close', onClose);
  try {
    // Node may emit drain before the write callback. Wait for both on backpressure.
    const ready = stream.write(chunk, error => {
      if (error) return reject(error);
      written = true;
      if (drained) resolve();
    });
    if (ready) onDrain();
    else stream.once('drain', onDrain);
    await promise;
  } catch (error) {
    // A reader such as `head` can deliberately close its end early.
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error;
  } finally {
    stream.off('error', reject);
    stream.off('close', onClose);
    stream.off('drain', onDrain);
  }
}

if (isDirectCliEntry()) {
  try {
    const result = await runCli(process.argv.slice(2));
    await writeAll(process.stdout, result.stdout);
    await writeAll(process.stderr, result.stderr);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.exitCode = CLI_EXIT.ERROR;
    const msg = error instanceof Error ? error.stack || error.message : String(error);
    await writeAll(process.stderr, `[opentv] fatal error: ${msg}\n`);
  }
}
