import { getDb } from './store.mjs';
import crypto from 'node:crypto';

/**
 * Work ↔ 会话 1:1 收敛迁移器（幂等、单事务、纯 SQL）：
 * - 无 workspace_id（或指向不存在的 Work）的存量 chat_conversations：补建 visibility='private'、thread_kind='chat' 的私有 Work，
 *   chat.id 与全部消息原样保留、不搬家；
 * - 没有任何会话指向的存量 Work：补建一行 1:1 chat_conversations；
 * - 回填 chat_messages.workspace_id 与 user 消息 author_id；
 * - 已存在但 context_json 未写 thread_kind 的存量 Work 补 thread_kind='task'（保留原任务属性，不覆盖已有值）；
 * - workspace_messages 原样保留为工作批注，绝不搬进 chat_messages。
 */
function nowIso() { return new Date().toISOString(); }
function uid(prefix) { return `${prefix}_${crypto.randomBytes(6).toString('hex')}`; }

export function convergeWorkConversations(db = getDb()) {
  const stats = { created_works: 0, created_chats: 0, rebound_messages: 0, updated_contexts: 0 };
  const hasTable = (name) => Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name));
  if (!hasTable('workspaces') || !hasTable('chat_conversations')) return stats;
  if (!hasTable('chat_messages')) return stats;

  const chatCols = new Set(db.prepare('PRAGMA table_info(chat_conversations)').all().map((c) => c.name));
  const msgCols = new Set(db.prepare('PRAGMA table_info(chat_messages)').all().map((c) => c.name));
  if (!chatCols.has('workspace_id')) db.exec("ALTER TABLE chat_conversations ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''");
  if (!msgCols.has('workspace_id')) db.exec("ALTER TABLE chat_messages ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''");
  if (!msgCols.has('author_id')) db.exec("ALTER TABLE chat_messages ADD COLUMN author_id TEXT NOT NULL DEFAULT ''");

  db.exec('BEGIN IMMEDIATE');
  try {
    const now = nowIso();
    const insertWork = db.prepare(
      'INSERT INTO workspaces(id, person_id, title, goal, status, visibility, plan_json, context_json, created_at, updated_at, last_opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertOwner = hasTable('workspace_members')
      ? db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id, person_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)")
      : null;
    const insertChat = db.prepare(
      'INSERT INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );

    // 1) 孤儿会话（无 workspace_id 或目标 Work 已不存在）→ 补建私有讨论 Work 并回填绑定
    const orphanChats = db.prepare(
      `SELECT c.* FROM chat_conversations c
       WHERE COALESCE(c.workspace_id, '') = '' OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = c.workspace_id)
       ORDER BY c.created_at ASC`,
    ).all();
    for (const chat of orphanChats) {
      const wsId = uid('ws');
      const title = String(chat.title || '对话').slice(0, 120);
      const ctx = { schema_version: 1, requirement: '', capability: null, runtime: null, business: null, agents: null, thread_kind: 'chat' };
      insertWork.run(wsId, chat.person_id, title, '', 'draft', 'private', '[]', JSON.stringify(ctx), chat.created_at || now, chat.updated_at || now, chat.created_at || now);
      try { insertOwner?.run(wsId, chat.person_id, chat.person_id, now); } catch { /* 极简库忽略 */ }
      db.prepare('UPDATE chat_conversations SET workspace_id = ? WHERE id = ?').run(wsId, chat.id);
      stats.created_works += 1;
    }

    // 2) 未被任何会话指向的 Work → 补建 1:1 会话（多个会话指向同一 Work 的脏数据保留原行不删消息）
    const orphanWorks = db.prepare(
      `SELECT w.* FROM workspaces w
       WHERE NOT EXISTS (SELECT 1 FROM chat_conversations c WHERE c.workspace_id = w.id)
       ORDER BY w.created_at ASC`,
    ).all();
    for (const ws of orphanWorks) {
      insertChat.run(uid('chat'), ws.person_id, ws.title || '工作对话', 'single', '', 'round', '', ws.id, ws.created_at || now, ws.updated_at || now, null);
      stats.created_chats += 1;
    }

    // 3) 回填 chat_messages.workspace_id 与 user 消息 author_id（user 消息无 author_id 时用会话归属人兜底）
    stats.rebound_messages = Number(db.prepare(
      `UPDATE chat_messages SET workspace_id = COALESCE((SELECT workspace_id FROM chat_conversations WHERE chat_conversations.id = chat_messages.conversation_id), '')
       WHERE COALESCE(workspace_id, '') != COALESCE((SELECT workspace_id FROM chat_conversations WHERE chat_conversations.id = chat_messages.conversation_id), '')`,
    ).run().changes || 0);
    db.prepare(
      `UPDATE chat_messages SET author_id = COALESCE((SELECT person_id FROM chat_conversations WHERE chat_conversations.id = chat_messages.conversation_id), '')
       WHERE role = 'user' AND COALESCE(author_id, '') = ''`,
    ).run();

    // 4) 存量 Work 若 context_json 缺 thread_kind，补为 'task'（原有工作就是任务，不覆盖已存在的值）
    const works = db.prepare('SELECT id, context_json FROM workspaces').all();
    const updateCtx = db.prepare('UPDATE workspaces SET context_json = ? WHERE id = ?');
    for (const ws of works) {
      let ctx = {};
      try { ctx = JSON.parse(ws.context_json || '{}') || {}; } catch { ctx = {}; }
      if (ctx.thread_kind !== 'chat' && ctx.thread_kind !== 'task') {
        ctx.thread_kind = 'task';
        updateCtx.run(JSON.stringify(ctx), ws.id);
        stats.updated_contexts += 1;
      }
    }

    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return stats;
}
