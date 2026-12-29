import crypto from 'node:crypto';
import { getDb } from './store.mjs';

/**
 * 事件通道（Event）。
 *
 * 事件是“已经发生的事实”，只追加、不改写、不删除，用 seq 单调递增支持重放。
 * 与 Command（要求别人做事）和 Conversation（人和 Agent 的对话）分开存表：
 * 不要拿工作空间消息表当事件总线，也不要拿事件表当聊天记录。
 */

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspace_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      schema_version INTEGER NOT NULL DEFAULT 1,
      message_type TEXT NOT NULL DEFAULT 'event',
      event_type TEXT NOT NULL,
      sender_type TEXT NOT NULL DEFAULT 'system',
      sender_id TEXT NOT NULL DEFAULT 'system8',
      sender_name TEXT NOT NULL DEFAULT 'System8',
      recipient_type TEXT NOT NULL DEFAULT 'workspace',
      recipient_id TEXT NOT NULL DEFAULT '',
      tenant_id TEXT NOT NULL DEFAULT '',
      workspace_id TEXT NOT NULL,
      run_id TEXT NOT NULL DEFAULT '',
      correlation_id TEXT NOT NULL DEFAULT '',
      causation_id TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_events_ws ON workspace_events(workspace_id, seq);

    CREATE TABLE IF NOT EXISTS workspace_event_consumers (
      workspace_id TEXT NOT NULL,
      consumer_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, consumer_id)
    );
  `);
}

/**
 * 写一条事件。调用方必须在同一个数据库事务里带上业务状态变更，
 * 这样“状态变了但事件没发”或“事件发了但状态没变”不会发生。
 */
export function emitEvent({
  eventType,
  workspaceId,
  tenantId = '',
  sender = { type: 'system', id: 'system8', name: 'System8' },
  recipient = { type: 'workspace', id: workspaceId },
  runId = '',
  correlationId = '',
  causationId = '',
  payload = {},
  createdAt = nowIso(),
}) {
  const id = newId('evt');
  const result = getDb().prepare(`
    INSERT INTO workspace_events
      (id, schema_version, message_type, event_type, sender_type, sender_id, sender_name,
       recipient_type, recipient_id, tenant_id, workspace_id, run_id, correlation_id, causation_id,
       payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    1,
    'event',
    String(eventType),
    sender.type ?? 'system',
    String(sender.id ?? ''),
    String(sender.name ?? ''),
    recipient.type ?? 'workspace',
    String(recipient.id ?? workspaceId),
    tenantId,
    workspaceId,
    runId,
    correlationId,
    causationId,
    JSON.stringify(payload ?? {}),
    createdAt,
  );
  const seq = Number(result.lastInsertRowid ?? 0);
  return { id, seq, message_type: 'event', event_type: eventType, workspace_id: workspaceId, created_at: createdAt };
}

function mapEventRow(row) {
  return {
    seq: row.seq,
    id: row.id,
    schema_version: row.schema_version,
    message_type: row.message_type,
    event_type: row.event_type,
    sender: { type: row.sender_type, id: row.sender_id, name: row.sender_name },
    recipient: { type: row.recipient_type, id: row.recipient_id },
    tenant_id: row.tenant_id,
    workspace_id: row.workspace_id,
    run_id: row.run_id,
    correlation_id: row.correlation_id,
    causation_id: row.causation_id,
    payload: jsonParse(row.payload_json, {}),
    created_at: row.created_at,
  };
}

export function listEvents(workspaceId, { afterSeq = 0, limit = 100 } = {}) {
  const rows = getDb().prepare(
    'SELECT * FROM workspace_events WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
  ).all(workspaceId, Number(afterSeq) || 0, Math.min(Math.max(Number(limit) || 100, 1), 300));
  return rows.map(mapEventRow);
}

/**
 * 跨工作空间的全局事件（能力安装 / 客户端授权 / Token 签发 / 记忆等）。
 * 这些事件不归属任何 workspace，workspace_id 写空串；可用 recipient_type 过滤对象类型。
 */
export function listGlobalEvents({ afterSeq = 0, limit = 100, recipientType = '' } = {}) {
  const rows = getDb().prepare(
    `SELECT * FROM workspace_events
     WHERE workspace_id = '' AND (? = '' OR recipient_type = ?)
     ORDER BY seq ASC LIMIT ?`,
  ).all(recipientType, recipientType, Math.min(Math.max(Number(limit) || 100, 1), 300));
  return rows.map(mapEventRow);
}

export function eventStats(workspaceId) {
  const row = getDb().prepare(
    'SELECT COUNT(*) AS count, MAX(seq) AS last_seq FROM workspace_events WHERE workspace_id = ?',
  ).get(workspaceId);
  return { count: Number(row?.count ?? 0), last_seq: Number(row?.last_seq ?? 0) };
}

export function consumerState(workspaceId, consumerId) {
  return getDb().prepare(
    'SELECT consumer_id, last_seq, updated_at FROM workspace_event_consumers WHERE workspace_id = ? AND consumer_id = ?',
  ).get(workspaceId, consumerId) ?? null;
}

/** 消费者进度只能前进，不能回退；重复上报同一个 last_seq 是幂等的。 */
export function ackConsumer(workspaceId, consumerId, lastSeq) {
  const seq = Number(lastSeq);
  if (!Number.isFinite(seq) || seq < 0) throw new Error('last_seq must be a non-negative number');
  const existing = consumerState(workspaceId, consumerId);
  if (existing && existing.last_seq >= seq) {
    return { consumer_id: consumerId, last_seq: existing.last_seq, updated_at: existing.updated_at, duplicate: true };
  }
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO workspace_event_consumers(workspace_id, consumer_id, last_seq, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(workspace_id, consumer_id) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at
  `).run(workspaceId, consumerId, seq, now);
  return { consumer_id: consumerId, last_seq: seq, updated_at: now, duplicate: false };
}
