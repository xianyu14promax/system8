import crypto from 'node:crypto';
import { getDb } from './store.mjs';

export function initAssets() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS acquisitions (
      person_id TEXT NOT NULL,
      pack_name TEXT NOT NULL,
      version TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      note TEXT,
      PRIMARY KEY (person_id, pack_name)
    );
    CREATE TABLE IF NOT EXISTS result_decisions (
      result_id TEXT PRIMARY KEY,
      decision TEXT NOT NULL,
      note TEXT,
      decided_by TEXT NOT NULL,
      decided_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS result_decision_history (
      id TEXT PRIMARY KEY,
      result_id TEXT NOT NULL,
      result_version TEXT NOT NULL DEFAULT '',
      artifact_manifest_sha256 TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL,
      note TEXT,
      scope TEXT NOT NULL DEFAULT '',
      decided_by TEXT NOT NULL,
      decided_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_result_decision_lookup
      ON result_decision_history(result_id, result_version, decided_at);
    CREATE TABLE IF NOT EXISTS experiences (
      id TEXT PRIMARY KEY,
      result_id TEXT,
      person_id TEXT NOT NULL,
      team TEXT NOT NULL,
      visibility TEXT NOT NULL,
      title TEXT NOT NULL,
      lesson TEXT NOT NULL,
      tags TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_experiences_person ON experiences(person_id);
  `);

  // 旧表只有 latest decision，没有版本字段。把旧记录复制进历史表，
  // 标记为 legacy；它们不会匹配任何当前 result_version，因此不会冒充新版本接受。
  const legacy = getDb().prepare(
    'SELECT result_id, decision, note, decided_by, decided_at FROM result_decisions',
  ).all();
  const insertLegacy = getDb().prepare(`
    INSERT OR IGNORE INTO result_decision_history
      (id, result_id, result_version, artifact_manifest_sha256, decision, note, scope, decided_by, decided_at)
    VALUES (?, ?, 'legacy', '', ?, ?, 'legacy', ?, ?)
  `);
  for (const row of legacy) {
    const legacyId = `legacy_${crypto.createHash('sha256').update(String(row.result_id)).digest('hex').slice(0, 32)}`;
    insertLegacy.run(legacyId, row.result_id, row.decision, row.note, row.decided_by, row.decided_at);
  }

  // P3：获取记录需要状态、来源与授权快照；旧行默认视为 active/web。
  const columns = new Set(getDb().prepare('PRAGMA table_info(acquisitions)').all().map((row) => row.name));
  for (const [name, ddl] of [
    ['status', "TEXT NOT NULL DEFAULT 'active'"],
    ['source', "TEXT NOT NULL DEFAULT 'web'"],
    ['granted_permissions', "TEXT NOT NULL DEFAULT '[]'"],
    ['revoked_at', 'TEXT'],
  ]) {
    if (!columns.has(name)) getDb().exec(`ALTER TABLE acquisitions ADD COLUMN ${name} ${ddl}`);
  }
}

function nowIso() {
  return new Date().toISOString();
}

export function acquireCapability(personId, packName, version, note = '', extra = {}) {
  const at = nowIso();
  const granted = JSON.stringify(extra.granted_permissions ?? []);
  const source = String(extra.source ?? 'web');
  getDb().prepare(`
    INSERT INTO acquisitions(person_id, pack_name, version, acquired_at, note, status, source, granted_permissions, revoked_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)
    ON CONFLICT(person_id, pack_name) DO UPDATE SET
      version = excluded.version,
      acquired_at = excluded.acquired_at,
      note = excluded.note,
      status = 'active',
      source = excluded.source,
      granted_permissions = excluded.granted_permissions,
      revoked_at = NULL
  `).run(personId, packName, version, at, note, source, granted);
  return { pack_name: packName, version, acquired_at: at, status: 'active', source, granted_permissions: JSON.parse(granted) };
}

export function releaseCapability(personId, packName) {
  const at = nowIso();
  const info = getDb().prepare(
    "UPDATE acquisitions SET status = 'revoked', revoked_at = ? WHERE person_id = ? AND pack_name = ? AND status = 'active'",
  ).run(at, personId, packName);
  return { removed: info.changes, revoked_at: info.changes ? at : null };
}

export function listAcquisitions(personId) {
  return getDb().prepare(
    `SELECT pack_name, version, acquired_at, note, status, source, granted_permissions, revoked_at
     FROM acquisitions WHERE person_id = ? AND status = 'active' ORDER BY acquired_at DESC`,
  ).all(personId).map((row) => ({
    ...row,
    granted_permissions: parseList(row.granted_permissions),
  }));
}

export function listAcquisitionHistory(personId, packName) {
  return getDb().prepare(
    'SELECT * FROM acquisitions WHERE person_id = ? AND pack_name = ? ORDER BY acquired_at DESC',
  ).all(personId, packName);
}

function parseList(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function setDecision(resultId, decision, note, personId, resultVersion, artifactManifest, scope) {
  const at = nowIso();
  const id = `dec_${crypto.randomBytes(12).toString('hex')}`;
  getDb().prepare(`
    INSERT INTO result_decision_history
      (id, result_id, result_version, artifact_manifest_sha256, decision, note, scope, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, resultId, resultVersion, artifactManifest, decision, note, scope, personId, at);
  return getDecision(resultId, resultVersion);
}

export function getDecision(resultId, resultVersion) {
  return getDb().prepare(`
    SELECT id, result_id, result_version, artifact_manifest_sha256, decision, note, scope, decided_by, decided_at
    FROM result_decision_history
    WHERE result_id = ? AND result_version = ?
    ORDER BY decided_at DESC
    LIMIT 1
  `).get(resultId, resultVersion) ?? null;
}

export function listDecisionHistory(resultId) {
  return getDb().prepare(`
    SELECT id, result_id, result_version, artifact_manifest_sha256, decision, note, scope, decided_by, decided_at
    FROM result_decision_history
    WHERE result_id = ?
    ORDER BY decided_at DESC
  `).all(resultId);
}

export function listDecisionsFor(rows) {
  if (!rows.length) return new Map();
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(',');
  const all = getDb().prepare(`
    SELECT id, result_id, result_version, artifact_manifest_sha256, decision, note, scope, decided_by, decided_at
    FROM result_decision_history
    WHERE result_id IN (${placeholders})
    ORDER BY decided_at DESC
  `).all(...ids);
  const map = new Map();
  for (const row of rows) {
    const found = all.find((item) => item.result_id === row.id && item.result_version === row.version);
    if (found) map.set(row.id, found);
  }
  return map;
}

export function createExperience({ resultId, personId, team, visibility, title, lesson, tags }) {
  const id = `exp_${crypto.randomBytes(8).toString('hex')}`;
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO experiences(id, result_id, person_id, team, visibility, title, lesson, tags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, resultId ?? null, personId, team, visibility, title, lesson, JSON.stringify(tags ?? []), now, now);
  return getExperience(id);
}

export function getExperience(id) {
  const row = getDb().prepare('SELECT * FROM experiences WHERE id = ?').get(id);
  return row ? shapeExperience(row) : null;
}

function shapeExperience(row) {
  let tags = [];
  try {
    tags = JSON.parse(row.tags);
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    result_id: row.result_id,
    person_id: row.person_id,
    team: row.team,
    visibility: row.visibility,
    title: row.title,
    lesson: row.lesson,
    tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listExperiences(reader) {
  const rows = getDb().prepare('SELECT * FROM experiences ORDER BY created_at DESC').all();
  return rows
    .filter((row) => row.person_id === reader.id
      || row.visibility === 'company'
      || (row.visibility === 'team' && row.team === reader.team))
    .map(shapeExperience);
}
