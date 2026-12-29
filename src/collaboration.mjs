import crypto from 'node:crypto';
import { getDb, getResult } from './store.mjs';
import { sha256 } from './auth.mjs';
import { visibleCapabilityVersion } from './capability-service.mjs';
import {
  addSystemEvent,
  importExecutionArtifacts,
  patchPlanNode,
  planNode,
  requireOwnedWorkspace,
  setWorkspaceStatus,
} from './workspaces.mjs';
import { manifestForArtifacts, manifestDigest, recordVerification, shapeVerification, verificationStateFor } from './verification.mjs';
import { emitEvent } from './events.mjs';

/**
 * 多 Agent 协作域。
 *
 * 边界（必须守住）：
 * - 云端不运行 Agent、不调度员工电脑；这里只做身份、授权、派发条件、执行实例记录、
 *   交接与控制权、命令投递和证据绑定。
 * - Agent 是谁、在哪台机器跑、用什么模型，由用户登记；四次判断分开做：
 *   能力匹配 / 权限允许 / Runtime 可用 / 用户同意派发。
 * - 生产 Agent 与验证 Agent 必须是两个身份；自己不能给自己出验收结论。
 * - 派发是幂等的：同样的上下文 + 节点 + Agent 重试不会产生第二个执行实例。
 */

const AGENT_ROLE = new Set(['producer', 'verifier', 'manager', 'observer']);
const DISPATCH_POLICY = new Set(['manual', 'allowed', 'blocked']);
const RUN_STATUS = new Set(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled']);
const COMMAND_TYPE = new Set(['task.assign', 'artifact.verify', 'run.pause', 'run.resume', 'collaboration.accept']);
const HEARTBEAT_TTL_MS = 15 * 60 * 1000;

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

function text(value, max, label, { required = false } = {}) {
  const out = String(value ?? '').trim();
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

/** 单连接 SQLite 事务：业务写入与事件写入同进同退。 */
let txDepth = 0;
function tx(fn) {
  if (txDepth > 0) return fn();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  txDepth += 1;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    txDepth -= 1;
  }
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspace_agents (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_key TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      runtime TEXT NOT NULL DEFAULT '',
      runtime_version TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      dispatch_policy TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'registered',
      last_seen_at TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_agents_key ON workspace_agents(workspace_id, agent_key);
    CREATE INDEX IF NOT EXISTS idx_workspace_agents_ws ON workspace_agents(workspace_id, role);

    CREATE TABLE IF NOT EXISTS workspace_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      agent_row_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL,
      runtime TEXT NOT NULL DEFAULT '',
      capability_ref TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      attempt INTEGER NOT NULL DEFAULT 1,
      parent_run_id TEXT NOT NULL DEFAULT '',
      producer_run_id TEXT NOT NULL DEFAULT '',
      command_id TEXT NOT NULL DEFAULT '',
      result_id TEXT NOT NULL DEFAULT '',
      verdict TEXT NOT NULL DEFAULT '',
      context_digest TEXT NOT NULL DEFAULT '',
      context_json TEXT NOT NULL DEFAULT '{}',
      checkpoint_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL DEFAULT '',
      heartbeat_at TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_runs_ws ON workspace_runs(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workspace_runs_node ON workspace_runs(workspace_id, node_id);

    CREATE TABLE IF NOT EXISTS workspace_handoffs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      from_run_id TEXT NOT NULL,
      to_run_id TEXT NOT NULL DEFAULT '',
      from_agent_row_id TEXT NOT NULL DEFAULT '',
      from_agent_id TEXT NOT NULL,
      to_agent_row_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'offered',
      reason TEXT NOT NULL DEFAULT '',
      checkpoint_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      accepted_at TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_handoffs_ws ON workspace_handoffs(workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS workspace_commands (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      message_type TEXT NOT NULL DEFAULT 'command',
      command_type TEXT NOT NULL,
      sender_type TEXT NOT NULL DEFAULT 'user',
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      recipient_type TEXT NOT NULL DEFAULT 'agent',
      recipient_id TEXT NOT NULL,
      recipient_name TEXT NOT NULL DEFAULT '',
      tenant_id TEXT NOT NULL DEFAULT '',
      conversation_id TEXT NOT NULL DEFAULT '',
      work_id TEXT NOT NULL,
      run_id TEXT NOT NULL DEFAULT '',
      correlation_id TEXT NOT NULL DEFAULT '',
      causation_id TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      delivery_policy TEXT NOT NULL DEFAULT 'at_least_once',
      expires_at TEXT NOT NULL DEFAULT '',
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      delivered_at TEXT NOT NULL DEFAULT '',
      ack_at TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      security_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_commands_idem ON workspace_commands(workspace_id, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_workspace_commands_recipient ON workspace_commands(workspace_id, recipient_id, delivery_status);
  `);
}

function workspaceRow(personId, workspaceId) {
  const row = requireOwnedWorkspace(personId, workspaceId);
  return row;
}

function contextOf(workspaceId) {
  const row = getDb().prepare('SELECT context_json, status, title, goal, visibility, person_id, plan_json FROM workspaces WHERE id = ?').get(workspaceId);
  return {
    row,
    context: jsonParse(row?.context_json ?? '{}', {}),
    plan: jsonParse(row?.plan_json ?? '[]', []),
  };
}

function agentRows(workspaceId) {
  return getDb().prepare('SELECT * FROM workspace_agents WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId);
}

function onlineAt(lastSeenAt) {
  if (!lastSeenAt) return false;
  const ts = Date.parse(lastSeenAt);
  return Number.isFinite(ts) && Date.now() - ts <= HEARTBEAT_TTL_MS;
}

function shapeAgent(row) {
  const capabilities = jsonParse(row.capabilities_json, []);
  const permissions = jsonParse(row.permissions_json, []);
  const online = row.status !== 'revoked' && onlineAt(row.last_seen_at);
  return {
    id: row.id,
    agent_key: row.agent_key,
    name: row.name,
    role: row.role,
    agent_id: row.agent_id,
    runtime: row.runtime,
    runtime_version: row.runtime_version,
    model: row.model,
    capabilities,
    permissions,
    dispatch_policy: row.dispatch_policy,
    status: row.status === 'revoked' ? 'revoked' : (online ? 'online' : 'offline'),
    online,
    last_seen_at: row.last_seen_at,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function actorById(workspaceId, agentRowId) {
  const row = getDb().prepare('SELECT * FROM workspace_agents WHERE workspace_id = ? AND (id = ? OR agent_key = ?)')
    .get(workspaceId, agentRowId, agentRowId);
  if (!row) throw fail(404, 'AGENT_ACTOR_NOT_FOUND', '这个 Agent 没有登记在当前工作里');
  if (row.status === 'revoked') throw fail(409, 'AGENT_ACTOR_REVOKED', '这个 Agent 登记已被撤销，不能继续派发');
  return row;
}

/** 把 context.agents（旧登记）迁成真实 Actor，不凭空发明新身份。 */
function ensureActors(workspaceId) {
  const { context } = contextOf(workspaceId);
  const existing = new Set(agentRows(workspaceId).map((row) => row.agent_key));
  const now = nowIso();
  for (const [index, agent] of (Array.isArray(context.agents) ? context.agents : []).entries()) {
    const key = String(agent.id ?? `agent-${index + 1}`).slice(0, 80);
    if (existing.has(key)) continue;
    const role = AGENT_ROLE.has(String(agent.role)) ? String(agent.role) : 'producer';
    getDb().prepare(`
      INSERT INTO workspace_agents
        (id, workspace_id, agent_key, name, role, agent_id, runtime, runtime_version, model, capabilities_json,
         permissions_json, dispatch_policy, status, last_seen_at, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId('act'),
      workspaceId,
      key,
      String(agent.name ?? key).slice(0, 80),
      role,
      String(agent.runtime || key).slice(0, 120),
      String(agent.runtime ?? '').slice(0, 80),
      '',
      '',
      JSON.stringify(Array.isArray(agent.capabilities) ? agent.capabilities : []),
      JSON.stringify(role === 'verifier' ? ['artifact:verify'] : ['artifact:write']),
      'manual',
      'registered',
      '',
      '从工作上下文登记迁移；尚未上报 Runtime 心跳。',
      now,
      now,
    );
  }
}

function defaultPermissions(role) {
  if (role === 'verifier') return ['artifact:verify'];
  if (role === 'observer') return [];
  return ['artifact:write'];
}

function upsertContextAgent(workspaceId, actor) {
  const { context } = contextOf(workspaceId);
  const agents = Array.isArray(context.agents) ? [...context.agents] : [];
  const index = agents.findIndex((item) => String(item.id ?? '') === actor.agent_key);
  const entry = {
    id: actor.agent_key,
    name: actor.name,
    role: actor.role,
    runtime: actor.runtime,
    capabilities: jsonParse(actor.capabilities_json, []),
    status: actor.status === 'revoked' ? 'revoked' : 'configured',
  };
  if (index >= 0) agents[index] = entry;
  else if (agents.length < 5) agents.push(entry);
  const next = { ...context, agents };
  getDb().prepare('UPDATE workspaces SET context_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(next), nowIso(), workspaceId);
}

export function registerAgent(personId, workspaceId, input) {
  workspaceRow(personId, workspaceId);
  ensureActors(workspaceId);
  const role = enumValue(input.role, AGENT_ROLE, 'producer', 'Agent 角色');
  const name = text(input.name, 80, 'Agent 名称', { required: true });
  const agentKey = optionalText(input.agent_key, 80, 'Agent 标识')
    || `${role}-${crypto.randomUUID().slice(0, 6)}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(agentKey)) {
    throw fail(400, 'AGENT_KEY_INVALID', 'Agent 标识只能使用字母、数字、点、下划线、短横线');
  }
  const agentId = text(input.agent_id ?? agentKey, 120, 'Runtime 身份', { required: true });
  const runtime = optionalText(input.runtime, 80, 'Runtime 类型');
  const capabilities = Array.isArray(input.capabilities)
    ? input.capabilities.slice(0, 8).map((item) => text(item, 160, 'Agent 能力')).filter(Boolean)
    : [];
  const permissions = Array.isArray(input.permissions) && input.permissions.length
    ? input.permissions.slice(0, 8).map((item) => String(item))
    : defaultPermissions(role);
  const dispatchPolicy = enumValue(input.dispatch_policy, DISPATCH_POLICY, 'manual', '派发策略');
  const now = nowIso();
  const duplicateKey = agentRows(workspaceId).find((row) => row.agent_key === agentKey);
  if (duplicateKey) throw fail(409, 'AGENT_KEY_EXISTS', '这个工作里已经有同标识的 Agent');
  if (role === 'verifier' && agentRows(workspaceId).some((row) => row.role === 'verifier' && row.agent_id === agentId)) {
    throw fail(409, 'VERIFIER_IDENTITY_REUSED', '验证 Agent 必须使用独立身份；这个 Runtime 身份已被另一个验证 Agent 使用');
  }
  const actorRowId = newId('act');
  getDb().prepare(`
    INSERT INTO workspace_agents
      (id, workspace_id, agent_key, name, role, agent_id, runtime, runtime_version, model, capabilities_json,
       permissions_json, dispatch_policy, status, last_seen_at, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    actorRowId,
    workspaceId,
    agentKey,
    name,
    role,
    agentId,
    runtime,
    optionalText(input.runtime_version, 60, 'Runtime 版本'),
    optionalText(input.model, 80, '模型'),
    JSON.stringify(capabilities),
    JSON.stringify(permissions),
    dispatchPolicy,
    'registered',
    '',
    optionalText(input.note, 500, '说明'),
    now,
    now,
  );
  const actor = getDb().prepare('SELECT * FROM workspace_agents WHERE id = ?').get(actorRowId);
  upsertContextAgent(workspaceId, actor);
  emitEvent({
    eventType: 'agent.registered',
    workspaceId,
    tenantId: '',
    sender: { type: 'user', id: personId, name: personId },
    payload: { agent_row_id: actor.id, agent_key: agentKey, role, runtime, capabilities },
  });
  addSystemEvent(workspaceId, 'note', `已登记 ${role === 'verifier' ? '验证' : '生产'} Agent：${name}（${runtime || '未填 Runtime'}）`, {
    event: 'agent.registered',
    agent_key: agentKey,
    role,
  });
  return shapeAgent(actor);
}

export function updateAgent(personId, workspaceId, agentRowId, input) {
  workspaceRow(personId, workspaceId);
  const actor = actorById(workspaceId, agentRowId);
  if (input.dispatch_policy !== undefined) {
    const policy = enumValue(input.dispatch_policy, DISPATCH_POLICY, actor.dispatch_policy, '派发策略');
    getDb().prepare('UPDATE workspace_agents SET dispatch_policy = ?, updated_at = ? WHERE id = ?').run(policy, nowIso(), actor.id);
    emitEvent({
      eventType: 'agent.policy_changed',
      workspaceId,
      sender: { type: 'user', id: personId, name: personId },
      payload: { agent_row_id: actor.id, from: actor.dispatch_policy, to: policy },
    });
  }
  if (input.capabilities !== undefined) {
    const caps = Array.isArray(input.capabilities) ? input.capabilities.slice(0, 8).map((item) => String(item).slice(0, 160)) : [];
    getDb().prepare('UPDATE workspace_agents SET capabilities_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(caps), nowIso(), actor.id);
  }
  if (input.runtime !== undefined) {
    getDb().prepare('UPDATE workspace_agents SET runtime = ?, updated_at = ? WHERE id = ?')
      .run(optionalText(input.runtime, 80, 'Runtime 类型'), nowIso(), actor.id);
  }
  const next = getDb().prepare('SELECT * FROM workspace_agents WHERE id = ?').get(actor.id);
  upsertContextAgent(workspaceId, next);
  return shapeAgent(next);
}

export function revokeAgent(personId, workspaceId, agentRowId) {
  workspaceRow(personId, workspaceId);
  const actor = actorById(workspaceId, agentRowId);
  const live = getDb().prepare(
    "SELECT id FROM workspace_runs WHERE workspace_id = ? AND agent_row_id = ? AND status IN ('queued','running','paused')",
  ).all(workspaceId, actor.id);
  if (live.length > 0) throw fail(409, 'AGENT_HAS_ACTIVE_RUN', '这个 Agent 还有未结束的执行实例；先暂停/结束再撤销登记');
  getDb().prepare("UPDATE workspace_agents SET status = 'revoked', updated_at = ? WHERE id = ?").run(nowIso(), actor.id);
  emitEvent({
    eventType: 'agent.revoked',
    workspaceId,
    sender: { type: 'user', id: personId, name: personId },
    payload: { agent_row_id: actor.id, agent_key: actor.agent_key },
  });
  return shapeAgent(getDb().prepare('SELECT * FROM workspace_agents WHERE id = ?').get(actor.id));
}

/** 本地 Runtime 心跳：证明材料来自本地 Agent，不是云端推测。 */
export function heartbeatAgent(personId, workspaceId, agentRowId, input = {}) {
  workspaceRow(personId, workspaceId);
  const actor = actorById(workspaceId, agentRowId);
  const now = nowIso();
  getDb().prepare(
    "UPDATE workspace_agents SET status = 'registered', last_seen_at = ?, runtime_version = ?, updated_at = ? WHERE id = ?",
  ).run(
    now,
    optionalText(input.runtime_version, 60, 'Runtime 版本') || actor.runtime_version,
    now,
    actor.id,
  );
  emitEvent({
    eventType: 'agent.heartbeat',
    workspaceId,
    sender: { type: 'agent', id: actor.agent_id, name: actor.name },
    payload: {
      agent_row_id: actor.id,
      runtime: actor.runtime,
      runtime_version: optionalText(input.runtime_version, 60, 'Runtime 版本') || actor.runtime_version,
      host_label: optionalText(input.host_label, 120, '主机标识'),
    },
  });
  return shapeAgent(getDb().prepare('SELECT * FROM workspace_agents WHERE id = ?').get(actor.id));
}

function requiredPermissionForNode(node) {
  if (node.kind === 'review') return 'artifact:verify';
  if (node.kind === 'compose') return 'artifact:write';
  return '';
}

/**
 * 派发判断分开返回，不合并成一个“可执行”。
 * 原有四项（能力匹配 / 权限 / Runtime / 用户确认）各自独立；上下文是否已就绪是第五项，
 * 因为 dispatchRun 本来就会在 prepared_at 为空时拒绝，不列出来就会出现“四项全过但派发被拒”。
 * requirePrepared=false 只给交接用：交接的前置是“生产执行已完成 + 产物可验证”，
 * 上下文快照沿用生产那次执行，不要求重新标记准备就绪。
 */
export function dispatchCheck(personId, person, workspaceId, { nodeId, agentRowId, confirmUserAssent = false, requirePrepared = true } = {}) {
  workspaceRow(personId, workspaceId);
  ensureActors(workspaceId);
  const { context, plan } = contextOf(workspaceId);
  const node = nodeId ? plan.find((step) => step.id === nodeId) : plan.find((step) => step.status !== 'done');
  if (!node) throw fail(404, 'STEP_NOT_FOUND', '没有可派发的执行节点');
  const actorRow = actorById(workspaceId, agentRowId);
  const actor = shapeAgent(actorRow);
  const capabilityRef = String(node.capability || '').trim()
    || (node.kind === 'compose' && context.capability ? `${context.capability.key}@${context.capability.version}` : '');

  let contextCheck;
  if (!requirePrepared) {
    contextCheck = { ok: true, detail: '交接沿用生产执行的上下文快照，不要求重新标记准备就绪' };
  } else if (context.prepared_at) {
    contextCheck = { ok: true, detail: `上下文已于 ${context.prepared_at} 标记准备就绪` };
  } else {
    contextCheck = {
      ok: false,
      reason: 'CONTEXT_NOT_PREPARED',
      detail: '工作上下文还没标记准备就绪；派发会被拒绝，先核对上下文再点“标记准备就绪”',
    };
  }

  let capabilityMatch = { ok: true, detail: '节点未绑定能力，按节点说明执行' };
  if (capabilityRef) {
    const [key, ...versionParts] = capabilityRef.split('@');
    const version = versionParts.join('@') || null;
    const visible = visibleCapabilityVersion(person, key, version);
    if (!visible) {
      capabilityMatch = { ok: false, reason: 'CAPABILITY_NOT_VISIBLE', detail: `能力 ${capabilityRef} 不存在或当前身份无权读取` };
    } else {
      const declared = actor.capabilities;
      const match = declared.find((item) => {
        const [dKey, ...dVersion] = String(item).split('@');
        if (dKey !== key) return false;
        return dVersion.length === 0 || dVersion.join('@') === visible.version;
      });
      capabilityMatch = match
        ? { ok: true, detail: `Agent 声明能力 ${match} 覆盖节点 ${capabilityRef}` }
        : { ok: false, reason: 'CAPABILITY_NOT_DECLARED', detail: `Agent 没有声明 ${capabilityRef}；先让本地 Agent 回报已安装该能力` };
    }
  }

  const permission = requiredPermissionForNode(node);
  let permissionCheck;
  if (node.kind === 'review' && actor.role !== 'verifier') {
    permissionCheck = { ok: false, reason: 'ROLE_NOT_VERIFIER', detail: '检查节点只能由独立验证 Agent 执行，生产 Agent 不能自证' };
  } else if (node.kind === 'compose' && actor.role === 'verifier') {
    permissionCheck = { ok: false, reason: 'ROLE_NOT_PRODUCER', detail: '验证 Agent 不承担生产；请把生产节点派给生产 Agent' };
  } else if (permission && !actor.permissions.includes(permission)) {
    permissionCheck = { ok: false, reason: 'PERMISSION_MISSING', detail: `Agent 未声明权限 ${permission}` };
  } else {
    permissionCheck = { ok: true, detail: permission ? `已声明 ${permission}` : '该节点不需要额外权限' };
  }

  let runtimeCheck;
  if (!actor.runtime) {
    runtimeCheck = { ok: false, reason: 'RUNTIME_UNDECLARED', detail: 'Agent 没有登记 Runtime；先登记本地 Runtime' };
  } else if (!actor.online) {
    runtimeCheck = { ok: false, reason: 'RUNTIME_OFFLINE', detail: `Runtime ${actor.runtime} 没有 15 分钟内的心跳；本轮由本地 Agent 主动上报后才可派发` };
  } else {
    runtimeCheck = { ok: true, detail: `Runtime ${actor.runtime} 心跳 ${actor.last_seen_at}` };
  }

  let assentCheck;
  if (actor.dispatch_policy === 'blocked') {
    assentCheck = { ok: false, reason: 'USER_BLOCKED', detail: '你把这个 Agent 的派发策略设为禁止' };
  } else if (actor.dispatch_policy === 'manual' && !confirmUserAssent) {
    assentCheck = { ok: false, reason: 'USER_ASSENT_REQUIRED', detail: '派发策略为“每次确认”；本次需要你明确确认派发给这个 Agent' };
  } else {
    assentCheck = { ok: true, detail: actor.dispatch_policy === 'allowed' ? '你已允许这个 Agent 接收派发' : '本次已由你确认派发' };
  }

  const blockers = [contextCheck, capabilityMatch, permissionCheck, runtimeCheck, assentCheck]
    .filter((item) => !item.ok)
    .map((item) => item.reason);

  return {
    ready: blockers.length === 0,
    node_id: node.id,
    node_title: node.title,
    node_kind: node.kind,
    capability_ref: capabilityRef,
    agent: actor,
    checks: {
      context_prepared: contextCheck,
      capability_match: capabilityMatch,
      permission: permissionCheck,
      runtime_available: runtimeCheck,
      user_assent: assentCheck,
    },
    blockers,
  };
}

function conversationId(workspaceId) {
  return `conv_${workspaceId}`;
}

function shapeCommand(row) {
  return {
    id: row.id,
    message_type: row.message_type,
    schema_version: row.schema_version,
    command_type: row.command_type,
    sender: { type: row.sender_type, id: row.sender_id, name: row.sender_name },
    recipient: { type: row.recipient_type, id: row.recipient_id, name: row.recipient_name },
    tenant_id: row.tenant_id,
    conversation_id: row.conversation_id,
    work_id: row.work_id,
    run_id: row.run_id,
    correlation_id: row.correlation_id,
    causation_id: row.causation_id,
    idempotency_key: row.idempotency_key,
    payload: jsonParse(row.payload_json, {}),
    delivery_policy: row.delivery_policy,
    expires_at: row.expires_at,
    delivery_status: row.delivery_status,
    attempts: row.attempts,
    delivered_at: row.delivered_at,
    ack_at: row.ack_at,
    last_error: row.last_error,
    security: jsonParse(row.security_json, {}),
    created_at: row.created_at,
  };
}

function shapeRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    node_id: row.node_id,
    agent_row_id: row.agent_row_id,
    agent_id: row.agent_id,
    agent_name: row.agent_name,
    actor_role: row.actor_role,
    runtime: row.runtime,
    capability_ref: row.capability_ref,
    status: row.status,
    attempt: row.attempt,
    parent_run_id: row.parent_run_id || '',
    producer_run_id: row.producer_run_id || '',
    command_id: row.command_id || '',
    result_id: row.result_id || '',
    verdict: row.verdict || '',
    context_digest: row.context_digest,
    context: jsonParse(row.context_json, {}),
    checkpoint: jsonParse(row.checkpoint_json, {}),
    reason: row.reason || '',
    started_at: row.started_at,
    finished_at: row.finished_at,
    created_at: row.created_at,
  };
}

function insertCommand({
  workspaceId, person, commandType, actor, runId, idempotencyKey, payload, expiresAt,
  correlationId = '', causationId = '',
}) {
  const now = nowIso();
  const row = {
    id: newId('cmd'),
    workspace_id: workspaceId,
    schema_version: 1,
    message_type: 'command',
    command_type: commandType,
    sender_type: 'user',
    sender_id: person.id,
    sender_name: person.name ?? person.id,
    recipient_type: 'agent',
    recipient_id: actor.id,
    recipient_name: actor.name,
    tenant_id: person.team ?? '',
    conversation_id: conversationId(workspaceId),
    work_id: workspaceId,
    run_id: runId,
    correlation_id: correlationId || runId,
    causation_id: causationId,
    idempotency_key: idempotencyKey,
    payload_json: JSON.stringify(payload ?? {}),
    delivery_policy: 'at_least_once',
    expires_at: expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    delivery_status: 'pending',
    attempts: 0,
    delivered_at: '',
    ack_at: '',
    last_error: '',
    security_json: JSON.stringify({
      person_id: person.id,
      workspace_id: workspaceId,
      visibility: 'private',
      recipient_runtime: actor.runtime,
      scopes: ['result:sync'],
      note: '命令只传给被指定的本地 Agent；云端不执行命令本身。',
    }),
    created_at: now,
  };
  getDb().prepare(`
    INSERT INTO workspace_commands
      (id, workspace_id, schema_version, message_type, command_type, sender_type, sender_id, sender_name,
       recipient_type, recipient_id, recipient_name, tenant_id, conversation_id, work_id, run_id,
       correlation_id, causation_id, idempotency_key, payload_json, delivery_policy, expires_at,
       delivery_status, attempts, delivered_at, ack_at, last_error, security_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.workspace_id, row.schema_version, row.message_type, row.command_type, row.sender_type,
    row.sender_id, row.sender_name, row.recipient_type, row.recipient_id, row.recipient_name, row.tenant_id,
    row.conversation_id, row.work_id, row.run_id, row.correlation_id, row.causation_id, row.idempotency_key,
    row.payload_json, row.delivery_policy, row.expires_at, row.delivery_status, row.attempts, row.delivered_at,
    row.ack_at, row.last_error, row.security_json, row.created_at,
  );
  return row;
}

function findCommand(workspaceId, idempotencyKey) {
  return getDb().prepare(
    'SELECT * FROM workspace_commands WHERE workspace_id = ? AND idempotency_key = ?',
  ).get(workspaceId, idempotencyKey) ?? null;
}

function runById(workspaceId, runId) {
  return getDb().prepare('SELECT * FROM workspace_runs WHERE workspace_id = ? AND id = ?').get(workspaceId, runId) ?? null;
}

function requireRun(workspaceId, runId) {
  const run = runById(workspaceId, runId);
  if (!run) throw fail(404, 'RUN_NOT_FOUND', '执行实例不存在');
  return run;
}

function nodeArtifactsForRun(workspaceId, run) {
  const byRun = getDb().prepare(
    'SELECT * FROM workspace_artifacts WHERE workspace_id = ? AND run_id = ? ORDER BY created_at ASC',
  ).all(workspaceId, run.id);
  if (byRun.length > 0) return byRun;
  const ids = (run.context && Array.isArray(run.context.artifact_ids)) ? run.context.artifact_ids : [];
  if (ids.length === 0) return [];
  return getDb().prepare(
    `SELECT * FROM workspace_artifacts WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
  ).all(workspaceId, ...ids);
}

/**
 * 派发幂等键只由“这次任务本身”决定：目标、要求、节点内容、输入哈希、能力。
 * 不包含消息/事件/产物，否则同一次派发的重试会因为自己刚写下的消息而算出新键。
 */
function dispatchDigest(workspaceId, node, context, capabilityRef) {
  const inputs = getDb().prepare('SELECT id, sha256 FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId);
  return sha256(JSON.stringify({
    goal: context.goal ?? '',
    requirement: context.requirement ?? '',
    node: {
      id: node.id, title: node.title, kind: node.kind, instructions: node.instructions, capability: node.capability,
    },
    inputs: inputs.map((item) => [item.id, item.sha256]),
    business: context.business ?? null,
    capability_ref: capabilityRef,
  }));
}

/**
 * 派发：把节点交给一个真实登记的本地 Agent。
 * 前置：上下文已准备、节点未完成、派发判断（五项，含上下文就绪）全部通过。
 */
export function dispatchRun(personId, person, workspaceId, input = {}) {
  const wsRow = workspaceRow(personId, workspaceId);
  ensureActors(workspaceId);
  if (wsRow.status === 'submitted') throw fail(409, 'WORKSPACE_SUBMITTED', '本轮已提交，不能重新派发；先撤回交付或新建工作');
  const { context, plan } = contextOf(workspaceId);
  if (!context.prepared_at) throw fail(409, 'CONTEXT_NOT_PREPARED', '先把工作上下文标记准备就绪，再派发给本地 Agent');
  const nodeId = text(input.node_id, 80, '执行节点', { required: true });
  const node = plan.find((step) => step.id === nodeId);
  if (!node) throw fail(404, 'STEP_NOT_FOUND', '执行节点不存在');
  if (node.status === 'done') throw fail(409, 'STEP_ALREADY_DONE', '这个节点已经完成；如需重做，先重置节点状态');
  // 验证实例只能由 handoff 创建：直接派发会得到一个既不能回传产物（reportRun 拒绝 verifier）
  // 也不能写验证结论（submitVerification 要求 handoff）的死状态。
  if (node.kind === 'review') {
    throw fail(409, 'REVIEW_REQUIRES_HANDOFF', '验证节点不能直接派发；先让生产 Agent 完成执行，再把产物交接给独立验证 Agent');
  }
  const gate = dispatchCheck(personId, person, workspaceId, {
    nodeId,
    agentRowId: text(input.agent_id, 120, 'Agent', { required: true }),
    confirmUserAssent: input.confirm_user_assent === true,
  });
  if (!gate.ready) {
    throw fail(409, 'DISPATCH_BLOCKED', '派发条件不满足；五项判断必须分别通过', gate.checks);
  }

  const digest = dispatchDigest(workspaceId, node, { ...context, goal: wsRow.goal }, gate.capability_ref);
  const idempotencyKey = optionalText(input.idempotency_key, 120, '幂等键')
    || `dispatch:${nodeId}:${gate.agent.id}:${digest}`;
  const existing = findCommand(workspaceId, idempotencyKey);
  if (existing) {
    return {
      duplicate: true,
      command: shapeCommand(existing),
      run: shapeRun(runById(workspaceId, existing.run_id)),
      gate,
      workspace_status: wsRow.status,
    };
  }

  const actorRow = actorById(workspaceId, gate.agent.id);
  const artifacts = getDb().prepare(
    'SELECT id, name, version, sha256 FROM workspace_artifacts WHERE workspace_id = ? ORDER BY created_at ASC',
  ).all(workspaceId);
  const inputIds = getDb().prepare('SELECT id, kind, name FROM workspace_inputs WHERE workspace_id = ?').all(workspaceId);

  return tx(() => {
    const runId = newId('run');
    const now = nowIso();
    const contextSnapshot = {
      role: actorRow.role,
      agent_key: actorRow.agent_key,
      runtime: actorRow.runtime,
      node_id: node.id,
      node_kind: node.kind,
      capability_ref: gate.capability_ref,
      context_digest: digest,
      goal: wsRow.goal,
      requirement: String(context.requirement ?? ''),
      business: context.business ?? null,
      input_ids: inputIds.map((item) => item.id),
      artifact_ids: artifacts.map((item) => item.id),
      artifact_manifest_sha256: manifestDigest(manifestForArtifacts(artifacts)),
      note: '执行上下文是本实例的快照；之后工作上下文变化不会静默改写这次派发。',
    };
    getDb().prepare(`
      INSERT INTO workspace_runs
        (id, workspace_id, node_id, agent_row_id, agent_id, agent_name, actor_role, runtime, capability_ref,
         status, attempt, parent_run_id, producer_run_id, command_id, result_id, verdict, context_digest,
         context_json, checkpoint_json, reason, started_at, heartbeat_at, finished_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId, workspaceId, node.id, actorRow.id, actorRow.agent_id, actorRow.name, actorRow.role, actorRow.runtime,
      gate.capability_ref, 'running', 1, '', '', '', '', '', digest, JSON.stringify(contextSnapshot), '{}',
      '', now, now, '', now,
    );

    const command = insertCommand({
      workspaceId,
      person,
      commandType: 'task.assign',
      actor: { id: actorRow.id, name: actorRow.name, runtime: actorRow.runtime },
      runId,
      idempotencyKey,
      payload: {
        node_id: node.id,
        node_title: node.title,
        node_kind: node.kind,
        instructions: node.instructions,
        capability_ref: gate.capability_ref,
        context_digest: digest,
        input_ids: inputIds.map((item) => item.id),
        artifacts: artifacts.map((item) => ({ id: item.id, name: item.name, version: item.version, sha256: item.sha256 })),
        expected_delivery: '用 MCP sync_result 或 POST /api/v1/results 回传真实产物，再报告 run 完成',
        agent: { agent_row_id: actorRow.id, agent_id: actorRow.agent_id, role: actorRow.role, runtime: actorRow.runtime },
        permission: 'result:sync',
      },
    });
    getDb().prepare('UPDATE workspace_runs SET command_id = ? WHERE id = ?').run(command.id, runId);
    getDb().prepare('UPDATE workspace_commands SET run_id = ? WHERE id = ?').run(runId, command.id);
    patchPlanNode(workspaceId, node.id, { status: 'running', agent_id: actorRow.agent_key, run_id: runId, result_id: node.result_id ?? null });
    setWorkspaceStatus(workspaceId, 'active');
    emitEvent({
      eventType: 'run.dispatched',
      workspaceId,
      tenantId: person.team ?? '',
      sender: { type: 'user', id: personId, name: person.name ?? personId },
      recipient: { type: 'agent', id: actorRow.agent_id },
      runId,
      correlationId: runId,
      causationId: command.id,
      payload: {
        node_id: node.id,
        agent_row_id: actorRow.id,
        agent_key: actorRow.agent_key,
        runtime: actorRow.runtime,
        capability_ref: gate.capability_ref,
        context_digest: digest,
        command_id: command.id,
      },
    });
    addSystemEvent(workspaceId, 'note', `节点「${node.title}」已派发给 ${actorRow.name}（${actorRow.runtime}）；云端只记录命令，不代跑。`, {
      event: 'run.dispatched',
      run_id: runId,
      command_id: command.id,
      agent: actorRow.agent_key,
    });
    return {
      duplicate: false,
      command: shapeCommand({ ...command, run_id: runId }),
      run: shapeRun(runById(workspaceId, runId)),
      gate,
      workspace_status: 'active',
    };
  });
}

/** 本地 Agent 拉取待办命令。读取即投递（delivered），不改变业务状态。 */
export function inboxCommands(personId, workspaceId, { agentRowId = '', status = 'pending', limit = 50 } = {}) {
  workspaceRow(personId, workspaceId);
  const now = nowIso();
  const rows = getDb().prepare(
    'SELECT * FROM workspace_commands WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 200',
  ).all(workspaceId);
  const filtered = rows.filter((row) => {
    if (agentRowId && row.recipient_id !== agentRowId && row.recipient_name !== agentRowId) return false;
    if (status === 'all') return true;
    if (status === 'pending') return row.delivery_status === 'pending' || row.delivery_status === 'delivered';
    return row.delivery_status === status;
  });
  const out = [];
  for (const row of filtered.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 100))) {
    let next = row;
    if (row.expires_at && Date.parse(row.expires_at) < Date.now() && row.delivery_status !== 'acked') {
      getDb().prepare("UPDATE workspace_commands SET delivery_status = 'expired', last_error = 'command expired before ack' WHERE id = ?").run(row.id);
      next = { ...row, delivery_status: 'expired' };
    } else if (row.delivery_status === 'pending') {
      getDb().prepare("UPDATE workspace_commands SET delivery_status = 'delivered', delivered_at = ?, attempts = attempts + 1 WHERE id = ?")
        .run(now, row.id);
      next = { ...row, delivery_status: 'delivered', delivered_at: now, attempts: row.attempts + 1 };
    }
    out.push(shapeCommand(next));
  }
  return { items: out, total: filtered.length };
}

export function ackCommand(personId, workspaceId, commandId, input = {}) {
  workspaceRow(personId, workspaceId);
  const row = getDb().prepare('SELECT * FROM workspace_commands WHERE workspace_id = ? AND id = ?').get(workspaceId, commandId);
  if (!row) throw fail(404, 'COMMAND_NOT_FOUND', '命令不存在');
  if (row.delivery_status === 'acked') {
    return { command: shapeCommand(row), duplicate: true, acknowledged_at: row.ack_at };
  }
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
    throw fail(409, 'COMMAND_EXPIRED', '命令已过期；让派发方重新投递，或使用 resend 续期');
  }
  const now = nowIso();
  return tx(() => {
    getDb().prepare("UPDATE workspace_commands SET delivery_status = 'acked', ack_at = ?, last_error = ? WHERE id = ?")
      .run(now, optionalText(input.note, 200, '确认说明'), row.id);
    if (row.run_id) {
      const run = runById(workspaceId, row.run_id);
      if (run && run.status === 'queued') {
        getDb().prepare("UPDATE workspace_runs SET status = 'running', started_at = ?, heartbeat_at = ? WHERE id = ?")
          .run(now, now, run.id);
        const handoff = getDb().prepare("SELECT * FROM workspace_handoffs WHERE workspace_id = ? AND to_run_id = ?").get(workspaceId, run.id);
        if (handoff && handoff.state === 'offered') {
          getDb().prepare("UPDATE workspace_handoffs SET state = 'accepted', accepted_at = ? WHERE id = ?").run(now, handoff.id);
          emitEvent({
            eventType: 'handoff.accepted', workspaceId, runId: run.id, correlationId: handoff.id,
            sender: { type: 'agent', id: run.agent_id, name: run.agent_name },
            payload: { handoff_id: handoff.id, from_run_id: handoff.from_run_id, to_run_id: run.id },
          });
        }
      }
    }
    emitEvent({
      eventType: 'command.acked',
      workspaceId,
      runId: row.run_id,
      correlationId: row.id,
      sender: { type: 'agent', id: row.recipient_id, name: row.recipient_name },
      payload: { command_id: row.id, command_type: row.command_type, note: optionalText(input.note, 200, '确认说明') },
    });
    return { command: shapeCommand(getDb().prepare('SELECT * FROM workspace_commands WHERE id = ?').get(row.id)), duplicate: false, acknowledged_at: now };
  });
}

export function resendCommand(personId, workspaceId, commandId) {
  workspaceRow(personId, workspaceId);
  const row = getDb().prepare('SELECT * FROM workspace_commands WHERE workspace_id = ? AND id = ?').get(workspaceId, commandId);
  if (!row) throw fail(404, 'COMMAND_NOT_FOUND', '命令不存在');
  if (row.delivery_status === 'acked') throw fail(409, 'COMMAND_ALREADY_ACKED', '命令已被本地 Agent 确认，不能重发');
  if (row.attempts >= 3) throw fail(409, 'COMMAND_RETRY_EXHAUSTED', '这条命令已经重发 3 次；请重新派发或检查本地 Agent');
  const now = nowIso();
  getDb().prepare(`
    UPDATE workspace_commands
    SET delivery_status = 'pending', expires_at = ?, attempts = attempts, last_error = 'resent by user'
    WHERE id = ?
  `).run(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), row.id);
  emitEvent({
    eventType: 'command.resent', workspaceId, runId: row.run_id, correlationId: row.id,
    sender: { type: 'user', id: personId, name: personId },
    payload: { command_id: row.id, attempts: row.attempts },
  });
  return shapeCommand(getDb().prepare('SELECT * FROM workspace_commands WHERE id = ?').get(row.id));
}

/**
 * 执行实例回传：关联真实 result，导入文本产物，节点完成。
 * 失败也要落库（run.failed），不允许静默重试产生重复副作用。
 */
export function reportRun(personId, person, workspaceId, runId, input = {}) {
  workspaceRow(personId, workspaceId);
  const run = requireRun(workspaceId, runId);
  if (run.status === 'completed') throw fail(409, 'RUN_ALREADY_COMPLETED', '这个执行实例已经完成');
  if (!['running', 'queued', 'paused'].includes(run.status)) throw fail(409, 'RUN_NOT_REPORTABLE', `执行实例状态为 ${run.status}，不能回传`);
  if (run.actor_role === 'verifier') throw fail(403, 'VERIFIER_CANNOT_PRODUCE', '验证 Agent 的执行实例不能回传生产产物；请用验证接口');
  const outcome = input.status === 'failed' ? 'failed' : 'completed';
  const note = optionalText(input.note, 1000, '执行说明');
  const now = nowIso();

  if (outcome === 'failed') {
    const reason = text(input.reason ?? note, 1000, '失败原因', { required: true });
    return tx(() => {
      getDb().prepare("UPDATE workspace_runs SET status = 'failed', finished_at = ?, reason = ? WHERE id = ?").run(now, reason, run.id);
      patchPlanNode(workspaceId, run.node_id, { status: 'failed', note: reason });
      emitEvent({
        eventType: 'run.failed', workspaceId, runId: run.id,
        sender: { type: 'agent', id: run.agent_id, name: run.agent_name },
        payload: { node_id: run.node_id, reason, failed_at: now },
      });
      addSystemEvent(workspaceId, 'decision', `执行失败：${run.agent_name} · 节点 ${run.node_id} · ${reason}`, {
        event: 'run.failed', run_id: run.id, reason,
      });
      return { run: shapeRun(getDb().prepare('SELECT * FROM workspace_runs WHERE id = ?').get(run.id)), imported: [], skipped: [] };
    });
  }

  const resultId = text(input.result_id, 200, '执行结果', { required: true });
  const result = getResult({ id: personId, team: person.team }, resultId);
  if (!result) throw fail(404, 'RESULT_NOT_FOUND', '执行结果不存在，或当前身份无权读取');
  if (result.person_id !== personId) throw fail(403, 'RESULT_NOT_OWNED', '只能回传当前身份自己的执行结果');
  if (String(result.agent ?? '') && String(result.agent) !== String(run.agent_id)) {
    throw fail(409, 'RESULT_AGENT_MISMATCH', '执行结果里登记的 Agent 与本次执行实例不一致；不能把别人的产物记到这次派发上', {
      expected: run.agent_id,
      actual: result.agent,
    });
  }

  return tx(() => {
    const executionId = newId('exe');
    getDb().prepare(`
      INSERT INTO workspace_executions(id, workspace_id, step_id, result_id, run_id, note, result_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      executionId, workspaceId, run.node_id, result.id, result.run_id,
      `run ${run.id} 回传`, JSON.stringify({
        run_id: result.run_id,
        task: result.task,
        agent: result.agent,
        acceptance: result.acceptance,
        artifact_count: result.artifact_count,
        created_at: result.created_at,
        finished_at: result.finished_at,
      }), now,
    );
    const imported = importExecutionArtifacts(workspaceId, result, executionId, run.id);
    getDb().prepare(`
      UPDATE workspace_runs SET status = 'completed', result_id = ?, finished_at = ?, reason = ? WHERE id = ?
    `).run(result.id, now, note, run.id);
    patchPlanNode(workspaceId, run.node_id, {
      status: 'done',
      result_id: result.id,
      run_id: run.id,
      agent_id: run.agent_row_id ? getDb().prepare('SELECT agent_key FROM workspace_agents WHERE id = ?').get(run.agent_row_id)?.agent_key ?? '' : '',
      note: note || '执行实例已回传',
    });
    emitEvent({
      eventType: 'run.completed', workspaceId, runId: run.id, correlationId: result.id,
      sender: { type: 'agent', id: run.agent_id, name: run.agent_name },
      payload: {
        node_id: run.node_id,
        result_id: result.id,
        run_id: result.run_id,
        imported_artifacts: imported.imported.map((item) => ({ name: item.name, version: item.version, sha256: item.sha256 ?? '' })),
        skipped: imported.skipped,
        execution_id: executionId,
      },
    });
    addSystemEvent(workspaceId, 'note', `${run.agent_name} 回传执行结果：${result.run_id}，导入 ${imported.imported.length} 个产物`, {
      event: 'run.completed', run_id: run.id, result_id: result.id,
    });
    return {
      run: shapeRun(getDb().prepare('SELECT * FROM workspace_runs WHERE id = ?').get(run.id)),
      imported: imported.imported,
      skipped: imported.skipped,
      execution_id: executionId,
    };
  });
}

function requirePassedProducerRun(workspaceId, runId) {
  const run = requireRun(workspaceId, runId);
  if (run.actor_role === 'verifier') throw fail(403, 'RUN_IS_VERIFIER', '不能把验证实例再交接给下一个验证 Agent');
  if (run.status !== 'completed') throw fail(409, 'RUN_NOT_COMPLETED', '生产实例还没有完成；先回传产物再交接');
  if (!run.result_id) throw fail(409, 'RUN_RESULT_MISSING', '生产实例没有绑定执行结果，不能交接');
  return run;
}

/**
 * 生产 → 独立验证的交接。验证 Agent 必须是另一个身份；
 * 交接会生成新的执行实例和 artifact.verify 命令，验证实例拿到的输入是产物清单，不是生产者的自述。
 */
export function offerHandoff(personId, person, workspaceId, runId, input = {}) {
  workspaceRow(personId, workspaceId);
  ensureActors(workspaceId);
  const producerRun = requirePassedProducerRun(workspaceId, runId);
  const toRowId = text(input.to_agent_id, 120, '接收 Agent', { required: true });
  const verifierRow = actorById(workspaceId, toRowId);
  if (verifierRow.role !== 'verifier') throw fail(409, 'HANDOFF_REQUIRES_VERIFIER', '独立验证只能交给登记为 verifier 的 Agent');
  if (verifierRow.id === producerRun.agent_row_id || verifierRow.agent_id === producerRun.agent_id) {
    throw fail(409, 'VERIFIER_IDENTITY_CONFLICT', '验证 Agent 与生产 Agent 不能是同一个身份；独立验证必须换个 Agent');
  }
  const artifacts = nodeArtifactsForRun(workspaceId, producerRun);
  if (artifacts.length === 0) throw fail(409, 'NO_ARTIFACTS_TO_VERIFY', '这次执行没有可验证的产物；先让生产 Agent 回传产物');
  const nodeId = optionalText(input.node_id, 80, '验证节点') || 'step-review';
  const node = planNode(workspaceId, nodeId);
  if (!node) throw fail(404, 'STEP_NOT_FOUND', '验证节点不存在；先在工作计划里保留检查节点');
  if (node.status === 'done') {
    // 允许“产物改版后重新验证”，但必须是验证结论已经 stale；
    // 没有改版就重复交接只会产生重复执行，直接拒绝。
    const state = verificationStateFor(workspaceId, artifacts.map((item) => item.id));
    if (state.status !== 'stale') {
      throw fail(409, 'STEP_ALREADY_DONE', '验证节点已完成，且当前产物没有被改动；不需要重新验证');
    }
  }
  const gate = dispatchCheck(personId, person, workspaceId, {
    nodeId,
    agentRowId: verifierRow.id,
    confirmUserAssent: input.confirm_user_assent === true,
    // 交接不要求“上下文重新准备就绪”：验证 Agent 用的是生产那次执行的上下文快照。
    requirePrepared: false,
  });
  if (!gate.ready) throw fail(409, 'DISPATCH_BLOCKED', '验证 Agent 的派发条件不满足', gate.checks);

  const digest = manifestDigest(manifestForArtifacts(artifacts));
  const idempotencyKey = optionalText(input.idempotency_key, 120, '幂等键') || `handoff:${runId}:${verifierRow.id}:${digest}`;
  const existingHandoff = getDb().prepare(
    "SELECT * FROM workspace_handoffs WHERE workspace_id = ? AND from_run_id = ? AND to_agent_row_id = ? ORDER BY created_at DESC",
  ).get(workspaceId, runId, verifierRow.id);
  // 同一批产物版本重复交接是幂等的；产物改版后允许对这一轮执行重新发起验证。
  const existingDigest = existingHandoff ? jsonParse(existingHandoff.checkpoint_json, {}).manifest_sha256 ?? '' : '';
  if (existingHandoff && (existingHandoff.state !== 'finished' || existingDigest === digest)) {
    const existingCommand = findCommand(workspaceId, idempotencyKey);
    return {
      duplicate: true,
      handoff: shapeHandoff(existingHandoff),
      command: existingCommand ? shapeCommand(existingCommand) : null,
      run: shapeRun(runById(workspaceId, existingHandoff.to_run_id)),
    };
  }

  return tx(() => {
    const now = nowIso();
    const toRunId = newId('run');
    const checkpoint = {
      producer_run_id: producerRun.id,
      producer_result_id: producerRun.result_id,
      artifact_manifest: manifestForArtifacts(artifacts),
      manifest_sha256: digest,
      note: '验证实例的输入固定在这批产物版本上；产物再改动，验证结论会变 stale。',
    };
    getDb().prepare(`
      INSERT INTO workspace_runs
        (id, workspace_id, node_id, agent_row_id, agent_id, agent_name, actor_role, runtime, capability_ref,
         status, attempt, parent_run_id, producer_run_id, command_id, result_id, verdict, context_digest,
         context_json, checkpoint_json, reason, started_at, heartbeat_at, finished_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      toRunId, workspaceId, nodeId, verifierRow.id, verifierRow.agent_id, verifierRow.name, verifierRow.role,
      verifierRow.runtime, 'artifact.verify', 'queued', 1, producerRun.id, producerRun.id, '', '', '', digest,
      JSON.stringify({
        role: 'verifier',
        producer_run_id: producerRun.id,
        producer_agent: { row_id: producerRun.agent_row_id, agent_id: producerRun.agent_id, name: producerRun.agent_name },
        node_id: nodeId,
        artifact_ids: artifacts.map((item) => item.id),
        manifest_sha256: digest,
        note: '独立验证上下文：只看产物与验收标准，不看生产 Agent 的自述结论。',
      }),
      JSON.stringify(checkpoint), '', now, now, '', now,
    );

    const handoffId = newId('hnd');
    getDb().prepare(`
      INSERT INTO workspace_handoffs
        (id, workspace_id, from_run_id, to_run_id, from_agent_row_id, from_agent_id, to_agent_row_id, to_agent_id,
         state, reason, checkpoint_json, created_at, accepted_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      handoffId, workspaceId, producerRun.id, toRunId, producerRun.agent_row_id, producerRun.agent_id,
      verifierRow.id, verifierRow.agent_id, 'offered', optionalText(input.reason, 1000, '交接说明'), JSON.stringify(checkpoint), now, '', '',
    );

    const command = insertCommand({
      workspaceId,
      person,
      commandType: 'artifact.verify',
      actor: { id: verifierRow.id, name: verifierRow.name, runtime: verifierRow.runtime },
      runId: toRunId,
      idempotencyKey,
      payload: {
        handoff_id: handoffId,
        node_id: nodeId,
        producer_run_id: producerRun.id,
        producer_result_id: producerRun.result_id,
        artifacts: manifestForArtifacts(artifacts),
        manifest_sha256: digest,
        instructions: node.instructions,
        expected_delivery: '逐项核对后调用 POST /api/v1/workspaces/:id/runs/:runId/verification 回传结论',
        must_be_independent: true,
        agent: { agent_row_id: verifierRow.id, agent_id: verifierRow.agent_id, role: 'verifier', runtime: verifierRow.runtime },
      },
    });
    getDb().prepare('UPDATE workspace_runs SET command_id = ? WHERE id = ?').run(command.id, toRunId);
    getDb().prepare('UPDATE workspace_commands SET run_id = ? WHERE id = ?').run(toRunId, command.id);
    patchPlanNode(workspaceId, nodeId, { status: 'running', agent_id: verifierRow.agent_key, run_id: toRunId });
    emitEvent({
      eventType: 'handoff.offered',
      workspaceId,
      runId: toRunId,
      correlationId: handoffId,
      causationId: producerRun.id,
      sender: { type: 'agent', id: producerRun.agent_id, name: producerRun.agent_name },
      recipient: { type: 'agent', id: verifierRow.agent_id },
      payload: {
        handoff_id: handoffId,
        from_run_id: producerRun.id,
        to_run_id: toRunId,
        from_agent: producerRun.agent_id,
        to_agent: verifierRow.agent_id,
        manifest_sha256: digest,
        artifact_count: artifacts.length,
        command_id: command.id,
      },
    });
    addSystemEvent(workspaceId, 'handoff', `${producerRun.agent_name} 把 ${artifacts.length} 个产物交接给独立验证 Agent ${verifierRow.name}`, {
      event: 'handoff.offered', handoff_id: handoffId, to_run_id: toRunId,
    });
    return {
      duplicate: false,
      handoff: shapeHandoff(getDb().prepare('SELECT * FROM workspace_handoffs WHERE id = ?').get(handoffId)),
      command: shapeCommand(command),
      run: shapeRun(runById(workspaceId, toRunId)),
      gate,
    };
  });
}

function shapeHandoff(row) {
  if (!row) return null;
  return {
    id: row.id,
    from_run_id: row.from_run_id,
    to_run_id: row.to_run_id,
    from_agent_row_id: row.from_agent_row_id,
    from_agent_id: row.from_agent_id,
    to_agent_row_id: row.to_agent_row_id,
    to_agent_id: row.to_agent_id,
    state: row.state,
    reason: row.reason,
    checkpoint: jsonParse(row.checkpoint_json, {}),
    created_at: row.created_at,
    accepted_at: row.accepted_at || '',
    finished_at: row.finished_at || '',
  };
}

/**
 * 验证实例回传结论。
 * 硬约束：verifier 身份 ≠ producer 身份；结论绑定当前产物版本；pass 才允许后续提交。
 */
export function submitVerification(personId, person, workspaceId, runId, input = {}) {
  workspaceRow(personId, workspaceId);
  const run = requireRun(workspaceId, runId);
  if (run.actor_role !== 'verifier') throw fail(403, 'NOT_A_VERIFIER_RUN', '只有登记为验证 Agent 的执行实例能提交验证结论');
  if (!['queued', 'running', 'paused'].includes(run.status)) throw fail(409, 'RUN_NOT_VERIFIABLE', `执行实例状态为 ${run.status}，不能再写验证结论`);
  const handoff = getDb().prepare(
    'SELECT * FROM workspace_handoffs WHERE workspace_id = ? AND to_run_id = ? ORDER BY created_at DESC',
  ).get(workspaceId, run.id);
  if (!handoff) throw fail(409, 'HANDOFF_REQUIRED', '验证实例必须来自一次明确的生产→验证交接');
  const producerRun = requireRun(workspaceId, handoff.from_run_id);
  if (producerRun.agent_row_id === run.agent_row_id || producerRun.agent_id === run.agent_id) {
    throw fail(409, 'SELF_VERIFICATION_REJECTED', '生产 Agent 不能验证自己的产物；独立验证必须换一个 Agent 身份');
  }
  const artifacts = nodeArtifactsForRun(workspaceId, producerRun);
  if (artifacts.length === 0) throw fail(409, 'NO_ARTIFACTS_TO_VERIFY', '生产实例没有可验证的产物');
  const verdict = enumValue(input.verdict, new Set(['pass', 'fail', 'inconclusive']), '', '验证结论');
  const checklist = Array.isArray(input.checklist) ? input.checklist : [];
  if (verdict === 'pass' && checklist.length === 0) {
    throw fail(400, 'VERIFICATION_CHECKLIST_REQUIRED', '给出 pass 结论前至少要写一条核对项与依据');
  }
  // 结论必须与清单自洽：pass 不能夹带未通过项，也不能没有任何依据；fail 至少要指出一条未通过项。
  if (verdict === 'pass') {
    if (checklist.some((item) => item?.passed !== true)) {
      throw fail(409, 'VERIFICATION_CHECKLIST_CONTRADICTS', 'pass 结论要求每条核对项都标记为通过，不能夹带未通过项');
    }
    if (!checklist.some((item) => String(item?.evidence ?? '').trim())) {
      throw fail(409, 'VERIFICATION_EVIDENCE_REQUIRED', 'pass 结论至少需要一条带依据（evidence）的核对项');
    }
  } else if (verdict === 'fail' && !checklist.some((item) => item?.passed === false)) {
    throw fail(409, 'VERIFICATION_CHECKLIST_CONTRADICTS', 'fail 结论需要至少一条标记为未通过的核对项来支撑');
  }
  const evidenceResultId = optionalText(input.evidence_result_id, 200, '验证证据');
  if (evidenceResultId) {
    const evidence = getResult({ id: personId, team: person.team }, evidenceResultId);
    if (!evidence) throw fail(404, 'EVIDENCE_NOT_FOUND', '验证证据记录不存在或无权读取');
    if (String(evidence.agent ?? '') && String(evidence.agent) !== String(run.agent_id)) {
      throw fail(409, 'EVIDENCE_AGENT_MISMATCH', '验证证据必须来自这次验证 Agent 的执行身份');
    }
  }
  const note = optionalText(input.note, 4000, '验证说明');
  const now = nowIso();

  return tx(() => {
    const verification = recordVerification({
      workspaceId,
      runId: run.id,
      producerRunId: producerRun.id,
      verifierAgentId: run.agent_id,
      verifierAgentName: run.agent_name,
      verifierRuntime: run.runtime,
      producerAgentId: producerRun.agent_id,
      verdict,
      checklist,
      artifacts,
      evidenceResultId,
      note,
      // 验收人 = 这次验证执行实例所属的人；主体是这组产物版本（清单摘要）。
      verifierId: personId,
      subjectType: 'artifact_manifest',
    });
    getDb().prepare("UPDATE workspace_runs SET status = 'completed', verdict = ?, result_id = ?, finished_at = ?, reason = ? WHERE id = ?")
      .run(verdict, evidenceResultId, now, note, run.id);
    getDb().prepare("UPDATE workspace_handoffs SET state = 'finished', accepted_at = COALESCE(NULLIF(accepted_at, ''), ?), finished_at = ? WHERE id = ?")
      .run(now, now, handoff.id);
    patchPlanNode(workspaceId, run.node_id, {
      status: verdict === 'pass' ? 'done' : 'failed',
      result_id: producerRun.result_id,
      run_id: run.id,
      note: verdict === 'pass' ? '独立验证通过' : `独立验证结论：${verdict}`,
    });
    emitEvent({
      eventType: 'verification.completed',
      workspaceId,
      runId: run.id,
      correlationId: verification.id,
      causationId: producerRun.id,
      sender: { type: 'agent', id: run.agent_id, name: run.agent_name },
      payload: {
        verification_id: verification.id,
        verdict,
        producer_run_id: producerRun.id,
        verifier_agent_id: run.agent_id,
        producer_agent_id: producerRun.agent_id,
        manifest_sha256: verification.manifest_sha256,
        artifacts: verification.manifest.map((item) => ({ name: item.name, version: item.version, sha256: item.sha256 })),
        checklist_count: verification.checklist.length,
      },
    });
    addSystemEvent(workspaceId, 'decision', `独立验证${verdict === 'pass' ? '通过' : verdict === 'fail' ? '未通过' : '结论不明确'}：${run.agent_name} 检查了 ${artifacts.length} 个产物`, {
      event: 'verification.completed', run_id: run.id, verdict, verification_id: verification.id,
    });
    return { verification, run: shapeRun(getDb().prepare('SELECT * FROM workspace_runs WHERE id = ?').get(run.id)) };
  });
}

export function pauseRun(personId, workspaceId, runId, input = {}) {
  workspaceRow(personId, workspaceId);
  const run = requireRun(workspaceId, runId);
  if (run.status === 'paused') return { run: shapeRun(run), duplicate: true };
  if (run.status !== 'running') throw fail(409, 'RUN_NOT_RUNNING', `执行实例状态为 ${run.status}，不能暂停`);
  const artifacts = nodeArtifactsForRun(workspaceId, run);
  const checkpoint = {
    node_id: run.node_id,
    artifact_manifest: manifestForArtifacts(artifacts),
    context_digest: run.context_digest,
    note: optionalText(input.note, 500, '暂停说明'),
    paused_at: nowIso(),
  };
  const now = nowIso();
  return tx(() => {
    getDb().prepare("UPDATE workspace_runs SET status = 'paused', checkpoint_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...jsonParse(run.checkpoint_json, {}), pause: checkpoint }), run.id);
    patchPlanNode(workspaceId, run.node_id, { status: 'blocked', note: '执行实例已暂停，可从检查点恢复' });
    emitEvent({
      eventType: 'run.paused', workspaceId, runId: run.id,
      sender: { type: 'user', id: personId, name: personId },
      payload: checkpoint,
    });
    addSystemEvent(workspaceId, 'decision', `执行实例 ${run.id} 已暂停；检查点已保存`, { event: 'run.paused', run_id: run.id });
    return { run: shapeRun(getDb().prepare('SELECT * FROM workspace_runs WHERE id = ?').get(run.id)), duplicate: false };
  });
}

export function resumeRun(personId, workspaceId, runId, input = {}) {
  workspaceRow(personId, workspaceId);
  const run = requireRun(workspaceId, runId);
  if (run.status === 'running') return { run: shapeRun(run), duplicate: true };
  if (run.status !== 'paused') throw fail(409, 'RUN_NOT_PAUSED', `执行实例状态为 ${run.status}，不能恢复`);
  const actor = getDb().prepare('SELECT * FROM workspace_agents WHERE id = ?').get(run.agent_row_id);
  if (!actor || actor.status === 'revoked') throw fail(409, 'AGENT_REVOKED', '执行 Agent 已被撤销登记，不能恢复');
  if (!onlineAt(actor.last_seen_at)) throw fail(409, 'RUNTIME_OFFLINE', 'Runtime 没有 15 分钟内心跳，恢复前先让本地 Agent 上报心跳');
  const now = nowIso();
  return tx(() => {
    getDb().prepare("UPDATE workspace_runs SET status = 'running', attempt = attempt + 1, heartbeat_at = ?, reason = ? WHERE id = ?")
      .run(now, optionalText(input.note, 500, '恢复说明') || run.reason, run.id);
    patchPlanNode(workspaceId, run.node_id, { status: 'running', note: '执行实例已从检查点恢复' });
    emitEvent({
      eventType: 'run.resumed', workspaceId, runId: run.id,
      sender: { type: 'user', id: personId, name: personId },
      payload: { attempt: run.attempt + 1, checkpoint: jsonParse(run.checkpoint_json, {}) },
    });
    addSystemEvent(workspaceId, 'decision', `执行实例 ${run.id} 已从检查点恢复（第 ${run.attempt + 1} 次尝试）`, {
      event: 'run.resumed', run_id: run.id,
    });
    return { run: shapeRun(getDb().prepare('SELECT * FROM workspace_runs WHERE id = ?').get(run.id)), duplicate: false };
  });
}

/** 一个工作里可核对的协作全貌；前端和审查都从这里读，不从 UI 状态猜。 */
export function collaborationFor(personId, workspaceId) {
  const wsRow = workspaceRow(personId, workspaceId);
  ensureActors(workspaceId);
  const { context, plan } = contextOf(workspaceId);
  const agents = agentRows(workspaceId).map(shapeAgent);
  const runs = getDb().prepare('SELECT * FROM workspace_runs WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId).map(shapeRun);
  const handoffs = getDb().prepare('SELECT * FROM workspace_handoffs WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId).map(shapeHandoff);
  const verifications = getDb().prepare(
    'SELECT * FROM workspace_verifications WHERE workspace_id = ? ORDER BY created_at ASC',
  ).all(workspaceId);
  const artifactRows = getDb().prepare('SELECT * FROM workspace_artifacts WHERE workspace_id = ?').all(workspaceId);
  const verificationItems = verifications.map((row) => shapeVerification(row, artifactRows));
  const commands = getDb().prepare('SELECT * FROM workspace_commands WHERE workspace_id = ? ORDER BY created_at ASC').all(workspaceId).map(shapeCommand);
  const pendingCommands = commands.filter((item) => ['pending', 'delivered', 'expired', 'failed'].includes(item.delivery_status));

  const nodes = plan.map((node) => {
    const nodeRuns = runs.filter((run) => run.node_id === node.id);
    const latestRun = nodeRuns[nodeRuns.length - 1] ?? null;
    const handoff = latestRun ? handoffs.find((item) => item.to_run_id === latestRun.id || item.from_run_id === latestRun.id) ?? null : null;
    return {
      node_id: node.id,
      title: node.title,
      kind: node.kind,
      status: node.status,
      capability_ref: node.capability || (context.capability ? `${context.capability.key}@${context.capability.version}` : ''),
      agent_id: latestRun?.agent_row_id ?? node.agent_id ?? '',
      agent_name: latestRun?.agent_name ?? '',
      run_id: latestRun?.id ?? node.run_id ?? '',
      run_status: latestRun?.status ?? '',
      handoff_id: handoff?.id ?? '',
      result_id: node.result_id ?? latestRun?.result_id ?? '',
    };
  });

  return {
    workspace_id: workspaceId,
    workspace_status: wsRow.status,
    prepared_at: context.prepared_at ?? '',
    agents,
    runs,
    handoffs,
    verifications: verificationItems,
    commands,
    pending_commands: pendingCommands,
    nodes,
    workflow: {
      producer_agent: agents.find((item) => item.role === 'producer') ?? null,
      verifier_agent: agents.find((item) => item.role === 'verifier') ?? null,
      requires_independent_verification: agents.some((item) => item.role === 'verifier'),
      parallel_ready: nodes.filter((node) => node.status === 'pending' && node.kind !== 'manual').length,
    },
    boundaries: {
      cloud_runs_agents: false,
      local_runtime_required: true,
      docs: '云端只做身份、授权、派发条件、实例与证据记录；Agent 在用户本地运行。',
      heartbeat_ttl_seconds: HEARTBEAT_TTL_MS / 1000,
    },
  };
}
