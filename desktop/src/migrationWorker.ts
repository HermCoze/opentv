import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { identifyLibrary } from '../../server/projects/library-lock.ts';
import { ProjectSchemaError } from '../../server/projects/schema.ts';
import { readRegistry } from '../../server/projects/listing.ts';
import { overlaps } from './libraryDisk.ts';
import { identity, regular, rewrite, safeName, stream, syncDirectory, validateDocuments, version } from './migrationFiles.ts';
import { issue, stop, type Phase, type Plan, type Root, type Run } from './migrationTypes.ts';

const { action, op, journal, cancelled } = workerData as Run;
const { source, target } = op;
const plan: Plan = { id: op.id, from: source.path, to: target.path, bytes: 0, files: 0,
  required: 0, free: 0, projects: 0, links: 0, conflicts: [], problems: [] };
// Root metadata already present at selection belongs to the destination, never to this job.
const preserved = new Map(Object.entries(op.metadata ?? {}));
const reserved = new Set([...preserved.keys()].map(name => name.toLowerCase()));
let phase: Phase = 'planning';
let bytes = 0;
let reused = 0;
let last = 0;
function check() {
  if (Atomics.load(cancelled, 0)) stop('cancelled');
}
function progress(delta: number, next?: Phase) {
  if (next) {
    phase = next;
    bytes = 0;
  }
  bytes += delta;
  if (next || performance.now() - last >= 100) {
    last = performance.now();
    const total = phase === 'verifying' ? op.bytes * 2 : op.bytes || plan.bytes;
    parentPort!.postMessage({ progress: { phase, bytes, reused, total } });
  }
}

function checkRoot(root: Root) {
  const current = identifyLibrary(root.path);
  if (root.volumeId !== current.volumeId || root.id !== current.id || root.path !== current.path) stop('replaced');
}

function report(error: unknown, rel: string) {
  if (plan.problems.length < 100) plan.problems.push(issue(error, rel));
  else if (plan.problems.length === 100) plan.problems.push({ code: 'moreProblems' });
}

function inspect(rel: string, work: () => void) {
  check();
  try {
    work();
  } catch (error) {
    const problem = error instanceof ProjectSchemaError ? { code: 'schema' } : error;
    if (action !== 'plan') throw issue(problem, rel);
    report(problem, rel);
  }
}

function walk(root: Root, visit: (rel: string, s: fs.BigIntStats) => void, dir = '') {
  checkRoot(root);
  let skipped = 0;
  const handle = fs.opendirSync(path.join(root.path, dir));
  try {
    for (let entry; (entry = handle.readSync());) {
      const rel = dir ? dir + '/' + entry.name : entry.name;
      inspect(rel, () => {
        safeName(entry.name, path.join(target.path, rel));
        const s = fs.lstatSync(path.join(root.path, rel), { bigint: true });
        regular(s, root.volumeId);
        if (root === target && preserved.has(rel)) {
          if (!s.isFile() || version(s) !== preserved.get(rel)) stop('changed');
          skipped++;
          return;
        }
        visit(rel, s);
        if (s.isDirectory()) walk(root, visit, rel);
      });
    }
  } finally { handle.closeSync(); }
  if (root === target && !dir && skipped !== preserved.size) stop('changed');
}

function digest(rows: Iterable<Record<string, unknown>>) {
  const hash = createHash('sha256');
  for (const row of rows) hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

async function scan(db: DatabaseSync) {
  const { bsize, bavail } = fs.statfsSync(target.path);
  plan.free = bsize * bavail;
  plan.required = 1024 * 1024;
  db.exec(`CREATE TEMP TABLE files(rel TEXT PRIMARY KEY, dir INTEGER, stamp TEXT, size INTEGER, folded TEXT UNIQUE);
    CREATE TEMP TABLE links(id TEXT PRIMARY KEY)`);
  const add = db.prepare('INSERT INTO files VALUES (?,?,?,?,?)');
  const collision = db.prepare('SELECT 1 FROM files WHERE folded=?');
  walk(source, (rel, s) => {
    if (rel === '.users') stop('hosted');
    if (s.isDirectory() && rel === '.linked-projects.json') stop('registry');
    const file = path.join(source.path, rel);
    fs.accessSync(file, fs.constants.R_OK);
    if (process.platform !== 'win32' && !(s.mode & 0o400n)) stop('unreadable');
    if (process.platform !== 'win32' && s.isDirectory() && (s.mode & 0o700n) !== 0o700n) stop('permissions');
    const size = s.isDirectory() ? 0 : Number(s.size);
    const folded = rel.normalize().toLowerCase();
    if (collision.get(folded)) stop('nameCollision');
    add.run(rel, Number(s.isDirectory()), version(s), size, folded);
    if (reserved.has(folded)) {
      if (!s.isFile()) stop('nameCollision');
      plan.conflicts.push(rel);
      return;
    }
    plan.required += Math.max(1, Math.ceil(size / bsize)) * bsize + 1024;
    if (!s.isDirectory()) {
      if (path.basename(rel) === '.opentv.json') rewrite(op, rel);
      plan.bytes += size;
      plan.files++;
      if (/^[^.][^/]*\/project\.json$/.test(rel)) plan.projects++;
    }
  });
  if (db.prepare("SELECT 1 FROM files WHERE rel='.linked-projects.json' AND dir=0").get()) {
    const project = db.prepare('SELECT 1 FROM files WHERE rel=?');
    const addLink = db.prepare('INSERT INTO links VALUES (?)');
    const records = await readRegistry(path.join(source.path, '.linked-projects.json'),
      id => typeof id === 'string' && /^[\w-]+$/.test(id), () => stop('registry', '.linked-projects.json'));
    for (const { id, rootDir } of records) {
      if (overlaps(rootDir, source.path) || overlaps(rootDir, target.path) ||
          project.get(id + '/project.json')) stop('registry', '.linked-projects.json');
      addLink.run(id);
      plan.links++;
    }
  }
  validateDocuments(db, op, inspect);
  const stamp = digest(db.prepare('SELECT rel,stamp FROM files ORDER BY rel').iterate());
  if (action === 'plan' && plan.required > plan.free) plan.problems.push({ code: 'ENOSPC' });
  return stamp;
}

function assertOwned(lookup: StatementSync, rel: string, stat: fs.BigIntStats) {
  regular(stat, target.volumeId);
  const row = lookup.get(rel);
  if (!row || row.owner !== identity(stat) || !!row.dir !== stat.isDirectory()) stop('unowned', rel);
  return row;
}

function parentOwned(lookup: StatementSync, rel: string) {
  checkRoot(target);
  for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
    assertOwned(lookup, dir, fs.lstatSync(path.join(target.path, dir), { bigint: true }));
  }
}

// A crash can leave an owned inode without a digest. Keep it if someone edited the partial file.
function checkPartial(rel: string, size: number) {
  if (!size) return;
  const file = path.join(source.path, rel);
  regular(fs.lstatSync(file, { bigint: true }), source.volumeId);
  const data = rewrite(op, rel);
  const expected = data ? createHash('sha256').update(data.subarray(0, size)).digest('hex')
    : stream(file, check, undefined, undefined, size);
  if (stream(path.join(target.path, rel), check) !== expected) stop('changed');
}

function removeOwned(ownership: StatementSync, rel: string, before: fs.BigIntStats) {
  parentOwned(ownership, rel);
  const dest = path.join(target.path, rel);
  const current = fs.lstatSync(dest, { bigint: true });
  assertOwned(ownership, rel, current);
  if (version(before) !== version(current)) stop('changed');
  fs.unlinkSync(dest);
}

function checkOriginal(rel: string, original: unknown) {
  // A partial receipt has no copy-time source digest. A matching prefix alone cannot prove the original survived.
  if (!original) stop('unverified');
  checkRoot(source);
  for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
    const parent = fs.lstatSync(path.join(source.path, dir), { bigint: true });
    regular(parent, source.volumeId);
    if (!parent.isDirectory()) stop('changed');
  }
  const file = path.join(source.path, rel);
  const before = fs.lstatSync(file, { bigint: true });
  regular(before, source.volumeId);
  if (!before.isFile() || stream(file, check) !== original ||
      version(fs.lstatSync(file, { bigint: true })) !== version(before)) stop('changed');
}

function checkProject(ownership: StatementSync, dir: string) {
  const rel = dir + '/project.json';
  parentOwned(ownership, rel);
  const file = path.join(target.path, rel);
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    if (ownership.get(rel)) stop('missing');
    return;
  }
  const receipt = assertOwned(ownership, rel, stat);
  if (!stat.isFile() || !receipt.hash || stream(file, check) !== receipt.hash) stop('changed');
  checkOriginal(rel, receipt.original);
}

function abandon(db: DatabaseSync) {
  const ownership = db.prepare('SELECT * FROM owned WHERE rel=?');
  progress(0, 'abandoning');
  // Check project ownership before touching any sibling, including files sorted after project.json.
  let group: string | undefined;
  let keep = false;
  const rows = db.prepare(`SELECT *, substr(rel, 1, instr(rel || '/', '/') - 1) AS folder
    FROM owned ORDER BY folder, rel DESC`);
  for (const row of rows.iterate()) {
    check();
    const rel = String(row.rel);
    const dest = path.join(target.path, rel);
    if (group !== row.folder) {
      group = String(row.folder);
      keep = false;
      if (row.dir || group !== rel) {
        try { checkProject(ownership, group); }
        catch (error) {
          report(error, group + '/project.json');
          keep = true;
        }
      }
    }
    if (keep) continue;
    try {
      parentOwned(ownership, rel);
      const s = fs.lstatSync(dest, { bigint: true, throwIfNoEntry: false });
      if (!s) continue;
      assertOwned(ownership, rel, s);
      if (row.dir) fs.rmdirSync(dest);
      else {
        if (!row.hash) stop('unverified');
        if (stream(dest, check) !== row.hash) stop('changed');
        checkOriginal(rel, row.original);
        removeOwned(ownership, rel, s);
      }
    } catch (error) { report(error, rel); }
  }
}

function copy(db: DatabaseSync) {
  const ownership = db.prepare('SELECT * FROM owned WHERE rel=?');
  progress(0, 'copying');
  const { bsize } = fs.statfsSync(target.path);
  let remaining = plan.required;
  walk(target, (rel, stat) => {
    const receipt = assertOwned(ownership, rel, stat);
    if (receipt.hash || receipt.dir) {
      const size = receipt.dir ? 0 : Number(stat.size);
      remaining -= Math.max(1, Math.ceil(size / bsize)) * bsize + 1024;
    } else {
      // Release only an owned, byte-matching prefix. Measure actual free space
      // afterwards, since a sparse file may release less than its logical size.
      checkPartial(rel, Number(stat.size));
      removeOwned(ownership, rel, stat);
    }
  });
  if (remaining > fs.statfsSync(target.path).bavail * bsize) stop('ENOSPC');
  const claim = db.prepare('INSERT OR REPLACE INTO owned(rel,dir,owner) VALUES (?,?,?)');
  const done = db.prepare('UPDATE owned SET original=?, hash=?, owner=? WHERE rel=?');
  for (const row of db.prepare('SELECT * FROM files ORDER BY rel').iterate()) {
    const rel = String(row.rel);
    if (plan.conflicts.includes(rel)) continue;
    inspect(rel, () => {
      checkRoot(source);
      const file = path.join(source.path, rel);
      const dest = path.join(target.path, rel);
      const s = fs.lstatSync(file, { bigint: true });
      if (version(s) !== row.stamp) stop('changed');
      parentOwned(ownership, rel);
      const existing = fs.lstatSync(dest, { bigint: true, throwIfNoEntry: false });
      if (existing) {
        const receipt = assertOwned(ownership, rel, existing);
        if (row.dir) return;
        if (receipt.hash) {
          if (stream(dest, check) !== receipt.hash || stream(file, check) !== receipt.original) stop('changed');
          reused += Number(s.size);
          progress(Number(s.size));
          return;
        }
        stop('changed');
      }
      if (row.dir) {
        fs.mkdirSync(dest, { mode: 0o700 });
        claim.run(rel, 1, identity(fs.lstatSync(dest, { bigint: true })));
      } else {
        const data = rewrite(op, rel);
        const fd = fs.openSync(dest, 'wx', 0o600);
        try {
          claim.run(rel, 0, identity(fs.fstatSync(fd, { bigint: true })));
          const original = stream(file, check, data ? undefined : fd, progress);
          if (data) fs.writeFileSync(fd, data);
          if (process.platform !== 'win32') fs.fchmodSync(fd, Number(s.mode & 0o777n));
          fs.futimesSync(fd, s.atime, s.mtime);
          fs.fsyncSync(fd);
          done.run(original, data ? createHash('sha256').update(data).digest('hex') : original,
            identity(fs.fstatSync(fd, { bigint: true })), rel);
        } finally { fs.closeSync(fd); }
      }
      syncDirectory(path.dirname(dest));
    });
  }
  for (const row of db.prepare('SELECT rel FROM files WHERE dir=1 ORDER BY rel DESC').iterate()) {
    check();
    const rel = String(row.rel);
    const dest = path.join(target.path, rel);
    parentOwned(ownership, rel);
    assertOwned(ownership, rel, fs.lstatSync(dest, { bigint: true }));
    const s = fs.lstatSync(path.join(source.path, rel), { bigint: true });
    if (!s.isDirectory()) stop('changed', rel);
    if (process.platform !== 'win32') fs.chmodSync(dest, Number(s.mode & 0o777n));
    fs.utimesSync(dest, s.atime, s.mtime);
    syncDirectory(dest);
  }
}

function verify(db: DatabaseSync) {
  const ownership = db.prepare('SELECT * FROM owned WHERE rel=?');
  progress(0, 'verifying');
  const lookup = db.prepare('SELECT * FROM files LEFT JOIN owned USING(rel) WHERE rel=?');
  const total = db.prepare('SELECT count(*) AS n FROM files').get()!.n;
  db.exec('CREATE TEMP TABLE checked(rel TEXT PRIMARY KEY, stamp TEXT)');
  const record = db.prepare('INSERT INTO checked VALUES (?,?)');
  let seen = 0;
  walk(target, (rel, stat) => {
    const receipt = assertOwned(ownership, rel, stat);
    const file = path.join(target.path, rel);
    if (!stat.isDirectory() && action !== 'check' && stream(file, check, undefined, progress) !== receipt.hash) stop('corrupt');
    if (version(fs.lstatSync(file, { bigint: true })) !== version(stat)) stop('changed');
    record.run(rel, version(stat));
    seen++;
  });
  if (seen + plan.conflicts.length !== total) stop('missing');
  seen = 0;
  walk(source, (rel, stat) => {
    const row = lookup.get(rel);
    if (!row || row.stamp !== version(stat)) stop('changed');
    const file = path.join(source.path, rel);
    if (!plan.conflicts.includes(rel) && !stat.isDirectory() && action === 'copy' && stream(file, check, undefined, progress) !== row.original) stop('changed');
    if (version(fs.lstatSync(file, { bigint: true })) !== row.stamp) stop('changed');
    seen++;
  });
  if (seen !== total) stop('changed');
  return digest(db.prepare('SELECT * FROM checked ORDER BY rel').iterate());
}

async function run() {
  const db = new DatabaseSync(journal ?? '');
  let stamp = '';
  try {
    db.exec('PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; PRAGMA synchronous=FULL');
    if (journal && action !== 'check' && action !== 'reopen') {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS owned(rel TEXT PRIMARY KEY, dir INTEGER, owner TEXT, original TEXT, hash TEXT)');
    }
    if (action === 'abandon') abandon(db);
    else {
      progress(0, 'planning');
      stamp = await scan(db);
      if (action !== 'plan') {
        if (stamp !== op.stamp) stop('changed');
        if (action === 'copy') copy(db);
        stamp = verify(db);
      }
    }
  } finally { db.close(); }
  return { plan, stamp, reused };
}

run().then(result => parentPort!.postMessage({ result }), error => parentPort!.postMessage({ problem: issue(error) }));
