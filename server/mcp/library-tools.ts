import { chmod, lstat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { decode, hash, readBytes, withConfigLock } from '../agent-models/engine/io.ts';
import type { Change } from '../agent-models/engine/transaction.ts';
import { disabledFlag, inspectCliInstallation } from './cli-shim.ts';
import { buildManagedLauncherSource, matchesLauncher, OPENTV_INSTALLER_OWNER, withInstallLock, type OpenTvInstallState } from './hosts.ts';
import { InstallTransaction, jsonText } from './install-transaction.ts';

type Status = 'absent' | 'disabled' | 'explicit' | 'current' | 'updated' | 'modified' | 'failed';
export type LibraryToolsReceipt = { ok: boolean; cli: Status; mcp: Status };

async function cli(home: string, projectsDir: string, changes: Change[]): Promise<Status> {
  if (await readBytes(disabledFlag(home))) return 'disabled';
  const bin = await lstat(path.join(home, 'bin')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (bin && !bin.isDirectory()) return 'modified';
  const installed = await inspectCliInstallation(home);
  if (!installed) {
    for (const name of ['opentv', 'opentv.cmd']) {
      if (await readBytes(path.join(home, 'bin', name))) return 'modified';
    }
    return 'absent';
  }
  const { state, stateFile, bytes, scripts, files } = installed;
  if (scripts.length !== files.length || (files.length === 1 && await readBytes(path.join(home, 'bin', 'opentv.cmd')))) {
    return 'modified';
  }
  if (state.projectsDirMode === 'explicit') return 'explicit';
  if (state.projectsDirMode === 'dynamic' && state.projectsDir === projectsDir) return 'current';
  changes.push(...scripts, { file: stateFile, before: bytes, after: jsonText({ ...state, projectsDir, projectsDirMode: 'dynamic' }) });
  return 'updated';
}

async function mcp(home: string, projectsDir: string, changes: Change[]): Promise<Status> {
  const stateFile = path.join(home, 'install-state.json');
  const file = path.join(home, 'run-mcp.mjs');
  const bytes = await readBytes(stateFile);
  const before = await readBytes(file);
  if (!bytes) return before ? 'modified' : 'absent';
  const state = JSON.parse(decode(bytes)) as OpenTvInstallState;
  if (state.managedBy !== OPENTV_INSTALLER_OWNER || state.launcherPath !== file) return 'modified';
  if (state.autoConnectDisabled) return 'disabled';
  if (!before && !Object.keys(state.hosts).length && !state.preparedHosts?.length) return 'absent';
  if (!before || !matchesLauncher(state, decode(before))) return 'modified';
  if (state.projectsDirMode === 'explicit') return 'explicit';
  if (state.projectsDirMode === 'dynamic' && state.projectsDir === projectsDir) return 'current';
  const next = { ...state, projectsDir, projectsDirMode: 'dynamic' as const };
  const after = buildManagedLauncherSource({ ...next,
    desktopAppVersion: decode(before).includes('OPENTV_APP_VERSION:') ? state.appVersion : undefined });
  changes.push({ file, before, after }, { file: stateFile, before: bytes, after: jsonText({ ...next, launcherHash: hash(after) }) });
  return 'updated';
}

// Refresh existing launchers only. No host discovery, installation, account
// access or changes to external host configurations during a library switch.
export async function syncLibraryTools(home: string, projectsDir: string, env: NodeJS.ProcessEnv): Promise<LibraryToolsReceipt> {
  const result: LibraryToolsReceipt = { ok: false, cli: 'failed', mcp: 'failed' };
  const user = env.HOME || env.USERPROFILE || os.homedir();
  const cliLock = path.basename(home) === '.opentv' ? path.dirname(home) : home;
  async function sync() {
    const changes: Change[] = [];
    result.cli = await cli(home, projectsDir, changes);
    result.mcp = await mcp(home, projectsDir, changes);
    if (result.cli === 'modified' || result.mcp === 'modified') return;
    if (changes.length) {
      const tx = new InstallTransaction(home);
      const changed = changes.filter(c => !c.before?.equals(Buffer.from(c.after!)));
      await tx.commit({}, {}, changed.map(c => ({ ...c, private: true })), async () => {
        for (const { file, after } of changes) {
          if (!(await readBytes(file))?.equals(Buffer.from(after!))) return false;
        }
        return true;
      });
    }
    if (process.platform !== 'win32' && (result.cli === 'updated' || result.cli === 'current')) {
      const posix = path.join(home, 'bin', 'opentv');
      if (!((await lstat(posix)).mode & 0o100)) await chmod(posix, 0o755);
    }
    result.ok = true;
  }
  try {
    await withInstallLock({ home, env }, () => path.relative(user, cliLock) === ''
      ? sync() : withConfigLock(cliLock, sync));
  } catch {
    // Keep the receipt bounded. Files and exceptions can contain user paths.
    result.ok = false;
    if (result.cli === 'current') result.cli = 'failed';
  }
  if (!result.ok) {
    if (result.cli === 'updated') result.cli = 'failed';
    if (result.mcp === 'updated') result.mcp = 'failed';
  }
  return result;
}
