import crypto from 'node:crypto';
import { getDb, getResult, readResultArtifactText, syncResult } from './store.mjs';
import { sha256, loadPeople } from './auth.mjs';
import { workspaceRole } from './team.mjs';
import { normalizeFileName } from './safe-paths.mjs';
import { verificationStateFor, manifestForArtifacts, manifestDigest } from './verification.mjs';
import { emitEvent } from './events.mjs';
import { getCapability } from './capabilities.mjs';
import { buildWorkContext, renderContextHandoffMarkdown } from './context-builder.mjs';
import { mainConversationForWorkspace, postDeliveryToChat, updateDeliveryCards } from './chat-bridge.mjs';

const WORKSPACE_STATUS = new Set(['draft', 'active', 'paused', 'ready', 'submitted', 'closed']);
const STEP_STATUS = new Set(['pending', 'running', 'done', 'failed', 'blocked']);
const STEP_KIND = new Set(['input', 'compose', 'review', 'handoff', 'manual']);
const INPUT_KIND = new Set(['note', 'file', 'knowledge', 'capability', 'data']);
const MESSAGE_KIND = new Set(['note', 'decision', 'handoff']);
const VISIBILITY = new Set(['private', 'team', 'company']);
const VISIBILITY_TEXT = { private: '仅自己', team: '团队共享', company: '公司共享' };
const WORKSPACE_STATUS_TEXT = { draft: '草稿', active: '进行中', paused: '已暂停', ready: '上下文就绪', submitted: '已提交', closed: '已归档' };
const ARTIFACT_KIND = new Set(['markdown', 'text', 'json', 'csv', 'code', 'html']);
const ARTIFACT_SOURCE = new Set(['user', 'agent', 'import', 'restore']);
const AGENT_ROLE = new Set(['producer', 'verifier', 'manager', 'observer']);
const EXECUTOR_CLIENTS = new Set(['', 'claude-code', 'codex', 'hermes', 'opencode', 'gemini-cli']);

function nowIso() {
  return new Date().toISOString();
}

function fail(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  if (detail !== undefined) error.body.error.detail = detail;
  return error;
}

function text(value, max, label, { required = false, trim = true } = {}) {
  let out = typeof value === 'string' ? value : String(value ?? '');
  if (trim) out = out.trim();
  if (required && !out) throw fail(400, `${label.toUpperCase()}_REQUIRED`, `${label}不能为空`);
  if ([...out].length > max) throw fail(400, `${label.toUpperCase()}_TOO_LONG`, `${label}不能超过 ${max} 个字符`);
  return out;
}

function optionalText(value, max, label) {
  if (value === undefined || value === null) return '';
  return text(value, max, label);
}

function enumValue(value, allowed, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const out = String(value);
  if (!allowed.has(out)) throw fail(400, `${label.toUpperCase()}_INVALID`, `${label}不合法：${out}`);
  return out;
}

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      visibility TEXT NOT NULL DEFAULT 'private',
      plan_json TEXT NOT NULL DEFAULT '[]',
      context_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_opened_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspaces_person ON workspaces(person_id, updated_at);

    CREATE TABLE IF NOT EXISTS workspace_inputs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      ref TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      sha256 TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_inputs_ws ON workspace_inputs(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS workspace_artifacts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'markdown',
      content TEXT NOT NULL DEFAULT '',
      sha256 TEXT NOT NULL,
      starter_sha256 TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'user',
      agent TEXT NOT NULL DEFAULT '',
      execution_id TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_artifacts_name ON workspace_artifacts(workspace_id, name);

    CREATE TABLE IF NOT EXISTS workspace_artifact_versions (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'user',
      agent TEXT NOT NULL DEFAULT '',
      execution_id TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_artifact_versions_version
      ON workspace_artifact_versions(artifact_id, version);
    CREATE INDEX IF NOT EXISTS idx_workspace_artifact_versions_ws
      ON workspace_artifact_versions(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS workspace_messages (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws ON workspace_messages(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS workspace_executions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      result_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      result_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_executions_ws ON workspace_executions(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS workspace_deliveries (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      result_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      visibility TEXT NOT NULL,
      acceptance_status TEXT NOT NULL,
      verification_id TEXT NOT NULL DEFAULT '',
      verification_override INTEGER NOT NULL DEFAULT 0,
      artifact_manifest_json TEXT NOT NULL DEFAULT '[]',
      revoked_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_deliveries_ws ON workspace_deliveries(workspace_id, created_at);
  `);
  try {
    getDb().exec("ALTER TABLE workspace_deliveries ADD COLUMN revoked_at TEXT NOT NULL DEFAULT ''");
  } catch {
    // 旧库已经迁移过，忽略重复列。
  }
  for (const [column, ddl] of [
    ['verification_id', "ALTER TABLE workspace_deliveries ADD COLUMN verification_id TEXT NOT NULL DEFAULT ''"],
    ['verification_override', "ALTER TABLE workspace_deliveries ADD COLUMN verification_override INTEGER NOT NULL DEFAULT 0"],
    ['artifact_manifest_json', "ALTER TABLE workspace_deliveries ADD COLUMN artifact_manifest_json TEXT NOT NULL DEFAULT '[]'"],
    ['override_by', "ALTER TABLE workspace_deliveries ADD COLUMN override_by TEXT NOT NULL DEFAULT ''"],
    ['override_note', "ALTER TABLE workspace_deliveries ADD COLUMN override_note TEXT NOT NULL DEFAULT ''"],
    ['override_at', "ALTER TABLE workspace_deliveries ADD COLUMN override_at TEXT NOT NULL DEFAULT ''"],
  ]) {
    try {
      getDb().exec(ddl);
    } catch {
      // duplicate column on an already migrated DB
    }
  }
  try {
    getDb().exec("ALTER TABLE workspace_artifacts ADD COLUMN starter_sha256 TEXT NOT NULL DEFAULT ''");
  } catch {
    // 旧库已经迁移过，忽略重复列。
  }
  for (const [column, ddl] of [
    ['source', "ALTER TABLE workspace_artifacts ADD COLUMN source TEXT NOT NULL DEFAULT 'user'"],
    ['agent', "ALTER TABLE workspace_artifacts ADD COLUMN agent TEXT NOT NULL DEFAULT ''"],
    ['execution_id', "ALTER TABLE workspace_artifacts ADD COLUMN execution_id TEXT NOT NULL DEFAULT ''"],
    ['run_id', "ALTER TABLE workspace_artifacts ADD COLUMN run_id TEXT NOT NULL DEFAULT ''"],
    // 产物必须知道是谁产出的：交接单要能指认「谁交的」，没有这一列只能拿 owner 顶。
    ['created_by', "ALTER TABLE workspace_artifacts ADD COLUMN created_by TEXT NOT NULL DEFAULT ''"],
  ]) {
    try {
      getDb().exec(ddl);
    } catch {
      // duplicate column on an already migrated DB
    }
  }
  // 版本快照表也要补同一批来源字段：真实库是在版本表出现之前建的，
  // 缺 run_id 时新建产物 / 产物改版会在写快照这一步 500。
  for (const [column, ddl] of [
    ['run_id', "ALTER TABLE workspace_artifact_versions ADD COLUMN run_id TEXT NOT NULL DEFAULT ''"],
    ['created_by', "ALTER TABLE workspace_artifact_versions ADD COLUMN created_by TEXT NOT NULL DEFAULT ''"],
  ]) {
    try {
      getDb().exec(ddl);
    } catch {
      // duplicate column on an already migrated DB
    }
  }
  // 旧库中的产物没有历史版本；初始化时把当前内容补成该版本的一条快照，
  // 之后的更新才可能被恢复。只补一次，不覆盖已有历史。
  const legacyArtifacts = getDb().prepare(`
    SELECT a.* FROM workspace_artifacts a
    WHERE NOT EXISTS (
      SELECT 1 FROM workspace_artifact_versions v
      WHERE v.artifact_id = a.id AND v.version = a.version
    )
  `).all();
  for (const artifact of legacyArtifacts) {
    getDb().prepare(`
      INSERT OR IGNORE INTO workspace_artifact_versions
        (id, artifact_id, workspace_id, version, content, sha256, size, source, agent, execution_id, run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId('ver'),
      artifact.id,
      artifact.workspace_id,
      artifact.version,
      artifact.content,
      artifact.sha256,
      artifact.size,
      artifact.source || 'user',
      artifact.agent || '',
      artifact.execution_id || '',
      artifact.run_id || '',
      artifact.updated_at || artifact.created_at || nowIso(),
    );
  }
}

function workspaceRow(id) {
  return getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(id) ?? null;
}

function ownedRow(personId, id) {
  const row = workspaceRow(id);
  if (!row || row.person_id !== personId) return null;
  return row;
}

function requireOwned(personId, id) {
  const row = workspaceRow(id);
  if (!row || !workspaceRole(personId, id)) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在，或不属于当前身份');
  if (workspaceRole(personId, id) === 'observer') throw fail(403, 'WORKSPACE_READ_ONLY', 'observer 只能看，不能改');
  return row;
}

/** 只读权限：owner、成员，以及公开（团队 / 公司）工作的同团队同事都能看。 */
function requireVisible(personId, id) {
  const row = workspaceRow(id);
  if (!row || !workspaceRole(personId, id)) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在，或不属于当前身份');
  return row;
}

function personNameOf(personId) {
  return loadPeople().find((row) => row.id === personId)?.name ?? '';
}

/**
 * 产物级写权限：owner 与已登记的 contributor / reviewer 成员都能写产物，
 * observer 只读。这样「队友产出的产物」才有真实的 created_by，交接单才指认得对人。
 */
function requireArtifactWriter(personId, id) {
  const role = workspaceRole(personId, id);
  if (!role) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在，或不属于当前身份');
  if (role === 'observer') throw fail(403, 'WORKSPACE_READ_ONLY', 'observer 只能看，不能写产物');
  return { role, owner: role === 'owner' };
}

function shapeInput(row, { includeContent = false } = {}) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    ref: row.ref,
    detail: row.detail,
    sha256: row.sha256,
    size: row.size,
    chars: [...String(row.content ?? '')].length,
    has_content: String(row.content ?? '').trim().length > 0,
    preview: String(row.content ?? '').replace(/\s+/g, ' ').slice(0, 160),
    created_at: row.created_at,
    ...(includeContent ? { content: row.content } : {}),
  };
}

function shapeArtifact(row, { includeContent = false, versionCount = 1, latestVersionSource = '' } = {}) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    sha256: row.sha256,
    starter_sha256: row.starter_sha256 || '',
    size: row.size,
    chars: [...String(row.content ?? '')].length,
    version: row.version,
    version_count: Number(versionCount ?? 1),
    latest_version_source: latestVersionSource || row.source || 'user',
    source: row.source || 'user',
    agent: row.agent || '',
    execution_id: row.execution_id || '',
    run_id: row.run_id || '',
    created_by: row.created_by || '',
    editable: ARTIFACT_KIND.has(row.kind),
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(includeContent ? { content: row.content } : {}),
  };
}

function shapeMessage(row) {
  return {
    id: row.id,
    role: row.role,
    kind: row.kind,
    content: row.content,
    meta: jsonParse(row.meta_json, {}),
    created_at: row.created_at,
  };
}

function addSystemMessage(workspaceId, kind, content, meta = {}) {
  const row = {
    id: newId('msg'),
    workspace_id: workspaceId,
    role: 'system',
    kind,
    content: String(content ?? '').slice(0, 5000),
    meta_json: JSON.stringify(meta ?? {}),
    created_at: nowIso(),
  };
  getDb().prepare(
    'INSERT INTO workspace_messages(id, workspace_id, role, kind, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.workspace_id, row.role, row.kind, row.content, row.meta_json, row.created_at);
  return shapeMessage(row);
}

function invalidatePreparedContext(workspaceId, reason = 'workspace.changed') {
  const row = getDb().prepare('SELECT status, context_json FROM workspaces WHERE id = ?').get(workspaceId);
  if (!row) return false;
  const context = jsonParse(row.context_json, {});
  if (!context.prepared_at && row.status !== 'ready') return false;
  delete context.prepared_at;
  delete context.prepared_by;
  const now = nowIso();
  const status = row.status === 'ready' ? 'draft' : row.status;
  getDb().prepare('UPDATE workspaces SET status = ?, context_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run(status, JSON.stringify(context), now, now, workspaceId);
  addSystemMessage(workspaceId, 'note', '工作上下文已变更，准备就绪标记已失效；请重新核对后再次准备。', {
    event: 'context.invalidated',
    reason,
  });
  return true;
}

function touch(workspaceId) {
  const now = nowIso();
  getDb().prepare('UPDATE workspaces SET updated_at = ?, last_opened_at = ? WHERE id = ?').run(now, now, workspaceId);
  invalidatePreparedContext(workspaceId, 'workspace.touched');
  return now;
}

export function defaultPlan(capability) {
  const now = 0;
  return [
    {
      id: 'step-input',
      title: '准备输入',
      kind: 'input',
      capability: '',
      runtime: '',
      instructions: '把本次工作的原始材料放进左侧输入区，并确认材料完整、可用于实际生产。',
      status: 'pending',
      agent_id: '',
      run_id: null,
      depends_on: [],
      condition: 'always',
      result_id: null,
      note: '',
      x: 40,
      y: 48 + now,
    },
    {
      id: 'step-compose',
      title: capability ? `用 ${capability.name} 起草` : '起草产物',
      kind: 'compose',
      capability: capability ? `${capability.key}@${capability.version}` : '',
      runtime: '',
      instructions: capability
        ? `按 ${capability.key}@${capability.version} 的能力说明起草产物。执行在你的本地 Runtime 中进行，云端不代跑。`
        : '在中央编辑区起草产物。需要本地 Agent 时，先复制交接任务书。',
      status: 'pending',
      agent_id: '',
      run_id: null,
      depends_on: ['step-input'],
      condition: 'success',
      result_id: null,
      note: '',
      x: 280,
      y: 48,
    },
    {
      id: 'step-review',
      title: '独立检查',
      kind: 'review',
      capability: '',
      runtime: '',
      instructions: '逐项核对能力验收标准；检查产物来源、完整性与业务结果，不能只看“已完成”。',
      status: 'pending',
      agent_id: '',
      run_id: null,
      depends_on: ['step-compose'],
      condition: 'success',
      result_id: null,
      note: '',
      x: 520,
      y: 48,
    },
    {
      id: 'step-deliver',
      title: '提交交付',
      kind: 'manual',
      capability: '',
      runtime: '',
      instructions: '由你选择要提交的产物与共享范围，主动提交；提交后才进入交付中心。',
      status: 'pending',
      agent_id: '',
      run_id: null,
      depends_on: ['step-review'],
      condition: 'success',
      result_id: null,
      note: '',
      x: 760,
      y: 48,
    },
  ];
}

function starterContent(title, goal, capability) {
  const lines = [`# ${title || '工作产物'}`, '',];
  if (goal) lines.push('## 目标', '', goal, '');
  if (capability) lines.push(`## 使用能力`, '', `${capability.key}@${capability.version}`, '');
  lines.push('## 内容', '', '（在这里开始撰写。空模板不会被当作已完成。）', '');
  return lines.join('\n');
}

function normalizeBusiness(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw fail(400, 'BUSINESS_OBJECT_INVALID', '业务对象必须是对象');
  const type = optionalText(value.type, 80, '业务对象类型');
  const name = optionalText(value.name, 200, '业务对象名称');
  const id = optionalText(value.id, 120, '业务对象标识');
  if (!type && !name && !id) return null;
  return { type, name, id };
}

function normalizeAgents(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(400, 'AGENTS_INVALID', 'Agent 列表必须是数组');
  if (value.length > 5) throw fail(400, 'AGENTS_TOO_MANY', '一个工作最多登记 5 个 Agent');
  return value.map((item, index) => {
    if (!item || typeof item !== 'object') throw fail(400, 'AGENT_INVALID', 'Agent 必须是对象');
    const name = text(item.name ?? `Agent ${index + 1}`, 80, 'Agent 名称', { required: true });
    return {
      id: optionalText(item.id, 80, 'Agent 标识') || `agent-${index + 1}`,
      name,
      role: enumValue(item.role, AGENT_ROLE, 'producer', 'Agent 角色'),
      runtime: optionalText(item.runtime, 120, 'Agent Runtime'),
      capabilities: Array.isArray(item.capabilities)
        ? item.capabilities.slice(0, 8).map((cap) => text(cap, 160, 'Agent 能力'))
        : [],
      status: optionalText(item.status, 40, 'Agent 状态') || 'configured',
    };
  });
}

function normalizeRuntime(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw fail(400, 'RUNTIME_INVALID', 'Runtime 必须是对象');
  const agent_id = optionalText(value.agent_id, 120, 'Runtime');
  const runtime = optionalText(value.runtime, 80, 'Runtime 类型');
  return agent_id || runtime ? { agent_id, runtime } : null;
}

function normalizeExecutor(value) {
  const input = value && typeof value === 'object' ? value : {};
  const client = typeof input.client === 'string' ? input.client.trim() : '';
  if (!EXECUTOR_CLIENTS.has(client)) throw fail(400, 'EXECUTOR_CLIENT_INVALID', '不支持的 Hermes 客户端。');
  return { client, model: optionalText(input.model, 80, '模型') };
}

function mergeContext(current, patch) {
  const next = { ...(current ?? {}) };
  if (patch.requirement !== undefined) next.requirement = optionalText(patch.requirement, 4000, '工作要求');
  if (patch.business !== undefined) next.business = normalizeBusiness(patch.business);
  if (patch.runtime !== undefined) next.runtime = normalizeRuntime(patch.runtime);
  if (patch.agents !== undefined) next.agents = normalizeAgents(patch.agents);
  if (patch.executor !== undefined) next.executor = normalizeExecutor(patch.executor);
  if (patch.capability !== undefined) next.capability = patch.capability;
  if (patch.verification_required !== undefined) next.verification_required = patch.verification_required === true;
  if (patch.thread_kind !== undefined && (patch.thread_kind === 'chat' || patch.thread_kind === 'task')) next.thread_kind = patch.thread_kind;
  if (patch.promoted_from_chat !== undefined) next.promoted_from_chat = patch.promoted_from_chat === true;
  if (patch.promoted_at !== undefined) next.promoted_at = String(patch.promoted_at ?? '').slice(0, 40);
  // 只接受已知字段；prepared_at / prepared_by 由服务端写入，不能被前端伪造。
  return next;
}

function recordArtifactVersion(row, {
  source = row.source || 'user',
  agent = row.agent || '',
  executionId = row.execution_id || '',
  runId = row.run_id || '',
  createdBy = row.created_by || '',
  createdAt = row.updated_at || row.created_at || nowIso(),
} = {}) {
  getDb().prepare(`
    INSERT OR IGNORE INTO workspace_artifact_versions
      (id, artifact_id, workspace_id, version, content, sha256, size, source, agent, execution_id, run_id, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    newId('ver'),
    row.id,
    row.workspace_id,
    row.version,
    row.content,
    row.sha256,
    row.size,
    source,
    agent,
    executionId,
    runId,
    createdBy,
    createdAt,
  );
}

function ensureArtifactVersions(artifact) {
  const existing = getDb().prepare(
    'SELECT COUNT(*) AS count FROM workspace_artifact_versions WHERE artifact_id = ?',
  ).get(artifact.id)?.count ?? 0;
  if (existing === 0) recordArtifactVersion(artifact);
}

function versionCounts(workspaceId) {
  const rows = getDb().prepare(`
    SELECT artifact_id, COUNT(*) AS count, MAX(version) AS max_version
    FROM workspace_artifact_versions WHERE workspace_id = ? GROUP BY artifact_id
  `).all(workspaceId);
  return new Map(rows.map((row) => [row.artifact_id, row.count]));
}

function latestVersionSources(workspaceId) {
  const rows = getDb().prepare(`
    SELECT v.artifact_id, v.source
    FROM workspace_artifact_versions v
    JOIN (
      SELECT artifact_id, MAX(version) AS version
      FROM workspace_artifact_versions WHERE workspace_id = ? GROUP BY artifact_id
    ) latest ON latest.artifact_id = v.artifact_id AND latest.version = v.version
    WHERE v.workspace_id = ?
  `).all(workspaceId, workspaceId);
  return new Map(rows.map((row) => [row.artifact_id, row.source]));
}


function addInputRow(workspaceId, input) {
  const content = String(input.content ?? '');
  const row = {
    id: newId('inp'),
    workspace_id: workspaceId,
    kind: input.kind,
    name: input.name,
    ref: input.ref ?? '',
    detail: input.detail ?? '',
    content,
    sha256: content ? sha256(content) : null,
    size: Buffer.byteLength(content, 'utf8'),
    created_at: nowIso(),
  };
  getDb().prepare(
    'INSERT INTO workspace_inputs(id, workspace_id, kind, name, ref, detail, content, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.workspace_id, row.kind, row.name, row.ref, row.detail, row.content, row.sha256, row.size, row.created_at);
  return row;
}

function nextOpenStep(plan, status) {
  if (status === 'submitted' || status === 'closed') return null;
  const done = new Set(plan.filter((step) => step.status === 'done').map((step) => step.id));
  return plan.find((step) => step.status !== 'done' && (step.depends_on ?? []).every((dep) => done.has(dep))) ?? null;
}

/** 线程统一：一个工作可以挂一条对话线程，聊到一半直接升格成任务时消息不搬家。 */
function linkedConversationId(workspaceId) {
  try {
    // 与 chat / threads 共用同一个主会话解析函数，避免「谁取最新谁取最早」两套口径
    return mainConversationForWorkspace(workspaceId)?.id ?? '';
  } catch {
    return '';
  }
}

export function listWorkspaces(personId) {
  const all = getDb().prepare('SELECT * FROM workspaces ORDER BY updated_at DESC, created_at DESC').all();
  const rows = all.filter((row) => workspaceRole(personId, row.id) !== null);
  return rows.map((row) => {
    const plan = jsonParse(row.plan_json, []);
    const artifacts = getDb().prepare('SELECT id, name, kind, size, version, updated_at FROM workspace_artifacts WHERE workspace_id = ? ORDER BY updated_at DESC').all(row.id);
    const deliveries = getDb().prepare('SELECT result_id, created_at FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at DESC').all(row.id);
    const context = jsonParse(row.context_json, {});
    const lastMessage = getDb().prepare(
      'SELECT content, created_at FROM workspace_messages WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(row.id);
    return {
      id: row.id,
      title: row.title,
      goal: row.goal,
      status: row.status,
      visibility: row.visibility,
      role: workspaceRole(personId, row.id),
      is_mine: row.person_id === personId,
      owner_id: row.person_id,
      owner_name: personNameOf(row.person_id),
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_opened_at: row.last_opened_at,
      context,
      thread_kind: context.thread_kind === 'chat' ? 'chat' : 'task',
      promoted_from_chat: context.promoted_from_chat === true,
      artifact_count: artifacts.length,
      artifacts,
      step_total: plan.length,
      step_done: plan.filter((step) => step.status === 'done').length,
      next_step: nextOpenStep(plan, row.status),
      delivery_count: deliveries.length,
      last_delivery: deliveries[0] ?? null,
      last_message: lastMessage ?? null,
      conversation_id: linkedConversationId(row.id),
    };
  });
}

export function createWorkspace(personId, input) {
  const title = text(input.title, 120, '标题', { required: true });
  const goal = optionalText(input.goal, 4000, '目标');
  const requirement = optionalText(input.requirement, 4000, '要求');
  // 新建工作只能从草稿开始；submitted / ready 是受保护状态，只能由
  // submitWorkspace / prepareWorkspace 的服务端流程写入。
  const status = 'draft';
  const visibility = enumValue(input.visibility, VISIBILITY, 'private', '共享范围');
  const capability = input.capability ?? null;
  const runtime = input.runtime && typeof input.runtime === 'object'
    ? {
      agent_id: optionalText(input.runtime.agent_id, 120, 'Runtime'),
      runtime: optionalText(input.runtime.runtime, 80, 'Runtime 类型'),
    }
    : null;
  const id = newId('ws');
  const now = nowIso();
  const threadKind = input.thread_kind === 'chat' || input.context?.thread_kind === 'chat' ? 'chat' : 'task';
  const context = {
    schema_version: 1,
    requirement,
    capability,
    runtime: normalizeRuntime(runtime),
    business: normalizeBusiness(input.business),
    agents: normalizeAgents(input.agents),
    thread_kind: threadKind,
  };
  const plan = threadKind === 'chat' ? [] : defaultPlan(capability);
  // Work、负责人成员、1:1 会话行必须在同一事务里原子落库，杜绝只有 Work 没有会话或反之。
  const db = getDb();
  const chatTableExists = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_conversations'").get());
  const chatInput = input.chat && typeof input.chat === 'object' ? input.chat : {};
  const chatId = chatTableExists ? newId('chat') : '';
  const chatMode = chatInput.mode === 'group' ? 'group' : 'single';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO workspaces(id, person_id, title, goal, status, visibility, plan_json, context_json, created_at, updated_at, last_opened_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, personId, title, goal, status, visibility,
      JSON.stringify(plan), JSON.stringify(context), now, now, now,
    );
    // 负责人也是工作参与人：新工作落一行 owner，成员名册与移除逻辑才能统一处理。
    try {
      db.prepare(
        "INSERT OR IGNORE INTO workspace_members(workspace_id, person_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)",
      ).run(id, personId, personId, now);
    } catch {
      /* 极简测试库没有 workspace_members 时忽略 */
    }
    if (chatTableExists) {
      db.prepare(
        `INSERT INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        chatId, personId, title, chatMode,
        String(chatInput.model ?? '').slice(0, 200), chatMode === 'group' ? 'agent' : 'round',
        String(chatInput.system_prompt ?? '').slice(0, 4000), id, now, now,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }

  if (capability) {
    // 写入真实能力摘要到输入行 content，使只绑定能力包的工作也有可读取输入（修复只绑能力包无法 prepare 的死锁）。
    let capabilitySummary = String(capability.description ?? '').trim();
    try {
      const actorPerson = loadPeople().find((p) => p.id === personId) || { id: personId };
      const capPack = getCapability(actorPerson, capability.key, capability.entry_skill || '');
      capabilitySummary = [
        capabilitySummary || capPack.description || '',
        String(capPack.instructions || '').slice(0, 3_500),
      ].filter(Boolean).join('\n');
    } catch {
      /* 能力正文不可读时保留 description 摘要，ref 仍可用于 prepare 判断 */
    }
    addInputRow(id, {
      kind: 'capability',
      name: `${capability.name}@${capability.version}`,
      ref: `${capability.key}@${capability.version}`,
      detail: capability.description ?? '',
      content: capabilitySummary,
    });
  }

  const artifactName = optionalText(input.artifact_name, 200, '产物名称');
  if (artifactName) {
    const name = normalizeFileName(artifactName, '产物文件名');
    const supplied = optionalText(input.artifact_content, 1_000_000, '产物内容', { trim: false });
    const content = supplied || starterContent(title, goal, capability);
    addArtifact(personId, id, { name, kind: 'markdown', content, starter: !supplied });
  }

  addSystemMessage(id, 'note', '工作已创建。目标、输入、能力与产物都由你自己确认，系统不会替你宣布完成。', {
    event: 'workspace.created',
    capability: capability ? `${capability.key}@${capability.version}` : null,
  });
  return getWorkspace(personId, id);
}

export function getWorkspace(personId, id) {
  const row = requireVisible(personId, id);
  const inputs = getDb().prepare('SELECT * FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(row.id);
  const artifacts = getDb().prepare('SELECT * FROM workspace_artifacts WHERE workspace_id = ? ORDER BY created_at ASC').all(row.id);
  const messages = getDb().prepare('SELECT * FROM workspace_messages WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 120').all(row.id);
  const executions = getDb().prepare('SELECT * FROM workspace_executions WHERE workspace_id = ? ORDER BY created_at ASC').all(row.id);
  const deliveries = getDb().prepare('SELECT * FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at ASC').all(row.id);
  const counts = versionCounts(row.id);
  const latestSources = latestVersionSources(row.id);
  const acceptanceSummary = buildAcceptanceSummary(row, artifacts, deliveries, executions);
  const wsContext = jsonParse(row.context_json, {});
  return {
    id: row.id,
    person_id: row.person_id,
    person_name: personNameOf(row.person_id),
    role: workspaceRole(personId, row.id),
    is_owner: row.person_id === personId,
    title: row.title,
    goal: row.goal,
    status: row.status,
    visibility: row.visibility,
    context: wsContext,
    thread_kind: wsContext.thread_kind === 'chat' ? 'chat' : 'task',
    promoted_from_chat: wsContext.promoted_from_chat === true,
    plan: jsonParse(row.plan_json, []),
    inputs: inputs.map((item) => shapeInput(item)),
    artifacts: artifacts.map((item) => shapeArtifact(item, {
      includeContent: true,
      versionCount: counts.get(item.id) ?? 1,
      latestVersionSource: latestSources.get(item.id) ?? item.source ?? 'user',
    })),
    messages: messages.map(shapeMessage),
    executions: executions.map((item) => ({
      id: item.id,
      step_id: item.step_id,
      result_id: item.result_id,
      run_id: item.run_id,
      note: item.note,
      result: jsonParse(item.result_json, {}),
      artifact_ids: artifacts.filter((artifact) => artifact.execution_id === item.id).map((artifact) => artifact.id),
      artifact_count: artifacts.filter((artifact) => artifact.execution_id === item.id).length,
      created_at: item.created_at,
    })),

    deliveries: deliveries.map((item) => ({
      id: item.id,
      result_id: item.result_id,
      run_id: item.run_id,
      visibility: item.visibility,
      acceptance_status: item.acceptance_status,
      verification_id: item.verification_id ?? '',
      verification_override: Boolean(item.verification_override),
      verification_state: (() => {
        try {
          const manifest = jsonParse(item.artifact_manifest_json, []);
          const ids = Array.isArray(manifest) ? manifest.map((m) => String(m?.artifact_id ?? '')).filter(Boolean) : [];
          return verificationStateFor(row.id, ids).status;
        } catch {
          return item.verification_id ? 'stale' : 'missing';
        }
      })(),
      override_by: item.override_by || '',
      override_note: item.override_note || '',
      override_at: item.override_at || '',
      artifact_manifest: jsonParse(item.artifact_manifest_json, []),
      revoked_at: item.revoked_at ?? '',
      created_at: item.created_at,
      decision: getDb().prepare(`
        SELECT decision, note, decided_by, decided_at
        FROM result_decision_history
        WHERE result_id = ?
        ORDER BY decided_at DESC
        LIMIT 1
      `).get(item.result_id) ?? null,
    })),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_opened_at: row.last_opened_at,
    conversation_id: linkedConversationId(row.id),
    acceptance_summary: acceptanceSummary,
  };
}

function buildAcceptanceSummary(row, artifacts, deliveries, executions) {
  const activeDeliveries = deliveries.filter((item) => !item.revoked_at);
  const latest = activeDeliveries.length > 0 ? activeDeliveries[activeDeliveries.length - 1] : null;
  let artifactIds = artifacts.map((item) => item.id);
  if (latest) {
    const manifest = jsonParse(latest.artifact_manifest_json, []);
    const fromManifest = manifest.map((entry) => String(entry?.artifact_id ?? '')).filter(Boolean);
    if (fromManifest.length > 0) artifactIds = fromManifest;
  }
  const verification = verificationStateFor(row.id, artifactIds);
  let businessDecision = null;
  if (latest?.result_id) {
    try {
      businessDecision = getDb().prepare('SELECT decision, note, decided_by, decided_at FROM result_decision_history WHERE result_id = ? ORDER BY decided_at DESC LIMIT 1').get(latest.result_id) ?? null;
    } catch { businessDecision = null; }
  }
  let businessStatus = 'pending';
  if (businessDecision && (businessDecision.decision === 'accepted' || businessDecision.decision === 'rejected')) {
    businessStatus = businessDecision.decision;
  } else if (latest) {
    businessStatus = 'submitted';
  }
  let runsCount = 0;
  let nonCancelledRuns = 0;
  try {
    const r = getDb().prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status != 'cancelled' THEN 1 ELSE 0 END) AS active FROM workspace_runs WHERE workspace_id = ?").get(row.id);
    runsCount = Number(r?.total ?? 0) || 0;
    nonCancelledRuns = Number(r?.active ?? 0) || 0;
  } catch { runsCount = 0; nonCancelledRuns = 0; }
  return {
    business: {
      status: businessStatus,
      decided_by: businessDecision?.decided_by || '',
      decided_at: businessDecision?.decided_at || null,
      note: businessDecision?.note || '',
    },
    verification: {
      required: Boolean(verification.required),
      status: verification.status,
      is_passed: verification.status === 'pass',
      stale: verification.status === 'stale',
      covering_verification_id: verification.covering_verification_id ?? null,
      verifier_count: verification.verifier_count ?? 0,
    },
    override: {
      active: Boolean(latest?.verification_override),
      by: latest?.override_by || '',
      at: latest?.override_at || null,
      note: latest?.override_note || '',
    },
    execution: {
      runs_count: runsCount,
      non_cancelled_runs_count: nonCancelledRuns,
      executions_count: executions.length,
      has_manual_delivery: Boolean(latest && nonCancelledRuns === 0),
    },
  };
}

/**
 * 工作共享范围是交付可见性的唯一开关：改工作可见范围时，工作里的交付记录
 * 与对应结果同步取同一个范围，避免「工作给团队看了、交付还是私有」两套口径。
 */
function applyWorkspaceVisibility(row, nextVisibility, actorId) {
  if (nextVisibility === row.visibility) return false;
  const db = getDb();
  const now = nowIso();
  db.prepare('UPDATE workspaces SET visibility = ?, updated_at = ? WHERE id = ?').run(nextVisibility, now, row.id);
  const deliveries = db.prepare('SELECT id, result_id FROM workspace_deliveries WHERE workspace_id = ?').all(row.id);
  for (const delivery of deliveries) {
    db.prepare('UPDATE workspace_deliveries SET visibility = ? WHERE id = ?').run(nextVisibility, delivery.id);
    if (!delivery.result_id) continue;
    // 只改可见性列；结果 payload 不碰，否则内容版本号会变、已有的验收判定就对不上了。
    db.prepare('UPDATE results SET visibility = ? WHERE id = ? AND person_id = ?').run(nextVisibility, delivery.result_id, row.person_id);
  }
  return true;
}

export function updateWorkspace(personId, id, input) {
  const row = requireOwned(personId, id);
  const title = input.title === undefined ? row.title : text(input.title, 120, '标题', { required: true });
  const goal = input.goal === undefined ? row.goal : optionalText(input.goal, 4000, '目标');
  const status = input.status === undefined ? row.status : enumValue(input.status, WORKSPACE_STATUS, row.status, '状态');
  if (input.status !== undefined && (status === 'submitted' || status === 'ready' || status === 'closed')) {
    throw fail(400, 'WORKSPACE_STATUS_SERVER_ONLY', 'submitted / ready / closed 只能由提交、准备或验收流程写入，不能通过普通更新伪造。');
  }
  const visibility = input.visibility === undefined ? row.visibility : enumValue(input.visibility, VISIBILITY, row.visibility, '共享范围');
  if (row.status === 'closed') {
    // 已归档的工作内容冻结，唯一还能动的是「给谁看」：事后把成果共享给团队或收回。
    const contentTouched = input.title !== undefined || input.goal !== undefined || input.status !== undefined || input.context !== undefined;
    if (contentTouched || visibility === row.visibility) {
      throw fail(409, 'WORKSPACE_CLOSED', '这件工作已经归档；内容不能再改，只能调整共享范围。要重新开工，请新建一件工作。');
    }
    applyWorkspaceVisibility(row, visibility, personId);
    addSystemMessage(row.id, 'decision', `共享范围：${VISIBILITY_TEXT[row.visibility] ?? row.visibility} → ${VISIBILITY_TEXT[visibility] ?? visibility}`, { event: 'workspace.shared', from: row.visibility, to: visibility });
    emitEvent({
      eventType: 'workspace.shared',
      workspaceId: row.id,
      tenantId: '',
      runId: '',
      correlationId: row.id,
      sender: { type: 'person', id: personId, name: personNameOf(personId) || personId },
      payload: {
        workspace_id: row.id,
        visibility,
        before: row.visibility,
        actor: personId,
        actor_name: personNameOf(personId) || personId,
      },
    });
    return getWorkspace(personId, id);
  }
  if (row.status === 'submitted' && status === 'active') {
    throw fail(409, 'WORKSPACE_SUBMITTED', '已提交的工作不能直接回到执行中；先撤回交付，或新建一个工作开启新一轮。');
  }
  let context = jsonParse(row.context_json, {});
  const beforeComparable = JSON.stringify((({ executor: _executor, ...rest }) => rest)(context));
  if (input.context && typeof input.context === 'object') {
    context = mergeContext(context, input.context);
  }
  const contextChanged = JSON.stringify((({ executor: _executor, ...rest }) => rest)(context)) !== beforeComparable;
  const now = nowIso();
  const visibilityChanged = visibility !== row.visibility;
  if (visibilityChanged) applyWorkspaceVisibility(row, visibility, personId);
  getDb().prepare(
    'UPDATE workspaces SET title = ?, goal = ?, status = ?, visibility = ?, context_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?',
  ).run(title, goal, status, visibility, JSON.stringify(context), now, now, row.id);
  if (visibilityChanged) {
    addSystemMessage(row.id, 'decision', `共享范围：${VISIBILITY_TEXT[row.visibility] ?? row.visibility} → ${VISIBILITY_TEXT[visibility] ?? visibility}`, { event: 'workspace.shared', from: row.visibility, to: visibility });
    emitEvent({
      eventType: 'workspace.shared',
      workspaceId: row.id,
      tenantId: '',
      runId: '',
      correlationId: row.id,
      sender: { type: 'person', id: personId, name: personNameOf(personId) || personId },
      payload: {
        workspace_id: row.id,
        visibility,
        before: row.visibility,
        actor: personId,
        actor_name: personNameOf(personId) || personId,
      },
    });
  }
  if (goal !== row.goal || contextChanged || status !== row.status) {
    invalidatePreparedContext(row.id, 'workspace.updated');
  }
  if (status !== row.status) {
    addSystemMessage(row.id, 'decision', `工作状态：${WORKSPACE_STATUS_TEXT[row.status] ?? row.status} → ${WORKSPACE_STATUS_TEXT[status] ?? status}`, { event: 'workspace.status', from: row.status, to: status });
  }
  return getWorkspace(personId, id);
}

/**
 * 工作准备完成：把结构化上下文标记成 ready，并记录时间和人。
 * 这不是“执行完成”，只是允许本地 Agent 读取同一份上下文。
 */
export function prepareWorkspace(personId, id) {
  const row = requireOwned(personId, id);
  if (row.status === 'closed') throw fail(409, 'WORKSPACE_CLOSED', '这件工作已经归档，不能再改状态；要开新一轮请新建工作');
  if (row.status === 'submitted') throw fail(409, 'WORKSPACE_SUBMITTED', '已提交的工作不能重新标记准备就绪；先撤回交付');
  if (row.status === 'active' || row.status === 'paused') {
    throw fail(409, 'WORKSPACE_RUNNING', '工作正在执行或已暂停，不能重新标记准备就绪');
  }
  if (!String(row.goal ?? '').trim()) throw fail(400, 'WORK_GOAL_REQUIRED', '先填写工作目标，再准备上下文');
  const inputs = getDb().prepare('SELECT * FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  // 能力包也是可读取输入（ref 与正文摘要），不再排除 kind='capability'；完全无内容的行仍不计入。
  const usableInputs = inputs.filter((item) => (
    String(item.content ?? '').trim().length > 0 || String(item.ref ?? '').trim().length > 0
  ));
  if (usableInputs.length === 0) {
    throw fail(400, 'WORK_INPUT_REQUIRED', '至少加入一项可读取的输入材料（文本、知识或数据），再准备上下文');
  }
  const context = jsonParse(row.context_json, {});
  const now = nowIso();
  const nextContext = {
    ...context,
    schema_version: 1,
    prepared_at: now,
    prepared_by: personId,
  };
  getDb().prepare(
    'UPDATE workspaces SET status = ?, context_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?',
  ).run('ready', JSON.stringify(nextContext), now, now, id);
  addSystemMessage(id, 'decision', '工作上下文已准备就绪；本地 Agent 可按当前上下文读取。', {
    event: 'context.prepared',
    prepared_at: now,
    inputs: usableInputs.length,
  });
  return getWorkspace(personId, id);
}

export function agentContextFor(personId, id, { includeContent = true, person = null } = {}) {
  const row = requireOwned(personId, id);
  const context = jsonParse(row.context_json, {});
  const inputs = getDb().prepare('SELECT * FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const artifacts = getDb().prepare('SELECT * FROM workspace_artifacts WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const executions = getDb().prepare('SELECT * FROM workspace_executions WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const messages = getDb().prepare('SELECT * FROM workspace_messages WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 40').all(id);
  const plan = jsonParse(row.plan_json, []);
  const accessPerson = person || loadPeople().find((p) => p.id === personId) || { id: personId };
  const capDegraded = [];
  const capabilityInputs = inputs.filter((item) => item.kind === 'capability');
  const capabilities = capabilityInputs.map((item) => {
    const ref = String(item.ref || '');
    const [key, ...versionParts] = ref.split('@');
    const capKey = key || String(context.capability?.key || '');
    const capVersion = versionParts.join('@') || String(context.capability?.version || '');
    const skillName = String(context.capability?.entry_skill || '');
    const base = {
      key: capKey || '',
      version: capVersion || '',
      name: item.name,
      detail: item.detail,
      ref,
      instructions: '',
      checklist: '',
      skill_name: skillName,
      skill_content: '',
      truncated: false,
    };
    if (!capKey) return base;
    try {
      // 按访问者本人权限读正文（canReadCapability），无权时降级为空正文并记录 degraded，绝不越权带正文。
      const pack = getCapability(accessPerson, capKey, skillName || '');
      let budget = 12_000;
      const cut = (raw) => {
        const s = String(raw || '');
        const part = s.slice(0, Math.max(budget, 0));
        budget -= part.length;
        return { part, cut: part.length < s.length };
      };
      const ins = cut(pack.instructions);
      const chk = cut(pack.checklist);
      const skl = cut(pack.skill?.content || '');
      return {
        ...base,
        version: pack.version || base.version,
        instructions: ins.part,
        checklist: chk.part,
        skill_name: pack.skill?.name || base.skill_name,
        skill_content: skl.part,
        truncated: ins.cut || chk.cut || skl.cut,
      };
    } catch (err) {
      capDegraded.push({ ref, reason: String(err?.message || err).slice(0, 200) });
      return base;
    }
  });
  let contextProvenance = null;
  try {
    const rawProv = buildWorkContext({
      person: accessPerson,
      workspaceId: id,
      query: String(row.goal || row.title || ''),
      includePrivateMemory: false,
    }).provenance;
    // digest 需要随上下文内容稳定：剔除 provenance 内每次调用变化的 generated_at 时间戳
    const { generated_at: _provGeneratedAt, ...stableProv } = rawProv || {};
    contextProvenance = stableProv;
  } catch (err) {
    contextProvenance = { degraded: [{ type: 'context_builder', reason: String(err?.message || err).slice(0, 200) }], capability_ref: '' };
  }
  if (capDegraded.length) contextProvenance.degraded = [...(contextProvenance.degraded || []), ...capDegraded.map((d) => ({ type: 'capability', ...d }))];
  const body = {
    schema_version: 1,
    generated_at: nowIso(),
    workspace: {
      id: row.id,
      title: row.title,
      goal: row.goal,
      status: row.status,
      visibility: row.visibility,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    requirement: String(context.requirement ?? ''),
    business: context.business ?? null,
    capabilities,
    context_provenance: contextProvenance,
    primary_capability: context.capability ?? null,
    agents: Array.isArray(context.agents) ? context.agents : [],
    runtime: context.runtime ?? null,
    prepared_at: context.prepared_at ?? '',
    inputs: inputs.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      ref: item.ref,
      detail: item.detail,
      sha256: item.sha256,
      size: item.size,
      ...(includeContent && item.content ? { content: item.content } : {}),
    })),
    artifacts: artifacts.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      sha256: item.sha256,
      size: item.size,
      version: item.version,
      source: item.source || 'user',
      agent: item.agent || '',
      execution_id: item.execution_id || '',
      ...(includeContent ? { content: item.content } : {}),
    })),
    executions: executions.map((item) => ({
      id: item.id,
      step_id: item.step_id,
      result_id: item.result_id,
      run_id: item.run_id,
      artifact_ids: artifacts.filter((artifact) => artifact.execution_id === item.id).map((artifact) => artifact.id),
      created_at: item.created_at,
    })),
    plan,
    messages: messages.map((item) => ({
      id: item.id,
      role: item.role,
      kind: item.kind,
      content: item.content,
      meta: jsonParse(item.meta_json, {}),
      created_at: item.created_at,
    })),
    permissions: {
      owner_only: true,
      workspace_visibility: row.visibility,
      cloud_role: 'prepare-context-only',
      local_runtime: 'user-controlled',
      note: '云端只提供上下文与证据记录，不读取本地文件，不替用户运行 Agent。',
    },
  };
  const digestBody = { ...body };
  delete digestBody.generated_at;
  const digest = sha256(JSON.stringify(digestBody));
  return { ...body, digest };
}


export function addInput(personId, id, input) {
  requireOwned(personId, id);
  const kind = enumValue(input.kind, INPUT_KIND, 'note', '输入类型');
  const name = text(input.name, 200, '输入名称', { required: true });
  const ref = optionalText(input.ref, 500, '输入引用');
  const detail = optionalText(input.detail, 2000, '输入说明');
  const content = optionalText(input.content, 200_000, '输入内容', { trim: false });
  if (Buffer.byteLength(content, 'utf8') > 200_000) throw fail(400, 'INPUT_TOO_LARGE', '单个输入内容不能超过 200KB');
  if (kind === 'note' && !content.trim()) throw fail(400, 'INPUT_CONTENT_REQUIRED', '粘贴的文本不能为空');
  if (kind === 'knowledge' && !ref) throw fail(400, 'INPUT_REF_REQUIRED', '知识输入必须提供文档引用');
  const saved = addInputRow(id, { kind, name, ref, detail, content });
  touch(id);
  addSystemMessage(id, 'note', `输入已加入：${name}`, { event: 'input.added', input: saved.id, kind });
  return getWorkspace(personId, id);
}

export function removeInput(personId, id, inputId) {
  requireOwned(personId, id);
  const row = getDb().prepare('SELECT * FROM workspace_inputs WHERE id = ? AND workspace_id = ?').get(inputId, id);
  if (!row) throw fail(404, 'INPUT_NOT_FOUND', '输入不存在');
  getDb().prepare('DELETE FROM workspace_inputs WHERE id = ? AND workspace_id = ?').run(inputId, id);
  touch(id);
  addSystemMessage(id, 'note', `输入已移除：${row.name}`, { event: 'input.removed', input: inputId });
  return getWorkspace(personId, id);
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) throw fail(400, 'PLAN_REQUIRED', '执行计划至少需要一个节点');
  if (steps.length > 30) throw fail(400, 'PLAN_TOO_LARGE', '执行计划最多 30 个节点');
  const ids = new Set();
  const normalized = steps.map((input, index) => {
    const id = String(input.id ?? `node-${index + 1}`).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(id)) throw fail(400, 'STEP_ID_INVALID', `节点标识不合法：${id}`);
    if (ids.has(id)) throw fail(400, 'STEP_ID_DUPLICATE', `节点标识重复：${id}`);
    ids.add(id);
    const dependsOn = Array.isArray(input.depends_on) ? input.depends_on.map((item) => String(item)) : [];
    if (dependsOn.length > 8) throw fail(400, 'STEP_DEPS_TOO_MANY', `节点 ${id} 的依赖不能超过 8 个`);
    return {
      id,
      title: text(input.title, 120, '节点标题', { required: true }),
      kind: enumValue(input.kind, STEP_KIND, 'manual', '节点类型'),
      capability: optionalText(input.capability, 160, '节点能力'),
      runtime: optionalText(input.runtime, 120, '节点 Runtime'),
      instructions: optionalText(input.instructions, 4000, '节点说明'),
      status: enumValue(input.status, STEP_STATUS, 'pending', '节点状态'),
      depends_on: dependsOn,
      condition: enumValue(input.condition, new Set(['always', 'success', 'failure']), 'success', '执行条件'),
      result_id: input.result_id ? String(input.result_id).slice(0, 200) : null,
      note: optionalText(input.note, 1000, '节点备注'),
      // 节点与真实 Agent / 执行实例的绑定由协作域写入；平面编辑保存时原样带回。
      agent_id: optionalText(input.agent_id, 80, '节点 Agent'),
      run_id: input.run_id ? String(input.run_id).slice(0, 80) : null,
      x: Number.isFinite(Number(input.x)) ? Math.min(Math.max(Number(input.x), 0), 4000) : 40 * (index + 1),
      y: Number.isFinite(Number(input.y)) ? Math.min(Math.max(Number(input.y), 0), 2000) : 48,
    };
  });
  for (const step of normalized) {
    for (const dep of step.depends_on) {
      if (!ids.has(dep)) throw fail(400, 'STEP_DEP_MISSING', `节点 ${step.id} 依赖了不存在的节点 ${dep}`);
      if (dep === step.id) throw fail(400, 'STEP_SELF_DEP', `节点 ${step.id} 不能依赖自己`);
    }
  }
  // 简单 DAG 校验：有环的计划无法真实执行，直接拒绝。
  const visit = new Map();
  const map = new Map(normalized.map((step) => [step.id, step]));
  const walk = (id, stack) => {
    if (visit.get(id) === 2) return;
    if (visit.get(id) === 1) throw fail(400, 'PLAN_CYCLE', `执行计划存在环：${[...stack, id].join(' → ')}`);
    visit.set(id, 1);
    for (const dep of map.get(id).depends_on) walk(dep, [...stack, id]);
    visit.set(id, 2);
  };
  for (const step of normalized) walk(step.id, []);
  return normalized;
}

export function setPlan(person, id, steps) {
  const row = requireOwned(person.id, id);
  const normalized = normalizeSteps(steps);
  for (const step of normalized) {
    if (step.status !== 'done') continue;
    if (!step.result_id) throw fail(400, 'STEP_EVIDENCE_REQUIRED', `节点 ${step.id} 缺少真实执行结果 result_id，不能标记完成`);
    if (!getResult(person, step.result_id)) throw fail(400, 'STEP_EVIDENCE_NOT_FOUND', `节点 ${step.id} 的 result_id 不存在或不可见`);
  }
  const now = nowIso();
  getDb().prepare('UPDATE workspaces SET plan_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run(JSON.stringify(normalized), now, now, row.id);
  invalidatePreparedContext(row.id, 'plan.changed');
  addSystemMessage(id, 'note', `执行计划已保存：${normalized.length} 个节点`, { event: 'plan.saved', nodes: normalized.length });
  return getWorkspace(person.id, id);
}

export function addArtifact(personId, id, input, actor = { id: personId, name: personId }) {
  const permission = requireArtifactWriter(personId, id);
  const name = normalizeFileName(text(input.name, 200, '产物名称', { required: true }), '产物文件名');
  const kind = enumValue(input.kind, ARTIFACT_KIND, 'markdown', '产物类型');
  const content = optionalText(input.content, 1_000_000, '产物内容', { trim: false });
  if (Buffer.byteLength(content, 'utf8') > 1_000_000) throw fail(400, 'ARTIFACT_TOO_LARGE', '单个产物不能超过 1MB');
  const existing = getDb().prepare('SELECT id FROM workspace_artifacts WHERE workspace_id = ? AND name = ?').get(id, name);
  if (existing) throw fail(409, 'ARTIFACT_NAME_EXISTS', `产物 ${name} 已存在；请改名或编辑已有产物`);
  if (!content.trim()) throw fail(400, 'ARTIFACT_CONTENT_REQUIRED', '新产物需要先写入内容，空文件不能进入交付');
  const source = enumValue(input.source, ARTIFACT_SOURCE, 'user', '产物来源');
  const agent = optionalText(input.agent, 120, '来源 Agent');
  const executionId = optionalText(input.execution_id, 160, '执行记录');
  const row = {
    id: newId('art'),
    workspace_id: id,
    name,
    kind,
    content,
    sha256: sha256(content),
    // Agent 导入的是真实产出，不应被当成“系统 starter 模板”拦截；
    // 用户新建的模板仍受 starter 守卫保护。
    starter_sha256: input.starter === true && source !== 'agent' ? sha256(content) : '',
    size: Buffer.byteLength(content, 'utf8'),
    version: 1,
    source,
    agent,
    execution_id: executionId,
    created_by: actor.id ?? personId,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    getDb().prepare(`
      INSERT INTO workspace_artifacts(id, workspace_id, name, kind, content, sha256, starter_sha256, size, version, source, agent, execution_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.workspace_id, row.name, row.kind, row.content, row.sha256, row.starter_sha256,
      row.size, row.version, row.source, row.agent, row.execution_id, row.created_by, row.created_at, row.updated_at,
    );
    recordArtifactVersion(row, { source, agent, executionId, createdBy: row.created_by });
    touch(id);
    addSystemMessage(id, 'note', `产物已创建：${name}`, { event: 'artifact.created', artifact: row.id, name, kind, source });
    emitEvent({
      eventType: 'artifact.registered',
      workspaceId: id,
      sender: { type: 'user', id: actor.id, name: actor.name },
      correlationId: row.id,
      payload: {
        workspace_id: id,
        artifact_id: row.id,
        name: row.name,
        version: row.version,
        sha256: row.sha256,
        kind: row.kind,
        actor: actor.id,
        actor_name: actor.name,
        before: null,
        after: {
          id: row.id,
          name: row.name,
          version: row.version,
          sha256: row.sha256,
          kind: row.kind,
          source,
          agent,
          execution_id: executionId,
          size: row.size,
          created_at: row.created_at,
        },
      },
    });
    db.exec('COMMIT');
    return permission.owner
      ? getWorkspace(personId, id)
      : { workspace_id: id, artifact: shapeArtifact(getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ?').get(row.id)) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function updateArtifact(personId, id, artifactId, input) {
  const permission = requireArtifactWriter(personId, id);
  const row = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
  if (!row) throw fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
  ensureArtifactVersions(row);
  const content = input.content === undefined ? row.content : optionalText(input.content, 1_000_000, '产物内容', { trim: false });
  if (Buffer.byteLength(content, 'utf8') > 1_000_000) throw fail(400, 'ARTIFACT_TOO_LARGE', '单个产物不能超过 1MB');
  const name = input.name === undefined ? row.name : normalizeFileName(text(input.name, 200, '产物名称', { required: true }), '产物文件名');
  if (name !== row.name) {
    const duplicate = getDb().prepare('SELECT id FROM workspace_artifacts WHERE workspace_id = ? AND name = ?').get(id, name);
    if (duplicate) throw fail(409, 'ARTIFACT_NAME_EXISTS', `产物 ${name} 已存在`);
  }
  const kind = input.kind === undefined ? row.kind : enumValue(input.kind, ARTIFACT_KIND, row.kind, '产物类型');
  const now = nowIso();
  const changed = content !== row.content || name !== row.name || kind !== row.kind;
  const nextVersion = changed ? row.version + 1 : row.version;
  getDb().prepare(`
    UPDATE workspace_artifacts SET name = ?, kind = ?, content = ?, sha256 = ?, size = ?, version = ?, updated_at = ?
    WHERE id = ? AND workspace_id = ?
  `).run(
    name,
    kind,
    content,
    sha256(content),
    Buffer.byteLength(content, 'utf8'),
    nextVersion,
    now,
    artifactId,
    id,
  );
  if (changed) {
    const updated = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
    recordArtifactVersion(updated, {
      source: 'user',
      agent: '',
      executionId: '',
      // 人工改版不是任何一次执行产出的，别把产物上一次的 run_id 抄到这一版快照上。
      runId: '',
      createdBy: personId,
      createdAt: now,
    });
    addSystemMessage(id, 'note', `产物已保存：${name}`, {
      event: 'artifact.saved',
      artifact: artifactId,
      version: nextVersion,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content, 'utf8'),
    });
  }
  touch(id);
  return permission.owner
    ? getWorkspace(personId, id)
    : { workspace_id: id, artifact: shapeArtifact(getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ?').get(artifactId)) };
}

export function deleteArtifact(personId, id, artifactId) {
  requireOwned(personId, id);
  const row = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
  if (!row) throw fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
  getDb().prepare('DELETE FROM workspace_artifact_versions WHERE artifact_id = ? AND workspace_id = ?').run(artifactId, id);
  getDb().prepare('DELETE FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').run(artifactId, id);
  touch(id);
  addSystemMessage(id, 'decision', `产物已删除：${row.name}`, { event: 'artifact.deleted', artifact: artifactId });
  return getWorkspace(personId, id);
}

export function artifactVersions(personId, id, artifactId) {
  requireArtifactWriter(personId, id);
  const artifact = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
  if (!artifact) throw fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
  ensureArtifactVersions(artifact);
  const rows = getDb().prepare(
    'SELECT * FROM workspace_artifact_versions WHERE artifact_id = ? AND workspace_id = ? ORDER BY version DESC LIMIT 50',
  ).all(artifactId, id);
  return {
    artifact: shapeArtifact(artifact, { versionCount: rows.length, latestVersionSource: rows[0]?.source ?? artifact.source }),
    versions: rows.map((row) => ({
      id: row.id,
      version: row.version,
      sha256: row.sha256,
      size: row.size,
      source: row.source,
      agent: row.agent,
      execution_id: row.execution_id,
      run_id: row.run_id || '',
      created_by: row.created_by || '',
      created_at: row.created_at,
      content: row.content,
      is_current: row.version === artifact.version,
    })),
  };
}

export function restoreArtifactVersion(personId, id, artifactId, versionNumber, input = {}) {
  requireOwned(personId, id);
  const artifact = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
  if (!artifact) throw fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
  ensureArtifactVersions(artifact);
  const version = Number(versionNumber);
  if (!Number.isInteger(version) || version < 1) throw fail(400, 'ARTIFACT_VERSION_INVALID', '产物版本号不合法');
  const snapshot = getDb().prepare(
    'SELECT * FROM workspace_artifact_versions WHERE artifact_id = ? AND workspace_id = ? AND version = ?',
  ).get(artifactId, id, version);
  if (!snapshot) throw fail(404, 'ARTIFACT_VERSION_NOT_FOUND', '该产物版本不存在');
  if (String(snapshot.content) === String(artifact.content)) {
    throw fail(409, 'ARTIFACT_VERSION_CURRENT', '该版本内容与当前内容一致，不需要恢复');
  }
  const now = nowIso();
  const nextVersion = artifact.version + 1;
  getDb().prepare(`
    UPDATE workspace_artifacts SET content = ?, sha256 = ?, size = ?, version = ?, updated_at = ?
    WHERE id = ? AND workspace_id = ?
  `).run(
    snapshot.content,
    sha256(snapshot.content),
    snapshot.size,
    nextVersion,
    now,
    artifactId,
    id,
  );
  const restored = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ? AND workspace_id = ?').get(artifactId, id);
  recordArtifactVersion(restored, {
    source: 'restore',
    agent: snapshot.agent || '',
    executionId: snapshot.execution_id || '',
    // 恢复出来的内容来自哪个执行，就记哪个执行的 run_id。
    runId: snapshot.run_id || '',
    createdAt: now,
  });
  touch(id);
  addSystemMessage(id, 'decision', `产物 ${artifact.name} 已恢复到 v${version}，新版本 v${nextVersion}`, {
    event: 'artifact.restored',
    artifact: artifactId,
    from_version: version,
    new_version: nextVersion,
    source_sha256: snapshot.sha256,
    note: optionalText(input.note, 500, '恢复说明'),
  });
  return getWorkspace(personId, id);
}


export function addMessage(personId, id, input) {
  const wsRow = requireOwned(personId, id);
  if (wsRow.status === 'closed') {
    throw fail(409, 'WORKSPACE_CLOSED', '这件工作已经归档，不能再留言；要开新一轮请新建工作。');
  }
  const kind = enumValue(input.kind, MESSAGE_KIND, 'note', '消息类型');
  const content = text(input.content, 5000, '消息内容', { required: true });
  const row = {
    id: newId('msg'),
    workspace_id: id,
    role: 'user',
    kind,
    content,
    meta_json: JSON.stringify(input.meta && typeof input.meta === 'object' ? input.meta : {}),
    created_at: nowIso(),
  };
  getDb().prepare(
    'INSERT INTO workspace_messages(id, workspace_id, role, kind, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.workspace_id, row.role, row.kind, row.content, row.meta_json, row.created_at);
  touch(id);
  return { message: shapeMessage(row), workspace: getWorkspace(personId, id) };
}

function inferArtifactKind(name, fallback = 'text') {
  const ext = String(name ?? '').toLowerCase().split('.').pop();
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'csv') return 'csv';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (['js', 'mjs', 'ts', 'tsx', 'py', 'go', 'rs', 'sql', 'sh', 'yml', 'yaml'].includes(ext)) return 'code';
  return ARTIFACT_KIND.has(fallback) ? fallback : 'text';
}

export function importExecutionArtifacts(workspaceId, result, executionId, runId = '') {
  const imported = [];
  const skipped = [];
  const records = Array.isArray(result.payload?.artifacts) ? result.payload.artifacts : [];
  records.forEach((artifact, index) => {
    const content = readResultArtifactText(result, index);
    if (!content || !String(content).trim()) {
      skipped.push({ name: artifact?.name ?? `#${index}`, reason: '非文本或无落盘内容' });
      return;
    }
    let name;
    try {
      name = normalizeFileName(artifact.name, '产物文件名');
    } catch {
      skipped.push({ name: artifact?.name ?? `#${index}`, reason: '文件名不合法' });
      return;
    }
    const hash = sha256(content);
    const existing = getDb().prepare(
      'SELECT * FROM workspace_artifacts WHERE workspace_id = ? AND name = ?',
    ).get(workspaceId, name);
    const now = nowIso();
    if (existing) {
      ensureArtifactVersions(existing);
      if (existing.sha256 === hash) {
        if (existing.execution_id !== executionId || existing.agent !== (result.agent || '') || existing.source !== 'agent') {
          getDb().prepare('UPDATE workspace_artifacts SET source = ?, agent = ?, execution_id = ?, run_id = ?, updated_at = ? WHERE id = ?')
            .run('agent', result.agent || '', executionId, runId, now, existing.id);
        }
        imported.push({ id: existing.id, name, version: existing.version, changed: false });
        return;
      }
      const nextVersion = existing.version + 1;
      getDb().prepare(`
        UPDATE workspace_artifacts SET content = ?, sha256 = ?, size = ?, version = ?, source = ?, agent = ?, execution_id = ?, run_id = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?
      `).run(
        content,
        hash,
        Buffer.byteLength(content, 'utf8'),
        nextVersion,
        'agent',
        result.agent || '',
        executionId,
        runId,
        now,
        existing.id,
        workspaceId,
      );
      const updated = getDb().prepare('SELECT * FROM workspace_artifacts WHERE id = ?').get(existing.id);
      recordArtifactVersion(updated, {
        source: 'agent',
        agent: result.agent || '',
        executionId,
        runId,
        createdAt: now,
      });
      imported.push({ id: existing.id, name, version: nextVersion, changed: true });
      return;
    }
    const row = {
      id: newId('art'),
      workspace_id: workspaceId,
      name,
      kind: inferArtifactKind(name, artifact.kind),
      content,
      sha256: hash,
      starter_sha256: '',
      size: Buffer.byteLength(content, 'utf8'),
      version: 1,
      source: 'agent',
      agent: result.agent || '',
      execution_id: executionId,
      run_id: runId,
      created_at: now,
      updated_at: now,
    };
    getDb().prepare(`
      INSERT INTO workspace_artifacts(id, workspace_id, name, kind, content, sha256, starter_sha256, size, version, source, agent, execution_id, run_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.workspace_id, row.name, row.kind, row.content, row.sha256, row.starter_sha256,
      row.size, row.version, row.source, row.agent, row.execution_id, row.run_id, row.created_at, row.updated_at,
    );
    recordArtifactVersion(row, { source: 'agent', agent: row.agent, executionId, runId });
    imported.push({ id: row.id, name, version: 1, changed: true });
  });
  return { imported, skipped };
}

export function linkExecution(personId, person, id, input) {
  const row = requireOwned(personId, id);
  const resultId = text(input.result_id, 200, '执行记录', { required: true });
  const result = getResult({ id: personId, team: person.team }, resultId);
  if (!result) throw fail(404, 'RESULT_NOT_FOUND', '执行记录不存在，或当前身份无权读取');
  if (result.person_id !== personId) throw fail(403, 'RESULT_NOT_OWNED', '只能关联当前身份自己提交的执行记录');
  const plan = jsonParse(row.plan_json, []);
  const stepId = String(input.step_id ?? '').trim();
  const step = plan.find((item) => item.id === stepId);
  if (!step) throw fail(404, 'STEP_NOT_FOUND', '执行节点不存在；请先在协作画布保存节点');
  const existing = getDb().prepare(
    'SELECT id FROM workspace_executions WHERE workspace_id = ? AND step_id = ? AND result_id = ?',
  ).get(id, stepId, resultId);
  if (existing) throw fail(409, 'EXECUTION_ALREADY_LINKED', '这条执行记录已经关联到该节点');
  const snapshot = {
    run_id: result.run_id,
    task: result.task,
    agent: result.agent,
    acceptance: result.acceptance,
    artifact_count: result.artifact_count,
    created_at: result.created_at,
    finished_at: result.finished_at,
  };
  const executionId = newId('exe');
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO workspace_executions(id, workspace_id, step_id, result_id, run_id, note, result_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(executionId, id, stepId, resultId, result.run_id, optionalText(input.note, 1000, '关联说明'), JSON.stringify(snapshot), now);
  const imported = importExecutionArtifacts(id, result, executionId);
  const nextPlan = plan.map((item) => item.id === stepId ? { ...item, status: 'done', result_id: resultId, note: optionalText(input.note, 1000, '节点备注') } : item);
  getDb().prepare('UPDATE workspaces SET plan_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run(JSON.stringify(nextPlan), now, now, id);
  invalidatePreparedContext(id, 'execution.linked');
  addSystemMessage(id, 'note', `节点「${step.title}」已关联真实执行记录 ${result.run_id}`, {
    event: 'execution.linked',
    step_id: stepId,
    result_id: resultId,
    run_id: result.run_id,
    imported_artifacts: imported.imported.map((item) => item.name),
    skipped_artifacts: imported.skipped,
  });
  if (imported.imported.length > 0) {
    addSystemMessage(id, 'note', `已从执行记录导入 ${imported.imported.length} 个产物；旧内容保留在产物版本历史中。`, {
      event: 'execution.artifacts.imported',
      execution_id: executionId,
      result_id: resultId,
      artifacts: imported.imported,
      skipped: imported.skipped,
    });
  }
  return {
    execution: {
      id: executionId,
      step_id: stepId,
      result_id: resultId,
      run_id: result.run_id,
      note: optionalText(input.note, 1000),
      result: snapshot,
      imported_artifacts: imported.imported,
      skipped_artifacts: imported.skipped,
      created_at: now,
    },
    workspace: getWorkspace(personId, id),
  };
}

export function submitWorkspace(personId, person, id, input) {
  const row = requireOwned(personId, id);
  if (row.status === 'closed') {
    throw fail(409, 'WORKSPACE_CLOSED', '这件工作已经归档，不能再提交；要开新一轮请新建工作。');
  }
  const context = jsonParse(row.context_json, {});
  const artifacts = getDb().prepare('SELECT * FROM workspace_artifacts WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const requestedIds = Array.isArray(input.artifact_ids) ? input.artifact_ids.map((item) => String(item)) : [];
  const chosen = requestedIds.length
    ? artifacts.filter((item) => requestedIds.includes(item.id))
    : artifacts.filter((item) => String(item.content ?? '').trim().length > 0);
  if (chosen.length === 0) throw fail(400, 'NO_ARTIFACTS', '至少需要一个非空产物才能提交交付');
  if (requestedIds.length && chosen.length !== new Set(requestedIds).size) {
    const missing = requestedIds.filter((artifactId) => !artifacts.some((item) => item.id === artifactId));
    throw fail(404, 'ARTIFACT_NOT_FOUND', '选择的产物不存在', { missing });
  }
  const starterMarker = '（在这里开始撰写。空模板不会被当作已完成。）';
  const isStarterArtifact = (item) => {
    const body = String(item.content ?? '');
    if (item.starter_sha256 && item.source !== 'user') return sha256(body) === item.starter_sha256;
    return body.includes(starterMarker) || (body.includes('尚未写入正文') && body.trim().length < 200);
  };
  if (chosen.some(isStarterArtifact)) {
    throw fail(400, 'ARTIFACT_UNEDITED', '选中的产物仍是创建时的系统模板，先写完正文再提交。', { starter: true });
  }

  // 独立验证门槛：一旦用户开启了“生产 → 独立验证”的协作（已有验证实例或结论），
  // 提交必须有覆盖当前产物版本的通过结论；产物改版则结论自动失效。
  // 没有开启验证协作的工作保持原流程；用户也可以明确 override，服务端会记录这次覆盖决定。
  const verification = verificationStateFor(id, chosen.map((item) => item.id));
  const overrideVerification = input.override_verification === true;
  const blocking = verification.required
    ? verification.status !== 'pass'
    : ['fail', 'failed', 'stale'].includes(verification.status);
  if (blocking && !overrideVerification) {
    const code = {
      missing: 'VERIFICATION_REQUIRED',
      stale: 'VERIFICATION_STALE',
      fail: 'VERIFICATION_FAILED',
      failed: 'VERIFICATION_FAILED',
      inconclusive: 'VERIFICATION_INCONCLUSIVE',
    }[verification.status] ?? 'VERIFICATION_BLOCKED';
    const message = {
      missing: '这个工作已经开启独立验证协作；提交前必须由验证 Agent 完成一次独立验证。',
      stale: '产物在验证之后被修改过；请重新验证后再提交，不能沿用旧结论。',
      fail: '验证未通过，请修复后重新验证，或明确覆盖本次门槛',
      failed: '独立验证未通过；先处理问题，或由你明确覆盖后再提交。',
      inconclusive: '独立验证结论不明确；先补充证据，或由你明确覆盖后再提交。',
    }[verification.status] ?? '独立验证状态不允许当前提交。';
    throw fail(409, code, message, { ...verification, override_allowed: true });
  }
  if (overrideVerification && verification.status === 'pass') {
    throw fail(400, 'VERIFICATION_OVERRIDE_NOT_APPLICABLE', '已有通过的独立验证时不需要覆盖验证结论');
  }

  // 交付清单是验收门禁：提交方至少写一条要验收什么，验收人才能逐项确认后放行。
  const checklist = Array.isArray(input.checklist)
    ? input.checklist.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20).map((item) => item.slice(0, 500))
    : [];
  if (checklist.length === 0) {
    throw fail(400, 'CHECKLIST_REQUIRED', '提交交付前先写至少一条交付清单，验收人需要逐项确认。');
  }

  // 交付的共享范围跟工作一致：取两者里更公开的那一个，并把工作的可见范围一起抬上去，
  // 不允许出现「交付给了团队、工作还是私有」的两套口径。
  const requestedVisibility = enumValue(input.visibility, VISIBILITY, 'private', '共享范围');
  const visibilityRank = { private: 0, team: 1, company: 2 };
  const visibility = (visibilityRank[requestedVisibility] ?? 0) > (visibilityRank[row.visibility] ?? 0) ? requestedVisibility : row.visibility;
  const acceptanceStatus = enumValue(input.acceptance_status, new Set(['pass', 'fail', 'not_run']), 'not_run', '验收状态');
  const acceptanceNote = optionalText(input.acceptance_note, 2000, '验收说明');
  const deliveryCount = Number(getDb().prepare('SELECT COUNT(*) AS count FROM workspace_deliveries WHERE workspace_id = ?').get(id)?.count ?? 0);
  const short = id.replace(/^ws_/, '').slice(0, 16);
  const runId = `ws-${short}-${deliveryCount + 1}`;
  const capability = context.capability;
  const submitArtifacts = chosen.map((item) => ({
    name: item.name,
    content: item.content,
    sha256: item.sha256,
    size: item.size,
  }));
  const agentLabel = optionalText(input.agent_label, 120, '来源客户端') || '';
  const saved = syncResult(person, {
    run_id: runId,
    task: row.title,
    agent: agentLabel || context.runtime?.agent_id || 'workspace-user',
    summary: optionalText(input.summary, 5000, '摘要') || row.goal.slice(0, 2000) || row.title,
    capability_pack: capability ? `${capability.key}@${capability.version}` : '',
    artifacts: submitArtifacts,
    acceptance: {
      status: acceptanceStatus,
      checklist,
      notes: acceptanceNote,
    },
    visibility,
    notes: [
      optionalText(input.notes, 5000, '提交说明'),
      `由工作空间 ${id} 主动提交；只包含用户勾选的产物。`,
      agentLabel
        ? `来源客户端：${agentLabel}（本地 AI 主动交回）`
        : (context.runtime?.agent_id ? `Runtime 登记：${context.runtime.agent_id}` : 'Runtime 未登记；产物由用户在本地编辑并主动提交。'),
    ].filter(Boolean).join('\n'),
    finished_at: nowIso(),
    workspace_id: id,
    workspace_title: row.title,
    origin: 'workspace',
  });
  const deliveryId = newId('dlv');
  const now = nowIso();
  const manifest = manifestForArtifacts(chosen);
  const previousDelivery = getDb().prepare(
    'SELECT id, result_id, run_id, visibility, acceptance_status, created_at FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(id) ?? null;
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO workspace_deliveries
        (id, workspace_id, result_id, run_id, visibility, acceptance_status, verification_id, verification_override,
         artifact_manifest_json, created_at, override_by, override_note, override_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      deliveryId, id, saved.id, saved.run_id, visibility, acceptanceStatus,
      verification.status === 'pass' ? (verification.covering_verification_id ?? '') : '',
      overrideVerification ? 1 : 0,
      JSON.stringify(manifest), now,
      overrideVerification ? (person.name || personId) : '',
      overrideVerification ? (optionalText(input.override_note, 1000) || acceptanceNote || optionalText(input.summary, 500)) : '',
      overrideVerification ? now : '',
    );
    emitEvent({
      eventType: 'delivery.submitted',
      workspaceId: id,
      tenantId: person.team ?? '',
      sender: { type: 'user', id: personId, name: person.name ?? personId },
      runId: '',
      correlationId: deliveryId,
      payload: {
        workspace_id: id,
        delivery_id: deliveryId,
        result_id: saved.id,
        run_id: saved.run_id,
        actor: personId,
        actor_name: person.name ?? personId,
        before: previousDelivery ? { ...previousDelivery } : null,
        after: {
          delivery_id: deliveryId,
          result_id: saved.id,
          run_id: saved.run_id,
          visibility,
          acceptance_status: acceptanceStatus,
          verification_id: verification.status === 'pass' ? (verification.covering_verification_id ?? '') : '',
          verification_status: verification.status,
          artifact_manifest_sha256: manifestDigest(manifest),
          artifacts: manifest.map((item) => ({ name: item.name, version: item.version, sha256: item.sha256 })),
        },
        visibility,
        acceptance_status: acceptanceStatus,
        verification_id: verification.status === 'pass' ? (verification.covering_verification_id ?? '') : '',
        verification_status: verification.status,
        artifact_manifest_sha256: manifestDigest(manifest),
        artifacts: manifest.map((item) => ({ name: item.name, version: item.version, sha256: item.sha256 })),
        override_verification: overrideVerification,
      },
    });
    const plan = jsonParse(row.plan_json, []).map((step) => {
      if (step.id === 'step-deliver') return { ...step, status: 'done', result_id: saved.id, note: saved.run_id };
      if (step.id === 'step-input' && step.status !== 'done') return { ...step, status: 'done', result_id: saved.id, note: '提交时确认输入已齐备，关联本轮交付' };
      if (step.id === 'step-compose' && step.status !== 'done') return { ...step, status: 'done', result_id: saved.id, note: '提交时确认产物正文，关联本轮交付' };
      return step;
    });
    db.prepare('UPDATE workspaces SET status = ?, visibility = ?, plan_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
      .run('submitted', visibility, JSON.stringify(plan), now, now, id);
    addSystemMessage(id, 'note', `已提交交付 ${saved.run_id}（${VISIBILITY_TEXT[visibility] ?? visibility}，共 ${chosen.length} 个产物）`, {
      event: 'delivery.submitted',
      result_id: saved.id,
      run_id: saved.run_id,
      visibility,
      artifacts: chosen.map((item) => item.name),
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // 交付卡直接写进会话消息流：meta.kind='delivery'，按 delivery_id 幂等，MCP 与网页提交共用这一条路径
  let deliveryCard = null;
  try {
    deliveryCard = postDeliveryToChat({
      workspaceId: id,
      chatId: String(input.chat_id ?? '').trim(),
      deliveryId,
      resultId: saved.id,
      title: row.title,
      summary: optionalText(input.summary, 500) || '',
      authorLabel: agentLabel || (person?.name || personId),
      authorName: agentLabel || (person?.name || personId),
      files: manifest.map((item) => ({ name: item.name, size: item.size })),
      createdBy: personId,
      agentMemberId: String(input.agent_member_id ?? '').trim(),
      checklist,
      acceptanceStatus,
      visibility,
      deliveryIndex: deliveryCount + 1,
    });
  } catch { /* 交付卡写入失败不影响交付本身 */ }
  return {
    delivery: {
      id: deliveryId,
      chat_id: deliveryCard?.conversation_id || String(input.chat_id ?? '').trim(),
      result_id: saved.id,
      run_id: saved.run_id,
      visibility,
      acceptance_status: acceptanceStatus,
      verification_id: verification.status === 'pass' ? (verification.covering_verification_id ?? '') : '',
      verification_override: overrideVerification,
      override_by: overrideVerification ? (person.name || personId) : '',
      override_note: overrideVerification ? (optionalText(input.override_note, 1000) || acceptanceNote || optionalText(input.summary, 500)) : '',
      override_at: overrideVerification ? now : '',
      artifact_manifest: manifest,
      revoked_at: '',
      created_at: now,
    },
    result_id: saved.id,
    run_id: saved.run_id,
    visibility,
    verification: {
      required: verification.required,
      status: verification.status,
      verification_id: verification.status === 'pass' ? (verification.covering_verification_id ?? '') : '',
      override: overrideVerification,
    },
    artifacts: saved.artifacts,
    message: verification.status === 'pass'
      ? '交付已落盘，并绑定了独立验证记录与产物版本清单。云端接收不等于质量通过；接受决定仍需你单独做出。'
      : overrideVerification
        ? '交付已落盘，但你在没有通过验证的情况下明确覆盖了验证门槛；这次覆盖已写入交付记录与事件日志。'
        : '交付已落盘。它只是“云端已接收”，不等于质量通过；请在交付详情里查看证据与哈希，再由你决定是否接受。',
  };
}

export function revokeDelivery(personId, id, deliveryId) {
  const row = requireOwned(personId, id);
  const delivery = getDb().prepare('SELECT * FROM workspace_deliveries WHERE id = ? AND workspace_id = ?').get(deliveryId, id);
  if (!delivery) throw fail(404, 'DELIVERY_NOT_FOUND', '交付记录不存在');
  if (delivery.revoked_at) throw fail(409, 'DELIVERY_ALREADY_REVOKED', '这次交付已经撤回');
  const now = nowIso();
  getDb().prepare('UPDATE workspace_deliveries SET revoked_at = ? WHERE id = ? AND workspace_id = ?').run(now, deliveryId, id);
  try { updateDeliveryCards(id, deliveryId, { status: 'revoked', revoked_at: now }); } catch { /* ignore */ }
  const result = getResult({ id: personId }, delivery.result_id);
  if (result && result.person_id === personId) {
    const payload = { ...result.payload, visibility: 'private' };
    getDb().prepare('UPDATE results SET visibility = ?, payload = ? WHERE id = ?')
      .run('private', JSON.stringify(payload), result.id);
  }
  const plan = jsonParse(row.plan_json, []).map((step) => (
    step.id === 'step-deliver'
      ? { ...step, status: 'pending', result_id: null, note: '交付已撤回，等待重新提交' }
      : step
  ));
  getDb().prepare('UPDATE workspaces SET status = ?, plan_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run('draft', JSON.stringify(plan), now, now, row.id);
  addSystemMessage(id, 'decision', `已撤回交付 ${delivery.run_id}；共享范围回到仅自己，工作回到待提交`, {
    event: 'delivery.revoked',
    delivery_id: deliveryId,
    result_id: delivery.result_id,
  });
  emitEvent({
    eventType: 'delivery.revoked',
    workspaceId: id,
    tenantId: '',
    sender: { type: 'user', id: personId, name: personId },
    correlationId: deliveryId,
    payload: { delivery_id: deliveryId, result_id: delivery.result_id, visibility: 'private' },
  });
  return getWorkspace(personId, id);
}

export function handoffFor(personId, id, stepId) {
  const row = requireOwned(personId, id);
  const plan = jsonParse(row.plan_json, []);
  const step = stepId ? plan.find((item) => item.id === stepId) : plan.find((item) => item.status !== 'done');
  if (!step) throw fail(404, 'STEP_NOT_FOUND', '没有可交接的执行节点');
  const context = jsonParse(row.context_json, {});
  const inputs = getDb().prepare('SELECT * FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const artifacts = getDb().prepare('SELECT * FROM workspace_artifacts WHERE workspace_id = ? ORDER BY created_at ASC').all(id);
  const capability = context.capability;
  const capabilityInputs = inputs.filter((item) => item.kind === 'capability');
  const agents = Array.isArray(context.agents) ? context.agents : [];
  const business = context.business;
  const lines = [
    '# 工作交接任务书',
    '',
    `- 工作：${row.title}`,
    `- 工作 ID：${row.id}`,
    `- 节点：${step.title}（${step.id} / ${step.kind}）`,
    `- 执行位置：你的本地 Runtime。云端不代跑、不默认调度 Agent。`,
    `- 登记 Runtime：${context.runtime?.agent_id || '未登记'}`,
    `- 上下文准备：${context.prepared_at || '尚未标记准备就绪'}`,
    '',
    '## 目标',
    '',
    row.goal || '（未填写）',
    '',
    '## 本次要求',
    '',
    step.instructions || '（未填写）',
    '',
  ];
  if (business) {
    lines.push('## 业务对象', '', `- 类型：${business.type || '未填'}`, `- 名称：${business.name || '未填'}`, `- 标识：${business.id || '未填'}`, '');
  }
  if (agents.length > 0) {
    lines.push('## 协作 Agent（用户登记，不是云端调度）', '');
    for (const agent of agents) {
      lines.push(`- ${agent.name}（${agent.role}${agent.runtime ? ` · ${agent.runtime}` : ''}）${agent.capabilities?.length ? ` · 能力：${agent.capabilities.join('、')}` : ''}`);
    }
    lines.push('');
  }
  lines.push('## 使用能力', '');
  if (capabilityInputs.length === 0) {
    lines.push(capability ? `${capability.key}@${capability.version}${capability.entry_skill ? ` · entry skill: ${capability.entry_skill}` : ''}` : '（未选择能力）', '');
  } else {
    for (const item of capabilityInputs) lines.push(`- ${item.name}${item.ref ? `（${item.ref}）` : ''}`);
    lines.push('');
  }
  // 嵌入真实能力正文（instructions / checklist / SKILL）与可公开上下文；交接书不传私有记忆。
  try {
    const handoffPerson = loadPeople().find((p) => p.id === personId) || { id: personId };
    const pack = buildWorkContext({
      person: handoffPerson,
      workspaceId: id,
      query: String(row.goal || row.title || ''),
      includePrivateMemory: false,
    });
    const extraMd = renderContextHandoffMarkdown(pack);
    if (extraMd) lines.push(extraMd);
  } catch {
    /* 正文装配失败时保留原有标签清单与交接书结构 */
  }
  lines.push('## 输入材料', '');
  if (inputs.length === 0) lines.push('（没有输入材料，请先在左侧补齐）', '');
  for (const item of inputs) {
    lines.push(`### ${item.name}（${item.kind}${item.ref ? ` · ${item.ref}` : ''}）`, '');
    if (item.detail) lines.push(item.detail, '');
    if (item.content) {
      const excerpt = String(item.content).slice(0, 1200);
      lines.push('```text', excerpt + (String(item.content).length > 1200 ? '\n…（已截断，完整内容在工作空间）' : ''), '```', '');
    }
  }
  lines.push('## 产物要求', '');
  if (artifacts.length === 0) lines.push('- 按能力输出契约创建产物；产物内容由你确认。', '');
  for (const item of artifacts) lines.push(`- ${item.name}（${item.kind}，${item.size} bytes）`, '');
  lines.push(
    '## 回传规则',
    '',
    '- 只回传你确认过的产物；不提交本地路径、Token、客户隐私或未授权数据。',
    '- 可以把产物内容粘贴回工作空间，或让你的 Agent 通过 MCP `sync_result` 主动回传。',
    '- 云端只记录你主动提交的内容；不会读取你的本地文件，也不会替你运行。',
    '',
    '## 完成条件',
    '',
    '- [ ] 节点产物已落盘在工作空间',
    '- [ ] 关键结论有输入或来源可追溯',
    '- [ ] 已对照能力验收标准逐项检查',
    '- [ ] 由你主动决定共享范围并提交交付',
    '',
  );
  return {
    workspace_id: row.id,
    step_id: step.id,
    title: `工作交接任务书 · ${row.title} · ${step.title}`,
    markdown: lines.join('\n'),
  };
}

export function workspaceExists(personId, id) {
  return Boolean(ownedRow(personId, id));
}

/** 供协作域复用的只读入口：工作行必须属于当前身份，否则 404，避免泄露工作是否存在。 */
export function requireOwnedWorkspace(personId, id) {
  return requireOwned(personId, id);
}

/** 供协作域读取计划节点（不写）。 */
export function planNode(workspaceId, nodeId) {
  const row = getDb().prepare('SELECT plan_json FROM workspaces WHERE id = ?').get(workspaceId);
  const plan = jsonParse(row?.plan_json, []);
  return plan.find((step) => step.id === nodeId) ?? null;
}

/**
 * 只更新计划里的单个节点，不整份覆盖计划。
 * 协作域用它把 run / agent 绑到节点上，避免和前端平面编辑互相覆盖。
 */
export function patchPlanNode(workspaceId, nodeId, patch) {
  const row = getDb().prepare('SELECT plan_json FROM workspaces WHERE id = ?').get(workspaceId);
  if (!row) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在');
  const plan = jsonParse(row.plan_json, []);
  const index = plan.findIndex((step) => step.id === nodeId);
  if (index < 0) throw fail(404, 'STEP_NOT_FOUND', '执行节点不存在');
  const next = [...plan];
  next[index] = { ...next[index], ...patch };
  const now = nowIso();
  getDb().prepare('UPDATE workspaces SET plan_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run(JSON.stringify(next), now, now, workspaceId);
  return next[index];
}

/** 供协作域写“给人看的对话记录”。事件日志另有 workspace_events，两者不互相替代。 */
export function addSystemEvent(workspaceId, kind, content, meta = {}) {
  return addSystemMessage(workspaceId, kind, content, meta);
}

/** 供协作域把工作状态推进到执行中/失败等；submitted / ready 仍只由原有流程写。 */
export function setWorkspaceStatus(workspaceId, status) {
  const now = nowIso();
  getDb().prepare('UPDATE workspaces SET status = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
    .run(status, now, now, workspaceId);
}
