import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { stop } from './migrationTypes.ts';

const run = promisify(execFile);

// Reject offline, encrypted, cloud-only and reparse entries, which Node's lstat omits.
// Alternate streams and extended attributes hold no project data: systems add
// Zone.Identifier and com.apple.provenance to ordinary files. The source keeps them.
const windows = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Inspect($dir) {
  foreach ($name in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
    $flags = [int][IO.File]::GetAttributes($name)
    if ($flags -band 0x445400) { $name; exit }
    if ($flags -band 0x10) { Inspect $name }
  }
}
Inspect $env:OPENTV_PICKED_FOLDER`;

export async function checkAttributes(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  if (process.platform !== 'win32') return;
  let result: string;
  try {
    const shell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    result = (await run(shell, ['-NoProfile', '-NonInteractive', '-Command', windows], {
      windowsHide: true, signal, env: { ...env, OPENTV_PICKED_FOLDER: dir },
    })).stdout;
  } catch {
    stop(signal?.aborted ? 'cancelled' : 'attributes');
  }
  if (result.trim()) stop('attributes', path.relative(dir, result.split(/\r?\n/)[0]));
}
