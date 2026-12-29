import { getDb } from './store.mjs';
import { listWorkspaces } from './workspaces.mjs';
import { listSubscriptions, listConsumerErrors } from './event-relay.mjs';
import { consumerState } from './events.mjs';
import { loadPeople } from './auth.mjs';

/**
 * Agent 消息中台：只读聚合 Agent 与系统/人/其他 Agent 之间的消息信封，不新建消息总表。
 *
 * 来源仍是三张事实表：
 * - workspace_commands：人/系统 → Agent 的指令（pending / delivered / acked / expired / failed）；
 * - workspace_handoffs：Agent → Agent 的产物交接（offered / accepted / finished / rejected）；
 * - workspace_events：系统/平台 → 工作或 Agent 的事件（published，带订阅位点与 lag）。
 *
 * 可见范围跟工作一致（listWorkspaces 已包含本人与共享工作）；全局事件只读与当前身份相关的那部分。
 * 这里不返回 security_json，不暴露任何 Token/密钥。重发仍走既有 /workspaces/:id/commands/:id/resend。
 */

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
  'workspace.submitted': '工作提交',
  'workspace.accepted': '工作验收',
  'workspace.closed': '工作已归档',
  'workspace.reopened': '工作已重新打开',
  'workspace.shared': '共享范围变更',
  'delivery.submitted': '交付已提交',
  'delivery.revoked': '交付已撤回',
  'delivery.accepted': '交付已接受',
  'delivery.rejected': '交付已打回',
  'delivery.pending': '交付待定',
  'result.decided': '交付已判定',
  'artifact.registered': '产物已登记',
  'artifact.restored': '产物已恢复',
  'verification.completed': '独立验证完成',
  'handoff.created': '交接已创建',
  'handoff.offered': '交接已发出',
  'handoff.accepted': '交接已接收',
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
  'assignment.created': '分工已创建',
  'assignment.updated': '分工已更新',
  'assignment.assigned': '分工已派发',
  'assignment.submitted': '分工已提交',
  'assignment.accepted': '分工已验收',
  'command.resent': '指令重新投递',
  'workspace.artifact.added': '产物更新',
  'contract.updated': '合同更新',
  'party.updated': '关系方更新',
};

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

const STATUS_LABELS = {
  pending: '待投递',
  delivered: '已投递',
  acked: '已确认',
  expired: '已过期',
  failed: '失败',
  offered: '待接收',
  accepted: '已接收',
  finished: '已完成',
  rejected: '已退回',
  published: '已发布',
};

const KINDS = new Set(['command', 'handoff', 'event']);
const STATUSES = new Set(Object.keys(STATUS_LABELS));
const MAX_ITEMS = 400;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function nowIso() {
  return new Date().toISOString();
}

function jsonParse(value, fallback) {
  try {
    const parsed = JSON.parse(value ?? '');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function clip(value, max = 120) {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if ([...raw].length <= max) return raw;
  return `${[...raw].slice(0, max - 1).join('')}…`;
}

function tableExists(name) {
  try {
    return Boolean(getDb().prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

function scalarSummary(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(payload)) {
    if (value == null || typeof value === 'object') continue;
    const text = clip(value, 48);
    if (text) parts.push(`${key}=${text}`);
    if (parts.length >= 3) break;
  }
  return clip(parts.join(' · '), 140);
}

function fieldValueText(eventType, field, raw) {
  if (raw === '' || raw === null || raw === undefined) return '空';
  const value = String(raw);
  if (eventType === 'contract.updated') {
    if (field === 'is_signed') return value === 'true' || value === '1' ? '已签' : '未签';
    return CONTRACT_VALUE_LABELS[field]?.[value] ?? clip(value, 40);
  }
  if (field === 'disabled') return value === 'true' || value === '1' ? '停用' : '启用';
  if (field === 'owner_id') return personDisplayName(value) || value;
  return PARTY_VALUE_LABELS[field]?.[value] ?? clip(value, 40);
}

function fieldChangeText(eventType, payload) {
  const labels = eventType === 'contract.updated' ? CONTRACT_FIELD_LABELS : PARTY_FIELD_LABELS;
  const field = String(payload?.field ?? '');
  const label = labels[field] ?? (field || '内容');
  const fromRaw = payload?.from ?? '';
  const toRaw = payload?.to ?? '';
  const toText = fieldValueText(eventType, field, toRaw);
  if (String(fromRaw) === '') return `${label}设为 ${toText}`;
  const fromText = fieldValueText(eventType, field, fromRaw);
  if (String(toRaw) === '') return `${label}由 ${fromText} 清空`;
  return `${label} ${fromText} → ${toText}`;
}

function fieldObjectSubject(eventType, objectId) {
  const fallback = eventType === 'contract.updated' ? '一份合同' : '一个关系方';
  if (!objectId) return { subject: fallback, detail: fallback };
  try {
    if (eventType === 'contract.updated' && tableExists('contracts')) {
      const title = clip(getDb().prepare('SELECT title FROM contracts WHERE id = ?').get(objectId)?.title || '', 40);
      return title ? { subject: `合同《${title}》`, detail: `合同《${title}》` } : { subject: fallback, detail: fallback };
    }
    if (eventType === 'party.updated' && tableExists('parties')) {
      const name = clip(getDb().prepare('SELECT name FROM parties WHERE id = ?').get(objectId)?.name || '', 24);
      return name ? { subject: `关系方「${name}」`, detail: `关系方「${name}」` } : { subject: fallback, detail: fallback };
    }
  } catch {
    // 对象表读不到时仍按字段变化给一句人话，不退回原始事件名。
  }
  return { subject: fallback, detail: fallback };
}

const assignmentTitleCache = new Map();
function assignmentTitleOf(assignmentId) {
  if (!assignmentId) return '';
  if (assignmentTitleCache.has(assignmentId)) return assignmentTitleCache.get(assignmentId);
  let title = '';
  try {
    title = clip(getDb().prepare('SELECT title FROM assignments WHERE id = ?').get(assignmentId)?.title || '', 60);
  } catch {
    title = '';
  }
  assignmentTitleCache.set(assignmentId, title);
  return title;
}

const ASSIGNMENT_STATUS_LABELS = {
  open: '待接单',
  working: '进行中',
  submitted: '已提交',
  accepted: '已验收',
  rejected: '已退回',
  cancelled: '已取消',
};

/** 事件摘要只说人话：能落成一句业务描述就用它，读不出来宁可不写，也不把 key=value 直接丢给界面。 */
function eventSummary(eventType, payload) {
  const value = (key) => {
    const raw = payload?.[key];
    return raw != null && typeof raw !== 'object' ? String(raw).trim() : '';
  };
  const label = value('label');
  if (eventType === 'agent_client.authorized') {
    const client = value('client_key');
    return client ? `授权 ${client} 接入` : '客户端授权';
  }
  if (eventType === 'agent_client.revoked') {
    const client = value('client_key');
    return client ? `撤销 ${client}` : '客户端撤销';
  }
  if (eventType === 'token.issued') return label ? `为 ${label} 签发令牌` : '签发了一枚 Agent 令牌';
  const actor = value('actor_name') || value('actor');
  if (eventType === 'delivery.accepted' || eventType === 'delivery.rejected' || eventType === 'delivery.pending' || eventType === 'result.decided') {
    const decision = value('decision');
    const verb = decision === 'accepted' ? '接受' : decision === 'rejected' ? '打回' : '标记为待定';
    const note = value('note');
    return clip(`${actor || '验收人'} ${verb}了这份交付${note ? `：${note}` : ''}`, 140);
  }
  if (eventType === 'delivery.submitted' || eventType === 'workspace.submitted') {
    return `${actor || '提交人'} 提交了交付${value('run_id') ? ` ${value('run_id')}` : ''}`;
  }
  if (eventType === 'workspace.closed') return `${actor || '验收人'} 验收通过并归档了这件工作`;
  if (eventType === 'workspace.reopened') return `${actor || '验收人'} 把交付打回，工作重新打开继续处理`;
  if (eventType === 'workspace.shared') {
    const names = { private: '仅自己', team: '团队', company: '全公司' };
    return `${actor || '成员'} 调整共享范围为「${names[value('visibility')] ?? value('visibility')}」`;
  }
  if (eventType === 'artifact.registered') return `${actor || '成员'} 登记了产物「${value('name') || '未命名'}」`;
  if (eventType === 'assignment.created') {
    return clip(`${actor || '成员'} 创建了分工「${value('title') || assignmentTitleOf(value('assignment_id')) || '未命名'}」`, 140);
  }
  if (eventType === 'assignment.assigned') {
    const who = personDisplayName(value('assignee_id')) || value('assignee_id') || '成员';
    const title = assignmentTitleOf(value('assignment_id'));
    return clip(`${actor || '成员'} 把${title ? `「${title}」` : '分工'}派给了 ${who}`, 140);
  }
  if (eventType === 'assignment.updated') {
    const title = assignmentTitleOf(value('assignment_id')) || '分工';
    const before = payload?.before && typeof payload.before === 'object' ? payload.before : {};
    const after = payload?.after && typeof payload.after === 'object' ? payload.after : {};
    if (before.status && after.status && before.status !== after.status) {
      const from = ASSIGNMENT_STATUS_LABELS[before.status] ?? before.status;
      const to = ASSIGNMENT_STATUS_LABELS[after.status] ?? after.status;
      return clip(`${actor || '成员'} 把「${title}」从「${from}」更新为「${to}」`, 140);
    }
    return clip(`${actor || '成员'} 更新了分工「${title}」`, 140);
  }
  if (eventType === 'assignment.submitted') {
    const title = assignmentTitleOf(value('assignment_id'));
    return clip(`${actor || '成员'} 提交了${title ? `分工「${title}」` : '分工'}`, 140);
  }
  if (eventType === 'handoff.accepted') {
    if (value('decision') === 'reject') {
      const reason = value('reject_reason');
      return clip(`${actor || '成员'} 退回了交接${reason ? `：${reason}` : ''}`, 140);
    }
    return `${actor || '成员'} 接收了交接`;
  }
  if (eventType === 'handoff.rejected') {
    const reason = value('reject_reason') || value('reason');
    return clip(`${actor || '成员'} 退回了交接${reason ? `：${reason}` : ''}`, 140);
  }
  if (eventType === 'member.added' || eventType === 'member.removed') {
    const who = personDisplayName(value('person_id')) || value('person_id') || '成员';
    return `${actor || '成员'} ${eventType === 'member.added' ? '把' : '将'} ${who} ${eventType === 'member.added' ? '加入' : '移出'}了工作`;
  }
  if (eventType === 'contract.updated' || eventType === 'party.updated') {
    const objectId = value(eventType === 'contract.updated' ? 'contract_id' : 'party_id');
    const { detail } = fieldObjectSubject(eventType, objectId);
    return clip(`${actor || '成员'} 修改了${detail}的${fieldChangeText(eventType, payload)}`, 140);
  }
  if (eventType === 'hermes.tool') {
    const tool = value('tool') || value('tool_name') || value('name');
    return `${actor ? `${actor} 的本地 Runtime ` : '本地 Runtime '}调用了工具${tool ? ` ${tool}` : ''}`;
  }
  for (const key of ['note', 'reason', 'message', 'title', 'summary']) {
    const text = value(key);
    if (text) return clip(text, 140);
  }
  return label ? clip(label, 140) : '';
}

/** 人发出的消息，sender_id 常常就是账号；显示名回落到 people.json 的真实姓名。 */
let peopleCache = { at: 0, map: new Map() };
function personDisplayName(personId) {
  if (!personId) return '';
  if (Date.now() - peopleCache.at > 30000) {
    const map = new Map();
    try {
      for (const row of loadPeople()) map.set(String(row.id ?? row.username ?? ''), String(row.name ?? ''));
    } catch {
      // people.json 读不出来不影响消息列表，退回到原始 id。
    }
    peopleCache = { at: Date.now(), map };
  }
  return peopleCache.map.get(String(personId)) || '';
}

/** 重投递事件只带 command_id，摘要要落回指令标题，别把 id 甩给界面。 */
const commandTitleCache = new Map();
function commandTitleOf(commandId) {
  if (!commandId) return '';
  if (commandTitleCache.has(commandId)) return commandTitleCache.get(commandId);
  let title = '';
  try {
    const row = getDb().prepare('SELECT payload_json FROM workspace_commands WHERE id = ?').get(commandId);
    const payload = jsonParse(row?.payload_json, {});
    title = clip(payload?.title || payload?.note || '', 60);
  } catch {
    title = '';
  }
  commandTitleCache.set(commandId, title);
  return title;
}

function commandSummary(payload) {
  if (!payload || typeof payload !== 'object') return '';
  for (const key of ['title', 'note', 'reason', 'node_title', 'instruction', 'capability_ref', 'execution_id']) {
    const value = payload[key];
    if (value != null && typeof value !== 'object' && String(value).trim()) return clip(value, 140);
  }
  return scalarSummary(payload);
}

function effectiveCommandStatus(row) {
  if (row.delivery_status === 'acked') return 'acked';
  if (row.delivery_status === 'failed') return 'failed';
  if (row.delivery_status === 'expired') return 'expired';
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return 'expired';
  return row.delivery_status || 'pending';
}

function canResendCommand(row, isMine) {
  if (!isMine) return false;
  if (row.delivery_status === 'acked') return false;
  if (Number(row.attempts ?? 0) >= 3) return false;
  return true;
}

function agentLookup(workspaceIds) {
  const map = new Map();
  if (!tableExists('workspace_agents') || workspaceIds.length === 0) return map;
  const placeholders = workspaceIds.map(() => '?').join(',');
  const rows = getDb().prepare(
    `SELECT id, workspace_id, name, role, agent_id FROM workspace_agents WHERE workspace_id IN (${placeholders})`,
  ).all(...workspaceIds);
  for (const row of rows) {
    const entry = { name: row.name || row.agent_id || row.id, role: row.role };
    map.set(`${row.workspace_id}:${row.id}`, entry);
    map.set(`${row.workspace_id}:${row.agent_id}`, entry);
  }
  return map;
}

function readCommands(workspace, canEdit, lookup) {
  if (!tableExists('workspace_commands')) return [];
  const rows = getDb().prepare(
    'SELECT * FROM workspace_commands WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
  ).all(workspace.id, MAX_ITEMS);
  return rows.map((row) => {
    const payload = jsonParse(row.payload_json, {});
    const status = effectiveCommandStatus(row);
    const label = COMMAND_LABELS[row.command_type] ?? row.command_type;
    const recipient = lookup.get(`${workspace.id}:${row.recipient_id}`);
    return {
      id: row.id,
      kind: 'command',
      channel: 'command',
      title: label,
      summary: commandSummary(payload),
      workspace_id: workspace.id,
      workspace_title: workspace.title,
      workspace_mine: Boolean(workspace.is_mine),
      sender: { type: row.sender_type, id: row.sender_id, name: row.sender_name || row.sender_id || '系统' },
      recipient: {
        type: row.recipient_type,
        id: row.recipient_id,
        name: row.recipient_name || recipient?.name || row.recipient_id || 'Agent',
      },
      status,
      status_label: STATUS_LABELS[status] ?? status,
      message_type: row.message_type,
      command_type: row.command_type,
      event_type: '',
      attempts: Number(row.attempts ?? 0),
      max_attempts: 3,
      delivery_policy: row.delivery_policy,
      expires_at: row.expires_at,
      delivered_at: row.delivered_at,
      ack_at: row.ack_at,
      last_error: row.last_error,
      idempotency_key: row.idempotency_key,
      correlation_id: row.correlation_id,
      causation_id: row.causation_id,
      run_id: row.run_id,
      conversation_id: row.conversation_id,
      schema_version: row.schema_version,
      payload,
      can_resend: canResendCommand(row, canEdit),
      created_at: row.created_at,
    };
  });
}

function readHandoffs(workspace, isMine, lookup) {
  if (!tableExists('workspace_handoffs')) return [];
  const rows = getDb().prepare(
    'SELECT * FROM workspace_handoffs WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
  ).all(workspace.id, MAX_ITEMS);
  return rows.map((row) => {
    const from = lookup.get(`${workspace.id}:${row.from_agent_row_id}`)
      ?? lookup.get(`${workspace.id}:${row.from_agent_id}`);
    const to = lookup.get(`${workspace.id}:${row.to_agent_row_id}`)
      ?? lookup.get(`${workspace.id}:${row.to_agent_id}`);
    const status = row.state || 'offered';
    return {
      id: row.id,
      kind: 'handoff',
      channel: 'handoff',
      title: '产物交接',
      summary: clip(row.reason || `${from?.name || row.from_agent_id || '上游 Agent'} → ${to?.name || row.to_agent_id || '下游 Agent'}`, 140),
      workspace_id: workspace.id,
      workspace_title: workspace.title,
      workspace_mine: isMine,
      sender: { type: 'agent', id: row.from_agent_id, name: from?.name || row.from_agent_id || '上游 Agent' },
      recipient: { type: 'agent', id: row.to_agent_id, name: to?.name || row.to_agent_id || '下游 Agent' },
      status,
      status_label: STATUS_LABELS[status] ?? status,
      message_type: 'handoff',
      command_type: '',
      event_type: '',
      attempts: 1,
      max_attempts: 0,
      delivery_policy: 'at_least_once',
      expires_at: '',
      delivered_at: row.accepted_at || '',
      ack_at: row.accepted_at || '',
      last_error: '',
      idempotency_key: '',
      correlation_id: row.from_run_id || '',
      causation_id: '',
      run_id: row.to_run_id || row.from_run_id || '',
      conversation_id: '',
      schema_version: 1,
      payload: jsonParse(row.checkpoint_json, {}),
      can_resend: false,
      created_at: row.created_at,
    };
  });
}

function readEvents(workspace, isMine, personId) {
  if (!tableExists('workspace_events')) return [];
  const rows = workspace
    ? getDb().prepare(
      'SELECT * FROM workspace_events WHERE workspace_id = ? ORDER BY created_at DESC, seq DESC LIMIT ?',
    ).all(workspace.id, MAX_ITEMS)
    : getDb().prepare(
      `SELECT * FROM workspace_events
       WHERE workspace_id = '' AND (sender_id = ? OR recipient_id = ?)
       ORDER BY created_at DESC, seq DESC LIMIT ?`,
    ).all(personId, personId, MAX_ITEMS);
  const built = rows.map((row) => {
    const payload = jsonParse(row.payload_json, {});
    const label = EVENT_LABELS[row.event_type] ?? row.event_type;
    return {
      id: row.id,
      seq: row.seq,
      kind: 'event',
      channel: 'event',
      title: label,
      summary: row.event_type === 'command.resent'
        ? (() => {
          const title = commandTitleOf(payload.command_id);
          return title ? `重新投递「${title}」` : '重新投递指令';
        })()
        : eventSummary(row.event_type, payload),
      workspace_id: workspace?.id ?? '',
      workspace_title: workspace?.title ?? '平台',
      workspace_mine: workspace ? isMine : false,
      sender: {
        type: row.sender_type,
        id: row.sender_id,
        name: row.sender_type === 'user'
          ? (personDisplayName(row.sender_id) || row.sender_name || row.sender_id || 'System8')
          : (row.sender_name || row.sender_id || 'System8'),
      },
      recipient: {
        type: row.recipient_type,
        id: row.recipient_id,
        name: payload.label || payload.client_key || row.recipient_name || (row.recipient_type === 'agent_client' ? 'Agent 客户端' : '') || '工作',
      },
      status: 'published',
      status_label: STATUS_LABELS.published,
      message_type: row.message_type,
      command_type: '',
      event_type: row.event_type,
      attempts: 0,
      max_attempts: 0,
      delivery_policy: '',
      expires_at: '',
      delivered_at: row.created_at,
      ack_at: '',
      last_error: '',
      idempotency_key: '',
      correlation_id: row.correlation_id,
      causation_id: row.causation_id,
      run_id: row.run_id,
      conversation_id: '',
      schema_version: row.schema_version,
      payload,
      can_resend: false,
      created_at: row.created_at,
    };
  });
  // 同一次保存给每个字段各写一条事件：按「对象 + 保存时间」收拢成一条，摘要串起各字段变化。
  const out = [];
  const groupAt = new Map();
  for (const item of built) {
    const type = item.event_type;
    if (type === 'contract.updated' || type === 'party.updated') {
      const payload = item.payload || {};
      const objectId = String(type === 'contract.updated' ? payload.contract_id ?? '' : payload.party_id ?? '');
      if (objectId) {
        const key = `${type}|${objectId}|${item.created_at}`;
        const at = groupAt.get(key);
        if (at !== undefined) {
          const target = out[at];
          target._fieldPayloads.push(payload);
          target.member_ids.push(item.id);
        } else {
          item._fieldPayloads = [payload];
          item.member_ids = [item.id];
          groupAt.set(key, out.length);
          out.push(item);
        }
        continue;
      }
    }
    out.push(item);
  }
  for (const item of out) {
    if (!item._fieldPayloads) continue;
    const payloads = item._fieldPayloads;
    const isContract = item.event_type === 'contract.updated';
    const objectId = String(isContract ? payloads[0].contract_id ?? '' : payloads[0].party_id ?? '');
    const { detail } = fieldObjectSubject(item.event_type, objectId);
    const actor = String(payloads[0].actor_name ?? payloads[0].actor ?? '').trim() || item.sender.name || '成员';
    const changes = payloads.map((payload) => fieldChangeText(item.event_type, payload));
    item.title = payloads.length > 1 ? `${detail}更新了 ${payloads.length} 项` : `${detail}有更新`;
    item.summary = clip(`${actor} 修改了${detail}的${changes.join('；')}`, 160);
    item.payload = payloads[0];
    delete item._fieldPayloads;
  }
  return out;
}

function readAgents(workspaceIds) {
  if (!tableExists('workspace_agents') || workspaceIds.length === 0) return [];
  const placeholders = workspaceIds.map(() => '?').join(',');
  return getDb().prepare(
    `SELECT id, workspace_id, name, role, agent_id, runtime, status, last_seen_at
     FROM workspace_agents WHERE workspace_id IN (${placeholders}) ORDER BY created_at ASC`,
  ).all(...workspaceIds);
}

function subscriptionHealth(workspaceIds) {
  const subscriptions = listSubscriptions().filter((item) => item.status === 'active');
  if (subscriptions.length === 0 || workspaceIds.length === 0) {
    return { subscriptions: subscriptions.length, lag: 0, errors: 0 };
  }
  const placeholders = workspaceIds.map(() => '?').join(',');
  const maxRows = getDb().prepare(
    `SELECT workspace_id, MAX(seq) AS max_seq FROM workspace_events
     WHERE workspace_id IN (${placeholders}) GROUP BY workspace_id`,
  ).all(...workspaceIds);
  let lag = 0;
  for (const row of maxRows) {
    const lastSeq = Number(row.max_seq ?? 0);
    for (const subscription of subscriptions) {
      const state = consumerState(row.workspace_id, subscription.consumer_id);
      lag += Math.max(0, lastSeq - Number(state?.last_seq ?? 0));
    }
  }
  const errors = listConsumerErrors({ limit: 500 })
    .filter((row) => workspaceIds.includes(row.workspace_id)).length;
  return { subscriptions: subscriptions.length, lag, errors };
}

/** 聚合当前身份可见的 Agent 消息。过滤参数只影响 items，totals 始终是全量口径。 */
export function agentMessagesFor(personId, { workspaceId = '', kind = '', status = '', q = '' } = {}) {
  if (kind && kind !== 'all' && !KINDS.has(kind)) throw fail(400, 'KIND_INVALID', '未知的消息类型');
  if (status && status !== 'all' && !STATUSES.has(status)) throw fail(400, 'STATUS_INVALID', '未知的投递状态');

  const allWorkspaces = listWorkspaces(personId);
  const visible = allWorkspaces.map((row) => ({
    id: row.id,
    title: row.title,
    is_mine: Boolean(row.is_mine),
    can_edit: row.role !== 'observer',
  }));
  const visibleIds = visible.map((row) => row.id);
  const lookup = agentLookup(visibleIds);
  const allItems = [];
  for (const workspace of visible) {
    allItems.push(...readCommands(workspace, workspace.can_edit, lookup));
    allItems.push(...readHandoffs(workspace, workspace.is_mine, lookup));
    allItems.push(...readEvents(workspace, workspace.is_mine, personId));
  }
  allItems.push(...readEvents(null, false, personId));
  // 合同与关系方的字段级变更属于人类业务审计（保留在合同时间线与审计页），不属于 Agent 动态。
  const agentItems = allItems.filter((item) => item.event_type !== 'contract.updated' && item.event_type !== 'party.updated');
  agentItems.sort((a, b) => {
    if (a.created_at === b.created_at) return String(b.id).localeCompare(String(a.id));
    return String(b.created_at).localeCompare(String(a.created_at));
  });

  const agents = readAgents(visibleIds);
  const health = subscriptionHealth(visibleIds);
  const totals = {
    all: allItems.length,
    commands: 0,
    handoffs: 0,
    events: 0,
    pending: 0,
    delivered: 0,
    acked: 0,
    expired: 0,
    failed: 0,
    agents: agents.length,
    online_agents: agents.filter((row) => row.status !== 'revoked' && row.last_seen_at
      && Date.now() - Date.parse(row.last_seen_at) <= 15 * 60 * 1000).length,
    subscriptions: health.subscriptions,
    lag: health.lag,
    errors: health.errors,
  };
  for (const item of agentItems) {
    if (item.kind === 'command') totals.commands += 1;
    else if (item.kind === 'handoff') totals.handoffs += 1;
    else totals.events += 1;
    if (Object.prototype.hasOwnProperty.call(totals, item.status)) totals[item.status] += 1;
  }
  totals.all = agentItems.length;

  const needle = String(q ?? '').trim().toLowerCase();
  const items = agentItems.filter((item) => {
    if (workspaceId && item.workspace_id !== workspaceId) return false;
    if (kind && kind !== 'all' && item.kind !== kind) return false;
    if (status && status !== 'all') {
      if (status === 'expired') {
        if (item.status !== 'expired' && item.status !== 'failed') return false;
      } else if (item.status !== status) return false;
    }
    if (needle) {
      const haystack = [
        item.id, item.title, item.summary, item.workspace_title, item.status_label,
        item.sender.name, item.recipient.name, item.command_type, item.event_type,
        JSON.stringify(item.payload ?? {}),
      ].join(' ').toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  }).slice(0, MAX_ITEMS);

  return {
    generated_at: nowIso(),
    totals,
    workspaces: visible,
    agents: agents.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
      agent_id: row.agent_id,
      runtime: row.runtime,
      status: row.status === 'revoked' ? 'revoked' : 'registered',
      last_seen_at: row.last_seen_at,
    })),
    items,
  };
}

export function mountAgentMessageRoutes(api, { requireScope, wrap }) {
  api.get('/agent-messages', requireScope('result:read'), wrap((req, res) => {
    res.json({
      data: agentMessagesFor(req.person.id, {
        workspaceId: String(req.query.workspace_id ?? '').trim(),
        kind: String(req.query.kind ?? '').trim(),
        status: String(req.query.status ?? '').trim(),
        q: String(req.query.q ?? '').trim(),
      }),
    });
  }));
}