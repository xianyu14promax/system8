import { getDb } from './store.mjs';
import { workspaceRole } from './team.mjs';
import { loadPeople } from './auth.mjs';

/**
 * 会话可见性 / 人类参与者唯一判定源（WP1）。
 * 不依赖 chat.mjs / threads.mjs，避免循环引用。
 *
 * 规则（用户拍板）：
 * - 会话默认私有（仅创建者本人及显式加入的人类参与者可见）。
 * - 挂在团队共享工作下的 main / branch / subtask：工作成员按 workspaceRole 可见（observer 只读不可写）。
 * - 单独聊（relation='agent_direct'）与显式私密会话（participant_only=1）：只对登记的人类参与者可见；
 *   非参与者一律视为「会话不存在」（调用方抛 404，不泄漏存在性）。
 * - 无 workspace_id 的独立会话：只对创建者 + 登记参与者开放。
 */

let schemaReady = false;

export function ensureChatAccessSchema() {
  if (schemaReady) return;
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_participants (
      chat_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      added_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (chat_id, person_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_participants_person ON chat_participants(person_id, chat_id);
  `);
  let convCols = new Set();
  try { convCols = new Set(db.prepare('PRAGMA table_info(chat_conversations)').all().map((c) => c.name)); } catch { convCols = new Set(); }
  if (convCols.size > 0 && !convCols.has('participant_only')) {
    db.exec('ALTER TABLE chat_conversations ADD COLUMN participant_only INTEGER NOT NULL DEFAULT 0');
  }
  if (convCols.size > 0) {
    // 幂等迁移：agent_direct 关联的会话标记为仅参与者；无 Workspace 归属的独立会话也只对参与者开放
    try {
      db.exec(`UPDATE chat_conversations SET participant_only = 1
               WHERE COALESCE(workspace_id, '') = ''
                  OR id IN (SELECT chat_id FROM workspace_chats WHERE relation = 'agent_direct')`);
    } catch { /* workspace_chats 可能尚未建表，延后由 chat.mjs 调一次 */ }
    // 给 participant_only 会话补齐创建者参与记录
    try {
      db.exec(`INSERT OR IGNORE INTO chat_participants(chat_id, person_id, added_by, created_at)
               SELECT id, person_id, '', COALESCE(created_at, '') FROM chat_conversations WHERE participant_only = 1`);
    } catch { /* ignore */ }
  }
  schemaReady = true;
}

function relationOf(conv) {
  if (!conv?.workspace_id) return '';
  try {
    const linked = getDb().prepare('SELECT relation FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(conv.workspace_id, conv.id);
    if (linked?.relation) return linked.relation;
  } catch { /* ignore */ }
  return '';
}

export function isParticipantOnly(conversationRow) {
  if (!conversationRow) return true;
  ensureChatAccessSchema();
  if (Number(conversationRow.participant_only) === 1) return true;
  if (!conversationRow.workspace_id) return true;
  return relationOf(conversationRow) === 'agent_direct';
}

export function humanParticipantIds(conversationRow) {
  ensureChatAccessSchema();
  const ids = new Set();
  const id = String(conversationRow?.id ?? '');
  if (id) {
    try {
      for (const row of getDb().prepare('SELECT person_id FROM chat_participants WHERE chat_id = ?').all(id)) {
        if (row.person_id) ids.add(String(row.person_id));
      }
    } catch { /* ignore */ }
  }
  if (conversationRow?.person_id) ids.add(String(conversationRow.person_id));
  return ids;
}

function workRoleFor(conv, personId) {
  const wsId = conv?.workspace_id || '';
  if (!wsId) return null;
  try {
    const ws = getDb().prepare('SELECT id FROM workspaces WHERE id = ?').get(wsId);
    if (!ws) return null;
    return workspaceRole(personId, wsId);
  } catch {
    return null;
  }
}

/** 返回查看者在会话里的有效角色；无权返回 null。 */
export function conversationRoleFor(conversationRow, personId) {
  if (!conversationRow) return null;
  ensureChatAccessSchema();
  const pid = String(personId ?? '');
  const participants = humanParticipantIds(conversationRow);
  const wsRole = workRoleFor(conversationRow, pid);
  if (isParticipantOnly(conversationRow)) {
    if (!participants.has(pid)) return null;
    return wsRole || 'participant';
  }
  if (conversationRow.workspace_id) {
    if (wsRole) return wsRole;
    if (participants.has(pid)) return 'contributor';
    return null;
  }
  return participants.has(pid) ? 'owner' : null;
}

export function canReadConversation(conversationRow, personId) {
  return conversationRoleFor(conversationRow, personId) !== null;
}

export function canWriteConversation(conversationRow, personId) {
  const role = conversationRoleFor(conversationRow, personId);
  if (!role) return false;
  return role !== 'observer';
}

export function addConversationParticipant(chatId, personId, addedBy = '') {
  ensureChatAccessSchema();
  getDb().prepare('INSERT OR IGNORE INTO chat_participants(chat_id, person_id, added_by, created_at) VALUES (?, ?, ?, ?)')
    .run(String(chatId), String(personId), String(addedBy || ''), new Date().toISOString());
}

export function removeConversationParticipant(chatId, personId) {
  ensureChatAccessSchema();
  getDb().prepare('DELETE FROM chat_participants WHERE chat_id = ? AND person_id = ?').run(String(chatId), String(personId));
}

export function personExists(personId) {
  try {
    return loadPeople().some((p) => p.id === personId);
  } catch {
    return false;
  }
}
