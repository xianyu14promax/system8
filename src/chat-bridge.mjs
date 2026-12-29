import crypto from 'node:crypto';
import { getDb } from './store.mjs';

/**
 * 会话与工作之间的桥接写入：通知、交付卡消息、主会话解析。
 * 单独成模块，避免 workspaces.mjs ↔ chat.mjs 循环引用。
 */

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function hasTable(db, name) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

function hasWorkspaceChats(db) {
  return hasTable(db, 'workspace_chats');
}

/** 统一主会话解析：优先 relation='main' 且最早创建；没有再取关联最早一条；最后兜底 chat_conversations.workspace_id。 */
export function mainConversationForWorkspace(wsId) {
  const id = String(wsId ?? '').trim();
  if (!id) return null;
  const db = getDb();
  try {
    if (hasWorkspaceChats(db)) {
      const main = db.prepare(
        `SELECT c.* FROM workspace_chats wc JOIN chat_conversations c ON c.id = wc.chat_id
         WHERE wc.workspace_id = ? AND wc.relation = 'main'
         ORDER BY c.created_at ASC, c.rowid ASC LIMIT 1`,
      ).get(id);
      if (main) return main;
    }
    // 主会话 = 该工作下最早的非「单独聊」会话（不能把 agent_direct 当主会话，也不因分支先登记而抢主）
    const earliest = db.prepare(
      `SELECT * FROM chat_conversations
       WHERE workspace_id = ?
         AND id NOT IN (SELECT chat_id FROM workspace_chats WHERE relation = 'agent_direct')
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    ).get(id);
    if (earliest) return earliest;
    return db.prepare(
      'SELECT * FROM chat_conversations WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1',
    ).get(id) || null;
  } catch {
    return null;
  }
}

/** 校验指定会话是否属于该 Work（workspace_chats 或 chat_conversations.workspace_id 任一命中）。 */
export function conversationBelongsToWorkspace(chatId, wsId) {
  const db = getDb();
  try {
    const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(String(chatId ?? ''));
    if (!conv) return null;
    if (conv.workspace_id && conv.workspace_id === String(wsId ?? '')) return conv;
    if (hasWorkspaceChats(db)) {
      const linked = db.prepare('SELECT 1 AS ok FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(String(wsId ?? ''), conv.id);
      if (linked) return conv;
    }
  } catch { /* ignore */ }
  return null;
}

function metaOf(row) {
  try { return JSON.parse(row.meta_json || '{}') || {}; } catch { return {}; }
}

/**
 * 往工作关联的会话流写入一条通知消息（role='notice'）。
 * - 优先写 chatId 指定会话（须校验属于该 Work），未指定则写主会话。
 * - meta 支持 kind='context_claim' | 'delivery' | 'delivery_rejected' | 'mcp_task' 等。
 */
export function postWorkNoticeMessage(workspaceId, { authorName = '本地 AI', content = '', kind = 'local-ai', chatId = '', meta = null, role = 'notice', metaPatch = null } = {}) {
  if (!workspaceId || !String(content || '').trim()) return { posted: false };
  const db = getDb();
  try {
    const conv = chatId ? conversationBelongsToWorkspace(chatId, workspaceId) : mainConversationForWorkspace(workspaceId);
    if (!conv) return { posted: false };
    const payload = { ...(meta && typeof meta === 'object' ? meta : {}), ...(kind ? { legacy_kind: kind } : {}) };
    if (metaPatch) Object.assign(payload, metaPatch);
    const id = newId('msg');
    const now = nowIso();
    db.prepare(
      `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
       VALUES (?, ?, ?, ?, NULL, '', ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
    ).run(id, conv.id, workspaceId, role, String(authorName || '本地 AI').slice(0, 80), String(content).slice(0, 8000), now, JSON.stringify(payload));
    db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conv.id);
    return { posted: true, id, conversation_id: conv.id };
  } catch {
    return { posted: false };
  }
}

/**
 * 交付卡消息：meta.kind='delivery'，按 delivery_id 幂等（同一次交付只出现一张卡）。
 * meta 带齐前端展示与回退定位所需：checklist / agent_member_id / acceptance_status / visibility / created_by。
 */
export function postDeliveryToChat({
  workspaceId,
  chatId = '',
  deliveryId,
  resultId = '',
  title = '',
  summary = '',
  authorLabel = '本地 AI',
  authorName = '',
  files = [],
  createdBy = '',
  agentMemberId = '',
  checklist = [],
  acceptanceStatus = 'not_run',
  visibility = '',
  deliveryIndex = 0,
} = {}) {
  if (!workspaceId || !deliveryId) return { posted: false };
  const db = getDb();
  try {
    // 幂等：在 JS 里精确比对 meta.delivery_id（不靠 LIKE 子串，忽略 copied 快照与其它序列化格式）
    const candidates = db.prepare(
      "SELECT id, conversation_id, meta_json FROM chat_messages WHERE workspace_id = ? AND role = 'notice'",
    ).all(workspaceId);
    const existing = candidates.find((row) => {
      const meta = metaOf(row);
      return !meta.copied && String(meta.kind || '') === 'delivery' && String(meta.delivery_id || '') === String(deliveryId);
    });
    if (existing) return { posted: false, duplicated: true, id: existing.id, conversation_id: existing.conversation_id };
    const conv = chatId ? conversationBelongsToWorkspace(chatId, workspaceId) : mainConversationForWorkspace(workspaceId);
    if (!conv) return { posted: false };
    const cleanFiles = (Array.isArray(files) ? files : []).map((file) => ({
      name: String(file?.name ?? file ?? '').slice(0, 200),
      size: Number(file?.size ?? 0) || 0,
    })).filter((file) => file.name);
    const cleanChecklist = (Array.isArray(checklist) ? checklist : []).map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20);
    const meta = {
      kind: 'delivery',
      delivery_id: deliveryId,
      workspace_id: workspaceId,
      result_id: resultId,
      chat_id: conv.id,
      title: String(title || summary || '交付').slice(0, 200),
      summary: String(summary || '').slice(0, 2000),
      author_label: String(authorLabel || '本地 AI').slice(0, 80),
      files: cleanFiles,
      status: 'submitted',
      created_by: createdBy || '',
      agent_member_id: agentMemberId || '',
      checklist: cleanChecklist,
      acceptance_status: acceptanceStatus || 'not_run',
      visibility: visibility || '',
      delivery_index: Number(deliveryIndex) || 0,
      decided_by_name: '',
      reject_reason: '',
    };
    const lines = [`提交了交付：${meta.summary || meta.title}`];
    if (cleanFiles.length) lines.push(`文件：${cleanFiles.map((file) => file.name).join('、')}`);
    const content = lines.join('\n');
    const id = newId('msg');
    const now = nowIso();
    db.prepare(
      `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
       VALUES (?, ?, ?, 'notice', NULL, ?, ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
    ).run(id, conv.id, workspaceId, String(createdBy || '').slice(0, 80), String(authorName || authorLabel || '本地 AI').slice(0, 80), content, now, JSON.stringify(meta));
    db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conv.id);
    return { posted: true, id, conversation_id: conv.id, meta };
  } catch {
    return { posted: false };
  }
}

/** 查出某次交付对应的「真实交付卡」行（忽略 fork 出来的 copied 快照）。 */
export function findDeliveryCardRows(workspaceId, deliveryId, { conversationId = '' } = {}) {
  const db = getDb();
  try {
    const rows = db.prepare(
      "SELECT id, conversation_id, meta_json FROM chat_messages WHERE workspace_id = ? AND role = 'notice'",
    ).all(String(workspaceId ?? ''));
    return rows
      .map((row) => ({ row, meta: metaOf(row) }))
      .filter(({ row, meta }) => String(meta.kind || '') === 'delivery' && meta.copied !== true && String(meta.delivery_id || '') === String(deliveryId) && (!conversationId || row.conversation_id === conversationId))
      .map(({ row, meta }) => ({ ...row, meta }));
  } catch {
    return [];
  }
}

/** 更新交付卡状态（accepted / rejected / revoked），返回受影响的会话 id 列表。 */
export function updateDeliveryCards(workspaceId, deliveryId, patch = {}, { conversationId = '' } = {}) {
  const db = getDb();
  const touched = [];
  try {
    for (const card of findDeliveryCardRows(workspaceId, deliveryId, { conversationId })) {
      const meta = { ...card.meta, ...patch };
      db.prepare('UPDATE chat_messages SET meta_json = ? WHERE id = ?').run(JSON.stringify(meta), card.id);
      touched.push({ id: card.id, conversation_id: card.conversation_id, meta });
    }
  } catch { /* ignore */ }
  return touched;
}

export function updateApprovalMessageMeta(chatId, approvalId, patch = {}) {
  const db = getDb();
  const touched = [];
  try {
    const rows = db.prepare(
      "SELECT id, meta_json FROM chat_messages WHERE conversation_id = ? AND role = 'notice'",
    ).all(chatId);
    for (const row of rows) {
      const meta0 = metaOf(row);
      if (meta0.copied === true) continue;
      if (String(meta0.kind || '') !== 'approval' || String(meta0.approval_id || '') !== String(approvalId)) continue;
      const meta = { ...meta0, ...patch };
      db.prepare('UPDATE chat_messages SET meta_json = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
      touched.push({ id: row.id, meta });
    }
  } catch { /* ignore */ }
  return touched;
}

/** 取工作下最近的外部反馈（退回理由 / 外部 MCP 留言），供 work_context 返回。 */
export function recentWorkFeedback(workspaceId, { limit = 8 } = {}) {
  const db = getDb();
  try {
    const rows = db.prepare(
      "SELECT id, role, author_name, content, meta_json, created_at, conversation_id FROM chat_messages WHERE workspace_id = ? AND role IN ('notice','user') ORDER BY rowid DESC LIMIT 120",
    ).all(String(workspaceId ?? ''));
    const out = [];
    for (const row of rows) {
      const meta = metaOf(row);
      if (meta.copied === true) continue;
      if (!['delivery_rejected', 'mcp_task'].includes(String(meta.kind || ''))) continue;
      out.push({
        id: row.id,
        kind: meta.kind,
        delivery_id: meta.delivery_id || '',
        author_name: row.author_name || '',
        reason: meta.reason || '',
        content: String(row.content || '').slice(0, 2000),
        created_at: row.created_at,
        conversation_id: row.conversation_id,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}
