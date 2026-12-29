import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, RESULTS_DIR } from './paths.mjs';
import { sha256 } from './auth.mjs';
import { normalizeFileName, normalizeRunId, resolveArtifactPath, resolveRunDir, resolveWithin } from './safe-paths.mjs';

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

  -- P3 能力中心：版本快照、本地安装回报、验证记录、更新决定、反馈。
  CREATE TABLE IF NOT EXISTS capability_versions (
    capability_key TEXT NOT NULL,
    version TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    category TEXT NOT NULL,
    publisher TEXT NOT NULL,
    visibility TEXT NOT NULL,
    team TEXT,
    published_at TEXT,
    release_notes TEXT NOT NULL DEFAULT '',
    dependencies_json TEXT NOT NULL DEFAULT '[]',
    runtime_json TEXT NOT NULL DEFAULT '[]',
    permissions_json TEXT NOT NULL DEFAULT '[]',
    verification_json TEXT NOT NULL DEFAULT '[]',
    inputs_json TEXT NOT NULL DEFAULT '[]',
    outputs_json TEXT NOT NULL DEFAULT '[]',
    content_conflict INTEGER NOT NULL DEFAULT 0,
    published_by TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (capability_key, version)
  );
  CREATE INDEX IF NOT EXISTS idx_capability_versions_key ON capability_versions(capability_key);

  CREATE TABLE IF NOT EXISTS capability_installations (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    capability_key TEXT NOT NULL,
    version TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    runtime TEXT NOT NULL,
    runtime_version TEXT NOT NULL DEFAULT '',
    environment_id TEXT NOT NULL DEFAULT '',
    installation_status TEXT NOT NULL,
    reported_by_agent INTEGER NOT NULL DEFAULT 1,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    installed_at TEXT NOT NULL,
    last_reported_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_cap_install_unique
    ON capability_installations(person_id, capability_key, version, agent_id);

  CREATE TABLE IF NOT EXISTS capability_verifications (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    capability_key TEXT NOT NULL,
    version TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    runtime TEXT NOT NULL,
    runtime_version TEXT NOT NULL DEFAULT '',
    verification_type TEXT NOT NULL,
    status TEXT NOT NULL,
    failure_reason TEXT NOT NULL DEFAULT '',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    evidence_source TEXT NOT NULL DEFAULT '',
    executed_at TEXT NOT NULL,
    reported_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cap_verifications_key ON capability_verifications(capability_key, version);

  CREATE TABLE IF NOT EXISTS capability_feedback (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    capability_key TEXT NOT NULL,
    version TEXT NOT NULL,
    kind TEXT NOT NULL,
    rating INTEGER,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted',
    response_note TEXT NOT NULL DEFAULT '',
    responded_by TEXT,
    responded_at TEXT,
    updated_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS capability_updates (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    capability_key TEXT NOT NULL,
    from_version TEXT NOT NULL,
    to_version TEXT NOT NULL,
    decision TEXT NOT NULL,
    status TEXT NOT NULL,
    diff_json TEXT NOT NULL DEFAULT '{}',
    permission_changes_json TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_cap_updates_person ON capability_updates(person_id, capability_key);

  -- P3.1 发布者：草稿、草稿文件、能力生命周期、发布事件。
  CREATE TABLE IF NOT EXISTS capability_drafts (
    id TEXT PRIMARY KEY,
    capability_key TEXT NOT NULL,
    version TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    files_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_cap_drafts_key ON capability_drafts(capability_key, status);

  CREATE TABLE IF NOT EXISTS capability_draft_files (
    draft_id TEXT NOT NULL,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (draft_id, path)
  );

  CREATE TABLE IF NOT EXISTS capability_lifecycle (
    capability_key TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS capability_events (
    id TEXT PRIMARY KEY,
    capability_key TEXT NOT NULL,
    version TEXT,
    action TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cap_events_key ON capability_events(capability_key, created_at);
`);

// 幂等迁移：memory 表补来源对象 / 产生 Agent / 创建时间三列。
// 只判断列是否存在后 ALTER TABLE ADD COLUMN，不 DROP、不重建表，既有 4 列语义不动。
{
  const memoryColumns = db.prepare('PRAGMA table_info(memory)').all().map((col) => col.name);
  if (!memoryColumns.includes('source_ref')) db.exec('ALTER TABLE memory ADD COLUMN source_ref TEXT');
  if (!memoryColumns.includes('agent_id')) db.exec('ALTER TABLE memory ADD COLUMN agent_id TEXT');
  if (!memoryColumns.includes('created_at')) db.exec('ALTER TABLE memory ADD COLUMN created_at TEXT');
}

export function getDb() {
  return db;
}


export function memoryRead(personId, key) {
  const columns = 'key, value, updated_at, source_ref, agent_id, created_at';
  if (key) {
    return db.prepare(
      `SELECT ${columns} FROM memory WHERE person_id = ? AND key = ?`,
    ).get(personId, key) ?? null;
  }
  return db.prepare(
    `SELECT ${columns} FROM memory WHERE person_id = ? ORDER BY key`,
  ).all(personId);
}

export function memoryWrite(personId, key, value, sourceRef = null, agentId = null) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT created_at FROM memory WHERE person_id = ? AND key = ?').get(personId, key);
  const createdAt = existing?.created_at ?? now;
  db.prepare(`
    INSERT INTO memory(person_id, key, value, updated_at, source_ref, agent_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(person_id, key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at,
      source_ref = excluded.source_ref,
      agent_id = excluded.agent_id,
      created_at = excluded.created_at
  `).run(personId, key, value, now, sourceRef, agentId, createdAt);
  return { key, updated_at: now, source_ref: sourceRef, agent_id: agentId, created_at: createdAt };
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
    workspace_id: input.workspace_id ?? null,
    workspace_title: input.workspace_title ?? '',
    origin: input.origin ?? 'agent',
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
    workspace_id: payload.workspace_id ?? null,
    workspace_title: payload.workspace_title ?? '',
    origin: payload.origin ?? 'agent',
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

/**
 * 读取一条 result 中某个文本产物的真实落盘内容。只允许 result 的 owner
 * 通过 resolveArtifactPath 解析到 data/results 目录内部；调用方负责 ACL。
 */
export function readResultArtifactText(result, index) {
  const artifact = result?.payload?.artifacts?.[index];
  if (!artifact || !artifact.path || artifact.kind !== 'text') return null;
  try {
    const abs = resolveArtifactPath(result.person_id, result.run_id, artifact.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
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
    if ((payload.origin ?? 'agent') !== 'workspace' && at > stats.last_sync_at) stats.last_sync_at = at;
  }
  return stats;
}

export function distinctAgents(reader) {
  const rows = db.prepare('SELECT person_id, visibility, payload FROM results').all()
    .filter((row) => visibleTo(reader, row));
  const map = new Map();
  for (const row of rows) {
    const payload = parsePayload(row);
    if ((payload.origin ?? 'agent') === 'workspace') continue;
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
