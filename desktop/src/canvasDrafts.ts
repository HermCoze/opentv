import { dirname, join, relative } from 'node:path';
import type { ProjectsLocation } from '../../server/projects/location.ts';
import { DatabaseSync } from 'node:sqlite';
import {
  draftRetention, maxDraftBytes, maxDrafts, type DraftKey, type DraftRequest, type DraftResponse,
} from '../../shared/canvas-drafts.ts';

function validPart(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 32768 && !value.includes('\0');
}

// Only the trusted main window can reach this store. Keep the database under
// the application profile, independent of the sidecar's transient HTTP port.
export function openDrafts(filename: string, location?: ProjectsLocation) {
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS drafts (
    slot TEXT PRIMARY KEY, scope TEXT NOT NULL, saved INTEGER NOT NULL,
    payload TEXT NOT NULL, writeId TEXT NOT NULL
  )`);
  // Keep the original five-column table readable by earlier builds. Ownership
  // follows the verified directory identity, including for linked projects.
  db.exec(`CREATE TABLE IF NOT EXISTS owners (
    slot TEXT PRIMARY KEY, library TEXT, folder TEXT NOT NULL, revision INTEGER NOT NULL
  )`);
  const identity = (id?: string, volume?: string) => id && volume ? JSON.stringify([id, volume]) : null;
  // Older preferences may lack identity fields. Own their drafts by path, so
  // another folder can never adopt or expire them.
  const byPath = (dir: string) => JSON.stringify(['path', dir]);
  const active = identity(location?.activeId, location?.volumeId) ?? (location ? byPath(location.dir) : null);
  const bind = db.prepare('INSERT OR REPLACE INTO owners VALUES (?, ?, ?, ?)');
  const inactive = db.prepare('SELECT 1 FROM owners WHERE slot = ? AND library IS NOT ?');
  function checkOwner(slot: string) {
    if (location && inactive.get(slot, active)) throw new Error('Draft belongs to another project folder');
  }
  const unbind = db.prepare('DELETE FROM owners WHERE slot = ?');
  const remove = db.prepare('DELETE FROM drafts WHERE slot = ?');
  const claim = db.prepare('UPDATE OR IGNORE drafts SET slot = ? WHERE slot = ?');
  const put = db.prepare('INSERT OR REPLACE INTO drafts VALUES (?, ?, ?, ?, ?)');
  const purge = db.prepare('DELETE FROM owners WHERE slot NOT IN (SELECT slot FROM drafts)');
  const visible = location ? 'slot IN (SELECT slot FROM owners WHERE library IS ?)' : '1';
  const args = location ? [active] : [];
  const expire = db.prepare('DELETE FROM drafts WHERE saved < ? AND ' + visible);
  const newest = 'SELECT rowid FROM drafts WHERE scope = ? AND ' + visible + ' ORDER BY saved DESC, rowid DESC LIMIT ?';
  const trim = db.prepare('DELETE FROM drafts WHERE scope = ? AND ' + visible + ' AND rowid NOT IN (' + newest + ')');
  const list = db.prepare('SELECT slot FROM drafts WHERE rowid IN (' + newest + ') ORDER BY saved DESC, rowid DESC');
  const read = db.prepare('SELECT payload, writeId FROM drafts WHERE slot = ? AND saved >= ? AND ' + visible);

  function remember(slot: string) {
    if (location) bind.run(slot, active, location.dir, location.revision);
  }
  if (location) {
    db.exec('BEGIN IMMEDIATE');
    try {
      purge.run();
      const resume = db.prepare('UPDATE drafts SET slot = ?, saved = ? WHERE slot = ?');
      for (const row of db.prepare('SELECT slot, library, folder, revision FROM drafts LEFT JOIN owners USING(slot)').all()) {
        const slot = String(row.slot);
        const key = JSON.parse(slot) as DraftKey;
        const folder = String(row.folder ?? dirname(key[1]));
        const known = location.knownRoots.find(root => relative(root.path, folder) === '');
        const saved = row.library ?? null;
        const pathOnly = saved === null || saved === byPath(folder);
        // Drafts from builds without ownership still belong to a registered folder.
        const other = identity(known?.id, known?.volumeId) ?? saved ?? (known ? byPath(folder) : null);
        const owner = !pathOnly ? String(saved) : relative(location.dir, folder) === '' ? active : other;
        if (owner && owner !== active && owner !== byPath(location.dir)) {
          if (owner !== saved) bind.run(slot, owner, folder, -1);
          continue;
        }
        if (row.library && (row.library !== active || row.revision !== location.revision || folder !== location.dir)) {
          // A verified return starts a fresh retention period. Remap only
          // managed children. External linked paths stay exactly as saved.
          if (relative(join(folder, key[2]), key[1]) === '') key[1] = join(location.dir, key[2]);
          const next = JSON.stringify(key);
          resume.run(next, Date.now(), slot);
          unbind.run(slot);
          remember(next);
        } else if (!row.library) remember(slot);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }

  function run(request: DraftRequest): DraftResponse {
    const now = Date.now();
    const cutoff = now - draftRetention;
    if (request.action === 'list') {
      if (!validPart(request.scope)) throw new Error('Invalid draft scope');
      expire.run(cutoff, ...args);
      const rows = list.all(request.scope, ...args, maxDrafts);
      return { keys: rows.map(row => JSON.parse(String(row.slot)) as DraftKey) };
    }
    const { key } = request;
    if (!Array.isArray(key) || key.length !== 5 || !Array.from(key).every(validPart)) throw new Error('Invalid draft key');
    const slot = JSON.stringify(key);
    switch (request.action) {
      case 'read': {
        const row = read.get(slot, cutoff, ...args);
        return row ? { payload: String(row.payload), writeId: String(row.writeId) } : {};
      }
      case 'remove':
        checkOwner(slot);
        remove.run(slot);
        unbind.run(slot);
        break;
      case 'claim':
        if (!validPart(request.writer)) throw new Error('Invalid writer');
        if (request.writer === key[4]) break;
        // A previous recovery may already have published a newer target.
        // Move the orphan or consume only its source, never overwrite the target.
        db.exec('BEGIN IMMEDIATE');
        try {
          const next = JSON.stringify([...key.slice(0, 4), request.writer]);
          checkOwner(slot);
          checkOwner(next);
          if (claim.run(next, slot).changes) remember(next);
          unbind.run(slot);
          remove.run(slot);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        break;
      case 'put':
        if (typeof request.payload !== 'string' || Buffer.byteLength(request.payload) > maxDraftBytes ||
            !validPart(request.writeId)) throw new Error('Invalid canvas draft');
        db.exec('BEGIN IMMEDIATE');
        try {
          expire.run(cutoff, ...args);
          checkOwner(slot);
          put.run(slot, key[0], now, request.payload, request.writeId);
          remember(slot);
          trim.run(key[0], ...args, key[0], ...args, maxDrafts);
          purge.run();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        break;
      default:
        throw new Error('Unknown draft action');
    }
    return {};
  }
  const hasDrafts = () => !!db.prepare('SELECT 1 FROM drafts WHERE saved >= ? AND ' + visible + ' LIMIT 1')
    .get(Date.now() - draftRetention, ...args);
  function draftDirs() {
    return db.prepare('SELECT DISTINCT folder FROM owners JOIN drafts USING(slot) WHERE library IS NOT ? OR saved >= ?')
      .all(active, Date.now() - draftRetention).map(row => String(row.folder));
  }
  return { run, hasDrafts, draftDirs, close: () => db.close() };
}

export function desktopDrafts(profile: string, environment: string, location?: ProjectsLocation) {
  return openDrafts(join(profile, 'canvas-drafts-' + environment + '.sqlite'), location);
}
