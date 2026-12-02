import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, RESULTS_DIR } from './paths.mjs';
import { sha256 } from './auth.mjs';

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
  const base = path.basename(value).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (base === '' || base === '.' || base === '..') throw new Error('invalid artifact name');
  return base;
}

/**
 * 结果包落盘：
 * - 元数据进 SQLite，方便按人/可见范围查；
 * - 文本产物写进 data/results/<person>/<run_id>/，带 sha256；
 * - 二进制/大文件由员工侧 CLI 先打包，这里只收 manifest 和文本。
 */
export function syncResult(person, input) {
  const runId = String(input.run_id).trim();
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(runId)) {
    throw new Error('run_id only allows letters, numbers, dot, underscore, hyphen (max 80)');
  }
  const visibility = input.visibility ?? 'private';
  if (!['private', 'team', 'company'].includes(visibility)) {
    throw new Error('visibility must be private, team, or company');
  }

  const dir = path.join(RESULTS_DIR, person.id, runId);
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
      const target = path.join(dir, name);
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

export function searchResults(reader, query = '', limit = 10) {
  const rows = db.prepare(
    'SELECT id, person_id, run_id, task, agent, visibility, payload, created_at FROM results ORDER BY created_at DESC',
  ).all();
  const q = query.trim().toLowerCase();
  return rows
    .filter((row) => visibleTo(reader, row))
    .filter((row) => {
      if (!q) return true;
      return `${row.task} ${row.agent} ${parsePayload(row).summary ?? ''}`.toLowerCase().includes(q);
    })
    .slice(0, limit)
    .map((row) => ({
      id: row.id,
      person_id: row.person_id,
      run_id: row.run_id,
      task: row.task,
      agent: row.agent,
      visibility: row.visibility,
      created_at: row.created_at,
      acceptance: parsePayload(row).acceptance ?? null,
    }));
}

export function closeStore() {
  db.close();
}
