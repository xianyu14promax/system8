import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb } from './store.mjs';
import { getGatewaySettings, listProviders } from './gateway.mjs';
import { HARNESS_META, detectRuntimes, harnessLabel, localRuntimeEnabled, isWorkdirAllowed, runAgentTurn, listHarnessModels } from './agent-runtime.mjs';
import {
  SYNC_HARNESSES,
  syncStatus as buildSyncStatus,
  syncRun as runSharedSync,
  listSyncBackups,
  collectSyncSkills,
  maskMcpRow,
  normalizeMcpInput,
  mcpRowForRuntime,
  resolveGlobalPaths,
} from './shared-sync-resolver.mjs';
import { HARNESS_MODEL_RE } from './agent-transport.mjs';
import { createWorkspace } from './workspaces.mjs';
import { workspaceRole } from './team.mjs';
import { loadPeople } from './auth.mjs';
import { DATA_DIR } from './paths.mjs';
import { resolveWithin } from './safe-paths.mjs';
import { submitFilesAsDelivery, flattenArtifactName } from './delivery-submit.mjs';
import { buildWorkContext, renderContextForPrompt } from './context-builder.mjs';
import { getKnowledgeDoc } from './knowledge.mjs';
import { getCapability } from './capabilities.mjs';
import {
  ensureChatAccessSchema,
  isParticipantOnly,
  humanParticipantIds,
  conversationRoleFor,
  canReadConversation,
  canWriteConversation,
  addConversationParticipant,
  removeConversationParticipant,
  personExists,
} from './chat-access.mjs';
import {
  mainConversationForWorkspace,
  postWorkNoticeMessage,
  recentWorkFeedback,
  updateApprovalMessageMeta,
  findDeliveryCardRows,
  updateDeliveryCards,
} from './chat-bridge.mjs';

/**
 * 统一会话运行时：
 * - 会话是唯一一等公民，不分单聊/群聊；成员按能力区分（本机 CLI / API 模型 / 外部 MCP）。
 * - 一条会话的执行器在服务端后台运行，SSE 只是订阅者，断线不杀任务；忙时追加消息排队续跑。
 * - 审批、交付、通知都以带 meta 的消息进入同一条会话流。
 */

const MAX_MEMBERS = 12;
const MAX_CONTENT = 12_000;
const PERMISSIONS = new Set(['read-only', 'workspace']);
// 会话级工作模式：craft 直接干（默认）/ plan 先出方案 / ask 只聊一聊
const CHAT_MODES = ['craft', 'plan', 'ask'];
const CHAT_MODE_LABEL = { craft: '直接干', plan: '先出方案', ask: '只聊一聊' };
const DEFAULT_TITLES = new Set(['', '新对话', '新群聊', '新 Agent 房间', '新会话']);
const DEFAULT_MODEL_MEMBER_NAME = '模型助手';

const STATE_LABELS = {
  working: '在干',
  needs_input: '等你回',
  idle: '闲着',
  completed: '做完了',
  failed: '出错',
  stopped: '已停',
};

function nowIso() {
  return new Date().toISOString();
}

/* ---------- Claude 本机 CLI 模型可选项（真探测 / 测试白名单） ---------- */

const CLAUDE_MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_CLAUDE_MODEL_CHOICES = ['deepseek-chat', 'deepseek-reasoner'];
let claudeModelChoicesPromise = null;

function claudeDefaultModel() {
  return String(process.env.CAPCLOUD_CLAUDE_MODEL || 'deepseek-chat').trim() || 'deepseek-chat';
}

/**
 * 可用模型列表：显式 CAPCLOUD_CLAUDE_MODEL_CHOICES 走白名单零网络；
 * 测试模式（CAPCLOUD_TEST_MODE=1）不发起真实探测；
 * 正式环境懒加载真实探测一次并缓存 Promise。
 */
export function getClaudeModelChoices() {
  const explicit = String(process.env.CAPCLOUD_CLAUDE_MODEL_CHOICES ?? '').trim();
  if (explicit) {
    const list = [...new Set(explicit.split(',').map((item) => item.trim()).filter(Boolean))];
    if (list.length) return Promise.resolve(list);
  }
  if (process.env.CAPCLOUD_TEST_MODE === '1') return Promise.resolve([claudeDefaultModel()]);
  if (!claudeModelChoicesPromise) {
    claudeModelChoicesPromise = (async () => {
      const fallback = [claudeDefaultModel()];
      let workdir = '';
      let cleanupDir = '';
      try {
        const roots = String(process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS ?? '')
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean);
        if (isWorkdirAllowed(os.tmpdir())) {
          workdir = os.tmpdir();
        } else if (roots.length > 0) {
          fs.mkdirSync(roots[0], { recursive: true });
          cleanupDir = fs.mkdtempSync(path.join(roots[0], '.model-probe-'));
          workdir = cleanupDir;
        }
      } catch {
        workdir = '';
      }
      if (!workdir) return fallback;
      const okModels = [];
      try {
        for (const candidate of DEFAULT_CLAUDE_MODEL_CHOICES) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 45000);
          try {
            const outcome = await runAgentTurn({
              harness: 'claude',
              workdir,
              permission: 'read-only',
              prompt: '请只回复两个字：正常',
              claudeModel: candidate,
              signal: controller.signal,
            });
            if (outcome?.ok) okModels.push(candidate);
          } catch {
            /* 单个候选失败不影响其它候选 */
          } finally {
            clearTimeout(timer);
          }
        }
      } finally {
        if (cleanupDir) {
          try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
      return okModels.length > 0 ? [...new Set(okModels)] : fallback;
    })().catch(() => [claudeDefaultModel()]);
  }
  return claudeModelChoicesPromise;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function chatFail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.body = { error: { code, message } };
  return error;
}

function envLimit(name, fallback) {
  const raw = Number(process.env[name]);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 100) return Math.floor(raw);
  return fallback;
}

function maxFollowups() { return envLimit('CAPCLOUD_CHAT_MAX_FOLLOWUPS', 4); }
function maxRoomTurns() { return envLimit('CAPCLOUD_CHAT_MAX_TURNS', 12); }

/* ---------- 运行态（进程内） ---------- */

const activeRuns = new Map(); // conversationId -> Map(memberId -> activity label)
const activeExecutors = new Map(); // conversationId -> { turnAbort, stopped, startedAt }
const pendingUserMessages = new Map(); // conversationId -> [descriptor]
// 本机 CLI 运行中实时权限审批：approval.id -> { resolve, timer, conversationId, memberId, input }
const runtimePermissionWaiters = new Map();
/** request_id → approval_id：CLI 主动 control_cancel_request 时据此精确关掉对应的那张卡 */
const runtimeRequestApprovalIds = new Map();
const subscribers = new Map(); // conversationId -> Set(fn(type, data))

function markRunning(conversationId, memberId, activity) {
  let map = activeRuns.get(conversationId);
  if (!map) {
    if (activity === null) return;
    map = new Map();
    activeRuns.set(conversationId, map);
  }
  if (activity === null) {
    map.delete(memberId);
    if (map.size === 0) activeRuns.delete(conversationId);
  } else {
    map.set(memberId, activity);
  }
}

function subscribe(conversationId, fn) {
  let set = subscribers.get(conversationId);
  if (!set) {
    set = new Set();
    subscribers.set(conversationId, set);
  }
  set.add(fn);
  return () => {
    const current = subscribers.get(conversationId);
    if (!current) return;
    current.delete(fn);
    if (current.size === 0) subscribers.delete(conversationId);
  };
}

function broadcast(conversationId, type, data) {
  const set = subscribers.get(conversationId);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try { fn(type, data); } catch { /* 已断开的订阅者忽略 */ }
  }
}

/* ---------- 表结构 ---------- */

let schemaReady = false;
export function initChatSchema() {
  if (schemaReady) return;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'single',
      model TEXT NOT NULL DEFAULT '',
      group_mode TEXT NOT NULL DEFAULT 'round',
      system_prompt TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_message_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_conversations_person ON chat_conversations(person_id, updated_at);
    CREATE TABLE IF NOT EXISTS agent_bots (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      name TEXT NOT NULL,
      harness TEXT NOT NULL,
      workdir TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      permission TEXT NOT NULL DEFAULT 'read-only',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_bots_person ON agent_bots(person_id, created_at);
    CREATE TABLE IF NOT EXISTS chat_members (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      name TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_members_conv ON chat_members(conversation_id, sort_order);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      member_id TEXT,
      author_name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'done',
      error TEXT NOT NULL DEFAULT '',
      usage_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_conv ON chat_messages(conversation_id, created_at);
    CREATE TABLE IF NOT EXISTS workspace_chats (
      workspace_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      relation TEXT NOT NULL DEFAULT 'main',
      parent_chat_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, chat_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_chats_chat ON workspace_chats(chat_id);
    CREATE TABLE IF NOT EXISTS chat_approvals (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT '',
      member_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      action_kind TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT NOT NULL DEFAULT '',
      decided_by_name TEXT NOT NULL DEFAULT '',
      decision_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_approvals_chat ON chat_approvals(chat_id, status);
  `);
  const db = getDb();
  const ensureColumn = (table, column, ddl) => {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name));
    if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  };
  ensureColumn('chat_conversations', 'workspace_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_conversations', 'parent_chat_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_conversations', 'participant_only', 'INTEGER NOT NULL DEFAULT 0');
  // 会话级工作模式：'craft' 直接干（默认）/ 'plan' 先出方案 / 'ask' 只聊一聊。与旧的群聊 mode 列完全分离。
  ensureColumn('chat_conversations', 'chat_mode', "TEXT NOT NULL DEFAULT 'craft'");
  // 审批来源：'manual' 外部/手动申请（历史默认）；'runtime' 本机 CLI 运行中实时拦截
  ensureColumn('chat_approvals', 'origin', "TEXT NOT NULL DEFAULT 'manual'");
  ensureColumn('chat_messages', 'workspace_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_messages', 'author_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_messages', 'stage', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_messages', 'skipped', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('chat_messages', 'harness', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_messages', 'activity_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('chat_messages', 'duration_ms', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('chat_messages', 'meta_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('chat_members', 'bot_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_members', 'harness', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_members', 'workdir', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_members', 'permission', "TEXT NOT NULL DEFAULT 'read-only'");
  ensureColumn('chat_members', 'kind', "TEXT NOT NULL DEFAULT 'agent'");
  ensureColumn('chat_members', 'delivered_snapshot_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('chat_members', 'native_session_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('agent_bots', 'model', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('chat_conversations', 'enabled_mcp_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    transport TEXT NOT NULL DEFAULT 'stdio',
    command TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '[]',
    env_json TEXT NOT NULL DEFAULT '{}',
    url TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  // Builtin System8 MCP endpoint (streamable HTTP): kept as a recommended, user-selectable entry.
  try {
    const builtin = db.prepare("SELECT id FROM mcp_servers WHERE id = 'mcp_builtin_system8'").get();
    if (!builtin) {
      const now = nowIso();
      const mcpUrl = String(process.env.CAPCLOUD_MCP_URL || `http://127.0.0.1:${process.env.CAPCLOUD_PORT || 8787}/mcp`);
      db.prepare(
        `INSERT INTO mcp_servers(id, person_id, name, transport, command, args_json, env_json, url, enabled, is_builtin, created_at, updated_at)
         VALUES ('mcp_builtin_system8', '', 'system8', 'http', '', '[]', '{}', ?, 0, 1, ?, ?)`,
      ).run(mcpUrl, now, now);
    }
  } catch { /* non-fatal builtin seed */ }
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_conversations_ws ON chat_conversations(workspace_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_ws ON chat_messages(workspace_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_delivery ON chat_messages(workspace_id, role)');
  migrateChatData(db);
  ensureChatAccessSchema();
  schemaReady = true;
}
initChatSchema();

function migrateChatData(db) {
  try {
    // 1) 成员能力类型：harness 非空 → cli；否则 model 非空 → model
    db.prepare("UPDATE chat_members SET kind = CASE WHEN COALESCE(harness,'') <> '' THEN 'cli' WHEN COALESCE(model,'') <> '' THEN 'model' ELSE 'agent' END WHERE kind IS NULL OR kind = '' OR kind = 'agent'").run();
    // 2) 存量单模型会话没有成员行时，补一个模型成员，让统一运行时能直接唤醒它
    const singleNoMember = db.prepare(
      `SELECT c.* FROM chat_conversations c WHERE COALESCE(c.model,'') <> '' AND NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = c.id)`,
    ).all();
    const insertMember = db.prepare(
      `INSERT INTO chat_members(id, conversation_id, name, model, prompt, sort_order, created_at, bot_id, harness, workdir, permission, kind)
       VALUES (?, ?, ?, ?, '', 0, ?, '', '', '', 'read-only', 'model')`,
    );
    for (const conv of singleNoMember) {
      const name = modelShortName(conv.model, conv.id);
      insertMember.run(newId('cmem'), conv.id, name, conv.model, conv.created_at || nowIso());
    }
    // 3) 回填 workspace_chats（每个 Work 最早一条为 main，其余为 branch；不删不改任何会话与消息）
    const convs = db.prepare(
      `SELECT c.id, c.workspace_id, c.created_at FROM chat_conversations c
       WHERE COALESCE(c.workspace_id, '') <> '' AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = c.workspace_id)
       ORDER BY c.created_at ASC, c.rowid ASC`,
    ).all();
    const insertLink = db.prepare(
      'INSERT OR IGNORE INTO workspace_chats(workspace_id, chat_id, relation, parent_chat_id, created_at) VALUES (?, ?, ?, \'\', ?)',
    );
    const seen = new Set();
    for (const conv of convs) {
      if (seen.has(conv.workspace_id)) {
        insertLink.run(conv.workspace_id, conv.id, 'branch', conv.created_at || nowIso());
      } else {
        seen.add(conv.workspace_id);
        insertLink.run(conv.workspace_id, conv.id, 'main', conv.created_at || nowIso());
      }
    }
    // 4) 进程重启恢复：遗留 streaming 消息标记为 error，避免永远卡住
    const zombie = db.prepare("SELECT id, meta_json FROM chat_messages WHERE status = 'streaming'").all();
    for (const row of zombie) {
      let meta = {};
      try { meta = JSON.parse(row.meta_json || '{}') || {}; } catch { meta = {}; }
      meta.error_code = 'SERVER_RESTARTED';
      db.prepare("UPDATE chat_messages SET status = 'error', error = ?, meta_json = ? WHERE id = ?")
        .run('服务重启导致中断，可重新发送继续', JSON.stringify(meta), row.id);
    }
  } catch (error) {
    console.error('[chat] migrate failed:', error?.message || error);
  }
}

function modelShortName(modelKey, conversationId = '') {
  const raw = String(modelKey || '');
  const short = raw.includes('/') ? raw.split('/').slice(1).join('/') : raw;
  const base = short || raw;
  if (!base) return DEFAULT_MODEL_MEMBER_NAME;
  const suffix = conversationId ? '' : '';
  return `${base}${suffix}`.slice(0, 24);
}

/* ---------- 模型目录 ---------- */

function modelCatalog() {
  const providers = listProviders({ includeDisabled: true });
  const byKey = new Map();
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      const key = `${provider.id}/${model}`;
      byKey.set(key, {
        key,
        provider_id: provider.id,
        provider_name: provider.name,
        provider_enabled: Boolean(provider.enabled),
        provider_has_key: Boolean(provider.has_key),
        model,
        label: `${provider.name} · ${model}`,
      });
    }
  }
  return { providers, byKey };
}

export function listChatModels() {
  const { providers, byKey } = modelCatalog();
  const items = [...byKey.values()].filter((item) => item.provider_enabled && item.provider_has_key);
  return {
    items,
    providers: providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol,
      protocol_label: provider.protocol_label,
      base_url: provider.base_url,
      enabled: provider.enabled,
      has_key: provider.has_key,
      models: provider.models,
    })),
    configured: items.length > 0,
  };
}

function modelLabelOf(key) {
  if (!key) return '';
  const { byKey } = modelCatalog();
  return byKey.get(key)?.label ?? key;
}

function modelAvailable(key) {
  const { byKey } = modelCatalog();
  const item = byKey.get(String(key ?? ''));
  return Boolean(item && item.provider_enabled && item.provider_has_key);
}

/* ---------- ACL ---------- */

function requireConversationAccess(id, personId, { write = false } = {}) {
  const db = getDb();
  const key = String(id ?? '');
  let row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(key);
  if (!row) {
    // 兼容旧习惯：传 Work id 时解析到主会话；其它会话不再静默回退（防止把话发进主讨论）
    const main = mainConversationForWorkspace(key);
    if (main) row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(main.id);
  }
  if (!row) throw chatFail(404, 'CHAT_NOT_FOUND', '对话不存在');

  // 唯一判定源：chat-access.mjs（单独聊 / 仅参与者会话对非参与者一律 404，不泄漏存在性）
  const role = conversationRoleFor(row, personId);
  if (!role || !canReadConversation(row, personId)) throw chatFail(404, 'CHAT_NOT_FOUND', '对话不存在');
  if (write && !canWriteConversation(row, personId)) {
    throw chatFail(403, 'CHAT_WRITE_FORBIDDEN', '你在该会话中是只读身份，不能发言或修改对话');
  }
  return { ...row, _role: role };
}

/* ---------- 本机 Agent 身份（持久 Bot） ---------- */

function botOut(row) {
  return {
    id: row.id,
    person_id: row.person_id,
    name: row.name,
    harness: row.harness,
    harness_label: harnessLabel(row.harness),
    workdir: row.workdir,
    permission: row.permission,
    model: row.model || '',
    prompt: row.prompt || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeHarnessModel(harness, raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (String(harness || '') === 'claude') {
    if (!CLAUDE_MODEL_RE.test(value)) throw chatFail(400, 'CHAT_MODEL_INVALID', 'Claude 模型名不合法，只允许字母、数字与 . _ -（最多 64 个字符）');
    return value;
  }
  if (!HARNESS_MODEL_RE.test(value)) throw chatFail(400, 'CHAT_MODEL_INVALID', '模型名不能包含空格或特殊符号');
  return value;
}

export function listAgentBots(personId) {
  return getDb()
    .prepare('SELECT * FROM agent_bots WHERE person_id = ? ORDER BY created_at ASC')
    .all(personId)
    .map(botOut);
}

function normalizeBotInput(input, runtime) {
  const name = String(input?.name ?? '').trim();
  if (!name) throw chatFail(400, 'AGENT_NAME_REQUIRED', '给这个本机 Agent 起个名字，方便在会话里 @ 它');
  if ([...name].length > 24) throw chatFail(400, 'AGENT_NAME_TOO_LONG', 'Agent 名字不能超过 24 个字');
  if (/[@\r\n]/.test(name)) throw chatFail(400, 'AGENT_NAME_INVALID', 'Agent 名字里不能包含 @ 或换行');
  const harness = String(input?.harness ?? '').trim();
  if (!HARNESS_META[harness]) throw chatFail(400, 'AGENT_HARNESS_INVALID', '不支持的 Agent 引擎');
  const rawWorkdir = String(input?.workdir ?? '').trim();
  if (!rawWorkdir) throw chatFail(400, 'AGENT_WORKDIR_REQUIRED', '填一个这个 Agent 可以工作的目录');
  const workdir = path.resolve(rawWorkdir);
  let stat;
  try { stat = fs.statSync(workdir); } catch { throw chatFail(400, 'AGENT_WORKDIR_MISSING', `工作目录不存在：${workdir}`); }
  if (!stat.isDirectory()) throw chatFail(400, 'AGENT_WORKDIR_INVALID', `不是文件夹：${workdir}`);
  if (localRuntimeEnabled() && !isWorkdirAllowed(workdir)) {
    throw chatFail(403, 'AGENT_WORKDIR_FORBIDDEN', '开启本机运行时时，工作目录必须位于管理员配置的白名单目录（CAPCLOUD_AGENT_WORKDIR_ROOTS）内');
  }
  const info = runtime?.items?.find((item) => item.harness === harness);
  if (!info?.usable) {
    const reason = info ? `${info.status}${info.note ? `，${info.note}` : ''}` : '没有检测到';
    throw chatFail(400, 'AGENT_RUNTIME_UNAVAILABLE', `${harnessLabel(harness)} 现在不可用：${reason}`);
  }

  const permission = PERMISSIONS.has(input?.permission) ? input.permission : 'read-only';
  const prompt = String(input?.prompt ?? '').trim().slice(0, 1000);
  const model = normalizeHarnessModel(harness, input?.model);
  return { name, harness, workdir, permission, model, prompt };
}

export function createAgentBot(personId, input, runtime) {
  const data = normalizeBotInput(input, runtime);
  const db = getDb();
  const duplicate = db.prepare('SELECT id FROM agent_bots WHERE person_id = ? AND lower(name) = lower(?)').get(personId, data.name);
  if (duplicate) throw chatFail(400, 'AGENT_NAME_DUPLICATE', `已经有一个叫「${data.name}」的 Agent 了，换个名字`);
  const id = newId('bot');
  const now = nowIso();
  db.prepare(
    `INSERT INTO agent_bots(id, person_id, name, harness, workdir, prompt, permission, model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, personId, data.name, data.harness, data.workdir, data.prompt, data.permission, data.model, now, now);
  return botOut(db.prepare('SELECT * FROM agent_bots WHERE id = ?').get(id));
}

export function updateAgentBot(id, personId, input, runtime) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM agent_bots WHERE id = ? AND person_id = ?').get(String(id ?? ''), personId);
  if (!existing) throw chatFail(404, 'AGENT_NOT_FOUND', '这个本机 Agent 不存在');
  const merged = {
    name: input?.name !== undefined ? input.name : existing.name,
    harness: input?.harness !== undefined ? input.harness : existing.harness,
    workdir: input?.workdir !== undefined ? input.workdir : existing.workdir,
    permission: input?.permission !== undefined ? input.permission : existing.permission,
    prompt: input?.prompt !== undefined ? input.prompt : existing.prompt,
    model: input?.model !== undefined ? input.model : existing.model,
  };
  const data = normalizeBotInput(merged, runtime);
  const duplicate = db.prepare('SELECT id FROM agent_bots WHERE person_id = ? AND lower(name) = lower(?) AND id <> ?').get(personId, data.name, existing.id);
  if (duplicate) throw chatFail(400, 'AGENT_NAME_DUPLICATE', `已经有一个叫「${data.name}」的 Agent 了，换个名字`);
  db.prepare(
    'UPDATE agent_bots SET name = ?, harness = ?, workdir = ?, prompt = ?, permission = ?, model = ?, updated_at = ? WHERE id = ?',
  ).run(data.name, data.harness, data.workdir, data.prompt, data.permission, data.model, nowIso(), existing.id);
  // 身份是持久的：会话里的成员引用同一身份，改名/换目录/换权限同步到所在会话。
  db.prepare(
    'UPDATE chat_members SET name = ?, harness = ?, workdir = ?, prompt = ?, permission = ?, model = ? WHERE bot_id = ?',
  ).run(data.name, data.harness, data.workdir, data.prompt, data.permission, data.model, existing.id);
  return botOut(db.prepare('SELECT * FROM agent_bots WHERE id = ?').get(existing.id));
}

export function deleteAgentBot(id, personId) {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM agent_bots WHERE id = ? AND person_id = ?').get(String(id ?? ''), personId);
  if (!existing) throw chatFail(404, 'AGENT_NOT_FOUND', '这个本机 Agent 不存在');
  const used = db.prepare('SELECT COUNT(*) AS c FROM chat_members WHERE bot_id = ?').get(existing.id);
  if (Number(used?.c ?? 0) > 0) throw chatFail(409, 'AGENT_IN_USE', `「${existing.name}」还在会话里，不能删除`);
  db.prepare('DELETE FROM agent_bots WHERE id = ?').run(existing.id);
  return { ok: true, id: existing.id };
}

/* ---------- 成员 ---------- */

function effectiveKind(row) {
  const explicit = String(row.kind || '');
  if (explicit === 'mcp') return 'mcp';
  if (explicit === 'model') return 'model';
  if (explicit === 'cli') return 'cli';
  if (row.harness) return 'cli';
  if (row.model) return 'model';
  return 'agent';
}

function isExecutableKind(kind) {
  return kind === 'cli' || kind === 'model';
}

function memberRowOut(row, runMap) {
  const kind = effectiveKind(row);
  const model = row.model || '';
  const isModel = kind === 'model';
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    bot_id: row.bot_id || '',
    kind,
    name: row.name,
    harness: row.harness || '',
    harness_label: row.harness ? harnessLabel(row.harness) : '',
    workdir: row.workdir || '',
    permission: row.permission || 'read-only',
    model,
    model_label: row.harness ? harnessLabel(row.harness) : (isModel && model ? modelLabelOf(model) : ''),
    prompt: row.prompt || '',
    native_session_id: row.native_session_id || '',
    sort_order: row.sort_order,
    running: Boolean(runMap?.has(row.id)),
    current_activity: runMap?.get(row.id) || '',
    created_at: row.created_at,
  };
}

function membersOf(conversationId) {
  const runMap = activeRuns.get(conversationId);
  return getDb()
    .prepare('SELECT * FROM chat_members WHERE conversation_id = ? ORDER BY sort_order ASC, created_at ASC')
    .all(conversationId)
    .map((row) => memberRowOut(row, runMap));
}

/** 有效执行成员：真实成员；一个成员都没有但会话绑定了默认模型时，合成一个默认模型成员。 */
function effectiveMembersOf(conversation) {
  const members = membersOf(conversation.id);
  if (members.length > 0) return members;
  if (conversation.model) {
    const model = String(conversation.model);
    return [{
      id: '__default__',
      conversation_id: conversation.id,
      bot_id: '',
      kind: 'model',
      name: modelShortName(model) || DEFAULT_MODEL_MEMBER_NAME,
      harness: '',
      harness_label: '',
      workdir: '',
      permission: 'read-only',
      model,
      model_label: modelLabelOf(model),
      prompt: '',
      sort_order: 0,
      running: false,
      current_activity: '',
      created_at: conversation.created_at,
      __synthetic: true,
    }];
  }
  return [];
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/* ---------- 消息输出 ---------- */

function parseActivities(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function messageOut(row) {
  let usage = {};
  try { usage = JSON.parse(row.usage_json || '{}'); } catch { usage = {}; }
  const harness = row.harness || '';
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    workspace_id: row.workspace_id || '',
    role: row.role,
    author_id: row.author_id || '',
    member_id: row.member_id || null,
    author_name: row.author_name || '',
    model: row.model || '',
    model_label: harness ? harnessLabel(harness) : (row.model ? modelLabelOf(row.model) : ''),
    harness,
    harness_label: harness ? harnessLabel(harness) : '',
    content: row.content || '',
    status: row.status || 'done',
    error: row.error || '',
    stage: row.stage || '',
    skipped: Boolean(row.skipped),
    activities: parseActivities(row.activity_json),
    duration_ms: Number(row.duration_ms ?? 0) || 0,
    usage,
    meta: (() => {
      const parsed = parseJsonObject(row.meta_json);
      // 读时计算：这条用户消息当前是否还在排队（不改 DB 里存的 meta_json，避免状态残留）
      if (row.role === 'user') {
        const pending = pendingUserMessages.get(row.conversation_id) || [];
        parsed.queued = pending.some((item) => item.messageId === row.id);
      }
      return parsed;
    })(),
    created_at: row.created_at,
  };
}

function messagesOf(conversationId, limit = 300) {
  const rows = getDb()
    .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?')
    .all(conversationId, limit);
  return rows.map(messageOut);
}

function lastMessageOf(conversationId) {
  return getDb()
    .prepare('SELECT role, author_name, content, skipped, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(conversationId) || null;
}

/* ---------- 会话状态 ---------- */

function workCompletedFor(conversation) {
  const db = getDb();
  const wsId = conversation.workspace_id || '';
  if (!wsId) return false;
  const ws = db.prepare('SELECT id, status FROM workspaces WHERE id = ?').get(wsId);
  if (!ws) return false;
  const lastUser = db.prepare(
    "SELECT rowid AS rid, created_at FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1",
  ).get(conversation.id);
  const lastDialog = db.prepare(
    "SELECT rowid AS rid, role, created_at FROM chat_messages WHERE conversation_id = ? AND role IN ('user','assistant') ORDER BY rowid DESC LIMIT 1",
  ).get(conversation.id);
  let latestDecision = null;
  let latestDelivery = null;
  try {
    latestDelivery = db.prepare(
      "SELECT id, result_id, acceptance_status, created_at FROM workspace_deliveries WHERE workspace_id = ? AND COALESCE(revoked_at, '') = '' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(wsId);
  } catch { latestDelivery = null; }
  if (latestDelivery?.result_id) {
    try {
      latestDecision = db.prepare(
        'SELECT decision, decided_at FROM result_decision_history WHERE result_id = ? ORDER BY decided_at DESC, rowid DESC LIMIT 1',
      ).get(latestDelivery.result_id);
    } catch { latestDecision = null; }
  }
  if (latestDecision?.decision === 'accepted') {
    // 验收通过后用户又发了新消息 → 回到正常会话状态
    const acceptedAt = String(latestDecision.decided_at || '');
    if (lastUser && String(lastUser.created_at || '') >= acceptedAt) {
      // 同一毫秒内创建的对比按 rowid 兜底：找验收记录之后是否还有 user 消息，用时间戳已足够
      return false;
    }
    return true;
  }
  if (latestDecision?.decision === 'rejected') return false;
  if (ws.status === 'closed' && lastDialog && lastDialog.role !== 'user') return true;
  return false;
}

export function computeSessionState(conversationId) {
  const db = getDb();
  const id = String(conversationId ?? '');
  // 挂起的审批（含本机 CLI 运行中实时拦截）优先于「正在干」：CLI 进程虽还活着，但它在等用户拍板，顶栏必须显示「等你回」
  try {
    const pendingApproval = db.prepare("SELECT 1 AS ok FROM chat_approvals WHERE chat_id = ? AND status = 'pending' LIMIT 1").get(id);
    if (pendingApproval) return 'needs_input';
  } catch { /* ignore */ }
  if (activeExecutors.has(id)) return 'working';
  if ((pendingUserMessages.get(id) || []).length > 0) return 'working';
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(id);
  if (!conv) return 'idle';
  const lastDialog = db.prepare(
    "SELECT role, status FROM chat_messages WHERE conversation_id = ? AND role IN ('user','assistant') ORDER BY rowid DESC LIMIT 1",
  ).get(id);
  if (lastDialog?.role === 'assistant') {
    if (lastDialog.status === 'error') return 'failed';
    if (lastDialog.status === 'canceled') return 'stopped';
  }
  if (workCompletedFor(conv)) return 'completed';
  return 'idle';
}

export function sessionStateLabel(state) {
  return STATE_LABELS[state] || STATE_LABELS.idle;
}

/** 当前正在跑的成员与活动（供列表活动摘要用） */
export function activeActivityFor(conversationId) {
  const map = activeRuns.get(String(conversationId ?? ''));
  if (!map || map.size === 0) return '';
  return String([...map.values()][0] || '');
}

/* ---------- 会话详情 ---------- */

function conversationDetail(row) {
  const members = membersOf(row.id);
  const runMap = activeRuns.get(row.id);
  const liveMembers = [];
  if (runMap) {
    for (const [memberId, activity] of runMap.entries()) {
      liveMembers.push({ member_id: memberId, running: true, activity: String(activity || '') });
    }
  }
  let approvals = [];
  try {
    approvals = getDb().prepare('SELECT * FROM chat_approvals WHERE chat_id = ? ORDER BY created_at DESC LIMIT 20').all(row.id);
  } catch { approvals = []; }
  const state = computeSessionState(row.id);
  let participants = [];
  try {
    participants = getDb().prepare('SELECT person_id, added_by, created_at FROM chat_participants WHERE chat_id = ? ORDER BY created_at ASC').all(row.id);
  } catch { participants = []; }
  return {
    id: row.id,
    participant_only: isParticipantOnly(row) ? 1 : 0,
    participants: participants.map((item) => {
      const who = loadPeople().find((p) => p.id === item.person_id);
      return { person_id: item.person_id, name: who?.name || item.person_id, added_by: item.added_by || '', created_at: item.created_at };
    }),
    person_id: row.person_id,
    title: row.title,
    mode: row.mode,
    // 工作模式与旧 mode 列（single/group 群聊结构）完全分离
    chat_mode: CHAT_MODES.includes(row.chat_mode) ? row.chat_mode : 'craft',
    chat_mode_label: CHAT_MODE_LABEL[CHAT_MODES.includes(row.chat_mode) ? row.chat_mode : 'craft'],
    model: row.model,
    model_label: row.model ? modelLabelOf(row.model) : '',
    group_mode: row.group_mode,
    system_prompt: row.system_prompt,
    workspace_id: row.workspace_id || '',
    parent_chat_id: row.parent_chat_id || '',
    enabled_mcp_ids: (() => {
      try { const v = JSON.parse(row.enabled_mcp_ids_json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
    })(),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_message_at: row.last_message_at || null,
    session_state: state,
    session_state_label: sessionStateLabel(state),
    live_members: liveMembers,
    members,
    approvals,
    messages: messagesOf(row.id),
    queue: pendingQueueItems(row.id),
  };
}

function conversationSummary(row) {
  const db = getDb();
  const last = db.prepare('SELECT role, author_name, content, skipped FROM chat_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1').get(row.id);
  const memberRows = db.prepare('SELECT name, harness, model, kind FROM chat_members WHERE conversation_id = ? ORDER BY sort_order ASC, created_at ASC').all(row.id);
  const preview = last
    ? (last.skipped ? `${last.author_name} 略过` : String(last.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80))
    : '';
  const state = computeSessionState(row.id);
  const runMap = activeRuns.get(row.id);
  let activity = '';
  if (runMap && runMap.size > 0) activity = String([...runMap.values()][0] || '');
  return {
    id: row.id,
    title: row.title,
    mode: row.mode,
    chat_mode: CHAT_MODES.includes(row.chat_mode) ? row.chat_mode : 'craft',
    model: row.model,
    model_label: row.model ? modelLabelOf(row.model) : '',
    group_mode: row.group_mode,
    member_count: memberRows.length,
    member_names: memberRows.map((item) => item.name),
    member_harnesses: memberRows.map((item) => item.harness || ''),
    last_message_preview: preview,
    last_message_role: last?.role ?? '',
    workspace_id: row.workspace_id || '',
    parent_chat_id: row.parent_chat_id || '',
    session_state: state,
    session_state_label: sessionStateLabel(state),
    activity_summary: activity,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_message_at: row.last_message_at || null,
  };
}

export function listChatConversations(personId) {
  const all = getDb()
    .prepare('SELECT * FROM chat_conversations ORDER BY COALESCE(last_message_at, updated_at) DESC, updated_at DESC')
    .all();
  const rows = all.filter((row) => {
    if (!row.workspace_id) return row.person_id === personId;
    try { return workspaceRole(personId, row.workspace_id) !== null; } catch { return row.person_id === personId; }
  });
  return { items: rows.map(conversationSummary) };
}

export function getChatConversation(id, personId) {
  const row = requireConversationAccess(id, personId);
  return conversationDetail(row);
}

/* ---------- 成员解析与写入 ---------- */

function validateMemberName(name) {
  const clean = String(name ?? '').trim();
  if (!clean) throw chatFail(400, 'CHAT_MEMBER_NAME_REQUIRED', '给这位成员起个名字，方便在会话里 @ 它');
  if ([...clean].length > 24) throw chatFail(400, 'CHAT_MEMBER_NAME_TOO_LONG', '成员名字不能超过 24 个字');
  if (/[@\r\n]/.test(clean)) throw chatFail(400, 'CHAT_MEMBER_NAME_INVALID', '成员名字里不能包含 @ 或换行');
  return clean;
}

function resolveMemberSpec(personId, spec = {}) {
  const db = getDb();
  const raw = spec && typeof spec === 'object' ? { ...spec } : {};
  const catalogId = String(raw.catalog_id ?? '').trim();
  if (catalogId.startsWith('bot:') && !raw.bot_id) raw.bot_id = catalogId.slice(4);
  if (catalogId.startsWith('model:') && !raw.model) raw.model = catalogId.slice(6);
  if (catalogId.startsWith('harness:') && !raw.harness) raw.harness = catalogId.slice(8);

  if (raw.bot_id) {
    const bot = db.prepare('SELECT * FROM agent_bots WHERE id = ? AND person_id = ?').get(String(raw.bot_id), personId);
    if (!bot) throw chatFail(404, 'CHAT_AGENT_NOT_FOUND', '找不到要加入会话的本机 Agent');
    return {
      name: validateMemberName(raw.name || bot.name),
      kind: 'cli',
      model: normalizeHarnessModel(bot.harness, raw.model !== undefined ? raw.model : bot.model),
      harness: bot.harness,
      workdir: bot.workdir,
      permission: PERMISSIONS.has(raw.permission) ? raw.permission : (bot.permission || 'read-only'),
      prompt: String(raw.prompt ?? bot.prompt ?? '').trim().slice(0, 1000),
      bot_id: bot.id,
    };
  }

  const explicitKind = String(raw.kind || '').trim();
  const harness = String(raw.harness ?? '').trim();
  if (harness) {
    if (!HARNESS_META[harness]) throw chatFail(400, 'AGENT_HARNESS_INVALID', '不支持的 Agent 引擎');
    const memberModel = normalizeHarnessModel(harness, raw.model);
    const rawWorkdir = String(raw.workdir ?? '').trim();
    if (!rawWorkdir) {
      // 托管模式：不指定目录时由运行时按会话在托管根下创建独立目录（CAPCLOUD_CHAT_WORKDIR_ROOT，默认 DATA_DIR/chat-workdirs）
      return {
        name: validateMemberName(raw.name || harnessLabel(harness)),
        kind: 'cli',
        model: memberModel,
        harness,
        workdir: '',
        permission: PERMISSIONS.has(raw.permission) ? raw.permission : 'read-only',
        prompt: String(raw.prompt ?? '').trim().slice(0, 1000),
        bot_id: '',
      };
    }
    const workdir = path.resolve(rawWorkdir);
    let stat;
    try { stat = fs.statSync(workdir); } catch { throw chatFail(400, 'AGENT_WORKDIR_MISSING', `工作目录不存在：${workdir}`); }
    if (!stat.isDirectory()) throw chatFail(400, 'AGENT_WORKDIR_INVALID', `不是文件夹：${workdir}`);
    if (localRuntimeEnabled() && !isWorkdirAllowed(workdir)) {
      throw chatFail(403, 'AGENT_WORKDIR_FORBIDDEN', '这个工作目录不在管理员允许的白名单目录内，请换一个白名单内的目录');
    }
    return {
      name: validateMemberName(raw.name || harnessLabel(harness)),
      kind: 'cli',
      model: memberModel,
      harness,
      workdir,
      permission: PERMISSIONS.has(raw.permission) ? raw.permission : 'read-only',
      prompt: String(raw.prompt ?? '').trim().slice(0, 1000),
      bot_id: '',
    };
  }

  if (explicitKind === 'mcp' || raw.client_id) {
    return {
      name: validateMemberName(raw.name || '外部 Agent'),
      kind: 'mcp',
      model: '',
      harness: '',
      workdir: '',
      permission: 'read-only',
      prompt: String(raw.prompt ?? '').trim().slice(0, 1000),
      bot_id: '',
    };
  }

  const model = String(raw.model ?? '').trim();
  if (model) {
    if (!modelAvailable(model)) {
      throw chatFail(400, 'CHAT_MODEL_UNAVAILABLE', '选的模型不可用，请到「连接 → 模型」检查供应商是否启用、Key 是否配置');
    }
    const name = raw.name ? validateMemberName(raw.name) : validateMemberName(modelShortName(model) || DEFAULT_MODEL_MEMBER_NAME);
    return {
      name,
      kind: 'model',
      model,
      harness: '',
      workdir: '',
      permission: 'read-only',
      prompt: String(raw.prompt ?? '').trim().slice(0, 1000),
      bot_id: '',
    };
  }

  if (explicitKind === 'agent' && raw.name) {
    return {
      name: validateMemberName(raw.name),
      kind: 'agent',
      model: '',
      harness: '',
      workdir: '',
      permission: 'read-only',
      prompt: String(raw.prompt ?? '').trim().slice(0, 1000),
      bot_id: '',
    };
  }
  throw chatFail(400, 'CHAT_MEMBER_INVALID', '成员要么是一位本机 Agent（bot_id 或 harness + workdir），要么是一个模型（model）');
}

function insertMemberRow(conversationId, data, sortOrder = null, now = null) {
  const db = getDb();
  let order = sortOrder;
  if (order === null) {
    const row = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM chat_members WHERE conversation_id = ?').get(conversationId);
    order = Number(row?.m ?? -1) + 1;
  }
  const id = newId('cmem');
  const at = now || nowIso();
  db.prepare(
    `INSERT INTO chat_members(id, conversation_id, name, model, prompt, sort_order, created_at, bot_id, harness, workdir, permission, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, conversationId, data.name, data.model || '', data.prompt || '', order, at, data.bot_id || '', data.harness || '', data.workdir || '', data.permission || 'read-only', data.kind || 'agent');
  return id;
}

/** 往会话里加成员（同名更新；遵守 MAX_MEMBERS）。返回 { id, updated }。 */
function addMemberToConversation(conversationId, personId, spec) {
  const data = resolveMemberSpec(personId, spec);
  const db = getDb();
  const existing = db.prepare('SELECT * FROM chat_members WHERE conversation_id = ? AND lower(name) = lower(?)').get(conversationId, data.name);
  if (existing) {
    db.prepare(
      'UPDATE chat_members SET model = ?, prompt = ?, bot_id = ?, harness = ?, workdir = ?, permission = ?, kind = ? WHERE id = ?',
    ).run(data.model, data.prompt, data.bot_id, data.harness, data.workdir, data.permission, data.kind, existing.id);
    return { id: existing.id, updated: true };
  }
  const count = Number(db.prepare('SELECT COUNT(*) AS c FROM chat_members WHERE conversation_id = ?').get(conversationId)?.c ?? 0);
  if (count >= MAX_MEMBERS) throw chatFail(400, 'CHAT_TOO_MANY_MEMBERS', `一个会话最多 ${MAX_MEMBERS} 位成员`);
  const id = insertMemberRow(conversationId, data);
  return { id, updated: false };
}

function resolveRoomMembers(personId, inputMembers) {
  if (!Array.isArray(inputMembers) || inputMembers.length === 0) throw chatFail(400, 'CHAT_AGENTS_REQUIRED', '先拉一位 Agent 或选一个模型进会话');
  if (inputMembers.length > MAX_MEMBERS) throw chatFail(400, 'CHAT_TOO_MANY_MEMBERS', `一个会话最多 ${MAX_MEMBERS} 位成员`);
  return inputMembers.map((item) => resolveMemberSpec(personId, item));
}

/* ---------- 本轮用户显式指定的技能/能力包（/ 斜杠唤起） ---------- */

const SKILL_REF_RE = /^(cap|skill):([a-z0-9][a-z0-9._-]{0,79})(?:\/([A-Za-z0-9][A-Za-z0-9._-]{0,79}))?$/i;
const SKILL_CONTENT_LIMIT = 6000;

/**
 * skill_refs 约定：
 * - `cap:<capabilityKey>`：整个能力包的规范正文（instructions + checklist）
 * - `skill:<capabilityKey>/<skillName>`：该能力包内指定技能的 SKILL 正文
 * 权限校验复用 capabilities.mjs 的 getCapability（走 listCapabilities 可见性规则），不裸读文件。
 */
function resolveSkillRefs(person, skillRefs, { strict = true } = {}) {
  const raw = Array.isArray(skillRefs) ? skillRefs : [];
  const refs = [...new Set(raw.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 5);
  const out = [];
  for (const ref of refs) {
    const m = SKILL_REF_RE.exec(ref);
    if (!m) {
      if (strict) throw chatFail(400, 'CHAT_SKILL_REF_INVALID', '技能引用格式不对');
      continue;
    }
    const kind = m[1].toLowerCase();
    const capName = m[2];
    const skillName = m[3] || '';
    if (kind === 'skill' && !skillName) {
      if (strict) throw chatFail(400, 'CHAT_SKILL_REF_INVALID', '技能引用缺少技能名');
      continue;
    }
    let cap = null;
    try {
      cap = getCapability(person, capName, kind === 'skill' ? skillName : '');
    } catch (error) {
      if (strict) throw chatFail(403, 'CHAT_SKILL_FORBIDDEN', '没有权限使用这个技能/能力包，或它不存在');
      continue;
    }
    if (kind === 'skill') {
      const content = String(cap.skill?.content || '').trim();
      if (!content) { if (strict) throw chatFail(404, 'CHAT_SKILL_EMPTY', '这个技能还没有正文内容'); continue; }
      out.push({
        id: ref,
        name: `技能 · ${cap.skill?.title || cap.skill?.name || skillName}`,
        capability: capName,
        skill: skillName,
        content: content.slice(0, SKILL_CONTENT_LIMIT),
      });
    } else {
      const content = [String(cap.instructions || '').trim(), String(cap.checklist || '').trim()].filter(Boolean).join('\n\n');
      if (!content) { if (strict) throw chatFail(404, 'CHAT_SKILL_EMPTY', '这个能力包还没有规范正文'); continue; }
      out.push({
        id: ref,
        name: `能力包 · ${cap.name}`,
        capability: capName,
        skill: '',
        content: content.slice(0, SKILL_CONTENT_LIMIT),
      });
    }
  }
  return out;
}

/* ---------- 消息写入与入队 ---------- */

function resolveInputRefs(refs) {
  const db = getDb();
  const list = Array.isArray(refs) ? refs.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20) : [];
  const out = [];
  const seen = new Set();
  for (const ref of list) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    let label = ref;
    if (ref.startsWith('contract:')) {
      const id = ref.slice('contract:'.length);
      const row = (() => { try { return db.prepare('SELECT title, id FROM contracts WHERE id = ?').get(id); } catch { return null; } })();
      label = `合同 ${row?.title || id}`;
    } else if (ref.startsWith('party:')) {
      const id = ref.slice('party:'.length);
      const row = (() => { try { return db.prepare('SELECT name, id FROM parties WHERE id = ?').get(id); } catch { return null; } })();
      label = `客户 ${row?.name || id}`;
    } else {
      const row = (() => { try { return db.prepare('SELECT name, id FROM workspace_inputs WHERE id = ?').get(ref); } catch { return null; } })();
      if (row?.name) label = row.name;
    }
    out.push({ id: ref, label: String(label).slice(0, 120) });
  }
  return out;
}

/** 引用（划选文字 / 交付文件）规范化：只保留有文字的项，最多 5 条。 */
function normalizeQuotes(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    out.push({
      text: text.slice(0, 2000),
      note: String(item.note ?? '').trim().slice(0, 500),
      label: String(item.label ?? '').trim().slice(0, 80),
    });
    if (out.length >= 5) break;
  }
  return out;
}

/** 当前排队中的用户消息（会话详情与 queue_updated 广播共用）。 */
function pendingQueueItems(conversationId) {
  return (pendingUserMessages.get(conversationId) || []).map((item) => ({
    message_id: item.messageId,
    content: item.content,
    author_name: item.authorName || '',
    created_at: item.created_at || '',
  }));
}

/** 落一条用户消息，并放入待处理队列；返回消息行。 */
function enqueueUserMessage(conversation, { content, authorId, authorName, mentions = [], inputRefs = [], quotes = [], skills = [] }) {
  const db = getDb();
  const now = nowIso();
  const refs = resolveInputRefs(inputRefs);
  const id = newId('cmsg');
  const cleanQuotes = normalizeQuotes(quotes);
  // skills 为 resolveSkillRefs 的返回值（id = cap:<key> 或 skill:<key>/<name>，name 为展示文案）
  const cleanSkills = (Array.isArray(skills) ? skills : [])
    .filter((item) => item && typeof item === 'object' && String(item.id || '').trim())
    .slice(0, 5)
    .map((item) => ({ id: String(item.id).trim(), name: String(item.name || item.id).slice(0, 120) }));
  const meta = {
    ...(refs.length ? { refs } : {}),
    ...(cleanQuotes.length ? { quotes: cleanQuotes } : {}),
    ...(cleanSkills.length ? { skills: cleanSkills } : {}),
  };
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, created_at, meta_json)
     VALUES (?, ?, ?, 'user', NULL, ?, ?, '', ?, 'done', '', '{}', ?, ?)`,
  ).run(id, conversation.id, conversation.workspace_id || '', authorId || '', authorName || '', content, now, JSON.stringify(meta));
  // 默认标题自动跟着第一句话改
  if (DEFAULT_TITLES.has(String(conversation.title || '').trim())) {
    const members = membersOf(conversation.id);
    const nextTitle = titleOfConversation(content, members) || deriveTitle(content);
    db.prepare('UPDATE chat_conversations SET title = ? WHERE id = ?').run(nextTitle, conversation.id);
    if (conversation.workspace_id) {
      try {
        const isMain = mainConversationForWorkspace(conversation.workspace_id)?.id === conversation.id;
        if (isMain) db.prepare('UPDATE workspaces SET title = ?, updated_at = ? WHERE id = ?').run(nextTitle, now, conversation.workspace_id);
      } catch { /* ignore */ }
    }
    conversation.title = nextTitle;
  }
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conversation.id);
  const descriptor = {
    messageId: id,
    content,
    authorId: authorId || '',
    authorName: authorName || '',
    mentions: Array.isArray(mentions) ? mentions : [],
    skillRefs: cleanSkills.map((item) => item.id),
    inputRefs: refs.map((ref) => ref.id),
    tempPermission: null,
    quotes: cleanQuotes,
    created_at: now,
  };
  let list = pendingUserMessages.get(conversation.id);
  if (!list) {
    list = [];
    pendingUserMessages.set(conversation.id, list);
  }
  list.push(descriptor);
  // 先入队再序列化：这样广播出去的这条用户消息 meta.queued 就是 true（排队中不在消息流显示）
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
  const message = messageOut(row);
  broadcast(conversation.id, 'user_message', { message, title: conversation.title });
  broadcast(conversation.id, 'queue_updated', { queue: pendingQueueItems(conversation.id) });
  kickExecutor(conversation.id);
  return message;
}

/* ---------- 提示词 ---------- */

function mentionedMembersOf(content, members, mentions) {
  const ids = new Set();
  let text = String(content ?? '');
  for (const raw of Array.isArray(mentions) ? mentions : []) {
    const value = String(raw ?? '').trim();
    if (!value) continue;
    const normalized = value.replace(/^@/, '').toLowerCase();
    const hit = members.find((item) => item.id === value || item.name.toLowerCase() === normalized);
    if (hit) ids.add(hit.id);
  }
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  for (const member of sorted) {
    const token = `@${member.name}`;
    if (text.includes(token)) {
      ids.add(member.id);
      text = text.split(token).join(' ');
    }
  }
  return members.filter((item) => ids.has(item.id));
}

function memberRoleHint(member) {
  const kind = member.kind || effectiveKind(member);
  if (kind === 'cli') return `${member.harness_label || harnessLabel(member.harness)}，本机 CLI`;
  if (kind === 'model') return `${member.model_label || member.model}，纯 API 模型，无本机工具`;
  if (kind === 'mcp') return '外部 MCP 接入成员';
  return '会话成员';
}

function pureChatKnowledgePack(personId, inputRefs) {
  // 纯会话只注入本轮显式 @ 引用的知识文档（按查看者权限读取真实正文），不做隐式检索、不注入私有记忆
  try {
    const person = loadPeople().find((p) => p.id === personId) || { id: personId };
    const knowledge = [];
    const seen = new Set();
    for (const raw of Array.isArray(inputRefs) ? inputRefs : []) {
      const ref = String(raw ?? '').trim();
      if (!ref.startsWith('knowledge:')) continue;
      const docId = ref.slice('knowledge:'.length).trim();
      if (!docId || seen.has(docId)) continue;
      seen.add(docId);
      let doc = null;
      try { doc = getKnowledgeDoc(person, docId); } catch { doc = null; }
      if (!doc) continue;
      const body = String(doc.body || '').slice(0, 3_000);
      if (!body) continue;
      knowledge.push({ doc_id: doc.doc_id, title: doc.title || '', chunk_text: body, score: 1, collection: doc.collection || '' });
      if (knowledge.length >= 5) break;
    }
    if (!knowledge.length) return { text: '', provenance: null };
    return {
      text: renderContextForPrompt({ knowledge }),
      provenance: { knowledge_doc_ids: knowledge.map((item) => item.doc_id) },
    };
  } catch {
    return { text: '', provenance: null };
  }
}

function workContextPack(conversation, personId, query, inputRefs, member = null) {
  if (!conversation.workspace_id) return pureChatKnowledgePack(personId, inputRefs);
  try {
    const db = getDb();
    const ownerPerson = loadPeople().find((p) => p.id === personId) || { id: personId };
    const wsRow = db.prepare('SELECT id, visibility, person_id FROM workspaces WHERE id = ?').get(conversation.workspace_id);
    let role = null;
    try { role = workspaceRole(personId, conversation.workspace_id); } catch { role = wsRow?.person_id === personId ? 'owner' : null; }
    // 只有「私有工作 + 负责人 + 唯一人类参与者就是当前拼装者本人（没有第二个被拉进来的人）」才允许注入个人私有记忆；
    // 任何多人可见上下文（哪怕只有 1 个 AI 成员，但拉进了 Bob 作为人类参与者）一律关闭。
    const participantIds = humanParticipantIds(conversation);
    const uniqueHumanIsSelf = participantIds.size === 1 && participantIds.has(String(personId ?? ''));
    const allowPrivateMemory = Boolean(
      wsRow && wsRow.visibility === 'private'
      && role === 'owner'
      && uniqueHumanIsSelf
      && (!member || (member.kind || effectiveKind(member)) === 'model'),
    );
    const pack = buildWorkContext({
      person: ownerPerson,
      workspaceId: conversation.workspace_id,
      query: String(query || '').trim(),
      includePrivateMemory: allowPrivateMemory,
      extraInputRefs: inputRefs || [],
      // 会话内只认本轮显式 @ 的资料，不做隐式知识库模糊检索，避免无关文章灌进上下文并挂到「来源」行
      knowledgeMode: 'explicit-only',
    });
    return { text: renderContextForPrompt(pack), provenance: pack.provenance || null };
  } catch {
    return { text: '', provenance: null };
  }
}

function directBranchContextText(conversation) {
  // 「与某成员单独聊」：首次把主讨论最近几条摘要作为背景带上，不伪装成用户发言
  if (!conversation.parent_chat_id && !conversation.workspace_id) return '';
  let relation = '';
  try {
    const linked = getDb().prepare('SELECT relation, parent_chat_id FROM workspace_chats WHERE workspace_id = ? AND chat_id = ?').get(conversation.workspace_id || '', conversation.id);
    relation = linked?.relation || '';
  } catch { relation = ''; }
  if (relation !== 'agent_direct') return '';
  const count = Number(getDb().prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE conversation_id = ? AND role = 'assistant'").get(conversation.id)?.c ?? 0);
  if (count > 0) return '';
  const main = mainConversationForWorkspace(conversation.workspace_id);
  if (!main || main.id === conversation.id) return '';
  const recent = getDb().prepare(
    "SELECT role, author_name, content FROM chat_messages WHERE conversation_id = ? AND role IN ('user','assistant') ORDER BY rowid DESC LIMIT 5",
  ).all(main.id).reverse();
  if (recent.length === 0) return '';
  const lines = recent.map((m) => `- ${m.role === 'user' ? '用户' : (m.author_name || '成员')}：${String(m.content || '').replace(/\s+/g, ' ').slice(0, 240)}`);
  return `这是从「${main.title || '主讨论'}」拉出的单独讨论，以下是主讨论最近几条摘要（仅作背景，不是你或用户在本会话说过的话）：\n${lines.join('\n')}`;
}

function buildAgentPrompt({ conversation, member, members, history, step, inputRefs = [], ownerPersonId = '' }) {
  const kind = member.kind || effectiveKind(member);
  const isModel = kind === 'model';
  const others = members
    .filter((item) => item.id !== member.id)
    .map((item) => `@${item.name}（${memberRoleHint(item)}）`)
    .join('、');
  const head = [];
  if (isModel) {
    head.push(`你是「${conversation.title}」这个会话里的成员「${member.name}」，你是一个纯 API 模型成员（模型：${member.model_label || member.model}）。你没有本机工具，不能真的读写文件或执行命令，不要声称运行了命令或修改了文件；需要本机执行或改代码时，在回复里用 @队友名 请对应的 CLI 队友去做。`);
  } else {
    head.push(`你是「${conversation.title}」这个会话里的成员「${member.name}」，运行引擎是 ${member.harness_label || harnessLabel(member.harness)}，工作目录是 ${member.workdir}。你是一个真正在这台电脑上干活的编码 Agent，不是陪聊机器人；当前工作目录就是你可以查看和操作的项目目录。`);
  }
  if (member.prompt) head.push(`你在会话里的职责：${member.prompt}`);
  head.push(`会话里的其他成员：${others || '暂无'}。`);
  const chatMode = CHAT_MODES.includes(conversation.chat_mode) ? conversation.chat_mode : 'craft';
  const ASK_RULE = '当前为【只聊一聊】纯问答模式：只进行解释、讨论和答疑，不要修改文件、不要执行命令、不要生成等待批准的实施计划书。';
  const PLAN_RULE_CLI = '当前处于【先出方案】模式：先只做只读调研，整理一份清晰可执行的分步方案给用户，不要直接修改文件或执行变更；当你准备开始动手执行方案时，通过退出计划（ExitPlanMode）向用户发起确认，等用户批准后再执行。如果你只以文字回复方案，请在结尾写清「确认后我就开工」。';
  const PLAN_RULE_MODEL = '当前处于【先出方案】模式：先给出可执行方案并询问用户是否按此执行，在用户明确同意前不要假设已执行任何操作。';
  if (isModel) {
    if (chatMode === 'ask') head.push(ASK_RULE);
    if (chatMode === 'plan') head.push(PLAN_RULE_MODEL);
  } else if (chatMode === 'ask') {
    head.push(ASK_RULE);
  } else if (chatMode === 'plan') {
    head.push(PLAN_RULE_CLI);
  } else {
    head.push(member.permission === 'workspace'
      ? '权限：可修改工作区——可以直接在当前目录读写文件、运行命令来完成任务。'
      : '权限：只读——只能查看和分析，不要修改文件，也不要运行会改动文件的命令。\n当前为只读权限：不要修改任何文件或执行写入操作，只能查看、分析和回答。');
  }
  head.push('会话规则：只做这一轮交给你的事，不要替其他成员把活干完。完成后直接给结果：先说结论或做了什么，再列关键改动/检查点/验证结果；不要复述规则，不要给自己加名字前缀。需要队友接手或复核时，在回复正文里用 @队友名 写清要对方做什么，会话会自动唤醒对方接力；不需要时不要乱 @。如果工具或权限限制导致你没法真的执行，如实说明，不要编造。');

  const parts = head.filter(Boolean);
  const latestUser = [...history].reverse().find((m) => m.role === 'user')?.content || conversation.title || '';
  const ctxPack = workContextPack(conversation, ownerPersonId || conversation.person_id, latestUser, inputRefs, member);
  if (ctxPack.text) parts.push(ctxPack.text);
  const direct = directBranchContextText(conversation);
  if (direct) parts.push(direct);
  // / 斜杠唤起：本轮用户显式指定的技能/能力包规范正文（发送时已通过 ACL 校验，这里按同一路径取正文）
  const skillIds = Array.isArray(step?.skillRefs) ? step.skillRefs : [];
  if (skillIds.length > 0) {
    const ownerPerson = loadPeople().find((p) => p.id === (ownerPersonId || conversation.person_id)) || { id: ownerPersonId || conversation.person_id };
    const skillPack = resolveSkillRefs(ownerPerson, skillIds, { strict: false });
    if (skillPack.length > 0) {
      const blocks = skillPack.map((item, idx) => `技能 ${idx + 1}：${item.name}\n${item.content}`);
      parts.push(`【本轮用户指定使用的技能/能力规范】\n用户通过 / 明确指定下面 ${skillPack.length} 项规范，请优先遵循其中的步骤与要求完成本轮任务，不要复述整段规范：\n\n${blocks.join('\n\n')}`);
    }
  }

  const transcriptLines = [];
  for (const message of history.slice(-30)) {
    if (message.role === 'user') {
      transcriptLines.push(`[用户 ${message.author_name || ''}] ${String(message.content ?? '').slice(0, 1200)}`);
    } else if (message.role === 'assistant' && message.content) {
      const label = `${message.author_name || '成员'}${message.stage === 'called' ? '（应 @ 接力）' : ''}`;
      transcriptLines.push(`[${label}] ${String(message.content).slice(0, 1200)}`);
    }
  }
  const transcript = transcriptLines.join('\n').slice(-4200);
  parts.push(transcript ? `最近会话记录（按时间顺序，供你了解上下文）：\n${transcript}` : '最近会话记录：暂无。');
  if (step?.trigger?.type === 'agent' && step.trigger.by) {
    parts.push(`这一轮是队友「${step.trigger.by}」在回复里 @ 了你，请只处理他交给你的那部分，不要重复全场。`);
  } else if (step?.trigger?.type === 'user' && step?.trigger?.content) {
    parts.push(`用户这一轮对你说：${String(step.trigger.content).slice(0, 4000)}`);
    if (Array.isArray(step.quotes) && step.quotes.length > 0) {
      const blocks = step.quotes.map((q, idx) => {
        const labelPart = q.label ? `（来源：${q.label}）` : '';
        const notePart = q.note ? `\n用户批注：${q.note}` : '';
        return `引用 ${idx + 1}${labelPart}：\n${q.text}${notePart}`;
      });
      parts.push(`用户引用了上面的内容希望你针对它们处理（不要把引用原文当成用户新指令去机械重复）：\n${blocks.join('\n\n')}`);
    }
  }
  parts.push(`现在轮到你（${member.name}）行动。`);
  return { prompt: parts.join('\n\n'), provenance: ctxPack.provenance };
}

function buildModelMessages({ conversation, member, members, history, step, inputRefs = [], ownerPersonId = '' }) {
  const built = buildAgentPrompt({ conversation, member, members, history: history.slice(0, Math.max(0, history.length - 0)), step, inputRefs, ownerPersonId });
  const fullPrompt = built.prompt;
  // 模型 API 需要干净的 system + user/assistant 轮次；历史只取 user / done 的 assistant
  const turns = [];
  for (const message of history) {
    if (message.role === 'user') turns.push({ role: 'user', content: String(message.content ?? '').slice(0, 4000) });
    else if (message.role === 'assistant' && message.status === 'done' && message.content) {
      turns.push({ role: 'assistant', content: String(message.content).slice(0, 4000) });
    }
  }
  let trimmed = turns;
  const max = 30;
  if (trimmed.length > max) trimmed = trimmed.slice(trimmed.length - max);
  if (trimmed.length === 0 || trimmed[trimmed.length - 1].role !== 'user') {
    trimmed = [...trimmed, { role: 'user', content: fullPrompt }];
  }
  return {
    messages: [
      { role: 'system', content: [conversation.system_prompt, fullPrompt].filter(Boolean).join('\n\n') },
      ...trimmed,
    ],
    provenance: built.provenance,
  };
}

function deriveTitle(content) {
  const clean = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新对话';
  const chars = [...clean];
  return chars.length > 28 ? `${chars.slice(0, 28).join('')}…` : clean;
}

function titleOfConversation(content, members = []) {
  let text = String(content ?? '');
  const names = members
    .map((member) => member.name)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const name of names) text = text.split(`@${name}`).join(' ');
  const clean = text.replace(/\s+/g, ' ').trim() || String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return members.length > 1 ? '新会话' : '新对话';
  const chars = [...clean];
  return chars.length > 28 ? `${chars.slice(0, 28).join('')}…` : clean;
}

/* ---------- 模型调用（本地模型网关） ---------- */

function extractDelta(json) {
  const choice = json?.choices?.[0];
  if (!choice) return '';
  const delta = choice.delta?.content ?? choice.message?.content ?? '';
  if (typeof delta === 'string') return delta;
  if (Array.isArray(delta)) return delta.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  return '';
}

function parseUsage(json, prev) {
  const usage = json?.usage;
  if (!usage || typeof usage !== 'object') return prev;
  return {
    prompt_tokens: Number(usage.prompt_tokens ?? prev.prompt_tokens ?? 0) || 0,
    completion_tokens: Number(usage.completion_tokens ?? prev.completion_tokens ?? 0) || 0,
    total_tokens: Number(usage.total_tokens ?? prev.total_tokens ?? 0) || 0,
  };
}

async function callChatModel({ gatewayChatUrl, model, messages, conversationId, signal, onDelta }) {
  const token = getGatewaySettings().gateway_token;
  let response;
  try {
    response = await fetch(gatewayChatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${token}`,
        'x-system8-agent': 'chat',
        'x-session-id': `chat:${conversationId}`,
      },
      body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true } }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) return { ok: false, canceled: true, text: '', usage: {}, error: '已取消' };
    return { ok: false, text: '', usage: {}, error: `连不上本地模型网关：${error?.message ?? String(error)}` };
  }

  const contentType = String(response.headers.get('content-type') ?? '');
  if (!response.ok || !contentType.includes('text/event-stream')) {
    let bodyText = '';
    try { bodyText = await response.text(); } catch { /* noop */ }
    let message = bodyText.slice(0, 300);
    try {
      const parsed = JSON.parse(bodyText);
      message = parsed?.error?.message || parsed?.message || message;
    } catch { /* keep raw text */ }
    if (response.ok && !contentType.includes('text/event-stream')) {
      try {
        const parsed = JSON.parse(bodyText);
        const content = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.delta?.content ?? '';
        const text = typeof content === 'string' ? content : '';
        if (text) onDelta?.(text);
        if (!text) return { ok: false, text: '', usage: {}, error: '模型没有返回内容' };
        return { ok: true, text, usage: parseUsage(parsed, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), error: '' };
      } catch { /* fallthrough */ }
    }
    return { ok: false, text: '', usage: {}, error: message || `模型调用失败（HTTP ${response.status}）` };
  }

  let fullText = '';
  let streamError = '';
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let buffer = '';
  const decoder = new TextDecoder();
  try {
    for await (const chunk of response.body) {
      if (signal?.aborted) break;
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json?.error) {
          streamError = json.error?.message || json.error?.code || '模型返回错误';
          continue;
        }
        usage = parseUsage(json, usage);
        const delta = extractDelta(json);
        if (delta) {
          fullText += delta;
          onDelta?.(delta);
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith('data:')) {
      const data = buffer.slice(5).trim();
      if (data && data !== '[DONE]') {
        try {
          const json = JSON.parse(data);
          const delta = extractDelta(json);
          if (delta) { fullText += delta; onDelta?.(delta); }
          usage = parseUsage(json, usage);
        } catch { /* noop */ }
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      return { ok: fullText.length > 0, canceled: true, text: fullText, usage, error: '已取消' };
    }
    return { ok: false, text: fullText, usage, error: streamError || `读取模型输出失败：${error?.message ?? String(error)}` };
  }
  if (streamError && !fullText) return { ok: false, text: '', usage, error: streamError };
  if (!fullText.trim()) return { ok: false, text: '', usage, error: streamError || '模型没有返回内容' };
  return { ok: true, text: fullText, usage, error: streamError };
}

/* ---------- 后台执行器 ---------- */

let gatewayChatUrlResolver = null;

function currentGatewayChatUrl() {
  if (process.env.CAPCLOUD_CHAT_GATEWAY_URL) return String(process.env.CAPCLOUD_CHAT_GATEWAY_URL);
  return gatewayChatUrlResolver || '';
}

function friendlyError(error, code) {
  if (error) return String(error);
  if (code === 'LOCAL_RUNTIME_DISABLED') return '网页直连本机 Agent 还没有开启';
  if (code === 'AGENT_WORKDIR_FORBIDDEN') return '这个工作目录不在允许的白名单内';
  return '执行失败';
}

function recordMcpNotice(conversation, member, content) {
  const db = getDb();
  const id = newId('msg');
  const now = nowIso();
  const text = `已记录给外部成员 ${member.name} 的留言/任务，它通过 MCP 连接上线时可见。`;
  const meta = { kind: 'mcp_task', member_id: member.id, member_name: member.name, task: content };
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
     VALUES (?, ?, ?, 'notice', NULL, '', ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
  ).run(id, conversation.id, conversation.workspace_id || '', member.name, text, now, JSON.stringify(meta));
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conversation.id);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
  broadcast(conversation.id, 'message_done', { message: messageOut(row) });
  return row;
}

function recordContextNote(conversation, member, content) {
  const db = getDb();
  const id = newId('msg');
  const now = nowIso();
  const text = String(content || '').slice(0, 300);
  const meta = { kind: 'context_note', text };
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
     VALUES (?, ?, ?, 'notice', NULL, '', ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
  ).run(id, conversation.id, conversation.workspace_id || '', member.name, text, now, JSON.stringify(meta));
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conversation.id);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
  broadcast(conversation.id, 'message_done', { message: messageOut(row) });
  return row;
}

/* ---------- WP4：本机 CLI 成果自动收集交付 ---------- */

const COLLECT_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.csv', '.html', '.htm', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.css', '.sql', '.sh', '.ps1', '.yaml', '.yml', '.toml', '.xml']);
const COLLECT_SKIP_DIRS = new Set(['.git', 'node_modules', '.s8-outbox']);
const COLLECT_MAX_BYTES = 5 * 1024 * 1024;

function managedWorkdirRoot() {
  return path.resolve(process.env.CAPCLOUD_CHAT_WORKDIR_ROOT || path.join(DATA_DIR, 'chat-workdirs'));
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 决定本轮 CLI 执行与成果收集目录：托管目录（默认）或自定义 workdir 的专属 outbox。 */
function cliCollectPlan(conversation, member) {
  const root = managedWorkdirRoot();
  const managedDir = path.join(root, conversation.id);
  const configured = String(member.workdir || '').trim();
  if (!configured || path.resolve(configured) === path.resolve(managedDir) || isInside(root, configured)) {
    fs.mkdirSync(managedDir, { recursive: true });
    return { managed: true, runWorkdir: managedDir, collectDir: managedDir };
  }
  const collectDir = path.join(path.resolve(configured), '.s8-outbox', conversation.id);
  fs.mkdirSync(collectDir, { recursive: true });
  return { managed: false, runWorkdir: path.resolve(configured), collectDir };
}

function snapshotTextFiles(dir) {
  const out = {};
  if (!dir || !fs.existsSync(dir)) return out;
  let totalBytes = 0;
  const walk = (absDir, relParts, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = [...relParts, entry.name].join('/');
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        if (COLLECT_SKIP_DIRS.has(entry.name)) continue;
        if (Object.keys(out).length >= 50) continue;
        walk(abs, [...relParts, entry.name], depth + 1);
        continue;
      }
      if (Object.keys(out).length >= 50) continue;
      if (entry.name.startsWith('.') || /(~|\.tmp|\.bak|\.lock)$/i.test(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!COLLECT_EXT.has(ext)) continue;
      let stat;
      try { stat = fs.lstatSync(abs); } catch { continue; }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size <= 0 || stat.size > 1_000_000) continue;
      let resolved;
      try { resolved = resolveWithin(dir, rel, '交付文件'); } catch { continue; }
      if (path.resolve(resolved) !== path.resolve(abs) || !isInside(dir, abs)) continue;
      let buffer;
      try { buffer = fs.readFileSync(abs); } catch { continue; }
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      let content = '';
      if (totalBytes + buffer.length <= COLLECT_MAX_BYTES) {
        content = buffer.toString('utf8');
        totalBytes += buffer.length;
      }
      out[rel] = { sha256, size: buffer.length, content, mtimeMs: stat.mtimeMs };
    }
  };
  walk(dir, [], 0);
  return out;
}

function memberDeliveredSnapshot(memberId) {
  try {
    const row = getDb().prepare('SELECT delivered_snapshot_json FROM chat_members WHERE id = ?').get(String(memberId));
    return parseJsonObject(row?.delivered_snapshot_json || '{}');
  } catch {
    return {};
  }
}

function saveMemberDeliveredSnapshot(memberId, snapshot) {
  try {
    getDb().prepare('UPDATE chat_members SET delivered_snapshot_json = ? WHERE id = ?').run(JSON.stringify(snapshot), String(memberId));
  } catch { /* ignore */ }
}

function autoCollectCliDelivery({ conversation, member, step, finalContent, collectDir, managed }) {
  const db = getDb();
  const snapshot = snapshotTextFiles(collectDir);
  const delivered = memberDeliveredSnapshot(member.id);
  const changed = Object.entries(snapshot).filter(([rel, info]) => {
    if (!info.content) return false;
    const prev = delivered[rel];
    return !prev || prev.sha256 !== info.sha256;
  });
  if (changed.length === 0) return null; // 没有真实文件变更 → 绝不生成交付卡（哪怕 AI 嘴上说交了）
  const requesterId = step.submitterId || conversation.person_id;
  const people = loadPeople();
  const found = people.find((p) => p.id === requesterId) || people.find((p) => p.id === conversation.person_id);
  const submitPerson = found
    ? { id: found.id, name: found.name || found.id, team: found.team || '' }
    : { id: requesterId || conversation.person_id, name: requesterId || '会话创建者', team: '' };
  const limited = changed.slice(0, 20);
  const omitted = changed.length - limited.length;
  // 自动收集的交付说明：固定、完整、确定的短句，绝不截取模型正文（截 120 字会截出「现在，我会在…」式半截话）
  const summary = `本机自动收集：${member.name} 本轮产出的 ${limited.length} 个文件${omitted > 0 ? `（另 ${omitted} 个未纳入）` : ''}`;
  try {
    const outcome = submitFilesAsDelivery({
      person: submitPerson,
      workspaceId: conversation.workspace_id || '',
      chatId: conversation.id,
      files: limited.map(([rel, info]) => ({ name: flattenArtifactName(rel), content: info.content })),
      summary,
      checklist: null,
      notes: managed
        ? '由本机 CLI 成员在托管工作目录产出，系统按上次交付快照比对后自动登记。'
        : '由本机 CLI 成员在专属交付出口目录产出，系统按上次交付快照比对后自动登记。',
      acceptanceStatus: 'not_run',
      visibility: 'private',
      clientName: `${member.name}（本机 CLI）`,
      agentMemberId: member.id,
      allowReopenClosed: true,
    });
    const nextSnapshot = { ...delivered };
    for (const [rel, info] of limited) nextSnapshot[rel] = { sha256: info.sha256, size: info.size };
    saveMemberDeliveredSnapshot(member.id, nextSnapshot);
    if (outcome.workspaceId && !conversation.workspace_id) conversation.workspace_id = outcome.workspaceId;
    // 新交付卡广播给在线订阅者（轮询也会拿到）
    try {
      const card = db.prepare("SELECT * FROM chat_messages WHERE conversation_id = ? AND role = 'notice' ORDER BY rowid DESC LIMIT 1").get(conversation.id);
      if (card) {
        const meta = parseJsonObject(card.meta_json);
        if (meta.kind === 'delivery' && meta.delivery_id === outcome.deliveryId) broadcast(conversation.id, 'message_done', { message: messageOut(card) });
      }
    } catch { /* ignore */ }
    return outcome;
  } catch (error) {
    // 自动登记失败不伪造交付：写一条灰字说明，交付卡不出现
    try {
      const id = newId('msg');
      const now = nowIso();
      const noticeContent = `自动登记交付未成功：${String(error?.message || error).slice(0, 300)}`;
      db.prepare(
        `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
         VALUES (?, ?, ?, 'notice', NULL, '', ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
      ).run(id, conversation.id, conversation.workspace_id || '', member.name, noticeContent, now, JSON.stringify({ kind: 'delivery_error', error: String(error?.message || error).slice(0, 300) }));
      db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conversation.id);
      const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
      broadcast(conversation.id, 'message_done', { message: messageOut(row) });
    } catch { /* ignore */ }
    return null;
  }
}

/**
 * parts 落库限流：超出上限时保留最近的一段，并确保最后一条 text（正文）不被截掉。
 * 注意：这里必须保尾，不能用 slice(0, N) —— 保头会把最新写入的 text 段裁掉，
 * 前端就会拿不到「最后一段干净总结」，正文显示为空或停在旧文字。
 */
function selectPartsForMeta(items, limit = 120) {
  if (items.length <= limit) return items;
  const kept = items.slice(-limit);
  const lastText = [...items].reverse().find((item) => item?.type === 'text' && String(item.text || '').trim());
  if (!lastText || kept.some((item) => item.id === lastText.id)) return kept;
  const idx = items.indexOf(lastText);
  let insertAt = 0;
  while (insertAt < kept.length && items.indexOf(kept[insertAt]) < idx) insertAt += 1;
  kept.splice(insertAt, 0, lastText);
  kept.shift();
  return kept;
}

async function runMemberTurn({ conversation, member, members, history, step, state, conversationId }) {
  const db = getDb();
  const kind = member.kind || effectiveKind(member);
  const assistantId = newId('cmsg');
  const startedAt = nowIso();
  const activities = [];
  const parts = [];
  let streamed = '';
  const isModel = kind === 'model';
  const model = isModel ? String(step.modelOverride || member.model || '') : '';
  const modelLabel = isModel ? modelLabelOf(model) : '';
  const permission = step.tempPermission || member.permission || 'read-only';
  const chatMode = CHAT_MODES.includes(conversation.chat_mode) ? conversation.chat_mode : 'craft';

  const pushPart = (part) => {
    if (!part || typeof part !== 'object' || !part.id) return;
    const existing = parts.find((item) => item.id === part.id);
    if (existing) {
      Object.assign(existing, part);
    } else if (parts.length < 120) {
      parts.push({ ...part });
    } else {
      // 满了就挤掉最旧的一条，保住尾部：长回合最后的 text（正文）绝不能丢
      parts.shift();
      parts.push({ ...part });
    }
    broadcast(conversationId, 'part', { message_id: assistantId, part });
  };

  markRunning(conversationId, member.id, isModel ? '正在生成回复…' : '正在理解任务…');
  broadcast(conversationId, 'member_status', { member_id: member.id, running: true, activity: isModel ? '正在生成回复…' : '正在理解任务…' });
  const draftMessage = {
    id: assistantId,
    conversation_id: conversation.id,
    workspace_id: conversation.workspace_id || '',
    role: 'assistant',
    author_id: '',
    member_id: member.id === '__default__' ? null : member.id,
    author_name: member.name,
    model,
    model_label: isModel ? modelLabel : (member.harness_label || ''),
    harness: isModel ? '' : (member.harness || ''),
    harness_label: isModel ? '' : (member.harness_label || ''),
    content: '',
    status: 'streaming',
    error: '',
    stage: step.stage || '',
    skipped: false,
    activities: [],
    duration_ms: 0,
    usage: {},
    meta: { parts: [] },
    created_at: startedAt,
  };
  broadcast(conversationId, 'message_start', { message: draftMessage });

  const ownerPersonId = conversation._ownerPersonId || conversation.person_id;
  let outcome;
  let contextProvenance = null;
  let planRef = null;
  if (isModel) {
    if (!model || !modelAvailable(model)) {
      outcome = { ok: false, canceled: false, text: '', usage: {}, error: '当前模型不可用，请到「连接 → 模型」检查配置', code: 'MODEL_UNAVAILABLE' };
    } else {
      const builtModel = buildModelMessages({ conversation, member, members, history, step, inputRefs: step.inputRefs || [], ownerPersonId });
      contextProvenance = builtModel.provenance;
      const messages = builtModel.messages;
      markRunning(conversationId, member.id, '正在生成回复…');
      const activity = { id: `act_${Date.now()}`, tool: 'model', label: '正在生成回复', detail: '', at: nowIso() };
      activities.push(activity);
      broadcast(conversationId, 'activity', { message_id: assistantId, activity });
      outcome = await callChatModel({
        gatewayChatUrl: currentGatewayChatUrl(),
        model,
        messages,
        conversationId,
        signal: state.turnAbort.signal,
        onDelta: (delta) => {
          if (!delta) return;
          streamed += delta;
          broadcast(conversationId, 'delta', { message_id: assistantId, delta });
        },
      });
    }
  } else {
    // WP4：托管目录 / outbox 约定 + 交给 CLI 的交付要求
    let plan = null;
    try { plan = cliCollectPlan(conversation, member); } catch { plan = null; }
    planRef = plan;
    const effectiveWorkdir = plan ? plan.runWorkdir : member.workdir;
    const effMember = { ...member, workdir: effectiveWorkdir };
    const builtAgent = buildAgentPrompt({ conversation, member: effMember, members, history, step, inputRefs: step.inputRefs || [], ownerPersonId });
    contextProvenance = builtAgent.provenance || null;
    let prompt = builtAgent.prompt;
    if (plan && chatMode === 'craft') {
      const rule = plan.managed
        ? `你的工作目录就是本次工作目录（${effectiveWorkdir}），直接把需要交付的成果文件写入当前工作目录（不要改动 .git 或无关系统文件）；如果本轮需要收尾修改（例如按验收退回意见改稿），请真正修改对应文件并保存；完成后系统会自动把你新增/修改的成果文件登记为交付交回。`
        : `当前目录是你的项目工作目录（${effectiveWorkdir}）；如需把成果作为正式交付交回 System8 验收，请把成果文件写入专属目录 ${plan.collectDir}（例如 ${path.join(plan.collectDir, '交付报告.md')}）。写在其他目录的修改只保留在本地，不会自动上传；如果本轮需要收尾修改，请把修好的成果文件真实写入该专属目录并覆盖同名文件。`;
      prompt += `

【交付要求】${rule}`;
    }
    const hostPermission = Boolean(member.harness);
    const sessionMcps = sessionMcpServersForConversation(conversation);
    const skillObjs = (() => {
      const refs = Array.isArray(step.skillRefs) ? step.skillRefs : [];
      if (!refs.length) return [];
      try {
        return resolveSkillRefs(ownerPersonId, refs, { strict: false }).map((item) => ({
          name: item.skill || item.capability || item.name,
          content: item.content || '',
        }));
      } catch { return []; }
    })();
    const contextSummary = (() => {
      try {
        const recent = (Array.isArray(history) ? history : [])
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim() && m.id !== assistantId)
          .slice(-6)
          .map((m) => `${m.role === 'user' ? '用户' : (m.author_name || '助手')}：${String(m.content).slice(0, 600)}`);
        return recent.join('\n');
      } catch { return ''; }
    })();
    try {
      const runCli = (resumeSessionId) => runAgentTurn({
        harness: member.harness,
        workdir: effectiveWorkdir,
        permission,
        prompt,
        chatMode,
        signal: state.turnAbort.signal,
        resumeSessionId,
        model: isModel ? '' : String(member.model || ''),
        claudeModel: member.harness === 'claude' ? String(member.model || '') : '',
        mcpServers: sessionMcps,
        skills: skillObjs,
        contextSummary,
        // 本机引擎运行中实时权限审批：工具请求 → 审批卡 → 同一个进程继续
        onPermissionRequest: hostPermission
          ? (payload) => requestRuntimePermission({ conversation, member, payload })
          : null,
        onPermissionCancel: hostPermission
          ? (requestId) => {
              const approvalId = runtimeRequestApprovalIds.get(String(requestId || ''));
              if (approvalId) cancelSingleRuntimeApproval(approvalId, '本次工具请求已被取消');
            }
          : null,
        onDelta: (delta) => {
          if (!delta) return;
          streamed += delta;
          broadcast(conversationId, 'delta', { message_id: assistantId, delta });
        },
        onActivity: (activity) => {
          activities.push(activity);
          markRunning(conversationId, member.id, activity.label);
          broadcast(conversationId, 'activity', { message_id: assistantId, activity });
          broadcast(conversationId, 'member_status', { member_id: member.id, running: true, activity: activity.label });
        },
        onPart: (part) => pushPart(part),
      });
      const resumeId = member.id !== '__default__' ? String(member.native_session_id || '') : '';
      outcome = await runCli(resumeId);
      if (
        member.harness
        && resumeId
        && !state.turnAbort.signal.aborted
        && !state.stopped
        && !outcome.ok
        && !outcome.canceled
      ) {
        const resumeErrorText = `${outcome.error || ''} ${outcome.text || ''}`;
        if (/no conversation found|session.*not found|could not.*resume|failed to resume|resume.*(invalid|not found|failed)|会话.*(不存在|已过期)/i.test(resumeErrorText)) {
          // 仅原生 resume 会话过期时回退重试一次（不带 --resume），其它错误绝不重试
          streamed = '';
          parts.length = 0;
          activities.length = 0;
          outcome = await runCli('');
          if (outcome.ok) recordContextNote(conversation, member, '原运行上下文已过期，已重新开启');
        }
      }
    } catch (error) {
      outcome = {
        ok: false,
        canceled: false,
        text: streamed,
        error: error?.message || '执行失败',
        code: '',
        activities,
        usage: {},
        session_id: '',
        duration_ms: Date.now() - new Date(startedAt).getTime(),
      };
    } finally {
      // 子进程退出 / 异常 / 被停止后，把所有还挂着的实时审批按「取消」释放并改掉 DB 状态
      try {
        releaseRuntimeWaiters(conversationId, {
          memberId: member.id,
          status: 'canceled',
          reason: '执行进程已退出，本次操作已取消',
          decisionReason: state.stopped ? '用户已停止本轮任务' : '执行进程已退出',
        });
      } catch { /* ignore */ }
    }
  }

  const finalContent = String(outcome.text || streamed || '').replace(/\s+$/g, '');
  const aborted = state.turnAbort.signal.aborted || state.stopped;
  const status = aborted ? 'canceled' : (outcome.ok ? 'done' : 'error');
  if (!isModel && member.harness && member.id !== '__default__' && status === 'done') {
    const nextSessionId = String(outcome.native_session_id || '').trim();
    if (nextSessionId) {
      try {
        db.prepare('UPDATE chat_members SET native_session_id = ? WHERE id = ? AND conversation_id = ?').run(nextSessionId, member.id, conversation.id);
        member.native_session_id = nextSessionId;
      } catch { /* 记录失败不阻断本轮 */ }
    }
  }
  const errorText = status === 'done'
    ? ''
    : (status === 'canceled' ? '已停止' : friendlyError(outcome.error, outcome.code));
  const meta = parts.length ? { parts: selectPartsForMeta(parts, 120) } : {};
  if (status === 'error' && outcome.code) meta.error_code = outcome.code;
  const sourceDocIds = [...new Set(
    (Array.isArray(contextProvenance?.knowledge_doc_ids) ? contextProvenance.knowledge_doc_ids : [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean),
  )].slice(0, 10);
  if (sourceDocIds.length) meta.sources = { knowledge_doc_ids: sourceDocIds };
  const finishedRow = {
    id: assistantId,
    conversation_id: conversation.id,
    workspace_id: conversation.workspace_id || '',
    role: 'assistant',
    author_id: '',
    member_id: member.id === '__default__' ? null : member.id,
    author_name: member.name,
    model,
    content: finalContent,
    status,
    error: errorText,
    usage_json: JSON.stringify({
      ...(outcome.usage ?? {}),
      ...(outcome.session_id ? { session_id: outcome.session_id } : {}),
      ...(outcome.cost_usd ? { cost_usd: outcome.cost_usd } : {}),
      ...(contextProvenance ? { _context_provenance: contextProvenance } : {}),
    }),
    stage: step.stage || '',
    skipped: 0,
    created_at: startedAt,
    harness: isModel ? '' : (member.harness || ''),
    activity_json: JSON.stringify(activities),
    duration_ms: Number(outcome.duration_ms ?? 0) || (Date.now() - new Date(startedAt).getTime()),
    meta_json: JSON.stringify(meta),
  };
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, created_at, harness, activity_json, duration_ms, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    finishedRow.id, finishedRow.conversation_id, finishedRow.workspace_id, finishedRow.role, finishedRow.member_id, finishedRow.author_id, finishedRow.author_name,
    finishedRow.model, finishedRow.content, finishedRow.status, finishedRow.error, finishedRow.usage_json,
    finishedRow.stage, finishedRow.skipped, finishedRow.created_at, finishedRow.harness, finishedRow.activity_json,
    finishedRow.duration_ms, finishedRow.meta_json,
  );
  const doneAt = nowIso();
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(doneAt, doneAt, conversation.id);
  markRunning(conversationId, member.id, null);
  broadcast(conversationId, 'member_status', { member_id: member.id, running: false, activity: '' });
  const outMessage = messageOut(finishedRow);
  history.push(outMessage);
  broadcast(conversationId, 'message_done', { message: outMessage });
  // WP4：CLI 成员正常完成且本轮有真实文件变更 → 自动登记正式交付（v1 / 退回后的 v2）
  if (status === 'done' && chatMode === 'craft' && !isModel && member.harness && member.id !== '__default__') {
    try {
      const plan = planRef || cliCollectPlan(conversation, member);
      autoCollectCliDelivery({ conversation, member, step, finalContent, collectDir: plan.collectDir, managed: plan.managed });
    } catch (error) {
      console.error('[chat] auto collect delivery failed:', error?.message || error);
    }
  }
  return { status, finalContent };
}

async function executeUserMessage(conversationId, descriptor, state) {
  const db = getDb();
  const conversation = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversationId);
  if (!conversation) return;
  conversation._ownerPersonId = descriptor.authorId || conversation.person_id;
  const members = effectiveMembersOf(conversation);
  const allMembers = members;
  const mentioned = mentionedMembersOf(descriptor.content, allMembers, descriptor.mentions);
  let targets = [];
  if (mentioned.length > 0) {
    targets = mentioned;
  } else if (allMembers.length === 1) {
    // 只有一个成员时不 @ 也默认唤醒它；多个成员不点名只作上下文
    targets = [allMembers[0]];
  }
  if (targets.length === 0) return;

  const queue = targets.map((member) => ({
    member,
    stage: '',
    trigger: { type: 'user', content: descriptor.content },
    inputRefs: descriptor.inputRefs || [],
    skillRefs: descriptor.skillRefs || [],
    tempPermission: descriptor.tempPermission?.memberId === member.id ? descriptor.tempPermission.permission : null,
    submitterId: descriptor.authorId || conversation.person_id,
    quotes: descriptor.quotes || [],
  }));
  let followups = 0;
  let totalRuns = 0;
  const history = messagesOf(conversation.id);
  const limitFollowups = maxFollowups();
  const limitTurns = maxRoomTurns();

  while (queue.length > 0 && totalRuns < limitTurns) {
    if (state.stopped) break;
    const step = queue.shift();
    const member = allMembers.find((item) => item.id === step.member.id) || step.member;
    if (member.id !== '__default__') {
      const still = db.prepare('SELECT id FROM chat_members WHERE id = ? AND conversation_id = ?').get(member.id, conversationId);
      if (!still) continue;
    }
    if (member.kind === 'mcp') {
      recordMcpNotice(conversation, member, (step.trigger?.content || descriptor.content || ''));
      continue;
    }
    totalRuns += 1;
    const result = await runMemberTurn({ conversation, member, members: allMembers, history, step, state, conversationId });
    if (result.status === 'done' && result.finalContent) {
      const engaged = mentionedMembersOf(result.finalContent, allMembers, []).filter((hit) => hit.id !== member.id);
      for (const hit of engaged) {
        if (followups >= limitFollowups || totalRuns + queue.length >= limitTurns) continue;
        // 只对「当前队列里还没跑的成员」去重；已执行完的成员允许被后续队友再次 @ 唤醒（A→B→A 回头接力），
        // 整轮仍受 limitFollowups / limitTurns 上限截停。
        if (queue.some((item) => item.member?.id === hit.id)) continue;
        followups += 1;
        queue.push({ member: hit, stage: 'called', trigger: { type: 'agent', by: member.name }, inputRefs: [], tempPermission: null, submitterId: descriptor.authorId || conversation.person_id, quotes: [] });
      }
    }
    if (state.stopped) break;
  }
  if (state.stopped) {
    for (const queued of queue) {
      if (queued.member?.id) broadcast(conversationId, 'member_status', { member_id: queued.member.id, running: false, activity: '' });
    }
  }
}

function kickExecutor(conversationId) {
  if (activeExecutors.has(conversationId)) return;
  const state = { turnAbort: new AbortController(), stopped: false, startedAt: Date.now() };
  activeExecutors.set(conversationId, state);
  (async () => {
    try {
      while (true) {
        const list = pendingUserMessages.get(conversationId) || [];
        const descriptor = list.shift();
        if (!descriptor) {
          pendingUserMessages.delete(conversationId);
          break;
        }
        if (list.length === 0) pendingUserMessages.delete(conversationId);
        broadcast(conversationId, 'queue_updated', { queue: pendingQueueItems(conversationId) });
        // 开始新一条时复位上一轮的停止标记，并换一个新的 abort 控制器：
        // 上一轮被 /stop 中断后，排队中的下一条要能干净地重新开始。
        state.stopped = false;
        state.turnAbort = new AbortController();
        try {
          await executeUserMessage(conversationId, descriptor, state);
        } catch (error) {
          console.error('[chat] executor failed:', error?.message || error);
        }
      }
    } finally {
      // 执行器收尾兜底：任何原因（含未预期异常）退出都不能留下僵尸 pending 审批
      try {
        releaseRuntimeWaiters(conversationId, {
          status: 'canceled',
          reason: '本轮执行已结束，本次操作已取消',
          decisionReason: '执行器已结束',
        });
      } catch { /* ignore */ }
      activeExecutors.delete(conversationId);
      pendingUserMessages.delete(conversationId);
      const map = activeRuns.get(conversationId);
      if (map) {
        for (const memberId of [...map.keys()]) {
          markRunning(conversationId, memberId, null);
          broadcast(conversationId, 'member_status', { member_id: memberId, running: false, activity: '' });
        }
        activeRuns.delete(conversationId);
      }
      const finalRow = getDb().prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversationId);
      if (finalRow) broadcast(conversationId, 'turn_done', { conversation: conversationSummary(finalRow) });
    }
  })();
}

/* ---------- 会话创建 / 更新 / 删除 ---------- */

function syncDataDir() {
  const paths = resolveGlobalPaths();
  return paths.fake ? paths.dataDir : DATA_DIR;
}

function resolveDefaultHarness(runtime) {
  const envDefault = String(process.env.CAPCLOUD_DEFAULT_HARNESS || '').trim();
  if (HARNESS_META[envDefault]) return envDefault;
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(syncDataDir(), 'sync-ledger.json'), 'utf8'));
    const stored = String(ledger?.default_harness || '').trim();
    if (HARNESS_META[stored]) return stored;
  } catch { /* no ledger yet */ }
  const firstUsable = (runtime?.items || []).find((item) => item?.usable && HARNESS_META[item.harness]);
  if (firstUsable) return firstUsable.harness;
  return 'claude';
}

function sessionMcpServersForConversation(conversation) {
  let ids = [];
  try { const v = JSON.parse(conversation?.enabled_mcp_ids_json || '[]'); ids = Array.isArray(v) ? v.map(String) : []; } catch { ids = []; }
  if (!ids.length) return [];
  try {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM mcp_servers WHERE enabled = 1').all();
    return rows
      .filter((row) => ids.includes(String(row.id)) && (row.is_builtin || String(row.person_id || '') === String(conversation.person_id || '')))
      .map((row) => mcpRowForRuntime(row));
  } catch { return []; }
}

export async function createChatConversation(personId, input = {}, runtimeArg = null) {
  const membersInput = Array.isArray(input.members) ? input.members : [];
  const titleInput = String(input.title ?? '').trim();
  if ([...titleInput].length > 80) throw chatFail(400, 'CHAT_TITLE_TOO_LONG', '标题不能超过 80 个字');
  const systemPrompt = String(input.system_prompt ?? '').trim().slice(0, 4000);
  const model = String(input.model ?? '').trim();
  if (model && !modelAvailable(model)) {
    throw chatFail(400, 'CHAT_MODEL_UNAVAILABLE', '选的模型不可用，请到模型管理里检查供应商是否启用、Key 是否配置');
  }
  const visibility = ['private', 'team', 'company'].includes(input.visibility) ? input.visibility : 'private';
  const resolvedMembers = membersInput.length ? resolveRoomMembers(personId, membersInput) : [];
  const mode = resolvedMembers.length > 1 ? 'group' : 'single';
  let defaultEngineMember = null;
  // 显式 mode='single' 保留旧语义「先建空单聊，稍后选纯模型」；其余不传成员不传模型的新建请求才自动托管默认引擎成员
  const legacyEmptySingle = String(input.mode ?? '') === 'single';
  if (resolvedMembers.length === 0 && !model && !legacyEmptySingle) {
    // 不选成员也不选纯模型时，用当前默认引擎拉起一位托管成员，不再硬编码 Claude 或报 CHAT_AGENTS_REQUIRED
    let runtime = runtimeArg;
    if (!runtime) { try { runtime = await detectRuntimes(); } catch { runtime = { items: [] }; } }
    const harness = resolveDefaultHarness(runtime);
    defaultEngineMember = {
      name: harnessLabel(harness),
      kind: 'cli',
      model: normalizeHarnessModel(harness, input.model || ''),
      harness,
      workdir: '',
      permission: PERMISSIONS.has(input.permission) ? input.permission : 'read-only',
      prompt: '',
      bot_id: '',
    };
  }

  const ws = createWorkspace(personId, {
    title: titleInput || (mode === 'group' ? '新会话' : '新对话'),
    goal: String(input.goal ?? '').trim().slice(0, 4000),
    visibility,
    thread_kind: 'chat',
    chat: { mode, model, system_prompt: systemPrompt },
  });
  const chatId = ws.conversation_id;
  if (!chatId) throw chatFail(500, 'CHAT_CREATE_FAILED', '会话创建失败');
  const db = getDb();
  for (const data of resolvedMembers) insertMemberRow(chatId, data);
  if (defaultEngineMember) insertMemberRow(chatId, defaultEngineMember);
  // 单模型对话也有一位模型成员（统一运行时：成员才算执行者）
  if (resolvedMembers.length === 0 && !defaultEngineMember && model) {
    insertMemberRow(chatId, {
      name: modelShortName(model) || DEFAULT_MODEL_MEMBER_NAME,
      kind: 'model',
      model,
      harness: '',
      workdir: '',
      permission: 'read-only',
      prompt: '',
      bot_id: '',
    });
  }
  const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(chatId);
  return conversationDetail(row);
}

export function updateChatConversation(id, personId, input = {}) {
  const row = requireConversationAccess(id, personId, { write: true });
  const db = getDb();
  let nextTitle = '';
  const sets = [];
  const params = [];
  if (input.title !== undefined) {
    const title = String(input.title ?? '').trim();
    if (!title) throw chatFail(400, 'CHAT_TITLE_REQUIRED', '标题不能为空');
    if ([...title].length > 80) throw chatFail(400, 'CHAT_TITLE_TOO_LONG', '标题不能超过 80 个字');
    sets.push('title = ?');
    params.push(title);
    nextTitle = title;
  }
  if (input.system_prompt !== undefined) {
    sets.push('system_prompt = ?');
    params.push(String(input.system_prompt ?? '').trim().slice(0, 4000));
  }
  // 会话级工作模式（与旧的群聊结构列 mode 完全无关）
  let nextChatMode = '';
  if (input.chat_mode !== undefined) {
    const chatMode = String(input.chat_mode ?? '').trim();
    if (!CHAT_MODES.includes(chatMode)) throw chatFail(400, 'CHAT_MODE_INVALID', '工作模式只能是 craft（直接干）/ plan（先出方案）/ ask（只聊一聊）');
    sets.push('chat_mode = ?');
    params.push(chatMode);
    nextChatMode = chatMode;
  }
  if (input.enabled_mcp_ids !== undefined) {
    const ids = Array.isArray(input.enabled_mcp_ids)
      ? [...new Set(input.enabled_mcp_ids.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 20)
      : [];
    sets.push('enabled_mcp_ids_json = ?');
    params.push(JSON.stringify(ids));
  }
  const existingMembers = membersOf(row.id);
  if (input.model !== undefined) {
    const model = String(input.model ?? '').trim();
    if (model && !modelAvailable(model)) throw chatFail(400, 'CHAT_MODEL_UNAVAILABLE', '选的模型不可用，请到模型管理里检查');
    if (existingMembers.length === 0) {
      sets.push('model = ?');
      params.push(model);
    } else if (existingMembers.length === 1 && existingMembers[0].kind === 'model') {
      sets.push('model = ?');
      params.push(model);
      db.prepare('UPDATE chat_members SET model = ?, kind = ? WHERE id = ?').run(model, 'model', existingMembers[0].id);
    } else {
      throw chatFail(400, 'CHAT_MODE_INVALID', '这个会话有多位成员，请在成员里逐个管理模型');
    }
  }
  let replaced = null;
  if (input.members !== undefined) {
    replaced = resolveRoomMembers(personId, input.members);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(nowIso());
      params.push(row.id);
      db.prepare(`UPDATE chat_conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    if (nextTitle && row.workspace_id) {
      const isMain = mainConversationForWorkspace(row.workspace_id)?.id === row.id;
      if (isMain) db.prepare('UPDATE workspaces SET title = ?, updated_at = ? WHERE id = ?').run(nextTitle, nowIso(), row.workspace_id);
    }
    if (replaced) {
      db.prepare('DELETE FROM chat_members WHERE conversation_id = ?').run(row.id);
      for (const data of replaced) insertMemberRow(row.id, data);
      db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(nowIso(), row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  const detail = conversationDetail(db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(row.id));
  if (nextChatMode) {
    try {
      broadcast(row.id, 'conversation_updated', {
        conversation_id: row.id,
        chat_mode: nextChatMode,
        chat_mode_label: CHAT_MODE_LABEL[nextChatMode] || nextChatMode,
        title: detail.title,
        updated_at: detail.updated_at,
      });
    } catch { /* ignore */ }
  }
  return detail;
}

export function deleteChatConversation(id, personId) {
  const row = requireConversationAccess(id, personId, { write: true });
  if (activeExecutors.has(row.id)) throw chatFail(409, 'CHAT_ROOM_BUSY', '这个会话有一条消息正在执行，先停止再删除。');
  const db = getDb();
  const wsId = row.workspace_id || '';
  const wsRow = wsId ? db.prepare('SELECT id, status FROM workspaces WHERE id = ?').get(wsId) : null;

  if (wsRow) {
    let role = 'owner';
    try { role = workspaceRole(personId, wsId) || 'none'; } catch { /* ignore */ }
    if (role !== 'owner') throw chatFail(403, 'CHAT_DELETE_FORBIDDEN', '只有工作负责人可以删除这条工作会话');
    const isMain = mainConversationForWorkspace(wsId)?.id === row.id;
    const otherChats = Number(db.prepare(
      `SELECT COUNT(*) AS c FROM chat_conversations c WHERE c.workspace_id = ? AND c.id <> ?
       AND (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) >= 0`,
    ).get(wsId, row.id)?.c ?? 0);
    if (isMain && otherChats > 0) {
      // 还有子会话时只删这条会话本身，不拆掉 Work 主壳
    }
    if (isMain) {
      if (wsRow.status === 'submitted' || wsRow.status === 'closed') {
        throw chatFail(409, 'CHAT_LINKED_TASK', '这项工作已提交或已归档，不能删除对话；如需清理请到工作中处理。');
      }
      const deliveryCount = (() => {
        try { return Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_deliveries WHERE workspace_id = ?').get(wsId)?.c ?? 0); } catch { return 0; }
      })();
      if (deliveryCount > 0) {
        throw chatFail(409, 'CHAT_LINKED_TASK', '这项工作已有交付记录，不能删除对话；请到工作中撤回或处理交付。');
      }
    } else if (wsRow.status === 'submitted' || wsRow.status === 'closed') {
      throw chatFail(409, 'CHAT_LINKED_TASK', '这项工作已提交或已归档，不能删除会话。');
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM chat_messages WHERE conversation_id = ?').run(row.id);
    db.prepare('DELETE FROM chat_members WHERE conversation_id = ?').run(row.id);
    try { db.prepare('DELETE FROM workspace_chats WHERE chat_id = ?').run(row.id); } catch { /* ignore */ }
    try { db.prepare('DELETE FROM chat_approvals WHERE chat_id = ?').run(row.id); } catch { /* ignore */ }
    db.prepare('DELETE FROM chat_conversations WHERE id = ?').run(row.id);
    const others = wsId ? Number(db.prepare('SELECT COUNT(*) AS c FROM chat_conversations WHERE workspace_id = ?').get(wsId)?.c ?? 0) : 1;
    const keepWork = wsRow && others > 0;
    if (wsRow && !keepWork) {
      for (const table of ['workspace_inputs', 'workspace_artifacts', 'workspace_artifact_versions', 'workspace_messages', 'workspace_members', 'workspace_executions', 'workspace_events', 'workspaces']) {
        try { db.prepare(`DELETE FROM ${table} WHERE ${table === 'workspaces' ? 'id' : 'workspace_id'} = ?`).run(wsId); } catch { /* 极简库缺表忽略 */ }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  return { ok: true, id: row.id, workspace_id: wsId };
}

/* ---------- 等待后台执行完成（测试/内部用） ---------- */

export async function waitForConversationIdle(conversationId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!activeExecutors.has(conversationId) && (pendingUserMessages.get(conversationId) || []).length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return false;
}

/* ---------- 工作下的多会话 ---------- */

function requireWorkRole(personId, wsId, { write = false } = {}) {
  const db = getDb();
  const ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(String(wsId ?? ''));
  if (!ws) throw chatFail(404, 'WORKSPACE_NOT_FOUND', '工作不存在或无权访问');
  let role = null;
  try { role = workspaceRole(personId, ws.id); } catch { role = ws.person_id === personId ? 'owner' : null; }
  if (!role) throw chatFail(404, 'WORKSPACE_NOT_FOUND', '工作不存在或无权访问');
  if (write && role === 'observer') throw chatFail(403, 'CHAT_WRITE_FORBIDDEN', '你在该工作中是只读成员，不能新建会话或发言');
  return { ws, role };
}

function linkedChatsOf(wsId) {
  const db = getDb();
  const ids = new Map();
  try {
    for (const link of db.prepare('SELECT chat_id, relation, parent_chat_id, created_at FROM workspace_chats WHERE workspace_id = ?').all(wsId)) {
      ids.set(link.chat_id, { relation: link.relation, parent_chat_id: link.parent_chat_id || '', linked_at: link.created_at });
    }
  } catch { /* ignore */ }
  for (const row of db.prepare('SELECT id, created_at, parent_chat_id FROM chat_conversations WHERE workspace_id = ?').all(wsId)) {
    if (!ids.has(row.id)) ids.set(row.id, { relation: 'branch', parent_chat_id: row.parent_chat_id || '', linked_at: row.created_at });
  }
  const out = [];
  for (const [chatId, link] of ids.entries()) {
    const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(chatId);
    if (conv) out.push({ conv, link });
  }
  out.sort((a, b) => String(a.conv.created_at || '').localeCompare(String(b.conv.created_at || '')) || String(a.conv.id).localeCompare(String(b.conv.id)));
  return out;
}

export function listChatsForWorkspace(wsId, personId) {
  const { ws } = requireWorkRole(personId, wsId);
  const db = getDb();
  const main = mainConversationForWorkspace(wsId);
  const items = [];
  for (const { conv, link } of linkedChatsOf(wsId)) {
    // 可见性统一走 chat-access：agent_direct / participant_only 会话对非参与者（即使同为工作成员）不可见
    if (!canReadConversation(conv, personId)) continue;
    const summary = conversationSummary(conv);
    const relation = main && conv.id === main.id ? 'main' : (link.relation || 'branch');
    items.push({
      chat_id: conv.id,
      conversation_id: conv.id,
      workspace_id: wsId,
      title: conv.title,
      relation,
      parent_chat_id: link.parent_chat_id || conv.parent_chat_id || '',
      session_state: summary.session_state,
      session_state_label: summary.session_state_label,
      activity_summary: summary.activity_summary,
      member_names: summary.member_names,
      member_count: summary.member_count,
      last_message_preview: summary.last_message_preview,
      last_message_at: summary.last_message_at,
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      role: link.relation || (main && conv.id === main.id ? 'main' : 'branch'),
    });
  }
  items.sort((a, b) => {
    const rank = (item) => (item.relation === 'main' ? 0 : 1);
    return rank(a) - rank(b) || String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
  return { workspace_id: wsId, title: ws.title, items };
}

export function createChatInWorkspace(personId, person, wsId, input = {}) {
  const { ws } = requireWorkRole(personId, wsId, { write: true });
  const db = getDb();
  const relationInput = String(input.relation ?? 'branch').trim();
  const relation = ['main', 'branch', 'agent_direct', 'subtask'].includes(relationInput) ? relationInput : 'branch';
  const parentChatId = String(input.parent_chat_id ?? '').trim();
  const titleInput = String(input.title ?? '').trim();
  if ([...titleInput].length > 80) throw chatFail(400, 'CHAT_TITLE_TOO_LONG', '标题不能超过 80 个字');
  const systemPrompt = String(input.system_prompt ?? '').trim().slice(0, 4000);
  const model = String(input.model ?? '').trim();
  if (model && !modelAvailable(model)) throw chatFail(400, 'CHAT_MODEL_UNAVAILABLE', '选的模型不可用，请到模型管理里检查');
  const resolved = Array.isArray(input.members) && input.members.length ? resolveRoomMembers(personId, input.members) : [];
  const mode = resolved.length > 1 ? 'group' : 'single';
  const chatId = newId('chat');
  const now = nowIso();
  const title = titleInput || '新会话';
  const chatMode = CHAT_MODES.includes(String(input.chat_mode ?? '').trim()) ? String(input.chat_mode).trim() : 'craft';
  const hasMain = linkedChatsOf(wsId).some(({ conv }) => conv.id === mainConversationForWorkspace(wsId)?.id) && Boolean(mainConversationForWorkspace(wsId));
  const storedRelation = relation === 'main' && hasMain ? 'branch' : relation;
  const participantOnly = storedRelation === 'agent_direct' ? 1 : 0;
  db.prepare(
    `INSERT INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, parent_chat_id, participant_only, chat_mode, created_at, updated_at, last_message_at)
     VALUES (?, ?, ?, ?, ?, 'round', ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(chatId, personId, title, mode, model, systemPrompt, wsId, parentChatId, participantOnly, chatMode, now, now);
  db.prepare('INSERT OR REPLACE INTO workspace_chats(workspace_id, chat_id, relation, parent_chat_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(wsId, chatId, storedRelation, storedRelation === 'main' ? '' : parentChatId, now);
  addConversationParticipant(chatId, personId, personId);
  for (const data of resolved) insertMemberRow(chatId, data);
  if (resolved.length === 0 && model) {
    insertMemberRow(chatId, { name: modelShortName(model) || DEFAULT_MODEL_MEMBER_NAME, kind: 'model', model, harness: '', workdir: '', permission: 'read-only', prompt: '', bot_id: '' });
  }
  const convRow = () => db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(chatId);
  let message = null;
  if (String(input.message ?? '').trim()) {
    const text = String(input.message).trim();
    if ([...text].length > MAX_CONTENT) throw chatFail(400, 'CHAT_CONTENT_TOO_LONG', `单条消息不能超过 ${MAX_CONTENT} 字`);
    message = enqueueUserMessage(convRow(), {
      content: text,
      authorId: personId,
      authorName: person?.name || personId,
      mentions: input.mentions,
      inputRefs: input.input_refs,
      skills: resolveSkillRefs(person, input.skill_refs),
    });
  }
  const detail = conversationDetail(convRow());
  return { ...detail, chat_id: chatId, workspace_id: wsId, relation: storedRelation, message };
}

/* ---------- 分叉会话 ---------- */

export function forkConversation(id, personId, person = {}) {
  const db = getDb();
  const src = requireConversationAccess(id, personId);
  if (src._role === 'observer') throw chatFail(403, 'CHAT_WRITE_FORBIDDEN', '只读成员不能分叉会话');
  const srcRow = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(src.id);
  const newChatId = newId('chat');
  const now = nowIso();
  const title = `${srcRow.title || '会话'}（分支）`.slice(0, 80);
  const srcParticipantOnly = isParticipantOnly(srcRow) ? 1 : 0;
  const srcParticipants = [...humanParticipantIds(srcRow)];
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, parent_chat_id, participant_only, created_at, updated_at, last_message_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(newChatId, personId, title, srcRow.mode, srcRow.model, srcRow.group_mode || 'round', srcRow.system_prompt || '', srcRow.workspace_id || '', srcRow.id, srcParticipantOnly, now, now, srcRow.last_message_at || null);
    // 私密会话的分支同样仅限人类参与者（创建者 + 原参与者），绝不因 fork 放大可见范围
    for (const pid of new Set([personId, ...srcParticipants])) addConversationParticipant(newChatId, pid, personId);
    for (const member of db.prepare('SELECT * FROM chat_members WHERE conversation_id = ? ORDER BY sort_order ASC, created_at ASC').all(srcRow.id)) {
      db.prepare(
        `INSERT INTO chat_members(id, conversation_id, name, model, prompt, sort_order, created_at, bot_id, harness, workdir, permission, kind, delivered_snapshot_json, native_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '')`,
      ).run(newId('cmem'), newChatId, member.name, member.model || '', member.prompt || '', member.sort_order ?? 0, now, member.bot_id || '', member.harness || '', member.workdir || '', member.permission || 'read-only', member.kind || 'agent');
    }
    const messages = db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC').all(srcRow.id);
    for (const message of messages) {
      // 卡片快照隔离：分支里的审批卡 / 交付卡只作历史展示，meta.copied=true，不保留可跨会话操作的关联
      let metaRaw = message.meta_json || '{}';
      try {
        const meta = JSON.parse(metaRaw || '{}') || {};
        if (meta.kind === 'approval') {
          meta.copied = true;
          meta.copied_from_chat = srcRow.id;
          meta.original_status = meta.status || '';
          if (meta.status === 'pending') meta.status = 'archived';
          metaRaw = JSON.stringify(meta);
        } else if (meta.kind === 'delivery') {
          meta.copied = true;
          meta.copied_from_chat = srcRow.id;
          meta.decided_by_name = meta.decided_by_name || '';
          metaRaw = JSON.stringify(meta);
        }
      } catch { /* 保留原 meta */ }
      db.prepare(
        `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, created_at, harness, activity_json, duration_ms, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(newId('cmsg'), newChatId, srcRow.workspace_id || '', message.role, message.member_id ?? null, message.author_id || '', message.author_name || '', message.model || '', message.content || '', message.status || 'done', message.error || '', message.usage_json || '{}', message.stage || '', message.skipped ?? 0, message.created_at || now, message.harness || '', message.activity_json || '[]', message.duration_ms ?? 0, metaRaw);
    }
    if (srcRow.workspace_id) {
      db.prepare('INSERT OR REPLACE INTO workspace_chats(workspace_id, chat_id, relation, parent_chat_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(srcRow.workspace_id, newChatId, 'branch', srcRow.id, now);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
  const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(newChatId);
  return { ...conversationDetail(row), chat_id: newChatId };
}

/* ---------- 运行中实时权限审批（本机 CLI 工具请求 → 审批卡 → 原进程继续） ---------- */

function approvalPermissionTimeoutMs() {
  const raw = Number(process.env.CAPCLOUD_PERMISSION_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 ? raw : 10 * 60 * 1000;
}

/** 更新审批卡 meta 并立刻通过 SSE 推给在线客户端（卡片原地变状态） */
function broadcastApprovalCard(chatId, approvalId, patch) {
  const touched = updateApprovalMessageMeta(chatId, approvalId, patch);
  for (const item of touched) {
    try {
      const row = getDb().prepare('SELECT * FROM chat_messages WHERE id = ?').get(item.id);
      if (row) broadcast(chatId, 'message_done', { message: messageOut(row) });
    } catch { /* ignore */ }
  }
  return touched;
}

function broadcastConversationState(conversationId) {
  try {
    const state = computeSessionState(conversationId);
    broadcast(conversationId, 'session_state', { session_state: state, session_state_label: sessionStateLabel(state) });
  } catch { /* ignore */ }
}

/** 把 CLI 工具的权限请求翻译成人话（界面不出现 can_use_tool / ExitPlanMode 等内部术语） */
function summarizeRuntimePermission(toolName, input = {}) {
  const name = String(toolName || '');
  const clip = (value, n = 100) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > n ? `${text.slice(0, n)}…` : text;
  };
  if (input && typeof input.__summary === 'string' && input.__summary.trim()) {
    return {
      actionKind: String(input.__action_kind || 'runtime_tool'),
      summary: clip(input.__summary, 160),
      detail: clip(input.__detail || input.description || input.command || '', 200),
    };
  }
  if (name === 'Bash' || name === 'PowerShell') {
    return { actionKind: 'runtime_command', summary: `请求运行命令：${clip(input.command || input.cmd || '（未提供命令内容）')}`, detail: clip(input.description || '', 200) };
  }
  if (['Write', 'Edit', 'NotebookEdit', 'MultiEdit'].includes(name)) {
    return { actionKind: 'runtime_edit', summary: `请求修改文件：${clip(input.file_path || input.path || input.notebook_path || '（未提供文件名）')}`, detail: '' };
  }
  if (name === 'ExitPlanMode') {
    return { actionKind: 'runtime_exit_plan', summary: '方案已写好，请求开始执行（通过后将继续干活）', detail: clip(input.plan || input.summary || '', 400) };
  }
  if (name === 'WebFetch' || name === 'WebSearch') {
    return { actionKind: 'runtime_web', summary: `请求联网访问：${clip(input.url || input.query || '网络内容')}`, detail: '' };
  }
  const friendly = { Read: '读取文件', Glob: '查找文件', Grep: '搜索内容', Task: '调用子任务', TodoWrite: '更新待办' }[name] || name || '未知工具';
  return { actionKind: 'runtime_tool', summary: `请求使用工具：${friendly}`, detail: '' };
}

/** CLI 进程在工具调用上挂起等待用户拍板：落审批卡 + 返回一个等裁决的 Promise */
function requestRuntimePermission({ conversation, member, payload }) {
  const toolName = String(payload?.toolName || 'tool');
  const input = payload?.input && typeof payload.input === 'object' ? payload.input : {};
  const requestId = String(payload?.requestId || '');
  const toolUseId = String(payload?.toolUseId || '');
  const { summary, actionKind, detail } = summarizeRuntimePermission(toolName, input);
  const created = createApproval(conversation.id, conversation.person_id, { id: conversation.person_id, name: '' }, {
    member_id: member.id,
    agent_name: member.name,
    action_kind: actionKind,
    summary,
    origin: 'runtime',
    tool_use_id: toolUseId,
    payload: { origin: 'runtime', tool_name: toolName, detail, tool_use_id: toolUseId },
  });
  const approvalId = created.approval.id;
  if (requestId) runtimeRequestApprovalIds.set(requestId, approvalId);
  return new Promise((resolve) => {
    const finish = (decision) => {
      const waiter = runtimePermissionWaiters.get(approvalId);
      if (waiter) {
        clearTimeout(waiter.timer);
        runtimePermissionWaiters.delete(approvalId);
      }
      untrackRuntimeRequest(approvalId);
      resolve(decision);
    };
    const timer = setTimeout(() => {
      // 超时：自动安全拒绝、关闭卡片、不卡「等你回」
      runtimePermissionWaiters.delete(approvalId);
      untrackRuntimeRequest(approvalId);
      const timeoutAt = nowIso();
      const timeoutText = '等待确认超时，已安全取消本次操作';
      try {
        getDb().prepare(
          "UPDATE chat_approvals SET status = 'expired', decided_by = 'system', decided_by_name = '系统', decision_reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
        ).run(timeoutText, timeoutAt, approvalId);
        broadcastApprovalCard(conversation.id, approvalId, { status: 'expired', decided_by_name: '系统', decision_reason: timeoutText, decided_at: timeoutAt });
      } catch { /* ignore */ }
      broadcastConversationState(conversation.id);
      resolve({ behavior: 'deny', message: timeoutText });
    }, approvalPermissionTimeoutMs());
    runtimePermissionWaiters.set(approvalId, { resolve: finish, timer, conversationId: conversation.id, memberId: member.id, input });
  });
}

function untrackRuntimeRequest(approvalId) {
  for (const [requestId, trackedApprovalId] of [...runtimeRequestApprovalIds.entries()]) {
    if (trackedApprovalId === approvalId) runtimeRequestApprovalIds.delete(requestId);
  }
}

/**
 * 精确取消单张运行时审批卡（CLI 主动撤回某个 tool 请求时用）：
 * 只清理指定的 approvalId，绝不误伤同会话里另一张仍正常挂起的卡。
 */
function cancelSingleRuntimeApproval(approvalId, reason = '本次工具请求已被取消') {
  const id = String(approvalId || '');
  if (!id) return false;
  const waiter = runtimePermissionWaiters.get(id);
  if (waiter) {
    clearTimeout(waiter.timer);
    runtimePermissionWaiters.delete(id);
  }
  untrackRuntimeRequest(id);
  const now = nowIso();
  const text = String(reason || '本次工具请求已被取消');
  let changed = false;
  try {
    const result = getDb().prepare(
      "UPDATE chat_approvals SET status = 'canceled', decided_by = 'system', decided_by_name = '系统', decision_reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
    ).run(text, now, id);
    changed = Number(result?.changes || 0) > 0;
    if (changed) {
      broadcastApprovalCard(waiter?.conversationId || getDb().prepare('SELECT chat_id FROM chat_approvals WHERE id = ?').get(id)?.chat_id || '', id, {
        status: 'canceled', decided_by_name: '系统', decision_reason: text, decided_at: now,
      });
    }
  } catch { /* ignore */ }
  if (waiter) {
    try { waiter.resolve({ behavior: 'deny', message: text }); } catch { /* ignore */ }
    broadcastConversationState(waiter.conversationId);
  } else if (changed) {
    try {
      const chatId = getDb().prepare('SELECT chat_id FROM chat_approvals WHERE id = ?').get(id)?.chat_id || '';
      if (chatId) broadcastConversationState(chatId);
    } catch { /* ignore */ }
  }
  return Boolean(waiter || changed);
}

/**
 * 释放某会话挂起中的实时审批等待器（停止 / 子进程退出 / 执行结束 / 异常兜底）：
 * 必须同时改 DB status，否则 computeSessionState 会永远卡在「等你回」。
 */
function releaseRuntimeWaiters(conversationId, { memberId = '', status = 'canceled', reason = '', decisionReason = '' } = {}) {
  const chatId = String(conversationId || '');
  if (!chatId) return 0;
  const now = nowIso();
  const text = decisionReason || reason || '已取消';
  let count = 0;
  for (const [approvalId, waiter] of [...runtimePermissionWaiters.entries()]) {
    if (waiter.conversationId !== chatId) continue;
    if (memberId && waiter.memberId !== memberId) continue;
    runtimePermissionWaiters.delete(approvalId);
    untrackRuntimeRequest(approvalId);
    clearTimeout(waiter.timer);
    try {
      getDb().prepare(
        "UPDATE chat_approvals SET status = ?, decided_by = 'system', decided_by_name = '系统', decision_reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      ).run(status, text, now, approvalId);
      broadcastApprovalCard(chatId, approvalId, { status, decided_by_name: '系统', decision_reason: text, decided_at: now });
    } catch { /* ignore */ }
    try { waiter.resolve({ behavior: 'deny', message: reason || '用户已停止本轮任务' }); } catch { /* ignore */ }
    count += 1;
  }
  if (count > 0) broadcastConversationState(chatId);
  return count;
}

/* ---------- 审批 ---------- */

export function createApproval(conversationId, personId, person, input = {}) {
  const conversation = requireConversationAccess(conversationId, personId, { write: true });
  const summary = String(input.summary ?? '').trim();
  if (!summary) throw chatFail(400, 'APPROVAL_SUMMARY_REQUIRED', '需要说明这次请求要做什么、为什么需要确认');
  if ([...summary].length > 1000) throw chatFail(400, 'APPROVAL_SUMMARY_TOO_LONG', '说明不能超过 1000 字');
  const db = getDb();
  let memberId = String(input.member_id ?? '').trim();
  let agentName = String(input.agent_name ?? '').trim();
  if (memberId) {
    const m = db.prepare('SELECT id, name FROM chat_members WHERE id = ? AND conversation_id = ?').get(memberId, conversation.id);
    if (!m) memberId = '';
    else if (!agentName) agentName = m.name;
  }
  if (!memberId) {
    const members = membersOf(conversation.id);
    const hit = agentName ? members.find((m) => m.name === agentName) : members[0];
    if (hit) {
      memberId = hit.id;
      agentName = agentName || hit.name;
    }
  }
  const suggestedPermission = PERMISSIONS.has(input.suggested_permission) ? input.suggested_permission : '';
  const id = newId('appr');
  const now = nowIso();
  const payload = { ...(input.payload && typeof input.payload === 'object' ? input.payload : {}) };
  if (suggestedPermission) payload.suggested_permission = suggestedPermission;
  const actionKind = String(input.action_kind ?? '').trim().slice(0, 60);
  const origin = input.origin === 'runtime' ? 'runtime' : 'manual';
  db.prepare(
    `INSERT INTO chat_approvals(id, chat_id, workspace_id, member_id, agent_name, action_kind, summary, payload_json, origin, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(id, conversation.id, conversation.workspace_id || '', memberId, agentName || 'Agent', actionKind, summary, JSON.stringify(payload), origin, now);
  const msgId = newId('msg');
  const meta = { kind: 'approval', approval_id: id, summary, status: 'pending', agent_name: agentName || 'Agent', action_kind: actionKind, suggested_permission: suggestedPermission };
  if (origin === 'runtime') {
    meta.origin = 'runtime';
    meta.tool_use_id = String(payload.tool_use_id || input.tool_use_id || '');
  }
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, stage, skipped, harness, created_at, meta_json)
     VALUES (?, ?, ?, 'notice', NULL, '', ?, '', ?, 'done', '', '{}', '', 0, '', ?, ?)`,
  ).run(msgId, conversation.id, conversation.workspace_id || '', agentName || 'Agent', summary, now, JSON.stringify(meta));
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, conversation.id);
  const msgRow = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msgId);
  broadcast(conversation.id, 'message_done', { message: messageOut(msgRow) });
  broadcast(conversation.id, 'session_state', { session_state: 'needs_input', session_state_label: STATE_LABELS.needs_input });
  const row = db.prepare('SELECT * FROM chat_approvals WHERE id = ?').get(id);
  return { approval: row, message: messageOut(msgRow), conversation_id: conversation.id };
}

export function decideApproval(approvalId, personId, person, input = {}) {
  const db = getDb();
  const approval = db.prepare('SELECT * FROM chat_approvals WHERE id = ?').get(String(approvalId ?? ''));
  if (!approval) throw chatFail(404, 'APPROVAL_NOT_FOUND', '这条确认请求不存在');
  const decisionRaw = String(input.decision ?? '').trim();
  const decision = decisionRaw === 'approve' || decisionRaw === 'approved' ? 'approved' : (decisionRaw === 'reject' || decisionRaw === 'rejected' ? 'rejected' : '');
  if (!decision) throw chatFail(400, 'APPROVAL_DECISION_INVALID', 'decision 只能是 approve 或 reject');
  // ACL：对该会话所属工作/会话有写权限，observer 不能裁决
  const conversation = requireConversationAccess(approval.chat_id, personId, { write: true });
  if (approval.status !== 'pending') {
    // 幂等：已裁决的返回原结果，不重复触发
    return { approval, already: true, conversation_id: approval.chat_id };
  }
  const reason = String(input.reason ?? '').trim().slice(0, 1000);
  const now = nowIso();
  const deciderName = person?.name || personId;
  db.prepare(
    "UPDATE chat_approvals SET status = ?, decided_by = ?, decided_by_name = ?, decision_reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
  ).run(decision, personId, deciderName, reason, now, approval.id);
  broadcastApprovalCard(approval.chat_id, approval.id, { status: decision, decided_by_name: deciderName, decision_reason: reason, decided_at: now });
  const updated = db.prepare('SELECT * FROM chat_approvals WHERE id = ?').get(approval.id);

  // ① 本机 CLI 运行中实时审批：把裁决直接回写给同一个还在挂起的 CLI 进程（绝不另起一轮、绝不伪造用户发言）
  const waiter = runtimePermissionWaiters.get(approval.id);
  if (waiter) {
    runtimePermissionWaiters.delete(approval.id);
    untrackRuntimeRequest(approval.id);
    clearTimeout(waiter.timer);
    waiter.resolve(decision === 'approved'
      ? { behavior: 'allow', updatedInput: waiter.input || {}, message: reason || '用户已批准，请在授权范围内继续' }
      : { behavior: 'deny', message: reason || '用户拒绝，请换用不越权的方式继续' });
    broadcastConversationState(approval.chat_id);
    return { approval: updated, already: false, conversation_id: approval.chat_id };
  }
  // ② 迟到点击 / 进程已退出或已超时：只更新卡片显示，不再触发幽灵执行
  if (String(approval.origin || 'manual') === 'runtime') {
    broadcastConversationState(approval.chat_id);
    return { approval: updated, already: false, conversation_id: approval.chat_id };
  }

  let payload = {};
  try { payload = JSON.parse(approval.payload_json || '{}') || {}; } catch { payload = {}; }
  const agentName = approval.agent_name || 'Agent';
  const targetMember = approval.member_id
    ? db.prepare('SELECT * FROM chat_members WHERE id = ? AND conversation_id = ?').get(approval.member_id, approval.chat_id)
    : null;
  const mentionName = targetMember?.name || agentName;
  const text = decision === 'approved'
    ? `@${mentionName} 用户已批准你的请求：${approval.summary}。你可以在本次授权范围内继续执行；若刚才被权限模式拦住，请在当前允许范围内完成，或说明还需要什么。`
    : `@${mentionName} 用户拒绝了这项操作：${approval.summary}。理由：${reason || '未说明'}。请不要执行被拒绝的操作，改用不越权的方式继续完成任务，或直接向用户说明你的替代方案。`;

  // 把裁决结果作为继续执行的输入交回会话，自动唤醒原成员
  try {
    const msgId = newId('cmsg');
    db.prepare(
      `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, created_at, meta_json)
       VALUES (?, ?, ?, 'user', NULL, ?, ?, '', ?, 'done', '', '{}', ?, ?)`,
    ).run(msgId, approval.chat_id, conversation.workspace_id || '', personId, deciderName, text, now, JSON.stringify({ approval_id: approval.id, decision }));
    db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, approval.chat_id);
    const msgRow = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msgId);
    broadcast(approval.chat_id, 'user_message', { message: messageOut(msgRow), title: conversation.title });
    const tempPermission = decision === 'approved' && payload.suggested_permission === 'workspace' && targetMember
      ? { memberId: targetMember.id, permission: 'workspace' }
      : null;
    let list = pendingUserMessages.get(approval.chat_id);
    if (!list) {
      list = [];
      pendingUserMessages.set(approval.chat_id, list);
    }
    const hasExecutable = effectiveMembersOf(conversation).length > 0;
    // 外部 MCP 交付类审批没有可执行成员时，只落用户裁决消息，不强行触发执行
    if (hasExecutable) {
      list.push({
        messageId: msgId,
        content: text,
        authorId: personId,
        authorName: deciderName,
        mentions: [mentionName],
        inputRefs: [],
        tempPermission,
      });
      kickExecutor(approval.chat_id);
    }
  } catch (error) {
    console.error('[chat] decide approval continue failed:', error?.message || error);
  }
  return { approval: updated, already: false, conversation_id: approval.chat_id };
}

/* ---------- 交付退回驱动会话 ---------- */

/**
 * 交付被退回：写退回消息并触发会话执行器继续修改。
 * 外部客户端（无会话成员可执行）也能在 work_context 的 feedback 里看到。
 * 返回 { posted, conversation_id, woke_member_id, feedback_written }
 */
export function notifyDeliveryRejected({ workspaceId, resultId, deliveryId, note = '', actorId = '', actorName = '' } = {}) {
  if (!workspaceId) return { posted: false };
  const db = getDb();
  const reason = String(note || '').trim() || '未说明';
  const delivery = (() => {
    try {
      if (deliveryId) return db.prepare('SELECT * FROM workspace_deliveries WHERE id = ?').get(deliveryId);
      return db.prepare('SELECT * FROM workspace_deliveries WHERE result_id = ? ORDER BY created_at DESC LIMIT 1').get(String(resultId || ''));
    } catch { return null; }
  })();
  // 精确找真实交付卡（忽略 fork 出来的 copied 快照行）
  const targetDeliveryId = delivery?.id || deliveryId || '';
  let cardRow = targetDeliveryId ? findDeliveryCardRows(workspaceId, targetDeliveryId)[0] : null;
  const cardMeta = cardRow?.meta || {};
  let chatId = cardMeta.chat_id || cardRow?.conversation_id || '';
  if (!chatId) chatId = mainConversationForWorkspace(workspaceId)?.id || '';
  if (!chatId) return { posted: false };
  const conversation = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(chatId);
  if (!conversation) return { posted: false };
  const members = effectiveMembersOf(conversation);
  const memberById = (id) => members.find((m) => m.id === id && (m.kind || 'agent') !== 'mcp');

  // 精准定位原执行成员：① meta.agent_member_id ② 来源标签与当前会话成员名精确相等（唯一） ③ 仅当会话只有 1 个可执行成员时回落
  let target = null;
  const explicitId = String(cardMeta.agent_member_id || '');
  if (explicitId) target = memberById(explicitId) || null;
  if (!target) {
    const label = String(cardMeta.author_label || delivery?.agent_label || '').trim();
    if (label) {
      const exact = members.filter((m) => (m.kind || 'agent') !== 'mcp' && m.name === label);
      if (exact.length === 1) target = exact[0];
    }
  }
  if (!target) {
    const executable = members.filter((m) => m.kind === 'cli' || m.kind === 'model');
    if (executable.length === 1) target = executable[0];
  }

  const isCli = target?.kind === 'cli';
  const cliRule = isCli ? '\n[System8 交付要求] 请根据验收人的退回意见修改你之前生成的文件并保存（不要只给文字建议，要真正改文件），完成后系统会把你修改后的文件自动登记为新的交付。' : '';
  // 只保留一条退回消息（role='user'，模型 / CLI 历史都能读到，work_context.feedback 也按 meta.kind 读到）
  const content = `${target ? `@${target.name} ` : ''}交付被退回：${reason}，请修改后重新提交。${cliRule}`;
  const now = nowIso();
  const msgId = newId('cmsg');
  const meta = {
    kind: 'delivery_rejected',
    delivery_id: targetDeliveryId,
    result_id: resultId || delivery?.result_id || '',
    workspace_id: workspaceId,
    reason,
    target_member_id: target?.id || '',
    decided_by_name: actorName || '',
  };
  db.prepare(
    `INSERT INTO chat_messages(id, conversation_id, workspace_id, role, member_id, author_id, author_name, model, content, status, error, usage_json, created_at, meta_json)
     VALUES (?, ?, ?, 'user', NULL, ?, ?, '', ?, 'done', '', '{}', ?, ?)`,
  ).run(msgId, chatId, workspaceId, actorId || '', actorName || '验收人', content, now, JSON.stringify(meta));
  db.prepare('UPDATE chat_conversations SET updated_at = ?, last_message_at = ? WHERE id = ?').run(now, now, chatId);
  const msgRow = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(msgId);
  broadcast(chatId, 'user_message', { message: messageOut(msgRow), title: conversation.title });

  // 卡片状态只在这里更新一次（accepted/pending 由 api.mjs 走 updateDeliveryCards；忽略 copied 快照，限定目标会话）
  if (targetDeliveryId) {
    updateDeliveryCards(workspaceId, targetDeliveryId, {
      status: 'rejected',
      reject_reason: reason,
      decided_by_name: actorName || '',
      decided_at: now,
    }, { conversationId: chatId });
  }

  if (target) {
    let list = pendingUserMessages.get(chatId);
    if (!list) {
      list = [];
      pendingUserMessages.set(chatId, list);
    }
    list.push({
      messageId: msgId,
      content,
      // 退回触发的改稿交付仍归原提交人（交付卡 created_by / 原会话归属人），不能变成验收人自己交自己收
      authorId: String(cardMeta.created_by || conversation.person_id || ''),
      authorName: actorName || '验收人',
      mentions: [target.name],
      inputRefs: [],
      tempPermission: null,
    });
    kickExecutor(chatId);
  }
  return { posted: true, conversation_id: chatId, woke_member_id: target?.id || '', target_member_id: target?.id || '', has_executor: Boolean(target), notice_id: '' };
}

export { detectRuntimes, postWorkNoticeMessage, mainConversationForWorkspace };

/* ---------- 路由 ---------- */

export function mountChatRoutes(api, { requireScope, csrf, wrap, gatewayUrl }) {
  const read = requireScope('result:read');
  const write = requireScope('result:sync');
  gatewayChatUrlResolver = `${String(gatewayUrl).replace(/\/+$/, '')}/chat/completions`;

  api.get('/chat/models', read, wrap((_req, res) => {
    res.json({ data: listChatModels() });
  }));

  api.get('/chat/runtime', read, wrap(async (_req, res) => {
    const runtime = await detectRuntimes();
    res.json({ data: { ...runtime, default_harness: resolveDefaultHarness(runtime) } });
  }));

  api.get('/chat/runtime/models/:harness', read, wrap(async (req, res) => {
    const harness = String(req.params.harness || '').trim();
    if (!HARNESS_META[harness]) throw chatFail(400, 'AGENT_HARNESS_INVALID', '不支持的 Agent 引擎');
    if (harness === 'claude') {
      const choices = await getClaudeModelChoices();
      res.json({ data: { harness, options: choices.map((key) => ({ key, label: key })), default_model: claudeDefaultModel() || (choices[0] || ''), supports_custom: false } });
      return;
    }
    const result = await listHarnessModels(harness);
    res.json({ data: result });
  }));

  api.get('/chat/agents', read, wrap((req, res) => {
    res.json({ data: { items: listAgentBots(req.person.id) } });
  }));

  api.post('/chat/agents', write, csrf, wrap(async (req, res) => {
    const runtime = await detectRuntimes();
    const created = createAgentBot(req.person.id, req.body ?? {}, runtime);
    res.status(201).json({ data: created });
  }));

  api.patch('/chat/agents/:id', write, csrf, wrap(async (req, res) => {
    const runtime = await detectRuntimes();
    const updated = updateAgentBot(req.params.id, req.person.id, req.body ?? {}, runtime);
    res.json({ data: updated });
  }));

  api.delete('/chat/agents/:id', write, csrf, wrap((req, res) => {
    res.json({ data: deleteAgentBot(req.params.id, req.person.id) });
  }));

  /* 统一 Agent 目录：本机 bot + 已装但未建 bot 的 CLI 引擎 + 模型网关可用模型 */
  api.get('/chat/agent-catalog', read, wrap(async (req, res) => {
    const bots = listAgentBots(req.person.id);
    const runtime = await detectRuntimes();
    const items = [];
    const botHarnesses = new Set();
    for (const bot of bots) {
      botHarnesses.add(bot.harness);
      items.push({
        catalog_id: `bot:${bot.id}`,
        kind: 'cli',
        name: bot.name,
        description: bot.prompt ? bot.prompt.slice(0, 60) : `${bot.harness_label} · ${path.basename(bot.workdir || '') || '本机 Agent'}`,
        harness: bot.harness,
        harness_label: bot.harness_label,
        workdir: bot.workdir,
        permission: bot.permission,
        bot_id: bot.id,
      });
    }
    for (const item of runtime?.items ?? []) {
      if (!item.installed) continue;
      if (botHarnesses.has(item.harness)) continue;
      const usable = item.usable !== false;
      items.push({
        catalog_id: `harness:${item.harness}`,
        kind: 'cli',
        name: item.label || harnessLabel(item.harness),
        description: usable
          ? `本机 ${item.label || harnessLabel(item.harness)}（选择工作目录后加入）`
          : `${item.label || harnessLabel(item.harness)} · ${item.note || '启动未就绪'}`,
        harness: item.harness,
        harness_label: harnessLabel(item.harness),
        workdir: '',
        permission: 'read-only',
        bot_id: '',
        usable,
        note: usable ? '' : (item.note || '启动未就绪'),
      });
    }
    for (const model of listChatModels().items) {
      items.push({
        catalog_id: `model:${model.key}`,
        kind: 'model',
        name: model.model,
        description: model.provider_name,
        model: model.key,
        model_label: model.label,
      });
    }
    res.json({ data: { items, configured: listChatModels().configured, runtime_checked_at: runtime?.checked_at || '' } });
  }));

  api.get('/chat/conversations', read, wrap((req, res) => {
    res.json({ data: listChatConversations(req.person.id) });
  }));

  api.post('/chat/conversations', write, csrf, wrap(async (req, res) => {
    const created = await createChatConversation(req.person.id, req.body ?? {});
    res.status(201).json({ data: created });
  }));

  api.get('/chat/conversations/:id', read, wrap(async (req, res) => {
    const detail = getChatConversation(req.params.id, req.person.id);
    const choices = await getClaudeModelChoices();
    const harnessModels = {};
    harnessModels.claude = { harness: 'claude', options: choices.map((key) => ({ key, label: key })), default_model: claudeDefaultModel() || (choices[0] || ''), supports_custom: false };
    const harnesses = [...new Set((detail.members || []).filter((m) => m.kind === 'cli' && m.harness && m.harness !== 'claude').map((m) => m.harness))];
    for (const harness of harnesses) {
      try { harnessModels[harness] = await listHarnessModels(harness); } catch { harnessModels[harness] = { harness, options: [], default_model: '', supports_custom: true }; }
    }
    let defaultHarness = 'claude';
    try { defaultHarness = resolveDefaultHarness(await detectRuntimes()); } catch { /* fallback claude */ }
    res.json({
      data: {
        ...detail,
        claude_model_options: choices.map((key) => ({ key, label: key })),
        claude_default_model: claudeDefaultModel(),
        harness_models: harnessModels,
        default_harness: defaultHarness,
      },
    });
  }));

  api.patch('/chat/conversations/:id', write, csrf, wrap((req, res) => {
    const updated = updateChatConversation(req.params.id, req.person.id, req.body ?? {});
    res.json({ data: updated });
  }));

  api.delete('/chat/conversations/:id', write, csrf, wrap((req, res) => {
    res.json({ data: deleteChatConversation(req.params.id, req.person.id) });
  }));

  /* 成员：加人 / 改权限 / 移出（不再要求 mode === 'group'） */
  api.post('/chat/conversations/:id/members', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const body = req.body ?? {};
    const spec = body.member && typeof body.member === 'object' ? body.member : body;
    const result = addMemberToConversation(conversation.id, req.person.id, spec);
    const row = getDb().prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversation.id);
    res.status(result.updated ? 200 : 201).json({ data: { ...result, conversation: conversationDetail(row) } });
  }));

  api.patch('/chat/conversations/:id/members/:memberId', write, csrf, wrap(async (req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const db = getDb();
    const member = db.prepare('SELECT * FROM chat_members WHERE id = ? AND conversation_id = ?').get(req.params.memberId, conversation.id);
    if (!member) throw chatFail(404, 'CHAT_MEMBER_NOT_FOUND', '成员不存在');
    const body = req.body ?? {};
    const sets = [];
    const params = [];
    if (body.permission !== undefined) {
      if (!PERMISSIONS.has(body.permission)) throw chatFail(400, 'CHAT_PERMISSION_INVALID', '权限只能是 read-only 或 workspace');
      sets.push('permission = ?');
      params.push(body.permission);
    }
    if (body.name !== undefined) {
      sets.push('name = ?');
      params.push(validateMemberName(body.name));
    }
    if (body.prompt !== undefined) {
      sets.push('prompt = ?');
      params.push(String(body.prompt ?? '').trim().slice(0, 1000));
    }
    if (body.model !== undefined) {
      const modelVal = String(body.model ?? '').trim();
      if (modelVal) {
        const memberHarness = String(member.harness || '').trim();
        if (!memberHarness) throw chatFail(400, 'CHAT_MODEL_UNSUPPORTED', '只有本机 CLI 成员支持切换模型');
        if (memberHarness === 'claude') {
          if (!CLAUDE_MODEL_RE.test(modelVal)) throw chatFail(400, 'CHAT_MODEL_INVALID', '模型名不合法或不在可用列表');
          const choices = await getClaudeModelChoices();
          if (!choices.includes(modelVal)) throw chatFail(400, 'CHAT_MODEL_INVALID', '模型名不合法或不在可用列表');
        } else if (!HARNESS_MODEL_RE.test(modelVal)) {
          throw chatFail(400, 'CHAT_MODEL_INVALID', '模型名不能包含空格或特殊符号');
        }
      }
      sets.push('model = ?');
      params.push(modelVal);
    }
    if (sets.length > 0) {
      params.push(member.id);
      db.prepare(`UPDATE chat_members SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(nowIso(), conversation.id);
    }
    const row = db.prepare('SELECT * FROM chat_members WHERE id = ?').get(member.id);
    res.json({ data: memberRowOut(row, activeRuns.get(conversation.id)) });
  }));

  api.delete('/chat/conversations/:id/members/:memberId', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const db = getDb();
    const member = db.prepare('SELECT * FROM chat_members WHERE id = ? AND conversation_id = ?').get(req.params.memberId, conversation.id);
    if (!member) throw chatFail(404, 'CHAT_MEMBER_NOT_FOUND', '成员不存在');
    const wasRunning = Boolean(activeRuns.get(conversation.id)?.has(member.id));
    db.prepare('DELETE FROM chat_members WHERE id = ?').run(member.id);
    db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(nowIso(), conversation.id);
    // 正在跑的不强杀：后续排队步骤会因成员已移除而跳过
    const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversation.id);
    res.json({ data: { ok: true, removed: member.id, running_was: wasRunning, running_continues: wasRunning, conversation: conversationDetail(row) } });
  }));

  /* 发消息：只负责落库 + 订阅 SSE；执行在服务端后台跑，断线不影响 */
  api.post('/chat/conversations/:id/messages', write, csrf, wrap(async (req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const content = String(req.body?.content ?? '').trim();
    if (!content) throw chatFail(400, 'CHAT_CONTENT_REQUIRED', '写点内容再发送');
    if ([...content].length > MAX_CONTENT) throw chatFail(400, 'CHAT_CONTENT_TOO_LONG', `单条消息不能超过 ${MAX_CONTENT} 字`);
    const members = effectiveMembersOf(conversation);
    if (members.length === 0) {
      throw chatFail(400, 'CHAT_MODEL_REQUIRED', '这个会话还没有可执行成员：先选一个模型，或拉一位 Agent 进来再发消息。');
    }
    const modelOnly = conversation.model && !membersOf(conversation.id).length;
    if (modelOnly && !modelAvailable(conversation.model)) {
      throw chatFail(400, 'CHAT_MODEL_UNAVAILABLE', '当前模型不可用，请切换模型或到「连接 → 模型」检查配置');
    }
    // / 斜杠唤起的技能/能力包：发消息前先按当前用户真实权限解析正文，无权限直接 4xx
    const skills = resolveSkillRefs(req.person, req.body?.skill_refs);

    // 非流式入队：执行中追加消息走这里，不要再开第二条 SSE 流（返回 202 + queued）。
    const wantStream = req.body?.stream !== false && req.query?.stream !== '0';
    if (!wantStream) {
      const wasBusy = activeExecutors.has(conversation.id);
      const message = enqueueUserMessage(conversation, {
        content,
        authorId: req.person.id,
        authorName: req.person.name || req.person.id,
        mentions: req.body?.mentions,
        inputRefs: req.body?.input_refs,
        quotes: req.body?.quotes,
        skills,
      });
      res.status(wasBusy ? 202 : 200).json({ data: { message, queued: wasBusy } });
      return;
    }

    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const writeEvent = (type, data) => {
      if (closed || res.writableEnded) return;
      try {
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch { /* socket gone */ }
      if (type === 'turn_done') {
        try { res.end(); } catch { /* ignore */ }
      }
    };
    const unsubscribe = subscribe(conversation.id, writeEvent);
    // 关键：SSE 断开只退订，绝不 abort 后台任务
    res.on('close', () => {
      closed = true;
      unsubscribe();
    });

    enqueueUserMessage(conversation, {
      content,
      authorId: req.person.id,
      authorName: req.person.name || req.person.id,
      mentions: req.body?.mentions,
      inputRefs: req.body?.input_refs,
      quotes: req.body?.quotes,
      skills,
    });
  }));

  api.post('/chat/conversations/:id/stop', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    // 先释放该会话挂起中的实时权限审批（DB 状态改掉，否则顶栏会永远卡「等你回」）
    releaseRuntimeWaiters(conversation.id, { status: 'canceled', reason: '用户已停止本轮任务', decisionReason: '用户已停止本轮任务' });
    const state = activeExecutors.get(conversation.id);
    if (!state) {
      res.json({ data: { stopped: false, message: '当前没有正在执行的任务。' } });
      return;
    }
    state.stopped = true;
    // 只停当前这一轮：排队中的后续消息保留，等当前轮结束后继续执行。
    try { state.turnAbort.abort(); } catch { /* ignore */ }
    res.json({ data: { stopped: true, message: '已停止当前执行。' } });
  }));

  /* 排队队列：取消单条 / 清空（只标取消，不删消息行，保留聊天痕迹） */
  api.delete('/chat/conversations/:id/queue/:messageId', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const messageId = String(req.params.messageId || '').trim();
    const list = pendingUserMessages.get(conversation.id) || [];
    const kept = list.filter((item) => item.messageId !== messageId);
    if (kept.length !== list.length) {
      if (kept.length === 0) pendingUserMessages.delete(conversation.id);
      else pendingUserMessages.set(conversation.id, kept);
    }
    getDb().prepare("UPDATE chat_messages SET status = 'canceled', skipped = 1 WHERE id = ? AND conversation_id = ? AND role = 'user'")
      .run(messageId, conversation.id);
    broadcast(conversation.id, 'queue_updated', { queue: pendingQueueItems(conversation.id) });
    res.json({ data: { queue: pendingQueueItems(conversation.id) } });
  }));

  api.post('/chat/conversations/:id/queue/clear', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const list = pendingUserMessages.get(conversation.id) || [];
    pendingUserMessages.delete(conversation.id);
    const mark = getDb().prepare("UPDATE chat_messages SET status = 'canceled', skipped = 1 WHERE id = ? AND conversation_id = ? AND role = 'user'");
    for (const item of list) mark.run(item.messageId, conversation.id);
    broadcast(conversation.id, 'queue_updated', { queue: [] });
    res.json({ data: { queue: [] } });
  }));

  /* 审批：在对话流里拦截 → 人确认 → 结果打回会话继续跑 */
  api.post('/chat/conversations/:id/approvals', write, csrf, wrap((req, res) => {
    const created = createApproval(req.params.id, req.person.id, req.person, req.body ?? {});
    res.status(201).json({ data: created });
  }));

  api.post('/chat/approvals/:id/decide', write, csrf, wrap((req, res) => {
    const decided = decideApproval(req.params.id, req.person.id, req.person, req.body ?? {});
    res.json({ data: decided });
  }));

  /* 人类参与者管理（WP1）：仅已有写权限的参与者可拉人；私密会话不因分享操作改变可见范围 */
  api.post('/chat/conversations/:id/participants', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const pid = String(req.body?.person_id ?? '').trim();
    if (!pid) throw chatFail(400, 'PARTICIPANT_REQUIRED', '选择要加入会话的同事');
    if (!personExists(pid)) throw chatFail(404, 'PERSON_NOT_FOUND', '找不到这位成员');
    addConversationParticipant(conversation.id, pid, req.person.id);
    const row = getDb().prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversation.id);
    res.status(201).json({ data: conversationDetail(row) });
  }));

  api.delete('/chat/conversations/:id/participants/:pid', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const pid = String(req.params.pid ?? '').trim();
    if (pid === conversation.person_id) throw chatFail(400, 'PARTICIPANT_CREATOR_LOCKED', '不能移除会话创建者');
    if (req.person.id !== conversation.person_id && req.person.id !== pid) {
      throw chatFail(403, 'PARTICIPANT_REMOVE_FORBIDDEN', '只有会话创建者或被移除者本人可以移除参与者');
    }
    removeConversationParticipant(conversation.id, pid);
    const row = getDb().prepare('SELECT * FROM chat_conversations WHERE id = ?').get(conversation.id);
    res.json({ data: conversationDetail(row) });
  }));

  /* WP4：纯模型回复「存为交付文件」 */
  api.post('/chat/conversations/:id/deliveries/from-message', write, csrf, wrap((req, res) => {
    const conversation = requireConversationAccess(req.params.id, req.person.id, { write: true });
    const db = getDb();
    const messageId = String(req.body?.message_id ?? '').trim();
    if (!messageId) throw chatFail(400, 'MESSAGE_REQUIRED', '缺少要交付的回复消息');
    const message = db.prepare('SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?').get(messageId, conversation.id);
    if (!message || message.role !== 'assistant' || message.status !== 'done' || !String(message.content || '').trim()) {
      throw chatFail(404, 'MESSAGE_NOT_FOUND', '找不到这条可交付的模型回复');
    }
    const titleClean = String(conversation.title || '模型回复').replace(/[\\/:*?"<>|\r\n]/g, '_').replace(/\.+$/g, '').trim().slice(0, 30) || '模型回复';
    const seq = (() => {
      try {
        const rows = db.prepare("SELECT meta_json FROM chat_messages WHERE conversation_id = ? AND role = 'notice'").all(conversation.id);
        return rows.filter((row) => { const m = parseJsonObject(row.meta_json); return m.kind === 'delivery' && m.copied !== true; }).length + 1;
      } catch { return 1; }
    })();
    let fileName = String(req.body?.file_name ?? '').trim();
    if (!fileName) fileName = `${titleClean}-${seq}.md`;
    if (!/\.[a-z0-9]{1,8}$/i.test(fileName)) fileName = `${fileName}.md`;
    fileName = flattenArtifactName(fileName);
    const summary = String(req.body?.summary ?? '').trim() || '由模型回复整理提交';
    let outcome;
    try {
      outcome = submitFilesAsDelivery({
        person: req.person,
        workspaceId: conversation.workspace_id || '',
        chatId: conversation.id,
        files: [{ name: fileName, content: String(message.content) }],
        summary,
        checklist: null,
        notes: '由会话内模型回复一键存为交付文件。',
        acceptanceStatus: 'not_run',
        visibility: 'private',
        clientName: `${message.author_name || message.model || '模型'}（模型生成）`,
        agentMemberId: message.member_id || '',
        allowReopenClosed: true,
      });
    } catch (error) {
      if (error?.body?.error) throw error;
      if (String(error?.message || '').includes('验证')) throw chatFail(409, 'DELIVERY_BLOCKED', String(error.message));
      throw error;
    }
    const convAfter = db.prepare('SELECT workspace_id FROM chat_conversations WHERE id = ?').get(conversation.id);
    if (outcome.workspaceId && convAfter && convAfter.workspace_id !== outcome.workspaceId) {
      // ensureWorkspaceForConversation 已回填；这里只做兜底说明，不改 chat.id / URL
    }
    try {
      const card = db.prepare("SELECT * FROM chat_messages WHERE conversation_id = ? AND role = 'notice' ORDER BY rowid DESC LIMIT 1").get(conversation.id);
      if (card) {
        const meta = parseJsonObject(card.meta_json);
        if (meta.kind === 'delivery' && meta.delivery_id === outcome.deliveryId) broadcast(conversation.id, 'message_done', { message: messageOut(card) });
      }
    } catch { /* ignore */ }
    res.status(201).json({
      data: {
        delivery_id: outcome.deliveryId,
        result_id: outcome.resultId,
        run_id: outcome.runId,
        chat_id: outcome.chatId || conversation.id,
        workspace_id: outcome.workspaceId,
        files: outcome.files,
      },
    });
  }));

  api.post('/chat/conversations/:id/fork', write, csrf, wrap((req, res) => {
    const created = forkConversation(req.params.id, req.person.id, req.person);
    res.status(201).json({ data: created });
  }));

  /* 一个 Work 下的多条会话 */
  api.get('/workspaces/:wsId/chats', read, wrap((req, res) => {
    res.json({ data: listChatsForWorkspace(req.params.wsId, req.person.id) });
  }));

  api.post('/workspaces/:wsId/chats', write, csrf, wrap((req, res) => {
    const created = createChatInWorkspace(req.person.id, req.person, req.params.wsId, req.body ?? {});
    res.status(201).json({ data: created });
  }));

  /* ---------- 跨引擎能力同步（MCP / Skills / 提示词，先备份再合并） ---------- */
  function syncMcpPayload(person) {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM mcp_servers WHERE enabled = 1').all();
    return rows
      .filter((row) => row.is_builtin || String(row.person_id || '') === String(person.id || ''))
      .map((row) => mcpRowForRuntime(row));
  }

  function syncPayload(person) {
    return {
      mcps: syncMcpPayload(person),
      skills: collectSyncSkills(person),
      dataDir: syncDataDir(),
    };
  }

  api.get('/sync/status', read, wrap(async (req, res) => {
    const runtime = await detectRuntimes();
    const status = buildSyncStatus({ runtime, ...syncPayload(req.person) });
    let defaultHarness = 'claude';
    try { defaultHarness = resolveDefaultHarness(runtime); } catch { /* claude */ }
    let mcpCount = 0;
    try { mcpCount = syncMcpPayload(req.person).length; } catch { mcpCount = 0; }
    res.json({ data: { ...status, default_harness: defaultHarness, mcp_count: mcpCount } });
  }));

  api.post('/sync/run', write, csrf, wrap(async (req, res) => {
    const body = req.body ?? {};
    const action = ['sync', 'remove', 'restore'].includes(body.action) ? body.action : 'sync';
    const ledgerDir = syncDataDir();
    const ledgerPath = path.join(ledgerDir, 'sync-ledger.json');
    if (body.default_harness !== undefined && action === 'sync') {
      const nextDefault = String(body.default_harness || '').trim();
      if (nextDefault && !HARNESS_META[nextDefault]) throw chatFail(400, 'AGENT_HARNESS_INVALID', '不支持的默认引擎');
      try {
        let ledger = {};
        try { ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch { ledger = {}; }
        if (nextDefault) ledger.default_harness = nextDefault; else delete ledger.default_harness;
        fs.mkdirSync(ledgerDir, { recursive: true });
        const tmp = `${ledgerPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
        fs.renameSync(tmp, ledgerPath);
      } catch (error) {
        throw chatFail(500, 'SYNC_DEFAULT_FAILED', `保存默认引擎失败：${error?.message || error}`);
      }
    }
    let result;
    try {
      result = runSharedSync({
        action,
        engines: body.engines,
        items: body.items && typeof body.items === 'object' ? body.items : {},
        engineItems: body.engine_items && typeof body.engine_items === 'object' ? body.engine_items : {},
        backupId: String(body.backup_id || ''),
        ...syncPayload(req.person),
      });
    } catch (error) {
      throw chatFail(400, 'SYNC_FAILED', String(error?.message || error || '同步失败'));
    }
    if (!result?.ok) throw chatFail(400, 'SYNC_FAILED', result?.error || '同步失败');
    if (action === 'restore') {
      try {
        let ledger = {};
        try { ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch { ledger = {}; }
        const pending = Array.isArray(ledger.pending_restore) ? ledger.pending_restore : [];
        // restore 已按 manifest 还原；清空受影响条目的同步台账，避免后续再次移除未同步内容
        ledger.entries = {};
        fs.mkdirSync(ledgerDir, { recursive: true });
        fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8');
        void pending;
      } catch { /* ignore */ }
    }
    res.json({ data: result });
  }));

  /* ---------- MCP server 注册表 CRUD（env 列表脱敏，编辑只覆盖提交的新值） ---------- */
  function mcpRowOut(row) { return maskMcpRow(row); }

  api.get('/mcp-servers', read, wrap((req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM mcp_servers ORDER BY is_builtin DESC, created_at ASC').all()
      .filter((row) => row.is_builtin || String(row.person_id || '') === String(req.person.id || ''));
    res.json({ data: { items: rows.map(mcpRowOut) } });
  }));

  api.post('/mcp-servers', write, csrf, wrap((req, res) => {
    let data;
    try { data = normalizeMcpInput(req.body ?? {}, null); } catch (error) { throw chatFail(400, 'MCP_INVALID', error?.message || 'MCP 配置不合法'); }
    const db = getDb();
    const dup = db.prepare('SELECT id FROM mcp_servers WHERE person_id = ? AND name = ?').get(req.person.id, data.name);
    if (dup) throw chatFail(409, 'MCP_DUPLICATE', `已经有同名 MCP：${data.name}`);
    const now = new Date().toISOString();
    const id = newId('mcp');
    db.prepare(`INSERT INTO mcp_servers(id, person_id, name, transport, command, args_json, env_json, url, enabled, is_builtin, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, req.person.id, data.name, data.transport, data.command, JSON.stringify(data.args), JSON.stringify(data.env), data.url, data.enabled ? 1 : 0, 0, now, now,
    );
    const row = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id);
    res.status(201).json({ data: mcpRowOut(row) });
  }));

  api.patch('/mcp-servers/:id', write, csrf, wrap((req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(req.params.id);
    if (!row) throw chatFail(404, 'MCP_NOT_FOUND', 'MCP 不存在');
    if (row.is_builtin) throw chatFail(403, 'MCP_BUILTIN_READONLY', '内置 System8 MCP 不可修改，只能调整是否启用');
    if (String(row.person_id || '') !== String(req.person.id || '')) throw chatFail(403, 'MCP_FORBIDDEN', '只能修改自己创建的 MCP');
    let data;
    try { data = normalizeMcpInput(req.body ?? {}, row); } catch (error) { throw chatFail(400, 'MCP_INVALID', error?.message || 'MCP 配置不合法'); }
    const dup = db.prepare('SELECT id FROM mcp_servers WHERE person_id = ? AND name = ? AND id != ?').get(req.person.id, data.name, row.id);
    if (dup) throw chatFail(409, 'MCP_DUPLICATE', `已经有同名 MCP：${data.name}`);
    db.prepare(`UPDATE mcp_servers SET name=?, transport=?, command=?, args_json=?, env_json=?, url=?, enabled=?, updated_at=? WHERE id=?`).run(
      data.name, data.transport, data.command, JSON.stringify(data.args), JSON.stringify(data.env), data.url, data.enabled ? 1 : 0, new Date().toISOString(), row.id,
    );
    res.json({ data: mcpRowOut(db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(row.id)) });
  }));

  api.delete('/mcp-servers/:id', write, csrf, wrap((req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(req.params.id);
    if (!row) throw chatFail(404, 'MCP_NOT_FOUND', 'MCP 不存在');
    if (row.is_builtin) throw chatFail(403, 'MCP_BUILTIN_READONLY', '内置 System8 MCP 不可删除');
    if (String(row.person_id || '') !== String(req.person.id || '')) throw chatFail(403, 'MCP_FORBIDDEN', '只能删除自己创建的 MCP');
    db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(row.id);
    res.json({ data: { ok: true, id: row.id } });
  }));
}
