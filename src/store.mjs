import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, RESULTS_DIR } from './paths.mjs';
import { sha256 } from './auth.mjs';
import { normalizeFileName, normalizeRunId, resolveRunDir, resolveWithin } from './safe-paths.mjs';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(RESULTS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS memory (
    person_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (person_id, key)
  );
  CREATE TABLE IF NOT EXISTS results (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    task TEXT NOT NULL,
    agent TEXT NOT NULL,
    visibility TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_results_person ON results(person_id);
  CREATE INDEX IF NOT EXISTS idx_results_run_id ON results(run_id);
  CREATE INDEX IF NOT EXISTS idx_results_run_id_nocase ON results(run_id COLLATE NOCASE);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_results_person_run ON results(person_id, run_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_results_person_run_nocase ON results(person_id, run_id COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS kb_docs (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    visibility TEXT NOT NULL,
    team TEXT,
    owner TEXT,
    collection TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kb_chunks (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    heading TEXT,
    body TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    token_count INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
    chunk_id UNINDEXED,
    doc_id UNINDEXED,
    title,
    body,
    tokenize='trigram'
  );
  CREATE TABLE IF NOT EXISTS kb_vectors (
    chunk_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    vector TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    scopes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT,
    use_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id TEXT,
    token_id TEXT,
    tool TEXT NOT NULL,
    ok INTEGER NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  );
`);

export function getDb() {
  return db;
}


export function memoryRead(personId, key) {
  if (key) {
    return db.prepare(
      'SELECT key, value, updated_at FROM memory WHERE person_id = ? AND key = ?',
    ).get(personId, key) ?? null;
  }
  return db.prepare(
    'SELECT key, value, updated_at FROM memory WHERE person_id = ? ORDER BY key',
  ).all(personId);
}

export function memoryWrite(personId, key, value) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO memory(person_id, key, value, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(person_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(personId, key, value, now);
  return { key, updated_at: now };
}

function safeName(value) {
  return normalizeFileName(value, '产物文件名');
}

/**
 * 结果包落盘：
 * - 元数据进 SQLite，方便按人/可见范围查；
 * - 文本产物写进 data/results/<person>/<run_id>/，带 sha256；
 * - 二进制/大文件由员工侧 CLI 先打包，这里只收 manifest 和文本。
 */
export function syncResult(person, input) {
  const runId = normalizeRunId(input.run_id);
  const visibility = input.visibility ?? 'private';
  if (!['private', 'team', 'company'].includes(visibility)) {
    throw new Error('visibility must be private, team, or company');
  }

  const dir = resolveRunDir(person.id, runId);
  const artifacts = [];
  for (const item of input.artifacts ?? []) {
    const name = safeName(item.name);
    const record = {
      name,
      sha256: item.sha256 ?? null,
      size: item.size ?? null,
      kind: item.content ? 'text' : 'reference',
    };
    if (typeof item.content === 'string') {
      if (Buffer.byteLength(item.content, 'utf8') > 1_000_000) {
        throw new Error(`artifact ${name} is over 1MB; use capcloud CLI for large files`);
      }
      fs.mkdirSync(dir, { recursive: true });
      const target = resolveWithin(dir, name, '产物文件名');
      fs.writeFileSync(target, item.content, 'utf8');
      record.sha256 = sha256(item.content);
      record.size = Buffer.byteLength(item.content, 'utf8');
      record.path = path.relative(RESULTS_DIR, target).replaceAll('\\', '/');
    }
    artifacts.push(record);
  }

  const payload = {
    run_id: runId,
    person_id: person.id,
    person_name: person.name,
    team: person.team,
    task: input.task,
    agent: input.agent,
    summary: input.summary ?? '',
    capability_pack: input.capability_pack ?? 'solo-to-team@0.2.0',
    artifacts,
    acceptance: input.acceptance ?? { status: 'not_run', checklist: [] },
    visibility,
    notes: input.notes ?? '',
    finished_at: input.finished_at ?? new Date().toISOString(),
  };

  const id = `${person.id}:${runId}`;
  recordResult(person, payload);
  return { id, run_id: runId, visibility, artifacts, path: `data/results/${person.id}/${runId}` };
}

export function recordResult(person, payload) {
  payload.run_id = normalizeRunId(payload.run_id);
  const id = `${person.id}:${payload.run_id}`;
  db.prepare(`
    INSERT INTO results(id, person_id, run_id, task, agent, visibility, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      task = excluded.task,
      agent = excluded.agent,
      visibility = excluded.visibility,
      payload = excluded.payload,
      created_at = excluded.created_at
  `).run(
    id,
    person.id,
    payload.run_id,
    payload.task,
    payload.agent,
    payload.visibility,
    JSON.stringify(payload),
    new Date().toISOString(),
  );
  return id;
}

/**
 * 结果版本只由可验证的内容字段决定，不依赖读取时间。
 * 同一 run_id 重传、产物变化、验收自报变化、共享范围变化都会产生新版本。
 */
export function resultVersion(payload) {
  const artifacts = Array.isArray(payload?.artifacts)
    ? payload.artifacts.map((item) => ({
      name: item.name ?? '',
      sha256: item.sha256 ?? null,
      size: item.size ?? null,
      path: item.path ?? null,
    }))
    : [];
  return sha256(JSON.stringify({
    run_id: payload?.run_id ?? '',
    person_id: payload?.person_id ?? '',
    task: payload?.task ?? '',
    agent: payload?.agent ?? '',
    summary: payload?.summary ?? '',
    capability_pack: payload?.capability_pack ?? '',
    artifacts,
    manifest_sha256: payload?.manifest_sha256 ?? null,
    acceptance: payload?.acceptance ?? null,
    visibility: payload?.visibility ?? '',
    notes: payload?.notes ?? '',
    finished_at: payload?.finished_at ?? '',
  }));
}

export function artifactManifestSha256(payload) {
  const artifacts = Array.isArray(payload?.artifacts)
    ? payload.artifacts.map((item) => ({
      name: item.name ?? '',
      sha256: item.sha256 ?? null,
      size: item.size ?? null,
      path: item.path ?? null,
    }))
    : [];
  return sha256(JSON.stringify(artifacts));
}

function parsePayload(row) {
  try {
    return typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload ?? {});
  } catch {
    return {};
  }
}

function visibleTo(reader, row) {
  if (row.person_id === reader.id) return true;
  if (row.visibility === 'company') return true;
  if (row.visibility === 'team') {
    return parsePayload(row).team === reader.team;
  }
  return false;
}

function lower(value) {
  return String(value ?? '').toLowerCase();
}

function matchRank(row, payload, query) {
  if (!query) return 0;
  const runId = lower(row.run_id);
  if (runId === query) return 0;
  const haystack = lower(`${row.run_id} ${row.task} ${row.agent} ${payload.summary ?? ''}`);
  if (haystack.includes(query)) return 1;
  return -1;
}

export function searchResults(reader, query = '', limit = 10) {
  const q = lower(String(query ?? '').trim());
  const columns = 'id, person_id, run_id, task, agent, visibility, payload, created_at';
  const project = (row) => ({
    id: row.id,
    person_id: row.person_id,
    run_id: row.run_id,
    task: row.task,
    agent: row.agent,
    visibility: row.visibility,
    created_at: row.created_at,
    capability_pack: parsePayload(row).capability_pack ?? '',
    summary: parsePayload(row).summary ?? '',
    acceptance: parsePayload(row).acceptance ?? null,
    artifacts: parsePayload(row).artifacts ?? [],
    version: resultVersion(parsePayload(row)),
  });

  // Exact identifier lookup: use the run_id index instead of scanning every row.
  // A non-identifier query (spaces, CJK, punctuation outside the run_id charset)
  // still goes through the full lexical path below.
  if (q && /^[a-z0-9._-]{1,80}$/.test(q)) {
    const exact = db.prepare(
      `SELECT ${columns} FROM results WHERE run_id = ? COLLATE NOCASE ORDER BY created_at DESC`,
    ).all(q).filter((row) => visibleTo(reader, row));
    if (exact.length > 0) return exact.slice(0, limit).map(project);
  }

  const rows = db.prepare(
    `SELECT ${columns} FROM results ORDER BY created_at DESC`,
  ).all();
  const ranked = rows
    .filter((row) => visibleTo(reader, row))
    .map((row, index) => ({ row, index, rank: matchRank(row, parsePayload(row), q) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.row);

  return ranked.map(project);
}

function projectSummary(row) {
  const payload = parsePayload(row);
  return {
    id: row.id,
    person_id: row.person_id,
    person_name: payload.person_name ?? '',
    team: payload.team ?? '',
    run_id: row.run_id,
    task: row.task,
    agent: row.agent,
    visibility: row.visibility,
    created_at: row.created_at,
    finished_at: payload.finished_at ?? '',
    capability_pack: payload.capability_pack ?? '',
    summary: payload.summary ?? '',
    notes: payload.notes ?? '',
    acceptance: payload.acceptance ?? null,
    artifact_count: Array.isArray(payload.artifacts) ? payload.artifacts.length : 0,
    has_manifest: Boolean(payload.manifest_sha256),
    version: resultVersion(payload),
    artifact_manifest_sha256: artifactManifestSha256(payload),
  };
}

/**
 * 交付列表：真实 DB 行 + ACL 过滤 + 业务字段筛选。数据量小，筛选在内存里做，
 * 但可见性过滤与"只有用户主动同步的数据"这条规则由 visibleTo 统一执行。
 */
export function listResults(reader, options = {}) {
  const q = lower(String(options.query ?? '').trim());
  const acceptance = String(options.acceptance ?? '').trim();
  const visibility = String(options.visibility ?? '').trim();
  const limit = Math.min(Math.max(Number(options.limit ?? 50), 1), 100);
  const offset = Math.max(Number(options.offset ?? 0), 0);

  const rows = db.prepare(
    'SELECT id, person_id, run_id, task, agent, visibility, payload, created_at FROM results ORDER BY created_at DESC',
  ).all();

  const filtered = rows.filter((row) => {
    if (!visibleTo(reader, row)) return false;
    const payload = parsePayload(row);
    if (visibility && row.visibility !== visibility) return false;
    if (acceptance && (payload.acceptance?.status ?? 'not_run') !== acceptance) return false;
    if (!q) return true;
    const haystack = lower(`${row.run_id} ${row.task} ${row.agent} ${payload.summary ?? ''} ${payload.capability_pack ?? ''} ${payload.person_name ?? ''}`);
    return haystack.includes(q);
  });

  return {
    total: filtered.length,
    limit,
    offset,
    items: filtered.slice(offset, offset + limit).map(projectSummary),
  };
}

export function getResult(reader, id) {
  const row = db.prepare(
    'SELECT id, person_id, run_id, task, agent, visibility, payload, created_at FROM results WHERE id = ?',
  ).get(String(id));
  if (!row || !visibleTo(reader, row)) return null;
  return {
    ...projectSummary(row),
    payload: parsePayload(row),
  };
}

export function resultStats(reader) {
  const rows = db.prepare('SELECT id, person_id, visibility, payload, created_at FROM results').all()
    .filter((row) => visibleTo(reader, row));
  const stats = {
    total: rows.length,
    owned: 0,
    team_shared: 0,
    company_shared: 0,
    acceptance_pass: 0,
    acceptance_fail: 0,
    acceptance_not_run: 0,
    last_sync_at: '',
  };
  for (const row of rows) {
    const payload = parsePayload(row);
    if (row.person_id === reader.id) stats.owned += 1;
    if (row.visibility === 'team') stats.team_shared += 1;
    if (row.visibility === 'company') stats.company_shared += 1;
    const status = payload.acceptance?.status ?? 'not_run';
    if (status === 'pass') stats.acceptance_pass += 1;
    else if (status === 'fail') stats.acceptance_fail += 1;
    else stats.acceptance_not_run += 1;
    const at = payload.finished_at || row.created_at || '';
    if (at > stats.last_sync_at) stats.last_sync_at = at;
  }
  return stats;
}

export function distinctAgents(reader) {
  const rows = db.prepare('SELECT person_id, visibility, payload FROM results').all()
    .filter((row) => visibleTo(reader, row));
  const map = new Map();
  for (const row of rows) {
    const payload = parsePayload(row);
    const agent = String(payload.agent ?? '').trim();
    if (!agent) continue;
    const entry = map.get(agent) ?? { agent, runs: 0, last_at: '', packs: new Set() };
    entry.runs += 1;
    const at = payload.finished_at || '';
    if (at > entry.last_at) entry.last_at = at;
    if (payload.capability_pack) entry.packs.add(payload.capability_pack);
    map.set(agent, entry);
  }
  return [...map.values()].map((entry) => ({
    agent: entry.agent,
    runs: entry.runs,
    last_at: entry.last_at,
    capability_packs: [...entry.packs],
  })).sort((a, b) => b.runs - a.runs);
}

export function closeStore() {
  db.close();
}
