import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAckCommand, useAddWorkspaceMessage, useResendCommand } from '../lib/queries';
import { useToast } from '../components/toast';
import { ApiError } from '../lib/api';
import { bytes, formatDate, formatDay, initials, relativeTime, shortHash } from '../lib/format';
import type {
  CollabCommand,
  CollabHandoff,
  CollabRun,
  Collaboration,
  Workspace,
  WorkspaceEventItem,
} from '../lib/types';

/* 消息与交接中心：把交接、指令、事件按时间排成一条能读的流。
   每条交接回答：谁发给谁、为什么、对方接没接、带了哪些产物版本、控制权现在在谁手上。 */

type Tone = 'muted' | 'brand' | 'ok' | 'warn' | 'danger';

const HANDOFF_STATE: Record<string, { label: string; tone: Tone }> = {
  offered: { label: '待接收', tone: 'warn' },
  accepted: { label: '已接收', tone: 'brand' },
  finished: { label: '已完成', tone: 'ok' },
  declined: { label: '已拒绝', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const COMMAND_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: '待下发', tone: 'warn' },
  delivered: { label: '已送达', tone: 'brand' },
  acked: { label: '已确认', tone: 'ok' },
  expired: { label: '已过期', tone: 'muted' },
  failed: { label: '下发失败', tone: 'danger' },
};

const COMMAND_TYPE: Record<string, string> = {
  'task.assign': '派发任务',
  'artifact.verify': '验证产物',
  'run.pause': '暂停运行',
  'run.resume': '恢复运行',
  'collaboration.accept': '接受交接',
};

const EVENT_LABEL: Record<string, string> = {
  'agent.registered': 'Agent 登记',
  'agent.policy_changed': '派发策略变更',
  'agent.revoked': 'Agent 撤销',
  'agent.heartbeat': 'Agent 心跳',
  'run.dispatched': '执行已派发',
  'run.paused': '执行已暂停',
  'run.resumed': '执行已恢复',
  'run.completed': '执行完成',
  'run.failed': '执行失败',
  'handoff.offered': '交接已发起',
  'handoff.accepted': '交接已接受',
  'command.acked': '指令已确认',
  'command.resent': '指令已重发',
  'verification.completed': '独立验证完成',
  'delivery.submitted': '交付已提交',
  'delivery.revoked': '交付已撤销',
  'delivery.accepted': '交付已接受',
  'delivery.rejected': '交付已打回',
  'delivery.pending': '交付待定',
  'workspace.created': '工作创建',
  'workspace.updated': '工作更新',
  'workspace.shared': '共享范围变更',
  'workspace.submitted': '交付已提交',
  'workspace.closed': '工作已归档',
  'workspace.reopened': '工作重新打开',
  'artifact.registered': '产物已登记',
  'artifact.restored': '产物恢复',
  'hermes.tool': '运行工具',
};

const ROLE: Record<string, string> = {
  producer: '生产 Agent',
  verifier: '验证 Agent',
  manager: '管理 Agent',
  observer: '观察 Agent',
  user: '我',
};

const ACTIONABLE_COMMAND = ['pending', 'delivered', 'expired', 'failed'];

type ManifestItem = {
  artifact_id?: string;
  name?: string;
  kind?: string;
  version?: number;
  sha256?: string;
  size?: number;
};

type Item =
  | { kind: 'handoff'; id: string; at: string; handoff: CollabHandoff }
  | { kind: 'command'; id: string; at: string; command: CollabCommand }
  | { kind: 'event'; id: string; at: string; event: WorkspaceEventItem; count?: number };

type FilterType = 'all' | 'handoff' | 'command' | 'event';

function Tag({ tone = 'muted', children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`wsx-tag wsx-tag--${tone}`}>{children}</span>;
}

function messageOf(err: unknown, fallback: string) {
  return err instanceof ApiError ? `${err.message}（${err.status} / ${err.code}）` : err instanceof Error ? err.message : fallback;
}

function manifestOf(payload: Record<string, unknown>): ManifestItem[] {
  const value = payload.artifacts;
  return Array.isArray(value) ? (value as ManifestItem[]) : [];
}

function textOf(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function dayLabel(iso: string) {
  const today = formatDay(new Date().toISOString());
  const day = formatDay(iso);
  if (day === today) return '今天';
  const yesterday = formatDay(new Date(Date.now() - 86_400_000).toISOString());
  return day === yesterday ? '昨天' : day;
}

function clock(iso: string) {
  return formatDate(iso).slice(11);
}

/* 已读状态只存浏览器本地：消息表没有 read 字段，也没有已读接口，不回写后端。
   s8:msg-read:<workspaceId> 记已读消息 id 数组；s8:msg-unread:<workspaceId> 记未读数快照，
   顶栏铃铛角标读这份快照归零，不需要跨工作区拉取协作数据。 */
const readKey = (workspaceId: string) => `s8:msg-read:${workspaceId}`;
const unreadKey = (workspaceId: string) => `s8:msg-unread:${workspaceId}`;

function readIdsOf(workspaceId: string): Set<string> {
  try {
    const raw = localStorage.getItem(readKey(workspaceId));
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function persistRead(workspaceId: string, ids: Set<string>) {
  try {
    localStorage.setItem(readKey(workspaceId), JSON.stringify([...ids]));
  } catch {
    /* 存储不可用时静默降级，不阻塞消息流 */
  }
}

function persistUnread(workspaceId: string, count: number) {
  try {
    if (count > 0) localStorage.setItem(unreadKey(workspaceId), String(count));
    else localStorage.removeItem(unreadKey(workspaceId));
  } catch {
    /* 同上 */
  }
}

/* 按原因折叠视图的分组键：交接取 reason，指令取期望回传/说明，事件取事件类型。 */
function reasonBucket(item: Item): { key: string; label: string } {
  if (item.kind === 'handoff') {
    const label = item.handoff.reason || '未写交接原因';
    return { key: `h:${label}`, label };
  }
  if (item.kind === 'command') {
    const label = textOf(item.command.payload, 'expected_delivery')
      || textOf(item.command.payload, 'instructions')
      || COMMAND_TYPE[item.command.command_type]
      || item.command.command_type;
    return { key: `c:${label}`, label };
  }
  const label = EVENT_LABEL[item.event.event_type] ?? item.event.event_type;
  return { key: `e:${label}`, label };
}

/* 控制权按后端真实状态推：交接被确认（accepted）之前，控制权没有转移。 */
function controlOf(handoff: CollabHandoff, fromName: string, toName: string) {
  if (handoff.state === 'offered') {
    return { holder: fromName, note: `还没接收：控制权仍在发起方，${toName} 确认接收后才转移` };
  }
  if (handoff.state === 'accepted') {
    return { holder: toName, note: handoff.accepted_at ? `已接收 · ${formatDate(handoff.accepted_at)}` : '已接收' };
  }
  if (handoff.state === 'finished') {
    return { holder: '工作流程', note: '验证已结束，控制权交回流程（下一步由计划决定）' };
  }
  if (handoff.state === 'declined') {
    return { holder: fromName, note: '接收方拒绝，控制权回到发起方' };
  }
  return { holder: fromName, note: '交接已取消，控制权回到发起方' };
}

/* 协作页与消息页共用的视角切换；workspace / node / msg 三个参数都带着，切过去不丢当前工作与选中项。 */
export function CollabViewSwitch({
  workspaceId,
  active,
  node,
  msg,
}: {
  workspaceId: string;
  active: 'process' | 'messages';
  node?: string | null;
  msg?: string | null;
}) {
  const query = new URLSearchParams({ workspace: workspaceId });
  if (node) query.set('node', node);
  if (msg) query.set('msg', msg);
  const base = query.toString();
  return (
    <nav className="cwx-tabs" aria-label="协作视角">
      <Link
        className={`cwx-tab${active === 'process' ? ' is-active' : ''}`}
        to={`/collab?${base}`}
        aria-current={active === 'process' ? 'page' : undefined}
      >
        协作过程
      </Link>
      <Link
        className={`cwx-tab${active === 'messages' ? ' is-active' : ''}`}
        to={`/collab?${base}&view=messages`}
        aria-current={active === 'messages' ? 'page' : undefined}
      >
        消息与交接
      </Link>
    </nav>
  );
}

export function MessageCenter({
  workspaceId,
  workspace,
  collab,
  events,
  onOpenRun,
  onOpenHandoff,
}: {
  workspaceId: string;
  workspace: Workspace;
  collab: Collaboration;
  events: WorkspaceEventItem[];
  onOpenRun: (runId: string) => void;
  onOpenHandoff: (handoffId: string) => void;
}) {
  const toast = useToast();
  const ack = useAckCommand(workspaceId);
  const resend = useResendCommand(workspaceId);
  const addMessage = useAddWorkspaceMessage(workspaceId);
  const [search, setSearch] = useSearchParams();

  /* 局部改参：只写传入的键，workspace / view / node 原样保留；replace 不留历史。 */
  const patchParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    setSearch(next, { replace: true });
  };

  const [type, setType] = useState<FilterType>('all');
  const [agentFilter, setAgentFilter] = useState('');
  const [runFilter, setRunFilter] = useState('');
  const [todoOnly, setTodoOnly] = useState(false);
  /* 初始选中项从 URL 的 msg 参数恢复；是否仍在可见列表里由下方 effect 校验并回写。 */
  const [selectedId, setSelectedId] = useState<string | null>(() => search.get('msg'));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  /* 已读 id 集合：只存浏览器本地，刷新不丢；事件不计入未读角标。 */
  const [readIds, setReadIds] = useState<Set<string>>(() => readIdsOf(workspaceId));
  const [groupMode, setGroupMode] = useState<'day' | 'reason'>('day');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  const selectItem = (id: string) => {
    setSelectedId(id);
    patchParams({ msg: id });
    setReadIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const runs = collab.runs;
  const agents = collab.agents.filter((agent) => agent.status !== 'revoked');
  const handoffs = collab.handoffs;
  /* 交接自带的“验证产物”指令不再单独占一条：它就是把这次交接投递出去的那条指令，
     状态、附带的产物和确认入口都已经在交接卡片上了，重复列出会让人以为有两次待接收。 */
  const handoffRunIds = new Set(handoffs.map((handoff) => handoff.to_run_id));
  const commands = collab.commands.filter((command) => !handoffRunIds.has(command.run_id));

  const runById = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const commandByRun = useMemo(() => {
    const map = new Map<string, CollabCommand>();
    for (const command of collab.commands) {
      if (command.run_id && !map.has(command.run_id)) map.set(command.run_id, command);
    }
    return map;
  }, [collab.commands]);

  const nodeTitle = (nodeId: string) => collab.nodes.find((node) => node.node_id === nodeId)?.title ?? nodeId;
  const runLabel = (run: CollabRun | null | undefined) => (
    run ? `${nodeTitle(run.node_id)} · ${run.agent_name} · ${shortHash(run.id, 10)}` : '未知执行'
  );

  const handoffCommand = (handoff: CollabHandoff) => commandByRun.get(handoff.to_run_id) ?? null;
  const isTodoCommand = (command: CollabCommand) => ACTIONABLE_COMMAND.includes(command.delivery_status);

  const todoCount = handoffs.filter((item) => item.state === 'offered').length
    + commands.filter(isTodoCommand).length;

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const handoff of handoffs) {
      out.push({ kind: 'handoff', id: handoff.id, at: handoff.created_at, handoff });
    }
    for (const command of commands) {
      out.push({ kind: 'command', id: command.id, at: command.created_at, command });
    }
    // 心跳会很多，按 Agent 折叠成一条，避免把消息流刷成日志。
    const heartbeats = new Map<string, { latest: WorkspaceEventItem; count: number }>();
    for (const event of events) {
      if (event.event_type === 'handoff.offered') continue;
      if (event.event_type === 'agent.heartbeat') {
        const key = event.sender?.id || event.sender?.name || 'agent';
        const current = heartbeats.get(key);
        if (!current) heartbeats.set(key, { latest: event, count: 1 });
        else {
          current.count += 1;
          if (Date.parse(event.created_at) > Date.parse(current.latest.created_at)) current.latest = event;
        }
        continue;
      }
      out.push({ kind: 'event', id: `ev-${event.seq}`, at: event.created_at, event });
    }
    for (const entry of heartbeats.values()) {
      out.push({ kind: 'event', id: `hb-${entry.latest.sender?.id ?? entry.latest.seq}`, at: entry.latest.created_at, event: entry.latest, count: entry.count });
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }, [handoffs, commands, events]);

  const visible = useMemo(() => {
    /* 事件里的 sender.id 是 Runtime 侧的 agent_id，Agent 下拉里是登记行 id，两个都认。
       否则按 Agent 筛选时事件会被静默筛掉，看着像“这个 Agent 什么都没发”。 */
    const picked = agents.find((agent) => agent.id === agentFilter);
    const aliases = new Set<string>(picked ? [picked.id, picked.agent_id, picked.agent_key].filter(Boolean) : []);
    const matchAgent = (id?: string | null) => Boolean(id && aliases.has(id));

    return items.filter((item) => {
      if (type !== 'all' && item.kind !== type) return false;
      if (item.kind === 'handoff') {
        const from = runById.get(item.handoff.from_run_id);
        const to = runById.get(item.handoff.to_run_id);
        if (todoOnly && item.handoff.state !== 'offered') return false;
        if (runFilter && item.handoff.from_run_id !== runFilter && item.handoff.to_run_id !== runFilter) return false;
        if (agentFilter) {
          const hit = [from, to].some((run) => run && (matchAgent(run.agent_row_id) || matchAgent(run.agent_id)));
          if (!hit) return false;
        }
        return true;
      }
      if (item.kind === 'command') {
        if (todoOnly && !isTodoCommand(item.command)) return false;
        if (runFilter && item.command.run_id !== runFilter) return false;
        if (agentFilter && !matchAgent(item.command.recipient?.id) && !matchAgent(item.command.sender?.id)) return false;
        return true;
      }
      if (todoOnly) return false;
      if (runFilter && item.event.run_id !== runFilter) return false;
      if (agentFilter && !matchAgent(item.event.sender?.id)) return false;
      return true;
    });
  }, [items, type, todoOnly, runFilter, agentFilter, agents, runById]);

  const urlMsg = search.get('msg');
  useEffect(() => {
    if (visible.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      if (urlMsg) patchParams({ msg: null });
      return;
    }
    const fromUrl = urlMsg && visible.some((item) => item.id === urlMsg) ? urlMsg : null;
    const next = (selectedId && visible.some((item) => item.id === selectedId) ? selectedId : fromUrl) ?? visible[0].id;
    if (next !== selectedId) setSelectedId(next);
    if (next !== urlMsg) patchParams({ msg: next });
  }, [visible, selectedId, urlMsg]);

  const selected = visible.find((item) => item.id === selectedId) ?? null;
  const filtersActive = type !== 'all' || Boolean(agentFilter) || Boolean(runFilter) || todoOnly;
  const resetFilters = () => { setType('all'); setAgentFilter(''); setRunFilter(''); setTodoOnly(false); };

  /* 未读只统计交接与指令，心跳/事件是系统噪声，不计入角标。 */
  const actionableItems = useMemo(() => items.filter((item) => item.kind !== 'event'), [items]);
  const unreadCount = actionableItems.filter((item) => !readIds.has(item.id)).length;

  useEffect(() => {
    persistRead(workspaceId, readIds);
    persistUnread(workspaceId, actionableItems.filter((item) => !readIds.has(item.id)).length);
  }, [readIds, workspaceId, actionableItems]);

  const markAllRead = () => {
    setReadIds((prev) => {
      const next = new Set(prev);
      for (const item of items) next.add(item.id);
      return next;
    });
  };

  const toggleGroup = (key: string) => setCollapsedGroups((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const reasonGroups = useMemo(() => {
    const groups: Array<{ key: string; label: string; items: Item[] }> = [];
    const byKey = new Map<string, number>();
    for (const item of visible) {
      const bucket = reasonBucket(item);
      let idx = byKey.get(bucket.key);
      if (idx === undefined) {
        idx = groups.length;
        byKey.set(bucket.key, idx);
        groups.push({ key: bucket.key, label: bucket.label, items: [] });
      }
      groups[idx].items.push(item);
    }
    return groups;
  }, [visible]);

  /* 同对象的历史交接：同一发起执行/接收执行或互相交接的其它记录，按时间倒序列在详情里。 */
  const handoffHistory = (handoff: CollabHandoff) => handoffs
    .filter((item) => item.id !== handoff.id && (
      item.from_run_id === handoff.from_run_id
      || item.to_run_id === handoff.to_run_id
      || item.from_run_id === handoff.to_run_id
      || item.to_run_id === handoff.from_run_id
    ))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

  const act = async (key: string, run: () => Promise<unknown>, title: string, detail: string) => {
    setError('');
    setBusy(key);
    try {
      await run();
      toast.push(detail, 'ok', title);
    } catch (err) {
      setError(messageOf(err, '操作失败'));
    } finally {
      setBusy('');
    }
  };

  const ackCommand = (command: CollabCommand) => act(
    command.id,
    () => ack.mutateAsync({ commandId: command.id, note: '消息与交接里确认接收' }),
    '已确认接收',
    `${command.recipient?.name ?? '接收方'} 已确认这条指令`,
  );

  const resendCommand = (command: CollabCommand) => act(
    `resend-${command.id}`,
    () => resend.mutateAsync(command.id),
    '指令已重发',
    '已重新下发，等本地 Agent 拉取',
  );

  /* 拒绝：没有独立的退回/拒绝接口，复用现有工作记录决策路径写一条退回记录，不造新接口。 */
  const fromNameOf = (handoff: CollabHandoff) => runById.get(handoff.from_run_id)?.agent_name ?? handoff.from_agent_id;

  const rejectCommand = (command: CollabCommand) => act(
    `reject-${command.id}`,
    () => addMessage.mutateAsync({
      kind: 'decision',
      content: `拒绝指令：${COMMAND_TYPE[command.command_type] ?? command.command_type} · ${command.recipient?.name ?? '未指定接收方'}，已退回发起方。`,
      meta: { command_id: command.id, action: 'reject' },
    }),
    '已拒绝并退回',
    '退回记录已写入工作记录；指令状态仍由后端驱动',
  );

  const rejectHandoff = (handoff: CollabHandoff) => act(
    `reject-handoff-${handoff.id}`,
    () => addMessage.mutateAsync({
      kind: 'decision',
      content: `拒绝交接：退回发起方 ${fromNameOf(handoff)}。`,
      meta: { handoff_id: handoff.id, action: 'reject' },
    }),
    '已拒绝交接',
    '交接退回记录已写入工作记录；交接状态仍由后端驱动',
  );

  const renderCommandActions = (command: CollabCommand) => {
    const actionable = command.delivery_status === 'pending' || command.delivery_status === 'delivered';
    return (
      <div className="mhx-actions">
        {actionable && (
          <button
            type="button"
            className="wsx-btn wsx-btn--sm wsx-btn--primary"
            disabled={busy === command.id}
            onClick={(event) => { event.stopPropagation(); void ackCommand(command); }}
          >
            {busy === command.id ? '确认中…' : '允许一次'}
          </button>
        )}
        {actionable && (
          <button
            type="button"
            className="wsx-btn wsx-btn--sm mhx-btn-danger"
            disabled={busy === `reject-${command.id}`}
            onClick={(event) => { event.stopPropagation(); void rejectCommand(command); }}
          >
            {busy === `reject-${command.id}` ? '退回中…' : '拒绝'}
          </button>
        )}
        {isTodoCommand(command) && (
          <button
            type="button"
            className="wsx-btn wsx-btn--sm"
            disabled={busy === `resend-${command.id}`}
            onClick={(event) => { event.stopPropagation(); void resendCommand(command); }}
          >
            {busy === `resend-${command.id}` ? '重发中…' : '重发'}
          </button>
        )}
      </div>
    );
  };

  const renderHandoffCard = (item: Extract<Item, { kind: 'handoff' }>) => {
    const handoff = item.handoff;
    const from = runById.get(handoff.from_run_id) ?? null;
    const to = runById.get(handoff.to_run_id) ?? null;
    const state = HANDOFF_STATE[handoff.state] ?? { label: handoff.state, tone: 'muted' as Tone };
    const manifest = handoff.checkpoint?.artifact_manifest ?? [];
    const digest = handoff.checkpoint?.manifest_sha256 ?? handoff.manifest_sha256 ?? '';
    const control = controlOf(handoff, from?.agent_name ?? handoff.from_agent_id, to?.agent_name ?? handoff.to_agent_id);
    const command = handoffCommand(handoff);
    return (
      <article
        className={`mhx-msg is-handoff${selectedId === item.id ? ' is-selected' : ''}${readIds.has(item.id) ? ' is-read' : ''}`}
        data-id={item.id}
        onClick={() => selectItem(item.id)}
      >
        <div className="mhx-msg-top">
          <span className="mhx-kind is-handoff">交接</span>
          <span className="mhx-avatar">{initials(from?.agent_name ?? '?')}</span>
          <span className="mhx-who">
            <b>{from?.agent_name ?? handoff.from_agent_id}</b>
            <em>{ROLE[from?.actor_role ?? 'producer']}</em>
          </span>
          <span className="mhx-arrow" aria-label="发给">→</span>
          <span className="mhx-who">
            <b>{to?.agent_name ?? handoff.to_agent_id}</b>
            <em>{ROLE[to?.actor_role ?? 'verifier']}</em>
          </span>
          <Tag tone={state.tone}>{state.label}</Tag>
          <span className="mhx-time" title={formatDate(handoff.created_at)}>{relativeTime(handoff.created_at)}</span>
        </div>

        <p className="mhx-reason">{handoff.reason || '没有写交接原因'}</p>

        <div className="mhx-attach">
          <span className="mhx-attach-label">携带 {manifest.length} 个产物</span>
          <div className="mhx-artifacts">
            {manifest.slice(0, 3).map((artifact) => (
              <span key={artifact.artifact_id} className="mhx-artifact">
                <b>{artifact.name}</b>
                <em>v{artifact.version}</em>
                <code title={artifact.sha256}>{shortHash(artifact.sha256, 10)}</code>
              </span>
            ))}
            {manifest.length > 3 && <span className="mhx-artifact-more">+{manifest.length - 3}</span>}
          </div>
          {digest && <span className="mhx-digest">清单 {shortHash(digest, 16)}</span>}
        </div>

        <div className="mhx-msg-foot">
          <span className={`mhx-control${handoff.state === 'offered' ? ' is-pending' : ''}`}>
            控制权：{control.holder}
          </span>
          <span className="mhx-receipt">
            {handoff.state === 'offered'
              ? `等待 ${to?.agent_name ?? handoff.to_agent_id} 确认接收`
              : handoff.accepted_at ? `接收于 ${clock(handoff.accepted_at)}` : '接收时间未记录'}
          </span>
          {handoff.state === 'offered' && (
            <button
              type="button"
              className="wsx-btn wsx-btn--sm mhx-btn-danger"
              disabled={busy === `reject-handoff-${handoff.id}`}
              onClick={(event) => { event.stopPropagation(); void rejectHandoff(handoff); }}
            >
              {busy === `reject-handoff-${handoff.id}` ? '退回中…' : '拒绝交接'}
            </button>
          )}
          {command && renderCommandActions(command)}
        </div>
      </article>
    );
  };

  const renderCommandCard = (item: Extract<Item, { kind: 'command' }>) => {
    const command = item.command;
    const status = COMMAND_STATUS[command.delivery_status] ?? { label: command.delivery_status, tone: 'muted' as Tone };
    const run = command.run_id ? runById.get(command.run_id) ?? null : null;
    const artifacts = manifestOf(command.payload);
    const expected = textOf(command.payload, 'expected_delivery');
    return (
      <article
        className={`mhx-msg is-command${selectedId === item.id ? ' is-selected' : ''}${readIds.has(item.id) ? ' is-read' : ''}${command.delivery_status === 'expired' ? ' is-expired' : ''}`}
        data-id={item.id}
        onClick={() => selectItem(item.id)}
      >
        <div className="mhx-msg-top">
          <span className="mhx-kind is-command">指令</span>
          <span className="mhx-avatar is-command">{initials(command.sender?.name ?? '我')}</span>
          <span className="mhx-who">
            <b>{command.sender?.name || '我'}</b>
            <em>下发</em>
          </span>
          <span className="mhx-arrow" aria-label="发给">→</span>
          <span className="mhx-who">
            <b>{command.recipient?.name || '未指定接收方'}</b>
            <em>{COMMAND_TYPE[command.command_type] ?? command.command_type}</em>
          </span>
          <Tag tone={status.tone}>{status.label}</Tag>
          <span className="mhx-time" title={formatDate(command.created_at)}>{relativeTime(command.created_at)}</span>
        </div>

        <p className="mhx-reason">
          {expected || textOf(command.payload, 'instructions') || '这条指令没有写期望回传'}
        </p>

        {artifacts.length > 0 && (
          <div className="mhx-attach">
            <span className="mhx-attach-label">附带 {artifacts.length} 个产物</span>
            <div className="mhx-artifacts">
              {artifacts.slice(0, 3).map((artifact) => (
                <span key={artifact.artifact_id ?? artifact.name} className="mhx-artifact">
                  <b>{artifact.name}</b>
                  <em>v{artifact.version}</em>
                  <code title={artifact.sha256}>{shortHash(artifact.sha256, 10)}</code>
                </span>
              ))}
              {artifacts.length > 3 && <span className="mhx-artifact-more">+{artifacts.length - 3}</span>}
            </div>
          </div>
        )}

        <div className="mhx-msg-foot">
          <span className="mhx-control">执行：{runLabel(run)}</span>
          <span className="mhx-receipt">
            {command.delivery_status === 'acked' && command.ack_at ? `确认于 ${clock(command.ack_at)}` : `尝试 ${command.attempts} 次`}
          </span>
          {renderCommandActions(command)}
        </div>
      </article>
    );
  };

  const renderEvent = (item: Extract<Item, { kind: 'event' }>) => {
    const event = item.event;
    const run = event.run_id ? runById.get(event.run_id) ?? null : null;
    return (
      <article
        className={`mhx-event${selectedId === item.id ? ' is-selected' : ''}`}
        data-id={item.id}
        onClick={() => selectItem(item.id)}
      >
        <span className="mhx-event-dot" aria-hidden="true" />
        <span className="mhx-event-name">{EVENT_LABEL[event.event_type] ?? event.event_type}</span>
        <span className="mhx-event-sender">{event.sender?.name || event.sender?.type || '系统'}</span>
        {run && <span className="mhx-event-run">{nodeTitle(run.node_id)}</span>}
        {item.count && item.count > 1 && <span className="mhx-event-count">×{item.count}</span>}
        <span className="mhx-time">{relativeTime(event.created_at)}</span>
      </article>
    );
  };

  return (
    <section className="mhx" aria-label="消息与交接">
      <header className="mhx-head">
        <div className="mhx-head-main">
          <div className="mhx-title-row">
            <h2 className="mhx-title">消息与交接</h2>
            <CollabViewSwitch workspaceId={workspaceId} active="messages" node={search.get('node')} msg={selectedId} />
          </div>
        <p className="mhx-lead">
            {workspace.title} · 一条交接就是一个消息：谁发给谁、为什么发、对方接没接、带过去的产物版本，以及控制权在谁手上。
          </p>
        </div>
        <div className="mhx-head-actions">
          {unreadCount > 0 && (
            <button type="button" className="wsx-btn wsx-btn--sm" onClick={markAllRead}>
              全部已读（{unreadCount}）
            </button>
          )}
          <Link className="wsx-btn" to={`/work/${workspaceId}`}>工作面</Link>
        </div>
      </header>

      <div className="mhx-filters" role="group" aria-label="筛选消息">
        <div className="mhx-seg" role="group" aria-label="按类型筛选">
          {([
            ['all', '全部'],
            ['handoff', '交接'],
            ['command', '指令'],
            ['event', '事件'],
          ] as Array<[FilterType, string]>).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`mhx-seg-btn${type === key ? ' is-on' : ''}`}
              aria-pressed={type === key}
              onClick={() => setType(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mhx-seg" role="group" aria-label="分组方式">
          {([
            ['day', '按天'],
            ['reason', '按原因'],
          ] as Array<['day' | 'reason', string]>).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`mhx-seg-btn${groupMode === key ? ' is-on' : ''}`}
              aria-pressed={groupMode === key}
              onClick={() => setGroupMode(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <label className="mhx-filter">
          <span>Agent</span>
          <select className="wsx-select" aria-label="按 Agent 筛选" value={agentFilter} onChange={(event) => setAgentFilter(event.target.value)}>
            <option value="">全部 Agent</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.name}</option>
            ))}
          </select>
        </label>

        <label className="mhx-filter">
          <span>执行</span>
          <select className="wsx-select" aria-label="按执行筛选" value={runFilter} onChange={(event) => setRunFilter(event.target.value)}>
            <option value="">全部执行</option>
            {runs.map((run) => (
              <option key={run.id} value={run.id}>{runLabel(run)}</option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className={`mhx-chip${todoOnly ? ' is-on' : ''}`}
          aria-pressed={todoOnly}
          onClick={() => setTodoOnly((value) => !value)}
        >
          只看待处理
          {todoCount > 0 && <em>{todoCount}</em>}
        </button>

        {filtersActive && <button type="button" className="wsx-link" onClick={resetFilters}>清除筛选</button>}
      </div>

      {error && <div className="mhx-error" role="alert">{error}</div>}

      <div className="mhx-body">
        <div className="mhx-feed" aria-live="polite">
          {visible.length === 0 && (
            <div className="mhx-empty">
              <strong>{filtersActive ? '这个筛选下没有消息' : '还没有交接与指令'}</strong>
              <p>{filtersActive ? '换个 Agent 或执行看看，或者清除筛选。' : '在协作过程里派发任务、发起交接后，消息会出现在这里。'}</p>
              {filtersActive && <button type="button" className="wsx-btn wsx-btn--sm" onClick={resetFilters}>清除筛选</button>}
            </div>
          )}

          {groupMode === 'day' ? (
            visible.map((item, index) => {
              const previous = visible[index - 1];
              const newDay = !previous || formatDay(previous.at) !== formatDay(item.at);
              return (
                <div key={item.id} className="mhx-slot">
                  {newDay && <div className="mhx-day"><span>{dayLabel(item.at)}</span></div>}
                  {item.kind === 'handoff' && renderHandoffCard(item)}
                  {item.kind === 'command' && renderCommandCard(item)}
                  {item.kind === 'event' && renderEvent(item)}
                </div>
              );
            })
          ) : (
            reasonGroups.map((group) => {
              const collapsed = collapsedGroups.has(group.key);
              return (
                <div key={group.key} className="mhx-group">
                  <button
                    type="button"
                    className="mhx-group-head"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <span className="mhx-group-caret" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                    <span className="mhx-group-label">{group.label}</span>
                    <span className="mhx-group-count">{group.items.length}</span>
                  </button>
                  {!collapsed && (
                    <div className="mhx-group-body">
                      {group.items.map((item) => (
                        <div key={item.id} className="mhx-slot">
                          {item.kind === 'handoff' && renderHandoffCard(item)}
                          {item.kind === 'command' && renderCommandCard(item)}
                          {item.kind === 'event' && renderEvent(item)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <aside className="mhx-side" aria-label="这条消息的上下文">
          {!selected && (
            <div className="mhx-side-blank">
              <strong>选一条消息</strong>
              <p>点左边任一交接或指令查看详情。</p>
            </div>
          )}

          {selected?.kind === 'handoff' && (() => {
            const handoff = selected.handoff;
            const from = runById.get(handoff.from_run_id) ?? null;
            const to = runById.get(handoff.to_run_id) ?? null;
            const state = HANDOFF_STATE[handoff.state] ?? { label: handoff.state, tone: 'muted' as Tone };
            const manifest = handoff.checkpoint?.artifact_manifest ?? [];
            const digest = handoff.checkpoint?.manifest_sha256 ?? handoff.manifest_sha256 ?? '';
            const control = controlOf(handoff, from?.agent_name ?? handoff.from_agent_id, to?.agent_name ?? handoff.to_agent_id);
            const command = handoffCommand(handoff);
            return (
              <div className="mhx-detail">
                <div className="mhx-detail-head">
                  <span className="mhx-detail-kind">交接</span>
                  <Tag tone={state.tone}>{state.label}</Tag>
                </div>
                <p className="mhx-detail-reason">{handoff.reason || '没有写交接原因'}</p>

                <dl className="mhx-rows">
                  <div><dt>发送方</dt><dd>{from?.agent_name ?? handoff.from_agent_id} · {ROLE[from?.actor_role ?? 'producer']}</dd></div>
                  <div><dt>接收方</dt><dd>{to?.agent_name ?? handoff.to_agent_id} · {ROLE[to?.actor_role ?? 'verifier']}</dd></div>
                  <div><dt>发起时间</dt><dd>{formatDate(handoff.created_at)}</dd></div>
                  <div><dt>是否接受</dt><dd>{handoff.state === 'offered' ? '还没确认接收' : handoff.accepted_at ? `已接受 · ${formatDate(handoff.accepted_at)}` : '接受时间未记录'}</dd></div>
                  {handoff.finished_at && <div><dt>完成时间</dt><dd>{formatDate(handoff.finished_at)}</dd></div>}
                  <div><dt>接收指令</dt><dd>{command ? `${COMMAND_STATUS[command.delivery_status]?.label ?? command.delivery_status} · ${shortHash(command.id, 12)}` : '没有关联指令'}</dd></div>
                </dl>

                <div className="mhx-block">
                  <span className="mhx-block-title">控制的产物版本</span>
                  {manifest.length === 0 && <p className="mhx-hint">这次交接没有带产物。</p>}
                  {manifest.map((artifact) => (
                    <div key={artifact.artifact_id} className="mhx-manifest-row">
                      <div className="mhx-manifest-name">
                        <b>{artifact.name}</b>
                        <em>v{artifact.version} · {bytes(artifact.size)}</em>
                      </div>
                      <code className="mhx-sha">{artifact.sha256}</code>
                    </div>
                  ))}
                  {digest && (
                    <div className="mhx-manifest-digest">
                      清单摘要 <code className="mhx-sha">{digest}</code>
                    </div>
                  )}
                </div>

                <div className="mhx-block">
                  <span className="mhx-block-title">控制权</span>
                  <div className={`mhx-holder${handoff.state === 'offered' ? ' is-pending' : ''}`}>
                    <b>{control.holder}</b>
                    <span>{control.note}</span>
                  </div>
                </div>

                <div className="mhx-block">
                  <span className="mhx-block-title">关联执行</span>
                  <div className="mhx-run-links">
                    <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => onOpenRun(handoff.from_run_id)}>
                      打开发起执行
                    </button>
                    <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => onOpenRun(handoff.to_run_id)}>
                      打开接收执行
                    </button>
                    <button type="button" className="wsx-link" onClick={() => onOpenHandoff(handoff.id)}>
                      在协作过程里看这次交接
                    </button>
                  </div>
                </div>

                {handoffHistory(handoff).length > 0 && (
                  <div className="mhx-block">
                    <span className="mhx-block-title">同对象历史交接（{handoffHistory(handoff).length}）</span>
                    <ul className="mhx-history">
                      {handoffHistory(handoff).map((item) => {
                        const hFrom = runById.get(item.from_run_id)?.agent_name ?? item.from_agent_id;
                        const hTo = runById.get(item.to_run_id)?.agent_name ?? item.to_agent_id;
                        const hState = HANDOFF_STATE[item.state] ?? { label: item.state, tone: 'muted' as Tone };
                        return (
                          <li key={item.id}>
                            <button type="button" className="wsx-link" onClick={() => onOpenHandoff(item.id)}>
                              {hFrom} → {hTo}
                            </button>
                            <Tag tone={hState.tone}>{hState.label}</Tag>
                            <span className="mhx-count">{relativeTime(item.created_at)}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {command && isTodoCommand(command) && (
                  <div className="mhx-block">
                    <span className="mhx-block-title">待处理</span>
                    {renderCommandActions(command)}
                  </div>
                )}

                {handoff.state === 'offered' && (
                  <div className="mhx-block">
                    <span className="mhx-block-title">交接处理</span>
                    <div className="mhx-actions">
                      <button
                        type="button"
                        className="wsx-btn wsx-btn--sm mhx-btn-danger"
                        disabled={busy === `reject-handoff-${handoff.id}`}
                        onClick={() => void rejectHandoff(handoff)}
                      >
                        {busy === `reject-handoff-${handoff.id}` ? '退回中…' : '拒绝并退回发起方'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {selected?.kind === 'command' && (() => {
            const command = selected.command;
            const status = COMMAND_STATUS[command.delivery_status] ?? { label: command.delivery_status, tone: 'muted' as Tone };
            const run = command.run_id ? runById.get(command.run_id) ?? null : null;
            const artifacts = manifestOf(command.payload);
            const instructions = textOf(command.payload, 'instructions');
            const summaryItems = artifacts.length + (instructions ? 1 : 0);
            return (
              <div className="mhx-detail">
                <div className="mhx-detail-head">
                  <span className="mhx-detail-kind">指令 · {COMMAND_TYPE[command.command_type] ?? command.command_type}</span>
                  <Tag tone={status.tone}>{status.label}</Tag>
                </div>
                <dl className="mhx-rows">
                  <div><dt>发送方</dt><dd>{command.sender?.name || '我'}</dd></div>
                  <div><dt>接收方</dt><dd>{command.recipient?.name || '未指定'}</dd></div>
                  <div><dt>关联执行</dt><dd>{runLabel(run)}</dd></div>
                  <div><dt>尝试次数</dt><dd>{command.attempts} 次</dd></div>
                  {command.last_error && (
                    <div><dt>{command.ack_at ? '确认说明' : '最近错误'}</dt><dd>{command.last_error}</dd></div>
                  )}
                </dl>

                <div className="mhx-block">
                  <span className="mhx-block-title">状态流转</span>
                  <ol className="mhx-flow">
                    <li className="is-done">
                      <span>创建</span>
                      <em>{formatDate(command.created_at)}</em>
                    </li>
                    <li className={command.delivered_at ? 'is-done' : ''}>
                      <span>送达</span>
                      <em>{command.delivered_at ? formatDate(command.delivered_at) : '等本地 Agent 拉取'}</em>
                    </li>
                    <li className={command.ack_at ? 'is-done' : ''}>
                      <span>确认</span>
                      <em>{command.ack_at ? formatDate(command.ack_at) : '还没确认'}</em>
                    </li>
                  </ol>
                </div>

                {summaryItems > 0 && (
                  <details className="mhx-summary">
                    <summary>参数摘要（{summaryItems}）</summary>
                    {instructions && <p className="mhx-hint">{instructions}</p>}
                    {artifacts.length > 0 && artifacts.map((artifact) => (
                      <div key={artifact.artifact_id ?? artifact.name} className="mhx-manifest-row">
                        <div className="mhx-manifest-name">
                          <b>{artifact.name}</b>
                          <em>v{artifact.version} · {bytes(artifact.size)}</em>
                        </div>
                        <code className="mhx-sha">{artifact.sha256}</code>
                      </div>
                    ))}
                  </details>
                )}

                <div className="mhx-block">
                  <span className="mhx-block-title">操作</span>
                  <div className="mhx-actions">
                    {renderCommandActions(command)}
                    {run && <button type="button" className="wsx-link" onClick={() => onOpenRun(run.id)}>打开执行详情</button>}
                  </div>
                </div>
              </div>
            );
          })()}

          {selected?.kind === 'event' && (() => {
            const event = selected.event;
            const run = event.run_id ? runById.get(event.run_id) ?? null : null;
            const payloadRows = Object.entries(event.payload ?? {}).filter(([, value]) => (
              typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
            ));
            return (
              <div className="mhx-detail">
                <div className="mhx-detail-head">
                  <span className="mhx-detail-kind">{EVENT_LABEL[event.event_type] ?? event.event_type}</span>
                  {selected.count && selected.count > 1 && <Tag>{selected.count} 次</Tag>}
                </div>
                <dl className="mhx-rows">
                  <div><dt>时间</dt><dd>{formatDate(event.created_at)}</dd></div>
                  <div><dt>发出方</dt><dd>{event.sender?.name || event.sender?.type || '系统'}</dd></div>
                  <div><dt>关联执行</dt><dd>{runLabel(run)}</dd></div>
                </dl>
                {payloadRows.length > 0 && (
                  <div className="mhx-block">
                    <span className="mhx-block-title">事件内容</span>
                    <dl className="mhx-rows">
                      {payloadRows.map(([key, value]) => (
                        <div key={key}><dt>{key}</dt><dd className="mhx-payload-value">{String(value)}</dd></div>
                      ))}
                    </dl>
                  </div>
                )}
                {run && (
                  <div className="mhx-block">
                    <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => onOpenRun(run.id)}>打开执行详情</button>
                  </div>
                )}
              </div>
            );
          })()}
        </aside>
      </div>
    </section>
  );
}
