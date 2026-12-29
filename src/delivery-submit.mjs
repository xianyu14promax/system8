import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { normalizeFileName } from './safe-paths.mjs';
import { addArtifact, updateArtifact, submitWorkspace, setWorkspaceStatus, addSystemEvent } from './workspaces.mjs';
import { emitEvent } from './events.mjs';

/**
 * 共享交付函数（WP4）：MCP work_submit、网页会话内 CLI 自动收集、模型回复「存为交付」三路共用。
 * 只 import store / safe-paths / workspaces / events，不 import chat.mjs / agent-runtime.mjs，避免循环引用。
 */

function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return `${prefix}_${crypto.randomBytes(6).toString('hex')}`; }

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function kindOf(name) {
  const ext = String(name).toLowerCase().split('.').pop();
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'csv') return 'csv';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h', 'sh', 'ps1', 'css', 'sql', 'toml', 'yaml', 'yml'].includes(ext)) return 'code';
  return 'text';
}

/** 嵌套相对路径安全扁平化成合法产物名（保留可读性，不与 normalizeFileName 冲突）。 */
export function flattenArtifactName(name) {
  const raw = String(name ?? '').trim();
  const base = raw.replace(/[\\/]+/g, '__').replace(/[:*?"<>|]/g, '_').replace(/^\s+|\s+$/g, '');
  const clean = base.replace(/\.\.+/g, '.').replace(/^\.+/, '') || 'file.txt';
  return normalizeFileName(clean.slice(0, 180), '文件名');
}

/** 纯会话（无 workspace_id）首次交付时，透明创建一个轻量私有工作容器并绑定原会话（chat.id 不变）。 */
export function ensureWorkspaceForConversation(conversation, person = {}) {
  const db = getDb();
  if (conversation.workspace_id) {
    const existing = db.prepare('SELECT id, status, visibility, person_id, title FROM workspaces WHERE id = ?').get(conversation.workspace_id);
    if (existing) return existing;
  }
  const wsId = `ws_${crypto.randomBytes(6).toString('hex')}`;
  const now = nowIso();
  const ownerId = conversation.person_id || person.id;
  const title = String(conversation.title || '会话').slice(0, 120);
  const ctx = { schema_version: 1, requirement: '', capability: null, runtime: null, business: null, agents: null, thread_kind: 'chat' };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'INSERT INTO workspaces(id, person_id, title, goal, status, visibility, plan_json, context_json, created_at, updated_at, last_opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(wsId, ownerId, title, '', 'draft', 'private', '[]', JSON.stringify(ctx), now, now, now);
    try {
      db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id, person_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)").run(wsId, ownerId, ownerId, now);
    } catch { /* 极简库忽略 */ }
    db.prepare('UPDATE chat_conversations SET workspace_id = ? WHERE id = ?').run(wsId, conversation.id);
    db.prepare("INSERT OR REPLACE INTO workspace_chats(workspace_id, chat_id, relation, parent_chat_id, created_at) VALUES (?, ?, 'main', '', ?)").run(wsId, conversation.id, now);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return { id: wsId, status: 'draft', visibility: 'private', person_id: ownerId, title };
}

function reopenClosedWorkspace(wsId, ws, person) {
  if (!ws || ws.status !== 'closed') return false;
  setWorkspaceStatus(wsId, 'active');
  try {
    emitEvent({
      eventType: 'workspace.reopened',
      workspaceId: wsId,
      sender: { type: 'user', id: person?.id || ws.person_id, name: person?.name || person?.id || '' },
      correlationId: wsId,
      payload: { workspace_id: wsId, reason: 'reopen_for_new_submission', actor: person?.id || '', actor_name: person?.name || '' },
    });
  } catch { /* 事件失败不阻断交付 */ }
  try { addSystemEvent(wsId, 'decision', '工作因新交付自动重开（active），原验收结论保留在历史交付上，新交付待重新验收。', { event: 'workspace.reopened' }); } catch { /* ignore */ }
  return true;
}

/**
 * submitFilesAsDelivery：写产物版本 → 提交正式交付 → 交付卡写回会话（由 submitWorkspace 统一调 postDeliveryToChat）。
 */
export function submitFilesAsDelivery({
  person,
  workspaceId = '',
  chatId = '',
  files = [],
  summary = '',
  checklist = null,
  notes = '',
  acceptanceStatus = 'not_run',
  visibility = 'private',
  clientName = '本地 AI',
  agentMemberId = '',
  allowReopenClosed = false,
} = {}) {
  if (!person?.id) throw fail(401, 'AUTH_REQUIRED', '缺少提交人身份');
  const db = getDb();
  let wsId = String(workspaceId || '').trim();
  if (!wsId && chatId) {
    const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(String(chatId));
    if (!conv) throw fail(404, 'CHAT_NOT_FOUND', '对话不存在');
    const ws = ensureWorkspaceForConversation(conv, person);
    wsId = ws.id;
  }
  if (!wsId) throw fail(400, 'WORKSPACE_REQUIRED', '缺少工作 ID');
  if (!Array.isArray(files) || files.length === 0) throw fail(400, 'FILES_REQUIRED', '至少需要一个成果文件才能提交交付');
  if (files.length > 20) throw fail(400, 'TOO_MANY_FILES', '一次最多提交 20 个文件');
  const cleanSummary = String(summary ?? '').trim();
  if (!cleanSummary) throw fail(400, 'SUMMARY_REQUIRED', '交付说明不能为空');

  const submittedIds = [];
  const fileSummaries = [];
  for (const file of files) {
    const rawName = String(file?.name ?? '').trim();
    if (!rawName) throw fail(400, 'FILE_NAME_REQUIRED', '文件名不能为空');
    const name = normalizeFileName(rawName, '文件名');
    const content = String(file?.content ?? '');
    if (!content.trim()) throw fail(400, 'FILE_CONTENT_REQUIRED', `文件 ${name} 内容为空，不能作为交付物提交`);
    if (Buffer.byteLength(content, 'utf8') > 1_000_000) throw fail(400, 'FILE_TOO_LARGE', `文件 ${name} 超过 1MB 上限，请拆分后提交`);
    const kind = kindOf(name);
    const existing = db.prepare('SELECT id FROM workspace_artifacts WHERE workspace_id = ? AND name = ?').get(wsId, name);
    let artifactId = '';
    if (existing) {
      updateArtifact(person.id, wsId, existing.id, { content, kind });
      artifactId = existing.id;
      db.prepare("UPDATE workspace_artifacts SET source = 'agent', agent = ? WHERE id = ? AND workspace_id = ?").run(clientName, artifactId, wsId);
    } else {
      addArtifact(person.id, wsId, { name, kind, content, source: 'agent', agent: clientName }, { id: person.id, name: person.name || person.id });
      artifactId = db.prepare('SELECT id FROM workspace_artifacts WHERE workspace_id = ? AND name = ?').get(wsId, name)?.id || '';
    }
    if (!artifactId) throw fail(500, 'ARTIFACT_SAVE_FAILED', `产物 ${name} 保存失败`);
    if (!submittedIds.includes(artifactId)) submittedIds.push(artifactId);
    const artRow = db.prepare('SELECT sha256, version FROM workspace_artifacts WHERE id = ?').get(artifactId);
    fileSummaries.push({ name, kind, bytes: Buffer.byteLength(content, 'utf8'), sha256: artRow?.sha256 || '', version: artRow?.version || 1 });
  }

  const cleanChecklist = Array.isArray(checklist) && checklist.map((x) => String(x ?? '').trim()).filter(Boolean).length > 0
    ? checklist.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 20)
    : ['交付文件内容完整、可正常打开阅读', '交付内容符合这件工作的目标与要求', '关键结论与数据有依据、无编造占位内容'];

  let reopened = false;
  if (allowReopenClosed) {
    const wsRow = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wsId);
    reopened = reopenClosedWorkspace(wsId, wsRow, person);
  }

  let result;
  try {
    result = submitWorkspace(person.id, person, wsId, {
      artifact_ids: submittedIds,
      summary: cleanSummary,
      checklist: cleanChecklist,
      notes: notes ?? '',
      acceptance_status: acceptanceStatus || 'not_run',
      visibility,
      agent_label: clientName,
      chat_id: chatId || '',
      agent_member_id: agentMemberId || '',
      override_verification: false,
      override_note: '',
    });
  } catch (error) {
    if (error?.body?.error?.code && String(error.body.error.code).startsWith('VERIFICATION_')) {
      throw fail(409, error.body.error.code, `${error.message}（系统已保护产物草稿并入库，可联系负责人开启验证协作后完成独立验证）`);
    }
    throw error;
  }

  return {
    deliveryId: result.delivery?.id || '',
    resultId: result.result_id,
    runId: result.run_id,
    workspaceId: wsId,
    chatId: result.delivery?.chat_id || chatId || '',
    files: fileSummaries,
    manifestSha256: result.delivery?.artifact_manifest ? crypto.createHash('sha256').update(JSON.stringify(result.delivery.artifact_manifest)).digest('hex') : '',
    verification: result.verification,
    reopened,
    delivery: result.delivery,
    raw: result,
  };
}
