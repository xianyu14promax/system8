import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { loadPeople } from './auth.mjs';
import { emitEvent } from './events.mjs';
import { workspaceRole } from './team.mjs';

/**
 * 自动化规则：事件发生 → 匹配启用规则 → 执行动作 → 记录一次运行。
 *
 * 原则：
 * - 规则只作用于「规则创建之后」发生的事件，不回放历史，避免一启用就刷屏；
 * - 每条规则对同一个事件最多执行一次（rule_id + event_id 唯一）；
 * - 动作只做几件真实的事：通知负责人 / 通知负责人所在团队 / 通知指定成员 / 通知对方成员（分工或交接的接收人）/ 把成员加入工作参与人；
 * - 每次触发都落 automation_runs，成功、跳过、失败都能在自动化页查到，不做“黑盒自动”。
 */

const TRIGGERS = {
  'delivery.submitted': '交付已提交',
  'delivery.accepted': '交付已接受',
  'delivery.rejected': '交付已打回',
  'workspace.shared': '共享范围变更',
  'workspace.closed': '工作已归档',
  'artifact.registered': '产物已登记',
  'handoff.accepted': '交接已接收',
  'verification.completed': '独立验证完成',
  'run.failed': '运行失败',
  'member.added': '成员加入',
  'assignment.created': '分工已派出',
  'handoff.created': '交接已发起',
};

const TRIGGER_TITLE = {
  'delivery.submitted': '交付已提交',
  'delivery.accepted': '交付已接受',
  'delivery.rejected': '交付被打回',
  'workspace.shared': '共享范围变更',
  'workspace.closed': '工作已归档',
  'artifact.registered': '产物已登记',
  'handoff.accepted': '交接已接收',
  'verification.completed': '验证已完成',
  'run.failed': '运行失败',
  'member.added': '成员加入',
  'assignment.created': '分工已派出',
  'handoff.created': '交接已发起',
  'handoff.rejected': '交接被打回',
};

const ACTIONS = {
  notify_owner: '通知负责人',
  notify_team: '通知负责人所在团队',
  notify_person: '通知指定成员',
  notify_counterpart: '通知对方成员',
  add_member: '加入工作参与人',
};

const MEMBER_ROLES = new Set(['contributor', 'reviewer', 'observer']);
const MEMBER_ROLE_LABELS = {
  owner: '负责人',
  contributor: '参与人',
  reviewer: '评审人',
  observer: '观察者',
};

const VISIBILITY_LABELS = { private: '仅自己', team: '团队共享', company: '公司共享' };

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function fail(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  if (detail !== undefined) error.body.error.detail = detail;
  return error;
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value ?? '');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function clip(value, max = 200) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if ([...raw].length <= max) return raw;
  return `${[...raw].slice(0, max - 1).join('')}…`;
}

function canManage(person) {
  return Array.isArray(person?.scopes) && person.scopes.includes('capability:publish');
}

function requireManager(person) {
  if (!canManage(person)) throw fail(403, 'AUTOMATION_FORBIDDEN', '只有具备发布权限的成员可以管理自动化规则');
}

function personName(people, id, fallback = '') {
  return people.find((row) => row.id === id)?.name ?? (fallback || id || '未知');
}

function teamLabel(team) {
  const labels = { content: '内容团队', sales: '销售团队' };
  return labels[team] ?? team;
}

function roleLabel(role) {
  return MEMBER_ROLE_LABELS[role] ?? role;
}

function workspaceRow(workspaceId) {
  return getDb().prepare('SELECT id, title, person_id, status, visibility FROM workspaces WHERE id = ?').get(workspaceId) ?? null;
}

init();

function init() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      condition_json TEXT NOT NULL DEFAULT '{}',
      action_type TEXT NOT NULL,
      action_config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT '',
      workspace_title TEXT NOT NULL DEFAULT '',
      event_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL DEFAULT 0,
      trigger_event TEXT NOT NULL,
      action_type TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(rule_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_automation_runs_created ON automation_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_automation_runs_rule ON automation_runs(rule_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS automation_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  seedDefaults();
}

/** 默认规则只在第一次初始化时写入；之后用户停用或新增都不会被覆盖。 */
function seedDefaults() {
  const db = getDb();
  const seeded = db.prepare("SELECT value FROM automation_meta WHERE key = 'defaults_seeded_v2'").get();
  if (seeded) return;
  const now = nowIso();
  const defaults = [
    {
      id: 'rule_default_delivery_submitted',
      name: '交付提交后通知团队',
      trigger_event: 'delivery.submitted',
      condition: {},
      action_type: 'notify_team',
      action_config: {},
    },
    {
      id: 'rule_default_delivery_accepted',
      name: '验收通过后通知负责人',
      trigger_event: 'delivery.accepted',
      condition: {},
      action_type: 'notify_owner',
      action_config: {},
    },
    {
      id: 'rule_default_delivery_rejected',
      name: '交付被打回后通知负责人',
      trigger_event: 'delivery.rejected',
      condition: {},
      action_type: 'notify_owner',
      action_config: {},
    },
    {
      id: 'rule_default_workspace_shared_team',
      name: '共享给团队后通知团队',
      trigger_event: 'workspace.shared',
      condition: { visibility: 'team' },
      action_type: 'notify_team',
      action_config: {},
    },
    {
      id: 'rule_default_assignment_created',
      name: '派出分工后通知被指派成员',
      trigger_event: 'assignment.created',
      condition: {},
      action_type: 'notify_counterpart',
      action_config: {},
    },
    {
      id: 'rule_default_handoff_created',
      name: '发起交接后通知接收人',
      trigger_event: 'handoff.created',
      condition: {},
      action_type: 'notify_counterpart',
      action_config: {},
    },
  ];
  const insert = db.prepare(`
    INSERT OR IGNORE INTO automation_rules
      (id, name, trigger_event, condition_json, action_type, action_config_json, enabled, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 'system', ?, ?)
  `);
  for (const rule of defaults) {
    insert.run(rule.id, rule.name, rule.trigger_event, JSON.stringify(rule.condition), rule.action_type, JSON.stringify(rule.action_config), now, now);
  }
  db.prepare("INSERT OR REPLACE INTO automation_meta(key, value) VALUES ('defaults_seeded_v2', ?)").run(now);
}

/* ---------- 规则读取 ---------- */

function shapeRule(row, stats = {}) {
  return {
    id: row.id,
    name: row.name,
    trigger_event: row.trigger_event,
    trigger_label: TRIGGERS[row.trigger_event] ?? row.trigger_event,
    condition: parseJson(row.condition_json, {}),
    action_type: row.action_type,
    action_label: ACTIONS[row.action_type] ?? row.action_type,
    action_config: parseJson(row.action_config_json, {}),
    enabled: Boolean(row.enabled),
    created_by: row.created_by,
    created_by_name: row.created_by === 'system' ? 'System8' : row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    run_count: Number(stats.run_count ?? 0),
    last_run_at: stats.last_run_at ?? null,
    last_status: stats.last_status ?? '',
    last_summary: stats.last_summary ?? '',
  };
}

export function listAutomationRules(person) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM automation_rules ORDER BY enabled DESC, created_at ASC').all();
  const items = rows.map((row) => {
    const stat = db.prepare(`
      SELECT COUNT(*) AS run_count, MAX(created_at) AS last_run_at
      FROM automation_runs WHERE rule_id = ?
    `).get(row.id) ?? {};
    const last = db.prepare('SELECT status, summary FROM automation_runs WHERE rule_id = ? ORDER BY created_at DESC LIMIT 1').get(row.id);
    return shapeRule(row, { ...stat, last_status: last?.status ?? '', last_summary: last?.summary ?? '' });
  });
  const runs = db.prepare('SELECT COUNT(*) AS n FROM automation_runs').get()?.n ?? 0;
  return {
    can_manage: canManage(person),
    triggers: Object.entries(TRIGGERS).map(([key, label]) => ({ key, label })),
    actions: Object.entries(ACTIONS).map(([key, label]) => ({ key, label })),
    totals: {
      rules: items.length,
      enabled: items.filter((item) => item.enabled).length,
      runs: Number(runs),
      last_run_at: items.map((item) => item.last_run_at).filter(Boolean).sort().pop() ?? null,
    },
    items,
  };
}

function ruleRow(id) {
  return getDb().prepare('SELECT * FROM automation_rules WHERE id = ?').get(id) ?? null;
}

function normalizeConfig(person, actionType, config = {}) {
  const input = config && typeof config === 'object' ? config : {};
  if (actionType === 'notify_person' || actionType === 'add_member') {
    const personId = String(input.person_id ?? '').trim();
    const people = loadPeople();
    if (!personId || !people.some((row) => row.id === personId)) {
      throw fail(400, 'AUTOMATION_PERSON_REQUIRED', '请选择动作要指向的成员');
    }
    if (actionType === 'add_member') {
      const role = String(input.role ?? 'contributor').trim() || 'contributor';
      if (!MEMBER_ROLES.has(role)) throw fail(400, 'AUTOMATION_ROLE_INVALID', '只能加入为参与人、评审人或观察者');
      return { person_id: personId, role };
    }
    return { person_id: personId };
  }
  return {};
}

function normalizeCondition(triggerEvent, condition = {}) {
  const input = condition && typeof condition === 'object' ? condition : {};
  const visibility = String(input.visibility ?? '').trim();
  if (!visibility) return {};
  if (triggerEvent !== 'workspace.shared') return {};
  if (!['team', 'company'].includes(visibility)) throw fail(400, 'AUTOMATION_CONDITION_INVALID', '共享条件只能是团队共享或公司共享');
  return { visibility };
}

export function createAutomationRule(person, input = {}) {
  requireManager(person);
  const name = String(input.name ?? '').trim();
  if (name.length < 2) throw fail(400, 'AUTOMATION_NAME_REQUIRED', '规则名称至少 2 个字');
  if ([...name].length > 40) throw fail(400, 'AUTOMATION_NAME_TOO_LONG', '规则名称不能超过 40 字');
  const triggerEvent = String(input.trigger_event ?? '').trim();
  if (!TRIGGERS[triggerEvent]) throw fail(400, 'AUTOMATION_TRIGGER_INVALID', '请选择支持的触发事件');
  const actionType = String(input.action_type ?? '').trim();
  if (!ACTIONS[actionType]) throw fail(400, 'AUTOMATION_ACTION_INVALID', '请选择支持的自动动作');
  const condition = normalizeCondition(triggerEvent, input.condition);
  const actionConfig = normalizeConfig(person, actionType, input.action_config);
  const enabled = input.enabled === undefined ? 1 : (input.enabled ? 1 : 0);
  const id = newId('rule');
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO automation_rules
      (id, name, trigger_event, condition_json, action_type, action_config_json, enabled, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, triggerEvent, JSON.stringify(condition), actionType, JSON.stringify(actionConfig), enabled, person.id, now, now);
  return shapeRule(ruleRow(id));
}

export function updateAutomationRule(person, id, input = {}) {
  requireManager(person);
  const row = ruleRow(id);
  if (!row) throw fail(404, 'AUTOMATION_RULE_NOT_FOUND', '自动化规则不存在');
  const next = {
    name: row.name,
    trigger_event: row.trigger_event,
    condition_json: row.condition_json,
    action_type: row.action_type,
    action_config_json: row.action_config_json,
    enabled: row.enabled,
  };
  if (input.enabled !== undefined) next.enabled = input.enabled ? 1 : 0;
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (name.length < 2) throw fail(400, 'AUTOMATION_NAME_REQUIRED', '规则名称至少 2 个字');
    if ([...name].length > 40) throw fail(400, 'AUTOMATION_NAME_TOO_LONG', '规则名称不能超过 40 字');
    next.name = name;
  }
  if (input.trigger_event !== undefined) {
    const trigger = String(input.trigger_event).trim();
    if (!TRIGGERS[trigger]) throw fail(400, 'AUTOMATION_TRIGGER_INVALID', '请选择支持的触发事件');
    next.trigger_event = trigger;
  }
  if (input.condition !== undefined || input.trigger_event !== undefined) {
    const rawCondition = input.condition !== undefined ? input.condition : parseJson(row.condition_json, {});
    next.condition_json = JSON.stringify(normalizeCondition(next.trigger_event, rawCondition));
  }
  if (input.action_type !== undefined) {
    const action = String(input.action_type).trim();
    if (!ACTIONS[action]) throw fail(400, 'AUTOMATION_ACTION_INVALID', '请选择支持的自动动作');
    next.action_type = action;
  }
  const actionChanged = next.action_type !== row.action_type;
  if (input.action_config !== undefined || actionChanged) {
    const rawConfig = input.action_config !== undefined
      ? input.action_config
      : actionChanged ? {} : parseJson(row.action_config_json, {});
    next.action_config_json = JSON.stringify(normalizeConfig(person, next.action_type, rawConfig));
  }
  getDb().prepare(`
    UPDATE automation_rules
    SET name = ?, trigger_event = ?, condition_json = ?, action_type = ?, action_config_json = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.name, next.trigger_event, next.condition_json, next.action_type, next.action_config_json, next.enabled, nowIso(), id,
  );
  return shapeRule(ruleRow(id));
}

export function deleteAutomationRule(person, id) {
  requireManager(person);
  const row = ruleRow(id);
  if (!row) throw fail(404, 'AUTOMATION_RULE_NOT_FOUND', '自动化规则不存在');
  getDb().prepare('DELETE FROM automation_rules WHERE id = ?').run(id);
  return { id, deleted: true };
}

export function listAutomationRuns(person, { ruleId = '', limit = 50 } = {}) {
  const db = getDb();
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = ruleId
    ? db.prepare('SELECT * FROM automation_runs WHERE rule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(String(ruleId), cap)
    : db.prepare('SELECT * FROM automation_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(cap);
  const manager = canManage(person);
  const items = rows
    .filter((row) => manager || !row.workspace_id || workspaceRole(person.id, row.workspace_id) !== null)
    .map((row) => ({
      id: row.id,
      rule_id: row.rule_id,
      rule_name: row.rule_name,
      workspace_id: row.workspace_id,
      workspace_title: row.workspace_title,
      event_id: row.event_id,
      event_seq: row.event_seq,
      trigger_event: row.trigger_event,
      trigger_label: TRIGGERS[row.trigger_event] ?? row.trigger_event,
      action_type: row.action_type,
      action_label: ACTIONS[row.action_type] ?? row.action_type,
      status: row.status,
      summary: row.summary,
      created_at: row.created_at,
    }));
  return { items, total: items.length };
}

/* ---------- 事件执行 ---------- */

function conditionMatches(condition, payload) {
  if (!condition || typeof condition !== 'object') return true;
  if (condition.visibility !== undefined) {
    return String(payload?.visibility ?? '') === String(condition.visibility);
  }
  return true;
}

function eventSentence(event, workspace, people) {
  const payload = event.payload ?? {};
  const actor = payload.actor_name || payload.actor || event.sender?.name || '成员';
  const title = workspace.title;
  switch (event.event_type) {
    case 'delivery.submitted':
      return `${actor} 提交了「${clip(title, 48)}」的交付`;
    case 'delivery.accepted':
      return `${actor} 接受了「${clip(title, 48)}」的交付`;
    case 'delivery.rejected': {
      const note = clip(payload.note ?? '', 80);
      return `${actor} 打回了「${clip(title, 48)}」的交付${note ? `：${note}` : ''}`;
    }
    case 'workspace.shared': {
      const before = VISIBILITY_LABELS[payload.before] ?? payload.before ?? '—';
      const after = VISIBILITY_LABELS[payload.visibility] ?? payload.visibility ?? '—';
      return `${actor} 把「${clip(title, 48)}」的共享范围从「${before}」改为「${after}」`;
    }
    case 'workspace.closed':
      return `${actor} 验收通过并归档了「${clip(title, 48)}」`;
    case 'artifact.registered':
      return `${actor} 登记了产物「${clip(payload.name ?? payload.artifact_id ?? '未命名', 48)}」`;
    case 'handoff.accepted':
    case 'handoff.rejected': {
      const verdict = event.event_type === 'handoff.accepted' ? '接收' : '打回';
      return `${actor} ${verdict}了「${clip(title, 48)}」里的交接`;
    }
    case 'handoff.created': {
      const artifact = clip(payload.artifact_name ?? '产物', 36);
      const version = payload.artifact_version ? ` v${payload.artifact_version}` : '';
      const to = personName(people, payload.to ?? '', '接收人');
      return `${actor} 把「${artifact}${version}」交给 ${to}`;
    }
    case 'assignment.created': {
      const assignee = personName(people, payload.assignee_id ?? '', '成员');
      const due = payload.due_at ? `，截止 ${payload.due_at}` : '';
      return `${actor} 给 ${assignee} 派了分工「${clip(payload.title ?? '分工', 48)}」${due}`;
    }
    case 'verification.completed': {
      const verdict = payload.verdict || payload.status || payload.result || '已出结论';
      return `「${clip(title, 48)}」独立验证完成：${clip(verdict, 40)}`;
    }
    case 'run.failed': {
      const reason = clip(payload.reason ?? payload.summary ?? payload.message ?? '', 80);
      return `「${clip(title, 48)}」运行失败${reason ? `：${reason}` : ''}`;
    }
    case 'member.added': {
      const target = personName(people, payload.person_id ?? '', '成员');
      const role = roleLabel(payload.after ?? payload.role ?? 'contributor');
      return `${actor} 把 ${target} 加为「${clip(title, 48)}」的${role}`;
    }
    default:
      return `${TRIGGER_TITLE[event.event_type] ?? event.event_type} · ${clip(title, 48)}`;
  }
}

function workLink(workspaceId, triggerEvent, payload = {}) {
  const base = `/work/${encodeURIComponent(workspaceId)}`;
  if (triggerEvent === 'artifact.registered') return `${base}?tab=artifacts`;
  if (triggerEvent === 'run.failed') return `${base}?tab=executions`;
  if (triggerEvent === 'assignment.created') return `${base}?tab=assignments`;
  if (triggerEvent === 'handoff.accepted' || triggerEvent === 'handoff.created') return `${base}?tab=handoffs`;
  if (triggerEvent === 'member.added') return `${base}?tab=overview`;
  if (payload.result_id && (triggerEvent.startsWith('delivery.') || triggerEvent === 'workspace.closed')) {
    return `/deliveries/${encodeURIComponent(String(payload.result_id))}`;
  }
  if (triggerEvent.startsWith('delivery.') || triggerEvent === 'verification.completed' || triggerEvent === 'workspace.closed') return `${base}?tab=records`;
  return base;
}

function recordRun({ rule, event, workspaceId, workspaceTitle, status, summary }) {
  const id = newId('arun');
  const at = nowIso();
  getDb().prepare(`
    INSERT OR IGNORE INTO automation_runs
      (id, rule_id, rule_name, workspace_id, workspace_title, event_id, event_seq, trigger_event, action_type, status, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, rule.id, rule.name, workspaceId, workspaceTitle, event.id, Number(event.seq ?? 0),
    event.event_type, rule.action_type, status, clip(summary, 400), at,
  );
}

function insertAutomationMessage({ title, body, recipientType, recipientId, priority = 'normal', workspace, link, sourceEvent = '' }) {
  const id = `hmsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  getDb().prepare(`
    INSERT INTO message_hub_messages
      (id, kind, title, body, sender_id, sender_name, sender_type, recipient_type, recipient_id, priority, created_at, workspace_id, workspace_title, link, source_event)
    VALUES (?, 'notice', ?, ?, 'system', 'System8 自动化', 'system', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, clip(title, 80), clip(body, 2000), recipientType, recipientId, priority, nowIso(),
    workspace.id, workspace.title, link, sourceEvent,
  );
  return id;
}

function executeAction({ rule, event, workspace, people, sentence }) {
  const payload = event.payload ?? {};
  const config = parseJson(rule.action_config_json, {});
  const owner = people.find((row) => row.id === workspace.person_id) ?? null;
  const link = workLink(workspace.id, event.event_type, payload);
  const title = `${TRIGGER_TITLE[event.event_type] ?? '自动化通知'} · ${clip(workspace.title, 48)}`;
  const priority = ['delivery.rejected', 'run.failed'].includes(event.event_type) ? 'high' : 'normal';

  if (rule.action_type === 'add_member') {
    const targetId = String(config.person_id ?? '').trim();
    if (!targetId || !people.some((row) => row.id === targetId)) return { status: 'failed', summary: '规则指向的成员已不存在' };
    if (targetId === workspace.person_id) return { status: 'skipped', summary: `${personName(people, targetId)} 已经是工作负责人` };
    const existing = getDb().prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND person_id = ?').get(workspace.id, targetId);
    if (existing) return { status: 'skipped', summary: `${personName(people, targetId)} 已在工作里（${roleLabel(existing.role)}）` };
    const role = MEMBER_ROLES.has(config.role) ? config.role : 'contributor';
    const now = nowIso();
    getDb().prepare('INSERT INTO workspace_members(workspace_id, person_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)')
      .run(workspace.id, targetId, role, 'automation', now);
    try {
      emitEvent({
        eventType: 'member.added',
        workspaceId: workspace.id,
        sender: { type: 'system', id: 'system', name: 'System8 自动化' },
        recipient: { type: 'member', id: targetId },
        correlationId: targetId,
        payload: {
          person_id: targetId,
          before: null,
          after: role,
          actor: 'system',
          actor_name: 'System8 自动化',
          rule_id: rule.id,
          rule_name: rule.name,
        },
      });
    } catch {
      /* 事件写入失败不影响成员已经加入的事实 */
    }
    return { status: 'done', summary: `已把 ${personName(people, targetId)} 加入参与人（${roleLabel(role)}）` };
  }

  let recipientType = 'person';
  let recipientId = '';
  if (rule.action_type === 'notify_counterpart') {
    const targetId = String(payload.assignee_id || payload.to || payload.from || payload.person_id || '').trim();
    if (!targetId || !people.some((row) => row.id === targetId)) {
      return { status: 'skipped', summary: '这个事件没有可通知的对方成员' };
    }
    recipientType = 'person';
    recipientId = targetId;
  } else if (rule.action_type === 'notify_owner') {
    if (!owner) return { status: 'skipped', summary: '找不到工作负责人' };
    recipientId = owner.id;
  } else if (rule.action_type === 'notify_team') {
    if (!owner?.team) return { status: 'skipped', summary: `${owner ? personName(people, owner.id) : '负责人'}没有归属团队` };
    recipientType = 'team';
    recipientId = owner.team;
  } else if (rule.action_type === 'notify_person') {
    const targetId = String(config.person_id ?? '').trim();
    if (!targetId || !people.some((row) => row.id === targetId)) return { status: 'failed', summary: '规则指向的成员已不存在' };
    recipientId = targetId;
  } else {
    return { status: 'failed', summary: `未知动作：${rule.action_type}` };
  }

  const recipientLabel = recipientType === 'team'
    ? teamLabel(recipientId)
    : personName(people, recipientId);
  insertAutomationMessage({
    title,
    body: `${sentence}。系统按规则「${rule.name}」自动通知了 ${recipientLabel}。${payload.note ? ` 备注：${clip(payload.note, 160)}` : ''}`,
    recipientType,
    recipientId,
    priority,
    workspace,
    link,
    sourceEvent: event.event_type,
  });
  return { status: 'done', summary: `已通知 ${recipientLabel}：${sentence}` };
}

/** 订阅者入口：由 event-relay 对每条工作事件调用。 */
export function applyAutomationEvent({ event, workspaceId }) {
  if (!event || !workspaceId) return;
  const db = getDb();
  const rules = db.prepare('SELECT * FROM automation_rules WHERE enabled = 1 AND trigger_event = ? ORDER BY created_at ASC').all(event.event_type);
  if (rules.length === 0) return;
  const workspace = workspaceRow(workspaceId);
  if (!workspace) return;
  const people = loadPeople();
  for (const rule of rules) {
    // 只处理规则创建之后发生的事件；同一毫秒也按之后处理。
    if (String(event.created_at ?? '') < String(rule.created_at ?? '')) continue;
    const duplicate = db.prepare('SELECT 1 AS ok FROM automation_runs WHERE rule_id = ? AND event_id = ?').get(rule.id, event.id);
    if (duplicate) continue;
    const condition = parseJson(rule.condition_json, {});
    if (!conditionMatches(condition, event.payload ?? {})) continue;
    const sentence = eventSentence(event, workspace, people);
    try {
      const result = executeAction({ rule, event, workspace, people, sentence });
      recordRun({
        rule, event, workspaceId, workspaceTitle: workspace.title,
        status: result.status, summary: result.summary,
      });
    } catch (error) {
      recordRun({
        rule, event, workspaceId, workspaceTitle: workspace.title,
        status: 'failed', summary: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export const automationSubscriber = {
  id: 'automation-rules',
  label: '自动化规则',
  eventTypes: Object.keys(TRIGGERS),
  handle: ({ event, workspaceId }) => applyAutomationEvent({ event, workspaceId }),
};