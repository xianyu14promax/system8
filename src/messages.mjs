import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { loadPeople } from './auth.mjs';
import { workspaceRole } from './team.mjs';

/**
 * 消息中台：把散落的消息收进一个统一收件箱，而不是再造一套聊天表。
 *
 * 收件箱里每条都是「发给某人的一条可追溯消息」：
 * - 通知：成员主动发给个人 / 团队 / 全员的消息（message_hub_messages 落库）；
 * - 工作对话：可见工作里的 workspace_messages；
 * - 交接：可见工作里的 workspace_handoffs；
 * - 指令：可见工作里的 workspace_commands；
 * - 质量告警：数据质量规则最近一次运行失败；
 * - 系统事件：与当前身份相关的 workspace_events（审计/授权等，不做聊天记录）。
 *
 * 已读状态单独存 message_hub_reads，不反向修改来源表；来源对象删除后已读行自然失效。
 * 事件总线仍只做事件，不冒充消息；这里只是把事件作为「平台信号」渠道之一读出来。
 */

const TEAM_LABELS = {
  content: '内容团队',
  sales: '销售团队',
};

const COMMAND_LABELS = {
  'task.assign': '派发任务',
  'artifact.verify': '验收产物',
  'run.pause': '暂停运行',
  'run.resume': '继续运行',
  'collaboration.accept': '接受协作',
};

const EVENT_LABELS = {
  'token.issued': '令牌签发',
  'agent_client.authorized': '客户端授权',
  'agent_client.revoked': '客户端撤销',
  'workspace.created': '工作创建',
  'workspace.updated': '工作更新',
  'workspace.status': '工作状态变更',
  'workspace.shared': '共享范围变更',
  'workspace.submitted': '交付已提交',
  'workspace.accepted': '交付已验收',
  'workspace.closed': '工作已归档',
  'workspace.reopened': '工作已重新打开',
  'workspace.artifact.added': '产物更新',
  'delivery.submitted': '交付已提交',
  'delivery.revoked': '交付已撤回',
  'delivery.accepted': '交付已接受',
  'delivery.rejected': '交付已打回',
  'delivery.pending': '交付待定',
  'result.decided': '交付已判定',
  'artifact.registered': '产物已登记',
  'artifact.restored': '产物已恢复',
  'verification.completed': '独立验证完成',
  'command.resent': '指令重新投递',
  'command.acked': '指令已确认',
  'handoff.created': '交接已创建',
  'handoff.rejected': '交接已打回',
  'handoff.offered': '交接已发出',
  'handoff.accepted': '交接已接收',
  'assignment.created': '分工已派出',
  'assignment.assigned': '分工已改派',
  'assignment.updated': '分工已更新',
  'assignment.submitted': '分工已提交',
  'run.dispatched': '运行已派发',
  'run.completed': '运行已完成',
  'run.failed': '运行失败',
  'run.paused': '运行已暂停',
  'run.resumed': '运行已继续',
  'hermes.tool': 'Runtime 工具调用',
  'capability.installed': '能力安装',
  'capability.published': '能力发布',
  'member.created': '成员创建',
  'member.added': '成员加入',
  'member.removed': '成员移出',
  'contract.updated': '合同更新',
  'party.updated': '关系方更新',
};

const VISIBILITY_LABELS = { private: '仅自己', team: '团队', company: '全公司' };
const DECISION_LABELS = { accepted: '接受', rejected: '打回', pending: '待定' };

const CONTRACT_FIELD_LABELS = {
  title: '合同名称',
  status: '合同状态',
  fulfilment_status: '履行状态',
  start_date: '开始日期',
  end_date: '截止日期',
  is_signed: '签署状态',
  signee: '签约人',
  signed_on: '签订日期',
  signed_ip: '签订 IP',
  amended_from: '修订自',
};
const PARTY_FIELD_LABELS = {
  name: '名称',
  party_type: '对象类型',
  legal_type: '主体类型',
  group: '分组',
  territory: '区域',
  tax_id: '税号',
  owner_id: '负责人',
  disabled: '启用状态',
};
const CONTRACT_VALUE_LABELS = {
  status: { unsigned: '未签', active: '生效中', inactive: '已失效', cancelled: '已取消' },
  fulfilment_status: { 'n/a': '不适用', unfulfilled: '未履约', partially: '部分履约', fulfilled: '已履约', lapsed: '已逾期' },
};
const PARTY_VALUE_LABELS = {
  party_type: { customer: '客户', supplier: '供应商', both: '客户 + 供应商' },
  legal_type: { company: '公司', individual: '个人', partnership: '合伙' },
};

function fieldValueText(eventType, field, raw, people) {
  const empty = raw === '' || raw === null || raw === undefined;
  if (empty) return '空';
  const value = String(raw);
  if (eventType === 'contract.updated') {
    if (field === 'is_signed') return value === 'true' || value === '1' ? '已签' : '未签';
    const mapped = CONTRACT_VALUE_LABELS[field]?.[value];
    return mapped ?? clip(value, 40);
  }
  if (field === 'disabled') return value === 'true' || value === '1' ? '停用' : '启用';
  if (field === 'owner_id') return nameOf(people, value, value);
  const mapped = PARTY_VALUE_LABELS[field]?.[value];
  return mapped ?? clip(value, 40);
}

/** 字段级更新写成一句人话：履行状态 不适用 → 部分履约；截止日期 2026-12-31 → 2027-01-31。 */
function fieldChangeText(eventType, payload, people = []) {
  const labels = eventType === 'contract.updated' ? CONTRACT_FIELD_LABELS : PARTY_FIELD_LABELS;
  const field = String(payload.field ?? '');
  const label = labels[field] ?? (field || '内容');
  const fromRaw = payload.from ?? '';
  const toRaw = payload.to ?? '';
  const toText = fieldValueText(eventType, field, toRaw, people);
  if (String(fromRaw) === '') return `${label}设为 ${toText}`;
  const fromText = fieldValueText(eventType, field, fromRaw, people);
  if (String(toRaw) === '') return `${label}由 ${fromText} 清空`;
  return `${label} ${fromText} → ${toText}`;
}

/** 事件正文说人话：用事件里已有的人名与字段拼一句业务描述，不把 key=value 原文丢给界面。 */
function eventBody(row, payload, people = []) {
  const type = row.event_type;
  const who = (id, fallback = '成员') => nameOf(people, id, fallback);
  const actor = payload.actor_name || payload.actor || row.sender_name || '';
  const text = (key) => {
    const value = payload[key];
    return value != null && typeof value !== 'object' ? String(value).trim() : '';
  };
  if (type === 'token.issued') {
    const label = payload.label || payload.token_id || payload.after?.id || '访问令牌';
    const scopes = Array.isArray(payload.scopes) ? payload.scopes : [];
    return `签发令牌「${clip(label, 40)}」${scopes.length ? ` · ${scopes.length} 项权限` : ''}`;
  }
  if (type === 'agent_client.authorized') return `授权客户端 ${payload.client_key || row.recipient_id || ''} 接入`;
  if (type === 'agent_client.revoked') return `撤销客户端 ${payload.client_key || row.recipient_id || ''} 的授权`;
  if (type === 'workspace.shared') {
    return `${actor || '成员'} 把共享范围从「${VISIBILITY_LABELS[payload.before] ?? payload.before ?? '—'}」改为「${VISIBILITY_LABELS[payload.visibility] ?? payload.visibility ?? '—'}」`;
  }
  if (type === 'delivery.submitted' || type === 'workspace.submitted') {
    const vis = VISIBILITY_LABELS[payload.visibility] ?? payload.visibility ?? '';
    return `${actor || '提交人'} 提交了交付${payload.run_id ? ` ${payload.run_id}` : ''}${vis ? `，共享范围「${vis}」` : ''}`;
  }
  if (type === 'delivery.revoked') return `${actor || '提交人'} 撤回了这次交付，工作回到待提交`;
  if (type === 'delivery.accepted' || type === 'delivery.rejected' || type === 'delivery.pending' || type === 'result.decided') {
    const decision = payload.decision || '';
    const verb = decision === 'accepted' ? '接受' : decision === 'rejected' ? '打回' : '标记为待定';
    const note = text('note');
    return `${actor || '验收人'} ${verb}了这份交付${note ? `：${clip(note, 160)}` : ''}`;
  }
  if (type === 'member.added' || type === 'member.removed') {
    const roleLabels = { owner: '负责人', contributor: '参与人', reviewer: '评审人', observer: '观察者' };
    const target = who(payload.person_id || row.recipient_id, '成员');
    const role = roleLabels[payload.after ?? payload.role ?? ''] ?? '参与人';
    return type === 'member.added'
      ? `${actor || '成员'} 把 ${target} 加为${role}`
      : `${actor || '成员'} 把 ${target} 移出了参与人`;
  }
  if (type === 'workspace.closed') return `${actor || '验收人'} 验收通过并归档了这件工作`;
  if (type === 'workspace.reopened') return `${actor || '验收人'} 把交付打回，工作重新打开继续处理`;
  if (type === 'artifact.registered') {
    return `${actor || '成员'} 登记了产物「${clip(payload.name || payload.artifact_id || '未命名', 40)}」${payload.version ? ` v${payload.version}` : ''}`;
  }
  if (type === 'artifact.restored') return `${actor || '成员'} 把产物恢复到旧版本${payload.from_version ? ` v${payload.from_version}` : ''}`;
  if (type === 'verification.completed') {
    const verdict = payload.verdict || payload.status || payload.result || '已出结论';
    const note = text('summary') || text('note');
    return `独立验证完成：${verdict}${note ? ` · ${clip(note, 120)}` : ''}`;
  }
  if (type === 'hermes.tool') {
    const tool = text('tool') || text('tool_name') || text('name');
    return `${actor ? `${actor} 的本地 Runtime ` : '本地 Runtime '}调用了工具${tool ? ` ${tool}` : ''}`;
  }
  if (type.startsWith('run.')) return `${actor || 'Runtime'} 触发了运行事件（${EVENT_LABELS[type] ?? type}）`;
  if (type === 'assignment.created') {
    const assignee = who(payload.assignee_id || row.recipient_id, '成员');
    const title = text('title');
    const due = text('due_at');
    return `${actor || '成员'} 给 ${assignee} 派了分工${title ? `「${clip(title, 60)}」` : ''}${due ? `，截止 ${due}` : ''}`;
  }
  if (type === 'assignment.assigned') {
    return `${actor || '成员'} 把一项分工改派给了 ${who(payload.assignee_id || row.recipient_id)}`;
  }
  if (type === 'assignment.updated') {
    const title = text('title') || text('assignment_title') || '分工';
    const status = payload.after?.status ?? '';
    if (status === 'working') return `${actor || '成员'} 开始做「${clip(title, 60)}」`;
    if (status === 'open') return `${actor || '成员'} 把「${clip(title, 60)}」放回待开始`;
    return `${actor || '成员'} 更新了分工「${clip(title, 60)}」`;
  }
  if (type === 'assignment.submitted') return `${actor || '成员'} 提交了分工，等待对方接收`;
  if (type === 'handoff.created') {
    const artifact = text('artifact_name') || '产物';
    const version = payload.artifact_version ? ` v${payload.artifact_version}` : '';
    const note = text('note');
    return `${actor || '成员'} 把「${clip(artifact, 40)}${version}」交给 ${who(payload.to || row.recipient_id)}${note ? `：${clip(note, 100)}` : ''}`;
  }
  if (type === 'handoff.accepted') return `${actor || '接收人'} 接收了交接`;
  if (type === 'handoff.rejected') {
    const reason = text('reject_reason');
    return `${actor || '接收人'} 打回了交接${reason ? `：${clip(reason, 100)}` : ''}`;
  }
  if (type.startsWith('handoff.')) return `${actor || '成员'} ${EVENT_LABELS[type] ?? '更新了交接'}`;
  if (type === 'contract.updated' || type === 'party.updated') {
    return `${actor || '成员'} 修改了 ${fieldChangeText(type, payload, people)}`;
  }
  const message = clip(payload.message ?? payload.title ?? payload.reason ?? payload.summary ?? '', 240);
  if (message) return message;
  const label = EVENT_LABELS[type];
  if (label) return actor ? `${actor} · ${label}` : label;
  return '系统事件';
}

const DELIVERY_LABELS = {
  pending: '待投递',
  delivered: '已送达',
  acked: '已确认',
  expired: '已过期',
  failed: '失败',
};

const HANDOFF_LABELS = {
  offered: '待接收',
  accepted: '已接收',
  rejected: '已退回',
  pending: '待处理',
};

export const HUB_CHANNELS = [
  { key: 'notice', label: '通知', group: 'message' },
  { key: 'conversation', label: '工作对话', group: 'message' },
  { key: 'handoff', label: '交接', group: 'message' },
  { key: 'command', label: '指令', group: 'message' },
  { key: 'alert', label: '质量告警', group: 'signal' },
  { key: 'event', label: '系统事件', group: 'signal' },
];

const CHANNEL_KEYS = new Set(HUB_CHANNELS.map((channel) => channel.key));
const RECIPIENT_TYPES = new Set(['person', 'team', 'company']);
const MESSAGE_KINDS = new Set(['notice', 'task']);
const PRIORITIES = new Set(['low', 'normal', 'high']);

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return `hmsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function clip(value, max = 400) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if ([...raw].length <= max) return raw;
  return `${[...raw].slice(0, max - 1).join('')}…`;
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value ?? '');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function tableExists(name) {
  try {
    return Boolean(getDb().prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

function teamLabel(team) {
  if (!team) return '未分组';
  return TEAM_LABELS[team] ?? team;
}

function personOf(people, id) {
  return people.find((person) => person.id === id) ?? null;
}

function nameOf(people, id, fallback = '') {
  return personOf(people, id)?.name ?? (fallback || id || '未知');
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS message_hub_messages (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'notice',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      recipient_type TEXT NOT NULL,
      recipient_id TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_hub_created ON message_hub_messages(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_message_hub_sender ON message_hub_messages(sender_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS message_hub_reads (
      message_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (message_id, person_id)
    );
    CREATE INDEX IF NOT EXISTS idx_message_hub_reads_person ON message_hub_reads(person_id);
  `);
  // 增量列：自动化通知等系统消息可以携带来源工作与跳转链接；旧库按需补列。
  const columns = new Set(getDb().prepare('PRAGMA table_info(message_hub_messages)').all().map((column) => column.name));
  if (!columns.has('sender_type')) getDb().exec("ALTER TABLE message_hub_messages ADD COLUMN sender_type TEXT NOT NULL DEFAULT 'person'");
  if (!columns.has('workspace_id')) getDb().exec("ALTER TABLE message_hub_messages ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''");
  if (!columns.has('workspace_title')) getDb().exec("ALTER TABLE message_hub_messages ADD COLUMN workspace_title TEXT NOT NULL DEFAULT ''");
  if (!columns.has('link')) getDb().exec("ALTER TABLE message_hub_messages ADD COLUMN link TEXT NOT NULL DEFAULT ''");
  if (!columns.has('source_event')) getDb().exec("ALTER TABLE message_hub_messages ADD COLUMN source_event TEXT NOT NULL DEFAULT ''");
}

function recipientLabelOf(people, row) {
  if (row.recipient_type === 'person') return nameOf(people, row.recipient_id, row.recipient_id);
  if (row.recipient_type === 'team') return teamLabel(row.recipient_id);
  return '全员';
}

function makeItem(input) {
  return {
    id: input.id,
    channel: input.channel,
    kind: input.kind ?? input.channel,
    title: input.title,
    body: input.body,
    sender: {
      type: input.sender_type ?? 'system',
      id: input.sender_id ?? '',
      name: input.sender_name ?? 'System8',
    },
    recipient: {
      type: input.recipient_type ?? 'company',
      id: input.recipient_id ?? '',
      name: input.recipient_name ?? '全员',
    },
    workspace_id: input.workspace_id ?? '',
    workspace_title: input.workspace_title ?? '',
    priority: input.priority ?? 'normal',
    state: input.state ?? '',
    link: input.link ?? '',
    created_at: input.created_at,
    read: Boolean(input.read),
    is_sent: Boolean(input.is_sent),
    bucket: input.bucket ?? 'fyi',
    action_label: input.action_label ?? '',
    source_event: input.source_event ?? '',
  };
}

/** 体验分层：一条消息要么需要你动手，要么只需要知道。 */
function classifyItem(item, person) {
  if (item.is_sent) return { bucket: 'fyi', action_label: '' };
  if (item.channel === 'alert') return { bucket: 'action', action_label: '去处理告警' };
  if (item.channel === 'handoff') {
    const pendingForMe = item.state === '待确认' && item.recipient.type === 'person' && item.recipient.id === person.id;
    if (pendingForMe) return { bucket: 'action', action_label: '去确认交接' };
  }
  if (item.channel === 'command' && ['失败', '已过期'].includes(item.state)) {
    return { bucket: 'action', action_label: '去处理指令' };
  }
  if (item.channel === 'notice') {
    if (item.kind === 'task') return { bucket: 'action', action_label: '去处理任务' };
    if (item.sender.type === 'system') {
      const sourceEvent = item.source_event || '';
      const isAssignCreated = sourceEvent === 'assignment.created' || (!sourceEvent && item.title.startsWith('分工已派出'));
      const isRejected = sourceEvent === 'delivery.rejected' || (!sourceEvent && item.title.startsWith('交付被打回'));
      const isRunFailed = sourceEvent === 'run.failed' || (!sourceEvent && item.title.startsWith('运行失败'));
      const isSubmitted = sourceEvent === 'delivery.submitted' || sourceEvent === 'workspace.submitted' || (!sourceEvent && item.title.startsWith('交付已提交'));
      if (isAssignCreated) {
        // 这条分工如果已经被完成/验收，原来的派出通知就只是历史记录，不再占「要你处理」。
        if (item.workspace_id && person.id) {
          const live = Number(getDb().prepare(
            "SELECT COUNT(*) AS n FROM assignments WHERE workspace_id = ? AND assignee_id = ? AND status IN ('open', 'working')",
          ).get(item.workspace_id, person.id)?.n ?? 0);
          if (live === 0) return { bucket: 'fyi', action_label: '' };
        }
        return { bucket: 'action', action_label: '去处理分工' };
      }
      if (isRejected) return { bucket: 'action', action_label: '去看打回原因' };
      if (isRunFailed) return { bucket: 'action', action_label: '去看失败原因' };
      if (isSubmitted) {
        const myName = person.name || person.id;
        // 自己提交的交付只需知道；同团队其他成员收到的才是待验收，验收完就回到「只需知道」。
        if (item.body.startsWith(`${myName} `)) return { bucket: 'fyi', action_label: '' };
        if (item.workspace_id) {
          const status = getDb().prepare('SELECT status FROM workspaces WHERE id = ?').get(item.workspace_id)?.status;
          if (status && status !== 'submitted') return { bucket: 'fyi', action_label: '' };
        }
        return { bucket: 'action', action_label: '去验收交付' };
      }
    }
  }
  return { bucket: 'fyi', action_label: '' };
}

function hubItem(people, row, { sent = false, read = false } = {}) {
  return makeItem({
    id: `hub:${row.id}`,
    channel: 'notice',
    kind: row.kind,
    title: row.title,
    body: row.body,
    sender_type: row.sender_type || (row.sender_id === 'system' ? 'system' : 'person'),
    sender_id: row.sender_id,
    sender_name: row.sender_name,
    recipient_type: row.recipient_type,
    recipient_id: row.recipient_id,
    recipient_name: recipientLabelOf(people, row),
    workspace_id: row.workspace_id || '',
    workspace_title: row.workspace_title || '',
    priority: row.priority,
    link: row.link || '',
    source_event: row.source_event || '',
    created_at: row.created_at,
    read: sent ? true : read,
    is_sent: sent,
  });
}

function visibleWorkspaces(personId) {
  if (!tableExists('workspaces')) return new Map();
  const rows = getDb().prepare('SELECT id, title, person_id, visibility FROM workspaces ORDER BY created_at DESC').all();
  const map = new Map();
  for (const row of rows) {
    if (workspaceRole(personId, row.id) !== null) map.set(row.id, row);
  }
  return map;
}

/** 收件箱：按当前身份聚合所有可见消息，按时间倒序。 */
function collectInbox(person, people, readSet, workspaceMap) {
  const db = getDb();
  const items = [];
  // 自动通知已经替同一条事件发过通知时，不再在「系统事件」里重复显示一遍。
  const notifiedEventIds = new Set();
  if (tableExists('automation_runs')) {
    try {
      const rows = db.prepare(`
        SELECT DISTINCT r.event_id AS event_id
        FROM automation_runs r
        WHERE r.status = 'done' AND r.action_type LIKE 'notify_%' AND r.event_id <> ''
      `).all();
      for (const row of rows) {
        if (row.event_id) notifiedEventIds.add(row.event_id);
      }
    } catch {
      /* 旧库没有自动化运行表时忽略 */
    }
  }

  // 1. 成员通知（消息中台自有消息）
  if (tableExists('message_hub_messages')) {
    const rows = db.prepare('SELECT * FROM message_hub_messages ORDER BY created_at DESC LIMIT 300').all();
    for (const row of rows) {
      const mine = row.sender_id === person.id;
      const directToMe = row.recipient_type === 'person' && row.recipient_id === person.id;
      if (mine && !directToMe) continue;
      let addressed = false;
      if (row.recipient_type === 'person') addressed = row.recipient_id === person.id;
      else if (row.recipient_type === 'team') addressed = Boolean(person.team) && row.recipient_id === person.team;
      else if (row.recipient_type === 'company') addressed = true;
      if (!addressed) continue;
      items.push(hubItem(people, row, { read: readSet.has(`hub:${row.id}`) }));
    }
  }

  // 2. 工作对话：可见工作里的交流记录
  if (workspaceMap.size > 0 && tableExists('workspace_messages')) {
    const rows = db.prepare('SELECT * FROM workspace_messages ORDER BY created_at DESC LIMIT 250').all();
    for (const row of rows) {
      const ws = workspaceMap.get(row.workspace_id);
      if (!ws) continue;
      const content = clip(row.content, 600);
      if (!content) continue;
      const fromPerson = row.role === 'user';
      const senderName = fromPerson
        ? nameOf(people, ws.person_id, '成员')
        : row.role === 'system'
          ? 'System8'
          : 'Agent';
      items.push(makeItem({
        id: `conv:${row.id}`,
        channel: 'conversation',
        kind: row.kind ?? 'message',
        title: ws.title,
        body: content,
        sender_type: fromPerson ? 'person' : row.role === 'system' ? 'system' : 'agent',
        sender_id: fromPerson ? ws.person_id : '',
        sender_name: senderName,
        recipient_type: 'workspace',
        recipient_id: ws.id,
        recipient_name: '工作',
        workspace_id: ws.id,
        workspace_title: ws.title,
        link: `/work/${ws.id}`,
        created_at: row.created_at,
        read: readSet.has(`conv:${row.id}`),
      }));
    }
  }

  // 3. 交接
  if (workspaceMap.size > 0 && tableExists('workspace_handoffs')) {
    const rows = db.prepare('SELECT * FROM workspace_handoffs ORDER BY created_at DESC LIMIT 120').all();
    for (const row of rows) {
      const ws = workspaceMap.get(row.workspace_id);
      if (!ws) continue;
      const reason = clip(row.reason || '', 240);
      items.push(makeItem({
        id: `handoff:${row.id}`,
        channel: 'handoff',
        kind: 'handoff',
        title: reason ? `交接 · ${clip(reason, 26)}` : '产物交接',
        body: reason || `${row.from_agent_id || '上游'} 把产物交给 ${row.to_agent_id || '下游'}`,
        sender_type: 'agent',
        sender_id: row.from_agent_id ?? '',
        sender_name: row.from_agent_id || '上游 Agent',
        recipient_type: 'agent',
        recipient_id: row.to_agent_id ?? '',
        recipient_name: row.to_agent_id || '下游 Agent',
        workspace_id: ws.id,
        workspace_title: ws.title,
        state: HANDOFF_LABELS[row.state] ?? row.state ?? '',
        link: `/work/${ws.id}?tab=collab`,
        created_at: row.created_at,
        read: readSet.has(`handoff:${row.id}`),
      }));
    }
  }

  // 3b. 团队交接单：成员之间的产物转手（team.mjs 的 handoffs）
  if (workspaceMap.size > 0 && tableExists('handoffs')) {
    const rows = db.prepare('SELECT * FROM handoffs ORDER BY created_at DESC LIMIT 120').all();
    const statusLabels = { pending: '待确认', accepted: '已接收', rejected: '已退回' };
    for (const row of rows) {
      const ws = workspaceMap.get(row.workspace_id);
      if (!ws) continue;
      const note = clip(row.note || '', 240);
      const fromName = nameOf(people, row.from_person, '成员');
      const toName = nameOf(people, row.to_person, '成员');
      items.push(makeItem({
        id: `teamhandoff:${row.id}`,
        channel: 'handoff',
        kind: 'team-handoff',
        title: note ? `团队交接 · ${clip(note, 26)}` : '团队交接',
        body: note || `${fromName} 把产物版本 ${row.artifact_version_id || '—'} 交给 ${toName}`,
        sender_type: 'person',
        sender_id: row.from_person ?? '',
        sender_name: fromName,
        recipient_type: 'person',
        recipient_id: row.to_person ?? '',
        recipient_name: toName,
        workspace_id: ws.id,
        workspace_title: ws.title,
        state: statusLabels[row.status] ?? row.status ?? '',
        link: `/work/${ws.id}?tab=handoffs`,
        created_at: row.created_at,
        read: readSet.has(`teamhandoff:${row.id}`),
      }));
    }
  }

  // 4. Agent 指令（只读投递状态，不冒充对话）
  if (workspaceMap.size > 0 && tableExists('workspace_commands')) {
    const rows = db.prepare('SELECT * FROM workspace_commands ORDER BY created_at DESC LIMIT 120').all();
    for (const row of rows) {
      const ws = workspaceMap.get(row.workspace_id);
      if (!ws) continue;
      const payload = parseJson(row.payload_json, {});
      const note = clip(payload.note ?? payload.task ?? payload.reason ?? payload.instruction ?? '', 240);
      const label = COMMAND_LABELS[row.command_type] ?? row.command_type;
      const recipientName = row.recipient_name || row.recipient_id || row.recipient_type || 'Agent';
      const state = DELIVERY_LABELS[row.delivery_status] ?? row.delivery_status ?? '';
      items.push(makeItem({
        id: `cmd:${row.id}`,
        channel: 'command',
        kind: row.command_type,
        title: `指令 · ${label} → ${recipientName}`,
        body: note || `${row.sender_name || '成员'} 向 ${recipientName} 发出「${label}」`,
        sender_type: row.sender_type ?? 'person',
        sender_id: row.sender_id ?? '',
        sender_name: row.sender_name || nameOf(people, row.sender_id, '成员'),
        recipient_type: row.recipient_type ?? 'agent',
        recipient_id: row.recipient_id ?? '',
        recipient_name: recipientName,
        workspace_id: ws.id,
        workspace_title: ws.title,
        state,
        priority: row.delivery_status === 'expired' || row.delivery_status === 'failed' ? 'high' : 'normal',
        link: `/work/${ws.id}?tab=collab`,
        created_at: row.created_at,
        read: readSet.has(`cmd:${row.id}`),
      }));
    }
  }

  // 5. 质量告警：每条规则只看最近一次运行，失败才提醒；恢复通过后自然消失。
  if (tableExists('data_quality_runs') && tableExists('data_quality_rules')) {
    const rows = db.prepare(`
      SELECT r.id, r.rule_id, r.status, r.detail, r.observed, r.ran_at, r.triggered_by,
             q.name AS rule_name, q.target_type, q.target_id
      FROM data_quality_runs r
      LEFT JOIN data_quality_rules q ON q.id = r.rule_id
      ORDER BY r.ran_at DESC, r.rowid DESC
      LIMIT 400
    `).all();
    const seenRules = new Set();
    for (const row of rows) {
      if (seenRules.has(row.rule_id)) continue;
      seenRules.add(row.rule_id);
      if (row.status !== 'fail') continue;
      const ruleName = row.rule_name || row.rule_id;
      const detail = clip(row.detail || '规则未通过', 300);
      items.push(makeItem({
        id: `alert:${row.id}`,
        channel: 'alert',
        kind: row.target_type || 'quality',
        title: `质量告警 · 未通过：${ruleName}`,
        body: `${detail}${row.observed ? `（观测值 ${row.observed}）` : ''}`,
        sender_type: 'system',
        sender_id: '',
        sender_name: '数据质量',
        recipient_type: 'company',
        recipient_id: '',
        recipient_name: '全员',
        state: '未通过',
        priority: 'high',
        link: '/data',
        created_at: row.ran_at,
        read: readSet.has(`alert:${row.id}`),
      }));
    }
  }

  // 6. 系统事件：只收跟当前身份或可见工作相关的事件，按事件类型给中文标题。
  if (tableExists('workspace_events')) {
    const rows = db.prepare('SELECT * FROM workspace_events ORDER BY seq DESC LIMIT 200').all();
    // 合同 / 关系方的字段级更新：同一次保存会为每个字段各写一条事件，这里按「对象 + 保存时间」合成一条，正文列出改了哪几项。
    const contractTitles = new Map();
    if (tableExists('contracts')) {
      for (const row of db.prepare('SELECT id, title FROM contracts').all()) contractTitles.set(row.id, row.title || row.id);
    }
    const partyNames = new Map();
    if (tableExists('parties')) {
      for (const row of db.prepare('SELECT id, name FROM parties').all()) partyNames.set(row.id, row.name || row.id);
    }
    const fieldGroups = new Map();
    for (const row of rows) {
      // Runtime 的工具调用日志属于执行明细，留在工作详情里看；不塞进消息中台当消息。
      if (row.event_type === 'hermes.tool') continue;
      if (notifiedEventIds.has(row.id)) continue;
      if (row.workspace_id) {
        if (!workspaceMap.has(row.workspace_id)) continue;
      } else {
        const mine = row.sender_id === person.id
          || row.recipient_id === person.id
          || (row.recipient_type === 'team' && row.recipient_id === person.team);
        if (!mine) continue;
      }
      const payload = parseJson(row.payload_json, {});
      if (row.event_type === 'contract.updated' || row.event_type === 'party.updated') {
        const isContract = row.event_type === 'contract.updated';
        const objectId = String(isContract ? payload.contract_id ?? '' : payload.party_id ?? '');
        if (objectId) {
          const key = `${row.event_type}|${objectId}|${row.created_at || ''}`;
          let group = fieldGroups.get(key);
          if (!group) {
            group = { event_type: row.event_type, objectId, rows: [], payloads: [] };
            fieldGroups.set(key, group);
          }
          group.rows.push(row);
          group.payloads.push(payload);
          continue;
        }
      }
      const ws = row.workspace_id ? workspaceMap.get(row.workspace_id) : null;
      const body = eventBody(row, payload, people);
      let link = '/audit';
      if (row.event_type.startsWith('token.')) link = '/identity';
      else if (row.event_type.startsWith('agent_client.')) link = '/agents';
      else if (ws) link = `/work/${ws.id}`;
      items.push(makeItem({
        id: `event:${row.id}`,
        channel: 'event',
        kind: row.event_type,
        title: EVENT_LABELS[row.event_type] ?? row.event_type,
        body,
        sender_type: row.sender_id ? 'person' : 'system',
        sender_id: row.sender_id ?? '',
        sender_name: row.sender_name || 'System8',
        recipient_type: ws ? 'workspace' : 'system',
        recipient_id: ws?.id ?? '',
        recipient_name: ws ? ws.title : '系统',
        workspace_id: ws?.id ?? '',
        workspace_title: ws?.title ?? '',
        state: '',
        link,
        created_at: row.created_at,
        read: readSet.has(`event:${row.id}`),
      }));
    }
    for (const group of fieldGroups.values()) {
      const first = group.rows[0];
      const isContract = group.event_type === 'contract.updated';
      const memberIds = group.rows.map((row) => `event:${row.id}`);
      const actor = String(group.payloads[0].actor_name ?? group.payloads[0].actor ?? '').trim()
        || first.sender_name
        || (first.sender_id ? nameOf(people, first.sender_id, first.sender_id) : '');
      const objectName = isContract
        ? contractTitles.get(group.objectId) ?? ''
        : partyNames.get(group.objectId) ?? '';
      const changes = group.payloads.map((payload) => fieldChangeText(group.event_type, payload, people));
      const count = group.payloads.length;
      const fallbackSubject = isContract ? '一份合同' : '一个关系方';
      const subject = isContract
        ? (objectName ? `合同《${clip(objectName, 40)}》` : fallbackSubject)
        : (objectName ? `关系方「${clip(objectName, 24)}」` : fallbackSubject);
      const title = count > 1 ? `${subject}更新了 ${count} 项` : `${subject}有更新`;
      const body = `${actor || '成员'} 修改了 ${changes.join('；')}`;
      const item = makeItem({
        id: memberIds[0],
        channel: 'event',
        kind: group.event_type,
        title,
        body,
        sender_type: first.sender_id ? 'person' : 'system',
        sender_id: first.sender_id ?? '',
        sender_name: actor || first.sender_name || 'System8',
        recipient_type: 'system',
        recipient_id: '',
        recipient_name: '系统',
        workspace_id: '',
        workspace_title: '',
        state: '',
        link: isContract ? '/collab/contracts' : '/collab/parties',
        created_at: first.created_at,
        read: memberIds.every((id) => readSet.has(id)),
      });
      item.member_ids = memberIds;
      items.push(item);
    }
  }

  // 团队交接单本身已经带上实时状态；同一条交接的自动化「交接已发起」通知不再重复出现。
  const teamHandoffTimes = items
    .filter((item) => item.channel === 'handoff' && item.kind === 'team-handoff')
    .map((item) => ({ workspace_id: item.workspace_id, at: Date.parse(item.created_at) }));
  const visible = items.filter((item) => {
    if (item.channel !== 'notice' || item.sender?.type !== 'system' || !item.title.startsWith('交接已发起')) return true;
    const at = Date.parse(item.created_at);
    return !teamHandoffTimes.some((handoff) => handoff.workspace_id === item.workspace_id && Math.abs(handoff.at - at) < 10_000);
  });
  for (const item of visible) Object.assign(item, classifyItem(item, person));
  return visible.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

function collectSent(person, people) {
  if (!tableExists('message_hub_messages')) return [];
  const db = getDb();
  const rows = db.prepare('SELECT * FROM message_hub_messages WHERE sender_id = ? ORDER BY created_at DESC LIMIT 200').all(person.id);
  const counts = new Map();
  if (tableExists('message_hub_reads')) {
    for (const row of db.prepare('SELECT message_id, COUNT(*) AS n FROM message_hub_reads WHERE person_id <> ? GROUP BY message_id').all(person.id)) {
      counts.set(row.message_id, row.n);
    }
  }
  return rows.map((row) => {
    const item = hubItem(people, row, { sent: true });
    item.read_count = counts.get(`hub:${row.id}`) ?? 0;
    return item;
  });
}

function normalizeQuery(value) {
  return String(value ?? '').trim().toLowerCase();
}

function matchesText(item, q) {
  if (!q) return true;
  const haystack = [
    item.title,
    item.body,
    item.sender.name,
    item.recipient.name,
    item.workspace_title,
    item.state,
  ].join(' ').toLowerCase();
  return haystack.includes(q);
}

export function hubUnreadCount(personId) {
  const people = loadPeople();
  const person = personOf(people, personId);
  if (!person) return { unread: 0, total: 0, action: 0, action_unread: 0 };
  const db = getDb();
  const readSet = new Set(
    db.prepare('SELECT message_id FROM message_hub_reads WHERE person_id = ?').all(person.id).map((row) => row.message_id),
  );
  const items = collectInbox(person, people, readSet, visibleWorkspaces(person.id));
  const unread = items.filter((item) => !item.read).length;
  return {
    unread,
    total: items.length,
    action: items.filter((item) => item.bucket === 'action').length,
    action_unread: items.filter((item) => item.bucket === 'action' && !item.read).length,
  };
}

export function listHubMessages(personId, options = {}) {
  const people = loadPeople();
  const person = personOf(people, personId);
  if (!person) throw fail(401, 'UNAUTHORIZED', '请先登录');
  const db = getDb();
  const box = String(options.box ?? 'inbox') === 'sent' ? 'sent' : 'inbox';
  const readSet = new Set(
    db.prepare('SELECT message_id FROM message_hub_reads WHERE person_id = ?').all(person.id).map((row) => row.message_id),
  );
  const inbox = collectInbox(person, people, readSet, visibleWorkspaces(person.id));
  const channels = HUB_CHANNELS.map((channel) => {
    const rows = inbox.filter((item) => item.channel === channel.key);
    return {
      ...channel,
      count: rows.length,
      unread: rows.filter((item) => !item.read).length,
    };
  });
  const counts = {
    total: inbox.length,
    unread: inbox.filter((item) => !item.read).length,
    action: inbox.filter((item) => item.bucket === 'action').length,
    action_unread: inbox.filter((item) => item.bucket === 'action' && !item.read).length,
    sent: tableExists('message_hub_messages')
      ? db.prepare('SELECT COUNT(*) AS n FROM message_hub_messages WHERE sender_id = ?').get(person.id).n
      : 0,
  };

  if (box === 'sent') {
    const q = normalizeQuery(options.q);
    const items = collectSent(person, people).filter((item) => matchesText(item, q));
    return {
      box,
      items: items.slice(0, 200),
      total: items.length,
      counts,
      channels,
    };
  }

  const channel = String(options.channel ?? '').trim();
  if (channel && !CHANNEL_KEYS.has(channel)) throw fail(400, 'CHANNEL_INVALID', `未知消息渠道：${channel}`);
  const bucket = String(options.bucket ?? '').trim();
  if (bucket && !['action', 'fyi'].includes(bucket)) throw fail(400, 'BUCKET_INVALID', `未知消息分组：${bucket}`);
  const unreadOnly = options.unread === true || options.unread === '1' || options.unread === 'true';
  const q = normalizeQuery(options.q);
  const filtered = inbox.filter((item) => {
    if (channel && item.channel !== channel) return false;
    if (bucket && item.bucket !== bucket) return false;
    if (unreadOnly && item.read) return false;
    return matchesText(item, q);
  });
  const limitRaw = Number(options.limit ?? 120);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 300) : 120;
  return {
    box,
    items: filtered.slice(0, limit),
    total: filtered.length,
    counts,
    channels,
  };
}

export function createHubMessage(actor, input = {}) {
  const people = loadPeople();
  const current = personOf(people, actor.id);
  if (!current) throw fail(401, 'UNAUTHORIZED', '请先登录');
  const canPublish = Array.isArray(current.scopes) && current.scopes.includes('capability:publish');

  const kind = String(input.kind ?? 'notice').trim() || 'notice';
  if (!MESSAGE_KINDS.has(kind)) throw fail(400, 'KIND_INVALID', '消息类型只能是通知或任务');
  const priority = String(input.priority ?? 'normal').trim() || 'normal';
  if (!PRIORITIES.has(priority)) throw fail(400, 'PRIORITY_INVALID', '优先级不合法');
  const title = String(input.title ?? '').trim();
  if (!title) throw fail(400, 'TITLE_REQUIRED', '标题不能为空');
  if ([...title].length > 80) throw fail(400, 'TITLE_TOO_LONG', '标题不能超过 80 字');
  const body = String(input.body ?? '').trim();
  if (!body) throw fail(400, 'BODY_REQUIRED', '正文不能为空');
  if ([...body].length > 2000) throw fail(400, 'BODY_TOO_LONG', '正文不能超过 2000 字');

  const recipientType = String(input.recipient_type ?? '').trim();
  if (!RECIPIENT_TYPES.has(recipientType)) throw fail(400, 'RECIPIENT_TYPE_INVALID', '接收范围只能是成员、团队或全员');
  let recipientId = String(input.recipient_id ?? '').trim();
  if (recipientType === 'person') {
    const target = personOf(people, recipientId);
    if (!target) throw fail(404, 'RECIPIENT_NOT_FOUND', '接收成员不存在');
  } else if (recipientType === 'team') {
    const teams = new Set(people.map((person) => person.team).filter(Boolean));
    if (!recipientId || !teams.has(recipientId)) throw fail(400, 'TEAM_INVALID', '请选择已有团队');
    if (recipientId !== current.team && !canPublish) {
      throw fail(403, 'TEAM_FORBIDDEN', '只能发给自己所在的团队');
    }
  } else {
    recipientId = '';
    if (!canPublish) throw fail(403, 'COMPANY_FORBIDDEN', '只有发布者可以向全员发送消息');
  }

  const row = {
    id: newId(),
    kind,
    title,
    body,
    sender_id: current.id,
    sender_name: current.name || current.id,
    recipient_type: recipientType,
    recipient_id: recipientId,
    priority,
    created_at: nowIso(),
  };
  getDb().prepare(`
    INSERT INTO message_hub_messages (id, kind, title, body, sender_id, sender_name, recipient_type, recipient_id, priority, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.kind, row.title, row.body, row.sender_id, row.sender_name,
    row.recipient_type, row.recipient_id, row.priority, row.created_at,
  );
  const item = hubItem(people, row, { sent: true });
  return { item, recipient_name: recipientLabelOf(people, row) };
}

export function markHubMessageRead(personId, messageId, read = true) {
  const raw = String(messageId ?? '').trim();
  if (!raw) throw fail(400, 'MESSAGE_ID_REQUIRED', '缺少消息编号');
  const people = loadPeople();
  const person = personOf(people, personId);
  if (!person) throw fail(401, 'UNAUTHORIZED', '请先登录');
  const db = getDb();
  const readSet = new Set(
    db.prepare('SELECT message_id FROM message_hub_reads WHERE person_id = ?').all(person.id).map((row) => row.message_id),
  );
  const inbox = collectInbox(person, people, readSet, visibleWorkspaces(person.id));
  const target = inbox.find((item) => item.id === raw || (Array.isArray(item.member_ids) && item.member_ids.includes(raw)));
  if (!target) {
    throw fail(404, 'MESSAGE_NOT_FOUND', '消息不存在，或不在当前身份的收件箱里');
  }
  // 合并展示的字段更新一条含多个底层事件：标记时把它们一起标掉，避免读完又冒出来。
  const targets = Array.isArray(target.member_ids) && target.member_ids.length > 0 ? target.member_ids : [target.id];
  if (read) {
    const upsert = db.prepare(`
      INSERT INTO message_hub_reads (message_id, person_id, read_at) VALUES (?, ?, ?)
      ON CONFLICT(message_id, person_id) DO UPDATE SET read_at = excluded.read_at
    `);
    for (const id of targets) upsert.run(id, person.id, nowIso());
  } else {
    const remove = db.prepare('DELETE FROM message_hub_reads WHERE message_id = ? AND person_id = ?');
    for (const id of targets) remove.run(id, person.id);
  }
  return { id: target.id, read: Boolean(read) };
}

export function markAllHubMessagesRead(personId, { channel = '', bucket = '' } = {}) {
  const people = loadPeople();
  const person = personOf(people, personId);
  if (!person) throw fail(401, 'UNAUTHORIZED', '请先登录');
  const key = String(channel ?? '').trim();
  if (key && !CHANNEL_KEYS.has(key)) throw fail(400, 'CHANNEL_INVALID', `未知消息渠道：${key}`);
  const bucketKey = String(bucket ?? '').trim();
  if (bucketKey && !['action', 'fyi'].includes(bucketKey)) throw fail(400, 'BUCKET_INVALID', `未知消息分组：${bucketKey}`);
  const db = getDb();
  const readSet = new Set(
    db.prepare('SELECT message_id FROM message_hub_reads WHERE person_id = ?').all(person.id).map((row) => row.message_id),
  );
  const inbox = collectInbox(person, people, readSet, visibleWorkspaces(person.id));
  const targets = inbox.filter((item) => !item.read && (!key || item.channel === key) && (!bucketKey || item.bucket === bucketKey));
  const at = nowIso();
  const insert = db.prepare(`
    INSERT INTO message_hub_reads (message_id, person_id, read_at) VALUES (?, ?, ?)
    ON CONFLICT(message_id, person_id) DO UPDATE SET read_at = excluded.read_at
  `);
  for (const item of targets) {
    const ids = Array.isArray(item.member_ids) && item.member_ids.length > 0 ? item.member_ids : [item.id];
    for (const id of ids) insert.run(id, person.id, at);
  }
  const remaining = inbox.filter((item) => !item.read && (!key || item.channel === key) && (!bucketKey || item.bucket === bucketKey)).length - targets.length;
  return {
    updated: targets.length,
    unread: remaining,
  };
}