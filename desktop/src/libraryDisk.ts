import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { lstat, readFile, rename, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LibraryProblem } from '../../shared/library-contract.ts';
import { isLibraryPath } from '../../server/projects/library-lock.ts';

type Disk = 'fixed' | 'network' | 'removable' | 'cloud' | 'unknown' | 'diskCheck';
const run = promisify(execFile);

// Do not interpolate the selected path into PowerShell source. Check mapped
// drives, reparse points (including cloud placeholders), and USB disks.
const driveCheck = `
$ErrorActionPreference = 'Stop'
$item = Get-Item -Force -LiteralPath $env:OPENTV_PICKED_FOLDER
$drive = [IO.DriveInfo]::new($item.Root.FullName)
if ($drive.DriveType -eq 'Network') { 'network'; exit }
if ($drive.DriveType -ne 'Fixed') { 'removable'; exit }
while ($item) {
  if ($item.Attributes -band 0x401400) { 'cloud'; exit }
  $item = $item.Parent
}
$disk = Get-Partition -DriveLetter $drive.Name[0] | Get-Disk
if (!$disk -or $disk.BusType -eq 'Unknown') { 'unknown' }
elseif ($disk.BusType -in 'USB','SD','MMC','1394') { 'removable' }
elseif ($disk.BusType -in 'iSCSI','Fibre Channel') { 'network' }
else { 'fixed' }`;

export function cloudPath(dir: string, env: NodeJS.ProcessEnv) {
  return /(^|[\\/])(OneDrive(?: - [^\\/]+)?|iCloud Drive|Mobile Documents|CloudStorage|Dropbox(?: \([^)]*\))?|Google Drive|GoogleDrive|Box Sync|SynologyDrive|Nextcloud)([\\/]|$)/i.test(dir)
    || [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].some(root => root && isLibraryPath(root, dir));
}

export function windowsDiskType(stdout: string): Disk {
  const result = stdout.trim();
  if (result === 'fixed' || result === 'network' || result === 'cloud' || result === 'removable' || result === 'unknown') return result;
  return 'diskCheck';
}

export async function diskType(dir: string, env: NodeJS.ProcessEnv): Promise<Disk> {
  const options = { timeout: 8000, windowsHide: true, env: { ...env, OPENTV_PICKED_FOLDER: dir } };
  try {
    if (process.platform === 'win32') {
      const exe = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', driveCheck], options);
      return windowsDiskType(stdout);
    } else if (process.platform === 'darwin') {
      // diskutil accepts a device or mount point, not an arbitrary subfolder.
      const volume = await run('/bin/df', ['-P', dir], options);
      const device = volume.stdout.trim().split('\n').at(-1)?.split(/\s+/)[0];
      if (!device?.startsWith('/dev/disk')) return device?.includes(':') || device?.startsWith('//') ? 'network' : 'unknown';
      const { stdout } = await run('/usr/sbin/diskutil', ['info', '-plist', device], options);
      if (/<key>Internal<\/key>\s*<false\/>|<key>RemovableMedia<\/key>\s*<true\/>/.test(stdout)) return 'removable';
      if (/<key>Internal<\/key>\s*<true\/>/.test(stdout)) return 'fixed';
    } else if (process.platform === 'linux') {
      const { stdout } = await run('/usr/bin/findmnt', ['-n', '-o', 'FSTYPE,SOURCE', '-T', dir], options);
      const [fs, device] = stdout.trim().split(/\s+/);
      if (/^(nfs|cifs|smb|9p|ceph|fuse.sshfs|afs)/i.test(fs)) return 'network';
      if (!device.startsWith('/dev/')) return 'unknown';
      const rows = (await run('/usr/bin/lsblk', ['-snro', 'TYPE,RM,HOTPLUG,TRAN', device.split('[')[0]], options)).stdout;
      if (/\s1\s|usb|mmc/.test(rows)) return 'removable';
      if (/^disk\s+0\s+0/m.test(rows)) return 'fixed';
    }
  } catch {
    return 'diskCheck';
  }
  return 'unknown';
}

export function problem(code: LibraryProblem): never {
  throw Object.assign(new Error('Library check failed'), { problem: code });
}

export function overlaps(a: string, b: string) {
  return isLibraryPath(a, b) || isLibraryPath(b, a);
}

export async function checkDisk(dir: string, env: NodeJS.ProcessEnv, detect = diskType) {
  if (/^(\\\\|\/\/)/.test(dir)) problem('network');
  if (!path.isAbsolute(dir) || path.dirname(dir) === dir) problem('root');
  if (cloudPath(dir, env)) problem('cloud');
  for (let item = dir; item !== path.dirname(item); item = path.dirname(item)) {
    const info = await lstat(item);
    if (!info.isDirectory() || info.isSymbolicLink()) problem('unknown');
  }
  if (process.platform !== 'win32' && (await lstat(dir)).dev !== (await lstat(path.dirname(dir))).dev) problem('root');
  const disk = await detect(dir, env).catch(() => problem('diskCheck'));
  if (disk !== 'fixed') problem(disk);
}

export async function probe(dir: string) {
  const token = randomUUID();
  let file = path.join(dir, '.opentv-probe-' + token);
  try {
    const { bavail, bsize } = await statfs(dir);
    if (!(bavail * bsize > 0)) problem('writable');
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(token);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(file, file + '.check');
      file += '.check';
      if (await readFile(file, 'utf8') !== token) problem('writable');
    } finally {
      await unlink(file);
    }
  } catch {
    problem('writable');
  }
}
