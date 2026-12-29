import { getDb } from './store.mjs';
import { getWorkspace, defaultPlan } from './workspaces.mjs';
import { workspaceRole } from './team.mjs';
import { computeSessionState, sessionStateLabel, activeActivityFor } from './chat.mjs';
import { mainConversationForWorkspace } from './chat-bridge.mjs';
import { canReadConversation } from './chat-access.mjs';
import { loadPeople } from './auth.mjs';

/**
 * 线程统一（会话为主体，Work 是可选归属）：
 * - 列表以 chat_conversations 为主体，每个可见会话一行；一个 Work 下可以有多条会话（主讨论 / 分支 / 私聊 / 子任务）。
 * - 旧字段 mode / thread_kind / kind / promoted_from_chat 仍返回以兼容老调用，但不再作为能力开关。
 * - 排序按会话状态：等你回 > 在干 > 其他，再按最近活跃时间倒序。
 * - URL 统一为 /tasks/<ws_id>?chat=<chat_id>；不带 chat 打开主会话，传 chat_ id 也能解析。
 */

function threadFail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.body = { error: { code, message } };
  return error;
}

const STATE_RANK = { needs_input: 0, working: 1 };

function parseJson(raw, fallback) {
  try { return JSON.parse(raw || '') || fallback; } catch { return fallback; }
}

function lastMessageOf(chatId) {
  if (!chatId) return null;
  return getDb().prepare(
    'SELECT role, author_name, content, skipped, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1',
  ).get(chatId) || null;
}

function previewOf(last) {
  if (!last) return '';
  return String(last.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function relationOf(conv, mainId) {
  if (mainId && conv.id === mainId) return 'main';
  try {
    const link = getDb().prepare('SELECT relation FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(conv.workspace_id || '', conv.id);
    if (link?.relation) return link.relation;
  } catch { /* ignore */ }
  return conv.workspace_id ? 'branch' : 'main';
}

function canSeeConversation(conv, personId, workCache) {
  // 唯一可见性判定走 chat-access（agent_direct 仅人类参与者可见，独立会话仅创建者+参与者）
  if (!canReadConversation(conv, personId)) return false;
  const wsId = conv.workspace_id || '';
  if (wsId && !workCache.has(wsId)) {
    let wsRow = null;
    try { wsRow = getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(wsId); } catch { wsRow = null; }
    let role = null;
    if (wsRow) {
      try { role = workspaceRole(personId, wsId); } catch { role = wsRow.person_id === personId ? 'owner' : null; }
    }
    workCache.set(wsId, { ws: wsRow, role, mainId: mainConversationForWorkspace(wsId)?.id || '' });
  }
  return true;
}

function threadItemOf(conv, personId, workCache, peopleIds) {
  const db = getDb();
  const wsId = conv.workspace_id || '';
  const info = wsId ? workCache.get(wsId) : null;
  const ws = info?.ws || null;
  // thread_kind 真值在 workspaces.context_json 里（旧代码误读 ws.thread_kind 列，列不存在导致纯会话全被当成 task/工作）
  const wsCtx = ws ? parseJson(ws.context_json, {}) : null;
  const wsThreadKind = ws ? (ws.thread_kind || wsCtx?.thread_kind || '') : '';
  const threadKind = ws ? (wsThreadKind === 'chat' ? 'chat' : 'task') : 'chat';
  const memberRows = db.prepare('SELECT name FROM chat_members WHERE conversation_id = ? ORDER BY sort_order ASC, created_at ASC').all(conv.id);
  const last = lastMessageOf(conv.id);
  const state = computeSessionState(conv.id);
  const relation = wsId ? relationOf(conv, info?.mainId || '') : 'main';
  let linkRow = null;
  if (wsId) {
    try { linkRow = db.prepare('SELECT relation, parent_chat_id FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(wsId, conv.id); } catch { linkRow = null; }
  }
  const parentChatId = conv.parent_chat_id || linkRow?.parent_chat_id || '';
  // 左栏标签口径（与前端 workspaceChats 完全一致）：agent_direct 才叫单独聊；纯会话按是否有父会话分分支 / 独立会话；
  // 工作内会话按主会话 / 子任务 / 其余分支。
  let relationLabel = '分支';
  if (relation === 'agent_direct') relationLabel = '单独聊';
  else if (threadKind === 'chat') relationLabel = parentChatId ? '分支' : '独立会话';
  else if (conv.id === (info?.mainId || '') || relation === 'main') relationLabel = '主讨论';
  else if (relation === 'subtask') relationLabel = '子任务';
  else relationLabel = '分支';
  const workspaceTitle = String(ws?.title || '');
  const ownerId = ws?.person_id || conv.person_id || '';
  const ownerName = (peopleIds || loadPeople()).find((p) => p.id === ownerId)?.name || '';
  const plan = ws ? parseJson(ws.plan_json, []) : [];
  const stepTotal = Array.isArray(plan) ? plan.length : 0;
  const stepDone = Array.isArray(plan) ? plan.filter((step) => step && step.status === 'done').length : 0;
  const deliveryCount = wsId && ws ? Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_deliveries WHERE workspace_id = ?').get(wsId)?.c ?? 0) : 0;
  return {
    id: ws ? ws.id : conv.id,
    chat_id: conv.id,
    workspace_id: ws ? ws.id : '',
    conversation_id: conv.id,
    kind: threadKind === 'chat' ? 'chat' : 'work',
    thread_kind: threadKind,
    relation,
    relation_label: relationLabel,
    workspace_title: workspaceTitle,
    parent_chat_id: parentChatId,
    promoted_from_chat: Boolean(ws?.promoted_from_chat),
    // 标题统一以当前会话 conv.title 为准（改会话标题只改会话，避免与工作标题两套口径）
    title: conv.title || (ws?.title ?? ''),
    goal: ws?.goal || '',
    status: ws?.status || '',
    visibility: ws?.visibility || '',
    owner_id: ownerId,
    owner_name: ownerName,
    is_mine: Boolean(ownerId && ownerId === personId),
    role: info?.role || (ws ? '' : (conv.person_id === personId ? 'owner' : 'participant')),
    step_total: stepTotal,
    step_done: stepDone,
    delivery_count: deliveryCount,
    artifact_count: ws ? Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_artifacts WHERE workspace_id = ?').get(ws.id)?.c ?? 0) : 0,
    mode: conv.mode || 'single',
    model: conv.model || '',
    model_label: conv.model || '',
    member_count: memberRows.length,
    member_names: memberRows.map((item) => item.name),
    last_message_preview: previewOf(last),
    session_state: state,
    session_state_label: sessionStateLabel(state),
    activity_summary: activeActivityFor(conv.id),
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    last_message_at: conv.last_message_at || last?.created_at || null,
  };
}

export function listThreads(personId) {
  const db = getDb();
  const convs = db.prepare('SELECT * FROM chat_conversations ORDER BY COALESCE(last_message_at, updated_at) DESC, updated_at DESC').all();
  const workCache = new Map();
  const people = loadPeople();
  const visible = convs.filter((conv) => canSeeConversation(conv, personId, workCache));
  const items = visible.map((conv) => threadItemOf(conv, personId, workCache, people));
  const sortKey = (item) => String(item.last_message_at || item.updated_at || item.created_at || '');
  items.sort((a, b) => {
    const rankA = STATE_RANK[a.session_state] ?? 2;
    const rankB = STATE_RANK[b.session_state] ?? 2;
    if (rankA !== rankB) return rankA - rankB;
    return sortKey(b).localeCompare(sortKey(a));
  });
  return {
    items,
    counts: {
      total: items.length,
      needs_input: items.filter((item) => item.session_state === 'needs_input').length,
      working: items.filter((item) => item.session_state === 'working').length,
      // 老字段保留兼容；前端分组不再用它们
      work: items.filter((item) => item.kind === 'work').length,
      chat: items.filter((item) => item.kind === 'chat').length,
    },
  };
}

export function getThreadMeta(personId, id, chatId = '') {
  const db = getDb();
  const key = String(id ?? '');
  const preferChat = String(chatId ?? '').trim();

  // 1) 直接按 chat id 解析
  const byChat = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(key);
  if (byChat) {
    const workCache = new Map();
    if (!canSeeConversation(byChat, personId, workCache)) throw threadFail(404, 'THREAD_NOT_FOUND', '任务不存在');
    const ws = byChat.workspace_id ? workCache.get(byChat.workspace_id)?.ws : null;
    const state = computeSessionState(byChat.id);
    return {
      id: ws ? ws.id : byChat.id,
      chat_id: byChat.id,
      conversation_id: byChat.id,
      kind: ws ? 'work' : 'chat',
      thread_kind: ws ? (ws.thread_kind || 'task') : 'chat',
      title: byChat.title || ws?.title || '',
      workspace_id: ws ? ws.id : '',
      status: ws?.status || '',
      mode: byChat.mode || 'single',
      model: byChat.model || '',
      member_count: Number(db.prepare('SELECT COUNT(*) AS c FROM chat_members WHERE conversation_id = ?').get(byChat.id)?.c ?? 0),
      session_state: state,
      session_state_label: sessionStateLabel(state),
    };
  }

  // 2) 按 Work id 解析
  let ws = null;
  try { ws = getWorkspace(personId, key); } catch { ws = null; }
  if (ws) {
    let conv = null;
    if (preferChat) {
      const candidate = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(preferChat);
      if (candidate && (candidate.workspace_id === ws.id || (() => {
        try { return Boolean(db.prepare('SELECT 1 AS ok FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(ws.id, candidate.id)); } catch { return false; }
      })())) conv = candidate;
    }
    if (!conv) conv = mainConversationForWorkspace(ws.id) || db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(ws.conversation_id || '');
    let chats = [];
    try {
      const ids = new Set();
      for (const row of db.prepare('SELECT chat_id FROM workspace_chats WHERE workspace_id = ?').all(ws.id)) ids.add(row.chat_id);
      for (const row of db.prepare('SELECT id FROM chat_conversations WHERE workspace_id = ?').all(ws.id)) ids.add(row.id);
      // 逐条过滤：对当前查看人无读取权限的会话（如他人的单独聊）不得出现在 chats[] 标题列表里
      chats = [...ids].map((cid) => db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(cid)).filter((row) => row && canReadConversation(row, personId));
    } catch { chats = conv ? [conv] : []; }
    if (conv && !canReadConversation(conv, personId)) conv = null;
    const state = conv ? computeSessionState(conv.id) : 'idle';
    return {
      id: ws.id,
      chat_id: conv?.id || '',
      conversation_id: conv?.id || '',
      kind: 'work',
      thread_kind: ws.thread_kind || 'task',
      title: conv?.title || ws.title,
      workspace_id: ws.id,
      status: ws.status,
      mode: conv?.mode || 'single',
      model: conv?.model || '',
      session_state: state,
      session_state_label: sessionStateLabel(state),
      chats: chats.map((convRow) => ({
        chat_id: convRow.id,
        title: convRow.title,
        relation: relationOf(convRow, mainConversationForWorkspace(ws.id)?.id || ''),
        session_state: computeSessionState(convRow.id),
        session_state_label: sessionStateLabel(computeSessionState(convRow.id)),
      })),
    };
  }
  throw threadFail(404, 'THREAD_NOT_FOUND', '任务不存在');
}

/**
 * 原地转正式任务：保留接口兼容旧外部调用；前端已不再提供入口。
 * 只更新已绑定的 workspaces 行，Work id 与 chat id 都不变，chat_messages 一条不搬。
 */
export function promoteConversation(personId, id, input = {}) {
  const db = getDb();
  const key = String(id ?? '');
  let chat = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(key);
  if (!chat) chat = db.prepare('SELECT * FROM chat_conversations WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 1').get(key);
  if (!chat) throw threadFail(404, 'THREAD_NOT_FOUND', '对话不存在');

  if (chat.workspace_id) {
    const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(chat.workspace_id);
    if (wsRow) {
      let role = null;
      try { role = workspaceRole(personId, wsRow.id); } catch { role = wsRow.person_id === personId ? 'owner' : null; }
      if (!role) throw threadFail(404, 'THREAD_NOT_FOUND', '对话不存在');
      if (role === 'observer') throw threadFail(403, 'THREAD_FORBIDDEN', '只读成员不能修改工作');

      const ctx = parseJson(wsRow.context_json, {});
      const already = ctx.thread_kind !== 'chat';
      if (already) {
        return { workspace: getWorkspace(personId, wsRow.id), already: true };
      }

      const firstUser = db.prepare(
        "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at ASC, rowid ASC LIMIT 1",
      ).get(chat.id);
      const goal = String(input.goal ?? '').trim() || String(wsRow.goal || '').trim() || String(firstUser?.content ?? '').trim().slice(0, 2000) || String(chat.title || '').trim();
      const title = String(input.title ?? '').trim().slice(0, 120) || wsRow.title;
      const currentPlan = parseJson(wsRow.plan_json, []);
      const plan = Array.isArray(currentPlan) && currentPlan.length > 0 ? currentPlan : defaultPlan(ctx.capability ?? null);
      const visibility = ['private', 'team', 'company'].includes(input.visibility) ? input.visibility : wsRow.visibility;
      const now = new Date().toISOString();
      const nextCtx = { ...ctx, thread_kind: 'task', promoted_from_chat: true, promoted_at: now };

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'UPDATE workspaces SET title = ?, goal = ?, visibility = ?, plan_json = ?, context_json = ?, updated_at = ?, last_opened_at = ? WHERE id = ?',
        ).run(title, goal.slice(0, 4000), visibility, JSON.stringify(plan), JSON.stringify(nextCtx), now, now, wsRow.id);
        db.prepare('UPDATE chat_conversations SET title = ?, updated_at = ? WHERE id = ?').run(title, now, chat.id);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
      return { workspace: getWorkspace(personId, wsRow.id), already: false };
    }
  }

  // 兼容尚未绑定 Work 的遗留会话：补齐绑定后返回
  const ws = createWorkspaceForLegacyChat(personId, chat, input);
  return { workspace: ws, already: false };
}

function createWorkspaceForLegacyChat(personId, chat, input) {
  const db = getDb();
  const wsId = `ws_legacy_${chat.id.replace(/^chat_/, '').slice(0, 16)}`;
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM workspaces WHERE id = ?').get(wsId);
  if (existing) {
    db.prepare('UPDATE chat_conversations SET workspace_id = ? WHERE id = ?').run(existing.id, chat.id);
    return getWorkspace(personId, existing.id);
  }
  const firstUser = db.prepare("SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1").get(chat.id);
  const goal = String(input.goal ?? '').trim() || String(firstUser?.content ?? '').slice(0, 4000) || chat.title;
  db.exec('BEGIN IMMEDIATE');
  try {
    const ctx = { schema_version: 1, requirement: '', capability: null, runtime: null, business: null, agents: null, thread_kind: 'task', promoted_from_chat: true, promoted_at: now };
    db.prepare(
      'INSERT INTO workspaces(id, person_id, title, goal, status, visibility, plan_json, context_json, created_at, updated_at, last_opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(wsId, chat.person_id || personId, chat.title || '对话转任务', goal, 'draft', input.visibility || 'private', JSON.stringify(defaultPlan(null)), JSON.stringify(ctx), now, now, now);
    db.prepare('UPDATE chat_conversations SET workspace_id = ?, updated_at = ? WHERE id = ?').run(wsId, now, chat.id);
    try { db.prepare('INSERT OR IGNORE INTO workspace_chats(workspace_id, chat_id, relation, parent_chat_id, created_at) VALUES (?, ?, ?, \'\', ?)').run(wsId, chat.id, 'main', now); } catch { /* ignore */ }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return getWorkspace(personId, wsId);
}

export function mountThreadRoutes(api, { requireScope, csrf, wrap }) {
  const read = requireScope('result:read');
  const write = requireScope('result:sync');
  api.get('/threads', read, wrap((req, res) => {
    res.json({ data: listThreads(req.person.id) });
  }));
  api.get('/threads/:id', read, wrap((req, res) => {
    res.json({ data: getThreadMeta(req.person.id, req.params.id, String(req.query?.chat_id ?? req.query?.chat ?? '')) });
  }));
  api.post('/chat/conversations/:id/promote', write, csrf, wrap((req, res) => {
    const result = promoteConversation(req.person.id, req.params.id, req.body ?? {});
    res.status(result.already ? 200 : 201).json({ data: result });
  }));
}
