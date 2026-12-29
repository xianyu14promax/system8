import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  useAckCommand,
  useAddWorkspaceMessage,
  useHandoffRun,
  useHeartbeatAgent,
  usePauseRun,
  usePrepareWorkspace,
  useRegisterCollabAgent,
  useResendCommand,
  useResumeRun,
  useRevokeCollabAgent,
  useSaveWorkspacePlan,
  useSubmitRunVerification,
  useUpdateCollabAgent,
  useUpdateWorkspace,
  useWorkspace,
  useWorkspaceCollaboration,
  useWorkspaceEvents,
  useWorkspaceVerificationState,
  useWorkspaces,
} from '../lib/queries';
import type {
  CollabAgent,
  CollabCommand,
  CollabHandoff,
  CollabRun,
  CollabVerification,
  WorkspaceArtifact,
  WorkspaceEventItem,
  WorkspaceStep,
} from '../lib/types';
import { ApiError } from '../lib/api';
import { ErrorState, Loading, StatusDot, type DotTone } from '../components/ui';
import { useToast } from '../components/toast';
import { formatDate, relativeTime, shortHash } from '../lib/format';
import { DispatchDialog } from './WorkSurface';
import { DeliverySurface } from './DeliverySurface';
import { CollabViewSwitch, MessageCenter } from './MessageCenter';

/* ---------- 语义标签 ---------- */

type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'brand';
type Label = { label: string; tone: Tone };

const WORK_STATUS: Record<string, Label> = {
  draft: { label: '草稿', tone: 'muted' },
  active: { label: '进行中', tone: 'brand' },
  paused: { label: '已暂停', tone: 'warn' },
  ready: { label: '上下文已就绪', tone: 'brand' },
  submitted: { label: '已提交', tone: 'ok' },
  closed: { label: '已归档', tone: 'ok' },
};

const STEP_STATUS: Record<string, Label> = {
  pending: { label: '待执行', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '阻塞', tone: 'warn' },
};

function runDot(status: string): DotTone {
  if (status === 'running') return 'running';
  if (status === 'paused') return 'hold';
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'fail';
  return 'idle';
}

const RUN_STATUS: Record<string, Label> = {
  queued: { label: '待接收', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  paused: { label: '已暂停', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const HANDOFF_STATE: Record<string, Label> = {
  offered: { label: '已发起，等待接收', tone: 'warn' },
  accepted: { label: '已接收', tone: 'brand' },
  finished: { label: '已完成', tone: 'ok' },
  declined: { label: '已拒绝', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const VERDICT: Record<string, Label> = {
  pass: { label: '验证通过', tone: 'ok' },
  fail: { label: '验证未通过', tone: 'danger' },
  inconclusive: { label: '结论不明确', tone: 'warn' },
};

const VERIFICATION_STATE: Record<string, Label> = {
  not_required: { label: '不需要独立验证', tone: 'muted' },
  missing: { label: '尚无验证结论', tone: 'warn' },
  stale: { label: '验证结论已过期', tone: 'warn' },
  passed: { label: '验证通过', tone: 'ok' },
  pass: { label: '验证通过', tone: 'ok' },
  failed: { label: '验证未通过', tone: 'danger' },
  fail: { label: '验证未通过', tone: 'danger' },
  inconclusive: { label: '结论不明确', tone: 'warn' },
};

const COMMAND_STATUS: Record<string, Label> = {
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
  'run.dispatched': '运行已派发',
  'run.paused': '运行已暂停',
  'run.resumed': '运行已恢复',
  'run.completed': '运行完成',
  'run.failed': '运行失败',
  'handoff.offered': '交接已发起',
  'handoff.accepted': '交接已接受',
  'handoff.rejected': '交接被打回',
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
  'member.added': '成员加入',
  'member.removed': '成员移除',
  'assignment.created': '分工已派出',
  'assignment.updated': '分工已更新',
  'assignment.submitted': '分工已提交',
  'handoff.created': '交接已发起',
  'workspace.submitted': '交付已提交',
  'workspace.closed': '工作已归档',
  'workspace.reopened': '工作重新打开',
  'artifact.registered': '产物已登记',
  'artifact.restored': '产物恢复',
  'hermes.tool': '运行工具',
};

const STEP_KIND: Record<string, string> = {
  input: '准备输入',
  compose: '生产',
  review: '验证',
  handoff: '交接',
  manual: '人工',
};

const ROLE: Record<string, string> = {
  producer: '生产 Agent',
  verifier: '验证 Agent',
  manager: '管理 Agent',
  observer: '观察 Agent',
};

const POLICY: Record<string, string> = {
  manual: '每次确认',
  allowed: '允许派发',
  blocked: '禁止派发',
};

type Selection =
  | { kind: 'agent'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'handoff'; id: string }
  | { kind: 'verification'; id: string }
  | null;

/* ---------- URL 参数契约 ----------
   ?workspace=<id>  ?view=messages（缺省为协作过程）
   ?node=<kind>:<id>  kind ∈ run | handoff | verification | agent（协作过程选中项）
   ?msg=<id>          （消息与交接选中项，id 为 handoff.id / command.id / ev-<seq> / hb-<agentId>）
   切换视角时三个参数互相保留；选中项变化一律 replace，不产生历史记录。 */

const NODE_KINDS = ['run', 'handoff', 'verification', 'agent'] as const;
type NodeKind = typeof NODE_KINDS[number];

function parseNodeParam(raw: string | null): Selection {
  if (!raw) return null;
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon);
  const id = raw.slice(colon + 1);
  if (!id || !NODE_KINDS.includes(kind as NodeKind)) return null;
  return { kind: kind as NodeKind, id };
}

function selectionToNodeParam(selection: Selection): string | null {
  return selection ? `${selection.kind}:${selection.id}` : null;
}

function selectionExists(
  sel: Selection,
  deps: {
    runById: Map<string, CollabRun>;
    agentById: Map<string, CollabAgent>;
    handoffs: CollabHandoff[];
    verifications: CollabVerification[];
  },
): boolean {
  if (!sel) return false;
  switch (sel.kind) {
    case 'run':
      return deps.runById.has(sel.id);
    case 'agent':
      return deps.agentById.has(sel.id);
    case 'handoff':
      return deps.handoffs.some((item) => item.id === sel.id);
    case 'verification':
      return deps.verifications.some((item) => item.id === sel.id);
    default:
      return false;
  }
}

function Tag({ tone = 'muted', children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`wsx-tag wsx-tag--${tone}`}>{children}</span>;
}

function labelOf(map: Record<string, Label>, key: string | undefined | null): Label {
  if (!key) return { label: '未知', tone: 'muted' };
  return map[key] ?? { label: key, tone: 'muted' };
}

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${err.message}（${err.status} / ${err.code}）`;
  if (err instanceof Error) return err.message;
  return fallback;
}

function elapsed(from?: string | null, to?: string | null): string {
  if (!from) return '未开始';
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}

const ACTIVE_RUN = ['queued', 'running', 'paused'];

/* ---------- 主工作区 ---------- */

export function CollabSurface({ workspaceId: fixedWorkspaceId, embedded = false }: { workspaceId?: string; embedded?: boolean } = {}) {
  const [search, setSearch] = useSearchParams();
  const toast = useToast();

  const list = useWorkspaces();
  const workspaceId = fixedWorkspaceId || search.get('workspace') || list.data?.items[0]?.id || '';
  const view = search.get('view') === 'messages' ? 'messages' : 'process';
  const workspace = useWorkspace(workspaceId);
  const collab = useWorkspaceCollaboration(workspaceId);
  const events = useWorkspaceEvents(workspaceId);
  const ws = workspace.data;

  /* 局部改参：只写传入的键，其余参数（workspace / view / node / msg）原样保留；replace 不留历史。 */
  const patchParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    setSearch(next, { replace: true });
  };

  const artifactIds = useMemo(() => (ws?.artifacts ?? []).map((item) => item.id), [ws?.artifacts]);
  const verificationState = useWorkspaceVerificationState(workspaceId, artifactIds, Boolean(ws));

  /* 初始选中项从 URL 的 node 参数恢复；合法性在数据到齐后由下方 effect 校验。 */
  const [selection, setSelection] = useState<Selection>(() => parseNodeParam(search.get('node')));

  const applySelection = (next: Selection) => {
    setSelection(next);
    patchParams({ node: selectionToNodeParam(next) });
  };

  /* 从消息与交接跳回协作过程：选中对应节点并回到过程视角；workspace / node / msg 都保留。 */
  const openProcessNode = (next: Selection) => {
    setSelection(next);
    patchParams({ view: null, node: selectionToNodeParam(next) });
  };
  const [dispatchNodeId, setDispatchNodeId] = useState<string | null>(null);
  const [verifyRunId, setVerifyRunId] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [returnNote, setReturnNote] = useState('');
  const [returnNodeId, setReturnNodeId] = useState<string | null>(null);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [collapsedSteps, setCollapsedSteps] = useState<Set<string>>(new Set());

  const toggleStep = (stepId: string) => setCollapsedSteps((prev) => {
    const next = new Set(prev);
    if (next.has(stepId)) next.delete(stepId);
    else next.add(stepId);
    return next;
  });

  const prepare = usePrepareWorkspace(workspaceId);
  const updateWorkspace = useUpdateWorkspace(workspaceId);
  const savePlan = useSaveWorkspacePlan(workspaceId);
  const addMessage = useAddWorkspaceMessage(workspaceId);
  const handoffRun = useHandoffRun(workspaceId);

  const steps = useMemo(() => ws?.plan ?? [], [ws]);
  const agents = collab.data?.agents ?? [];
  const runs = collab.data?.runs ?? [];
  const handoffs = collab.data?.handoffs ?? [];
  const verifications = collab.data?.verifications ?? [];
  const commands = collab.data?.commands ?? [];
  const pendingCommands = collab.data?.pending_commands ?? [];
  const eventItems = events.data?.items ?? [];

  const runsByNode = useMemo(() => {
    const map = new Map<string, CollabRun[]>();
    for (const run of runs) {
      const bucket = map.get(run.node_id) ?? [];
      bucket.push(run);
      map.set(run.node_id, bucket);
    }
    return map;
  }, [runs]);

  const runById = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const artifactsByRun = useMemo(() => {
    const map = new Map<string, WorkspaceArtifact[]>();
    const byId = new Map((ws?.artifacts ?? []).map((item) => [item.id, item]));
    for (const execution of ws?.executions ?? []) {
      if (!execution.run_id) continue;
      const bucket = map.get(execution.run_id) ?? [];
      for (const id of execution.artifact_ids ?? []) {
        const artifact = byId.get(id);
        if (artifact && !bucket.includes(artifact)) bucket.push(artifact);
      }
      map.set(execution.run_id, bucket);
    }
    for (const handoff of handoffs) {
      const manifest = handoff.checkpoint?.artifact_manifest ?? [];
      const bucket = map.get(handoff.to_run_id) ?? [];
      for (const item of manifest) {
        const artifact = byId.get(item.artifact_id);
        if (artifact && !bucket.includes(artifact)) bucket.push(artifact);
      }
      map.set(handoff.to_run_id, bucket);
    }
    return map;
  }, [ws?.artifacts, ws?.executions, handoffs]);

  const commandsByRun = useMemo(() => {
    const map = new Map<string, CollabCommand[]>();
    for (const command of commands) {
      if (!command.run_id) continue;
      const bucket = map.get(command.run_id) ?? [];
      bucket.push(command);
      map.set(command.run_id, bucket);
    }
    return map;
  }, [commands]);

  const eventsByRun = useMemo(() => {
    const map = new Map<string, WorkspaceEventItem[]>();
    for (const event of eventItems) {
      if (!event.run_id) continue;
      const bucket = map.get(event.run_id) ?? [];
      bucket.push(event);
      map.set(event.run_id, bucket);
    }
    return map;
  }, [eventItems]);

  const verificationsByRun = useMemo(() => {
    const map = new Map<string, CollabVerification>();
    for (const verification of verifications) map.set(verification.run_id, verification);
    return map;
  }, [verifications]);

  const activeRuns = runs.filter((run) => ACTIVE_RUN.includes(run.status));
  const activeRun = activeRuns[activeRuns.length - 1] ?? null;
  const producerRuns = runs.filter((run) => run.actor_role !== 'verifier');
  const lastProducerRun = producerRuns[producerRuns.length - 1] ?? null;
  const lastCompletedProducer = [...producerRuns].reverse().find((run) => run.status === 'completed') ?? null;
  const verifierAgents = agents.filter((agent) => agent.role === 'verifier' && agent.status !== 'revoked');
  const latestVerification = verifications[verifications.length - 1] ?? null;
  const offeredHandoff = handoffs.find((item) => item.state === 'offered') ?? null;

  const focusNodeId = useMemo(() => {
    if (activeRun) return activeRun.node_id;
    const next = steps.find((step) => step.status !== 'done');
    return next?.id ?? null;
  }, [activeRun, steps]);

  const stageRefs = useRef<Record<string, HTMLElement | null>>({});
  useEffect(() => {
    if (!focusNodeId) return;
    stageRefs.current[focusNodeId]?.scrollIntoView({ block: 'nearest' });
  }, [focusNodeId, workspaceId]);

  /* 右侧默认不空着：进入工作后自动选中最该看的对象（正在执行 → 待接收交接 → 最新验证 → 最近一次执行）。
     每个工作只自动选一次，用户手动关闭后不再弹回。
     URL 带合法 node 时以 URL 为准（可刷新 / 可分享）；node 指向的对象已失效时清掉 node，再按上述顺序回退。 */
  const autoSelected = useRef<string | null>(null);
  const collabLoaded = Boolean(collab.data);
  useEffect(() => {
    const urlNode = parseNodeParam(search.get('node'));

    if (urlNode) {
      /* 协作数据未到齐前不判定失效，避免把刚打开链接里的合法 node 误清。 */
      if (!collabLoaded) return;
      if (selectionExists(urlNode, { runById, agentById, handoffs, verifications })) {
        setSelection((prev) => (prev && prev.kind === urlNode.kind && prev.id === urlNode.id ? prev : urlNode));
      } else {
        autoSelected.current = null;
        setSelection(null);
        patchParams({ node: null });
      }
      return;
    }

    if (selection || autoSelected.current === workspaceId) return;
    const pick = activeRun
      ? { kind: 'run' as const, id: activeRun.id }
      : offeredHandoff
        ? { kind: 'handoff' as const, id: offeredHandoff.id }
        : latestVerification
          ? { kind: 'verification' as const, id: latestVerification.id }
          : runs.length > 0
            ? { kind: 'run' as const, id: runs[runs.length - 1].id }
            : null;
    if (!pick) return;
    autoSelected.current = workspaceId;
    setSelection(pick);
    patchParams({ node: selectionToNodeParam(pick) });
  }, [workspaceId, selection, collabLoaded, activeRun, offeredHandoff, latestVerification, runs, runById, agentById, handoffs, verifications, search]);

  const act = async (run: () => Promise<unknown>, title: string, body: string) => {
    try {
      await run();
      toast.push(body, 'ok', title);
    } catch (err) {
      toast.push(messageOf(err, '操作失败'), 'error', '操作失败');
    }
  };

  const doHandoff = (run: CollabRun, toAgentId: string, reason: string) => {
    if (!toAgentId) {
      toast.push('先登记一个验证角色的 Agent', 'error', '没有验证 Agent');
      return;
    }
    void act(
      () => handoffRun.mutateAsync({ runId: run.id, to_agent_id: toAgentId, reason, confirm_user_assent: true }),
      '交接已发起',
      '验证实例已创建并收到验证指令；控制权在验证 Agent 手上',
    );
  };

  const returnToProducer = async (nodeId: string) => {
    const note = returnNote.trim();
    if (!note) return;
    try {
      await addMessage.mutateAsync({ kind: 'decision', content: `退回生产：${note}` });
      const next = steps.map((step) => (
        step.id === nodeId
          ? { ...step, status: 'pending' as const, run_id: null, note: `已退回：${note}` }
          : step
      ));
      await savePlan.mutateAsync(next);
      toast.push('节点已退回待执行；重新标记上下文就绪后即可再次派发', 'ok', '已退回生产');
      setReturnNodeId(null);
      setReturnNote('');
      setDispatchNodeId(nodeId);
    } catch (err) {
      toast.push(messageOf(err, '退回失败'), 'error', '退回失败');
    }
  };

  /* 拒绝交接：没有独立的拒绝/撤回接口，复用现有退回路径——写一条决策退回记录，并把发起步骤退回待执行。 */
  const rejectHandoff = (handoff: CollabHandoff) => {
    const producer = runById.get(handoff.from_run_id) ?? null;
    void act(
      () => addMessage.mutateAsync({
        kind: 'decision',
        content: `拒绝交接：退回生产 ${producer?.agent_name ?? handoff.from_agent_id}。`,
        meta: { handoff_id: handoff.id, action: 'reject' },
      }),
      '已拒绝交接',
      '退回记录已写入工作记录；可在退回意见里写明不达标项',
    );
    if (producer) setReturnNodeId(producer.node_id);
  };

  if (list.isLoading) {
    return <div className="cwx"><div className="wsx-state"><Loading label="正在读取工作" /></div></div>;
  }

  if (!list.isError && (list.data?.items.length ?? 0) === 0) {
    return (
      <div className="cwx">
        <div className="wsx-state">
          <div className="cwx-blank">
            <strong>还没有工作</strong>
            <p>协作过程围绕一件真实的工作展开。先新建工作，再回来推进 Agent 协作。</p>
            <Link className="wsx-btn wsx-btn--primary" to="/">去工作入口</Link>
          </div>
        </div>
      </div>
    );
  }

  if (workspace.isLoading) {
    return <div className="cwx"><div className="wsx-state"><Loading label="正在读取协作过程" /></div></div>;
  }

  if (workspace.isError || !ws) {
    return (
      <div className="cwx">
        <div className="wsx-state">
          <ErrorState error={workspace.error} retry={() => void workspace.refetch()} />
        </div>
      </div>
    );
  }

  const workStatus = labelOf(WORK_STATUS, ws.status);
  const contextReady = Boolean(collab.data?.prepared_at);
  const dispatchStep = steps.find((step) => step.id === dispatchNodeId) ?? null;
  const verifyRun = runs.find((run) => run.id === verifyRunId) ?? null;
  const selectedRun = selection?.kind === 'run' ? runById.get(selection.id) ?? null : null;
  const selectedAgent = selection?.kind === 'agent' ? agentById.get(selection.id) ?? null : null;
  const selectedHandoff = selection?.kind === 'handoff' ? handoffs.find((item) => item.id === selection.id) ?? null : null;
  const selectedVerification = selection?.kind === 'verification'
    ? verifications.find((item) => item.id === selection.id) ?? null
    : null;

  /* 当前正在发生什么 + 我能干预什么 */
  let nowTitle = '还没有派发任何执行';
  let nowDetail = '选一个步骤派发给生产 Agent。';
  let nowActions: React.ReactNode = null;

  if (activeRun && activeRun.status === 'queued') {
    nowTitle = `已派发，等待 ${activeRun.agent_name} 接收指令`;
    nowDetail = activeRun.actor_role === 'verifier'
      ? '交接携带的产物清单与 SHA256 已固定在这一轮版本上；验证 Agent 拉取指令后才开始核对。'
      : '指令在队列里；本地 Agent 主动拉取后才会开始执行，云端不代跑。';
    nowActions = (
      <>
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'run', id: activeRun.id })}>查看执行详情</button>
        {offeredHandoff && (
          <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'handoff', id: offeredHandoff.id })}>查看交接</button>
        )}
      </>
    );
  } else if (activeRun && activeRun.actor_role === 'verifier') {
    nowTitle = `${activeRun.agent_name} 正在独立验证`;
    nowDetail = `核对 ${artifactsByRun.get(activeRun.id)?.length ?? 0} 个产物版本 · 已用时 ${elapsed(activeRun.started_at)}。你可以暂停、查看它的输入，或直接写入验证结论。`;
    nowActions = (
      <>
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'run', id: activeRun.id })}>查看执行详情</button>
        <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setVerifyRunId(activeRun.id)}>写入验证结论</button>
      </>
    );
  } else if (activeRun) {
    nowTitle = `${activeRun.agent_name} 正在执行「${steps.find((step) => step.id === activeRun.node_id)?.title ?? activeRun.node_id}」`;
    nowDetail = `已用时 ${elapsed(activeRun.started_at)}。本地 Agent 需主动拉取指令并回传产物；你可以暂停、查看输入与指令。`;
    nowActions = (
      <>
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'run', id: activeRun.id })}>查看执行详情</button>
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'agent', id: activeRun.agent_row_id })}>谁在执行</button>
      </>
    );
  } else if (offeredHandoff) {
    nowTitle = '交接已发起，等待验证 Agent 接收';
    nowDetail = '验证实例已创建并收到验证指令；产物清单与 SHA256 已固定在这一轮版本上。';
    nowActions = <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'handoff', id: offeredHandoff.id })}>查看交接</button>;
  } else if (latestVerification && latestVerification.stale) {
    nowTitle = '产物已改版，验证结论已过期';
    nowDetail = '当前验证结论绑定的版本与产物最新版本不一致；提交交付会被拒绝，需要重新交接验证。';
    nowActions = lastCompletedProducer ? (
      <button
        type="button"
        className="wsx-btn wsx-btn--sm wsx-btn--primary"
        onClick={() => doHandoff(lastCompletedProducer, verifierAgents[0]?.id ?? '', '产物改版后重新验证')}
      >
        重新交接验证
      </button>
    ) : null;
  } else if (lastCompletedProducer && verifierAgents.length > 0 && !latestVerification) {
    nowTitle = '生产已完成，等待你交接给验证 Agent';
    nowDetail = `${lastCompletedProducer.agent_name} 已回传产物。交给另一个身份的 Agent 验证。`;
    nowActions = (
      <button
        type="button"
        className="wsx-btn wsx-btn--sm wsx-btn--primary"
        onClick={() => doHandoff(lastCompletedProducer, verifierAgents[0].id, '生产完成，交给独立验证')}
      >
        交接给验证 Agent
      </button>
    );
  } else if (latestVerification && latestVerification.verdict !== 'pass') {
    nowTitle = '验证未通过，等待你决定';
    nowDetail = `${latestVerification.verifier_agent_name} 的结论是 ${VERDICT[latestVerification.verdict]?.label ?? latestVerification.verdict}。你可以退回生产 Agent 修改，或重新交接验证。`;
    nowActions = (
      <>
        {lastCompletedProducer && (
          <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setReturnNodeId(lastCompletedProducer.node_id)}>退回生产 Agent</button>
        )}
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => applySelection({ kind: 'verification', id: latestVerification.id })}>查看验证依据</button>
      </>
    );
  } else if (latestVerification && latestVerification.verdict === 'pass' && !latestVerification.stale) {
    nowTitle = '独立验证通过，可以提交交付';
    nowDetail = `结论绑定 ${latestVerification.manifest.length} 个产物版本。到交付工作空间里逐个审阅、选择共享范围并提交。`;
    nowActions = (
      <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setDeliveryOpen(true)}>进入交付工作空间</button>
    );
  } else if (lastProducerRun && lastProducerRun.status === 'failed') {
    nowTitle = '上一次执行失败';
    nowDetail = lastProducerRun.reason || '本地 Agent 回报失败；可以重新派发或查看执行详情。';
    nowActions = (
      <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setDispatchNodeId(lastProducerRun.node_id)}>重新派发</button>
    );
  }

  return (
    <div className={`cwx${deliveryOpen ? ' is-delivery' : ''}${view === 'messages' && !deliveryOpen ? ' is-messages' : ''}${embedded ? ' is-embedded' : ''}`}>
      {/* 左：协作成员 */}
      <aside className="cwx-rail" aria-label="协作成员">
        <div className="wsx-rail-head">
          <span className="wsx-rail-title">协作成员</span>
          <button type="button" className="wsx-btn wsx-btn--ghost" onClick={() => setRegisterOpen((open) => !open)}>
            {registerOpen ? '收起' : '登记 Agent'}
          </button>
        </div>

        <div className="cwx-rail-body">
          <div className="cwx-member is-me">
            <span className="cwx-member-name">我</span>
            <span className="cwx-member-meta">发起人 · 决定派发、交接、退回与交付</span>
          </div>

          {agents.length === 0 && <p className="wsx-empty">还没有登记 Agent。生产 Agent 和验证 Agent 必须是两个不同身份。</p>}

          {agents.map((agent) => (
            <MemberCard
              key={agent.id}
              agent={agent}
              selected={selection?.kind === 'agent' && selection.id === agent.id}
              onSelect={() => applySelection({ kind: 'agent', id: agent.id })}
              workspaceId={workspaceId}
            />
          ))}

          {registerOpen && (
            <RegisterAgentForm workspaceId={workspaceId} onDone={() => setRegisterOpen(false)} />
          )}

          <div className="cwx-rail-note">
            {collab.data?.boundaries?.docs ?? '云端只做身份、授权、派发条件、实例与证据记录；Agent 在用户本地运行。'}
          </div>
        </div>
      </aside>

      {deliveryOpen ? (
        <DeliverySurface workspaceId={workspaceId} onClose={() => setDeliveryOpen(false)} />
      ) : view === 'messages' ? (
        ws && collab.data ? (
          <MessageCenter
            workspaceId={workspaceId}
            workspace={ws}
            collab={collab.data}
            events={eventItems}
            onOpenRun={(runId) => {
              openProcessNode({ kind: 'run', id: runId });
            }}
            onOpenHandoff={(handoffId) => {
              openProcessNode({ kind: 'handoff', id: handoffId });
            }}
          />
        ) : (
          <div className="mhx-loading">
            <Loading label="正在读取消息与交接" />
          </div>
        )
      ) : (
        <>
      {/* 中：协作过程 */}
      <section className="cwx-main" aria-label="协作过程">
        <header className="wsx-head">
          <div className="wsx-head-main">
            <div className="wsx-title-row">
              <select
                className="wsx-select"
                aria-label="选择工作"
                value={workspaceId}
                onChange={(event) => {
                  setSelection(null);
                  patchParams({ workspace: event.target.value, node: null, msg: null, view: null });
                }}
              >
                {(list.data?.items ?? []).map((item) => (
                  <option key={item.id} value={item.id}>{item.title}</option>
                ))}
              </select>
              <Tag tone={workStatus.tone}>{workStatus.label}</Tag>
              {ws.status !== 'closed' && (
                <Tag tone={contextReady ? 'ok' : 'warn'}>{contextReady ? '上下文已就绪' : '上下文未就绪'}</Tag>
              )}
              {verificationState.data && (
                <Tag tone={VERIFICATION_STATE[verificationState.data.status]?.tone ?? 'muted'}>
                  {VERIFICATION_STATE[verificationState.data.status]?.label ?? verificationState.data.status}
                </Tag>
              )}
            </div>
            {ws.goal && <p className="wsx-goal">{ws.goal}</p>}
            <div className="wsx-meta">
              <span>成员 {agents.length}</span>
              <span>执行 {runs.length}</span>
              <span>交接 {handoffs.length}</span>
              <span>验证 {verifications.length}</span>
              <span>待下发指令 {pendingCommands.length}</span>
            </div>
            <div className="wsx-head-tabs">
              <CollabViewSwitch workspaceId={workspaceId} active="process" node={search.get('node')} msg={search.get('msg')} />
            </div>
          </div>
          <div className="wsx-head-actions">
            {!contextReady && ws.status !== 'closed' && ws.status !== 'submitted' && (
              <button
                type="button"
                className="wsx-btn"
                disabled={prepare.isPending}
                onClick={() => void act(() => prepare.mutateAsync(), '上下文已就绪', '本地 Agent 可按当前上下文读取')}
              >
                {prepare.isPending ? '标记中…' : '标记上下文就绪'}
              </button>
            )}
            <button
              type="button"
              className="wsx-btn"
              disabled={updateWorkspace.isPending || ws.status === 'submitted' || ws.status === 'closed'}
              onClick={() => void act(
                () => updateWorkspace.mutateAsync({ status: ws.status === 'paused' ? 'active' : 'paused' }),
                ws.status === 'paused' ? '工作已恢复' : '工作已暂停',
                ws.status === 'paused' ? '状态回到进行中' : '产物、记录与实例保留',
              )}
            >
              {ws.status === 'paused' ? '恢复工作' : '暂停工作'}
            </button>
            <Link className="wsx-btn" to={`/work/${workspaceId}`}>工作面</Link>
            <button type="button" className="wsx-btn" onClick={() => setDeliveryOpen(true)}>交付</button>
            <Link className="wsx-link" to={`/plan?workspace=${workspaceId}`}>编排计划</Link>
          </div>
        </header>

        <div className="cwx-now">
          <span className={`cwx-now-dot${activeRun ? ' is-live' : ''}`} aria-hidden="true" />
          <div className="cwx-now-main">
            <strong>{nowTitle}</strong>
            <p>{nowDetail}</p>
          </div>
          <div className="cwx-now-actions">{nowActions}</div>
        </div>

        {returnNodeId && (
          <div className="cwx-return">
            <label className="wsx-field">
              <span>退回意见（会写入工作记录，并把这个步骤重置为待执行）</span>
              <textarea
                className="wsx-textarea"
                rows={2}
                value={returnNote}
                onChange={(event) => setReturnNote(event.target.value)}
                placeholder="写清哪里不达标、要生产 Agent 改什么"
              />
            </label>
            <div className="cwx-return-actions">
              <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => { setReturnNodeId(null); setReturnNote(''); }}>取消</button>
              <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" disabled={!returnNote.trim() || savePlan.isPending} onClick={() => void returnToProducer(returnNodeId)}>
                {savePlan.isPending ? '处理中…' : '确认退回并重新派发'}
              </button>
            </div>
          </div>
        )}

        <div className="cwx-flow">
          {steps.length === 0 && (
            <p className="wsx-empty">
              这个工作还没有执行计划。
              <Link className="wsx-link" to={`/plan?workspace=${workspaceId}`}>去编排计划</Link>
            </p>
          )}

          {steps.map((step, index) => {
            const nodeRuns = runsByNode.get(step.id) ?? [];
            const nodeHandoffs = handoffs.filter((item) => {
              const from = runById.get(item.from_run_id);
              const to = runById.get(item.to_run_id);
              return from?.node_id === step.id || to?.node_id === step.id;
            });
            const nodeVerifications = verifications.filter((item) => runById.get(item.run_id)?.node_id === step.id);
            const status = labelOf(STEP_STATUS, step.status);
            const isFocus = step.id === focusNodeId;
            const stepActiveRun = nodeRuns.find((run) => ACTIVE_RUN.includes(run.status)) ?? null;
            const collapsed = collapsedSteps.has(step.id);

            return (
              <section
                key={step.id}
                className={`cwx-stage${isFocus ? ' is-focus' : ''}${collapsed ? ' is-collapsed' : ''}`}
                ref={(element) => { stageRefs.current[step.id] = element; }}
                aria-label={`步骤 ${index + 1} ${step.title}`}
              >
                <header className="cwx-stage-head">
                  <button
                    type="button"
                    className="cwx-stage-toggle"
                    aria-expanded={!collapsed}
                    aria-label={collapsed ? `展开步骤 ${step.title}` : `折叠步骤 ${step.title}`}
                    onClick={() => toggleStep(step.id)}
                  >
                    <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                  </button>
                  <span className="wsx-step-index">{String(index + 1).padStart(2, '0')}</span>
                  <span className="cwx-stage-title">{step.title}</span>
                  <Tag tone="muted">{STEP_KIND[step.kind] ?? step.kind}</Tag>
                  <Tag tone={status.tone}>{status.label}</Tag>
                  {isFocus && <span className="cwx-focus-flag">当前焦点</span>}
                  {step.capability && <span className="wsx-mono">{step.capability}</span>}
                </header>

                {!collapsed && (
                  <div className="cwx-stage-body">
                    {step.instructions && <p className="cwx-stage-note">{step.instructions}</p>}
                    {step.note && <p className="cwx-stage-note is-muted">{step.note}</p>}

                    {nodeRuns.length === 0 && (
                      <div className="cwx-stage-empty">
                        {step.kind === 'review' ? (
                          <span>生产完成后，在生产执行上点「交接给验证 Agent」。</span>
                        ) : step.kind === 'manual' ? (
                          <>
                            <span>这一步由你完成：审阅产物、决定共享范围并提交。</span>
                            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setDeliveryOpen(true)}>
                              进入交付工作空间
                            </button>
                          </>
                        ) : (
                          <>
                            <span>还没有执行。</span>
                            <button
                              type="button"
                              className="wsx-btn wsx-btn--sm"
                              disabled={ws.status === 'submitted' || step.status === 'done'}
                              onClick={() => setDispatchNodeId(step.id)}
                            >
                              派发这一步
                            </button>
                          </>
                        )}
                      </div>
                    )}

                    {nodeRuns.map((run) => (
                      <RunCard
                        key={run.id}
                        run={run}
                        selected={selection?.kind === 'run' && selection.id === run.id}
                        artifactCount={artifactsByRun.get(run.id)?.length ?? 0}
                        onSelect={() => applySelection({ kind: 'run', id: run.id })}
                      />
                    ))}

                    {nodeHandoffs.map((item) => (
                      <HandoffCard
                        key={item.id}
                        handoff={item}
                        fromRun={runById.get(item.from_run_id) ?? null}
                        toRun={runById.get(item.to_run_id) ?? null}
                        selected={selection?.kind === 'handoff' && selection.id === item.id}
                        onSelect={() => applySelection({ kind: 'handoff', id: item.id })}
                      />
                    ))}

                    {nodeVerifications.map((item) => (
                      <VerificationCard
                        key={item.id}
                        verification={item}
                        selected={selection?.kind === 'verification' && selection.id === item.id}
                        onSelect={() => applySelection({ kind: 'verification', id: item.id })}
                      />
                    ))}

                    {stepActiveRun && stepActiveRun.actor_role === 'verifier' && (
                      <div className="cwx-stage-actions">
                        <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setVerifyRunId(stepActiveRun.id)}>
                          写入验证结论
                        </button>
                        <span className="wsx-hint">结论绑定本次交接的产物版本；产物再改需重新验证。</span>
                      </div>
                    )}

                    {nodeRuns.some((run) => run.actor_role !== 'verifier' && run.status === 'completed')
                      && verifierAgents.length > 0
                      && !nodeHandoffs.some((item) => item.state === 'offered')
                      && !nodeVerifications.some((item) => !item.stale) && (
                      <div className="cwx-stage-actions">
                        <button
                          type="button"
                          className="wsx-btn wsx-btn--sm"
                          onClick={() => {
                            const producer = nodeRuns.filter((run) => run.actor_role !== 'verifier' && run.status === 'completed').pop();
                            if (producer) doHandoff(producer, verifierAgents[0].id, '生产完成，交给独立验证');
                          }}
                        >
                          交接给验证 Agent
                        </button>
                        <span className="wsx-hint">交接会创建验证实例，并把产物清单与 SHA256 固定为它的输入。</span>
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </section>

      {/* 右：选中对象详情 */}
      <aside className="cwx-side" aria-label="详情">
        <div className="cwx-side-head">
          <span className="wsx-rail-title">
            {selection?.kind === 'agent' && 'Agent 工作身份'}
            {selection?.kind === 'run' && '执行详情'}
            {selection?.kind === 'handoff' && '交接详情'}
            {selection?.kind === 'verification' && '验证工作台'}
            {!selection && '详情'}
          </span>
          {selection && <button type="button" className="wsx-link" onClick={() => applySelection(null)}>关闭</button>}
        </div>

        <div className="cwx-side-body">
          {!selection && (
            <div className="cwx-blank">
              <strong>选一个对象进入</strong>
              <p>执行看输入与产物，交接看上下文与归属，验证看核对与证据。</p>
            </div>
          )}

          {selectedAgent && (
            <AgentDetail
              agent={selectedAgent}
              runs={runs.filter((run) => run.agent_row_id === selectedAgent.id)}
              workspaceId={workspaceId}
              onOpenRun={(runId) => applySelection({ kind: 'run', id: runId })}
            />
          )}

          {selectedRun && (
            <RunDetail
              workspaceId={workspaceId}
              run={selectedRun}
              step={steps.find((step) => step.id === selectedRun.node_id) ?? null}
              agent={agentById.get(selectedRun.agent_row_id) ?? null}
              artifacts={artifactsByRun.get(selectedRun.id) ?? []}
              commands={commandsByRun.get(selectedRun.id) ?? []}
              events={eventsByRun.get(selectedRun.id) ?? []}
              inputs={(ws.inputs ?? []).filter((input) => {
                const ids = selectedRun.context?.input_ids;
                return Array.isArray(ids) ? ids.includes(input.id) : true;
              })}
              verifiers={verifierAgents}
              verification={verificationsByRun.get(selectedRun.id) ?? null}
              runs={runs}
              handoffs={handoffs}
              onOpenVerification={(id) => applySelection({ kind: 'verification', id })}
              onWriteVerdict={() => setVerifyRunId(selectedRun.id)}
            />
          )}

          {selectedHandoff && (
            <HandoffDetail
              handoff={selectedHandoff}
              fromRun={runById.get(selectedHandoff.from_run_id) ?? null}
              toRun={runById.get(selectedHandoff.to_run_id) ?? null}
              artifacts={artifactsByRun.get(selectedHandoff.to_run_id) ?? []}
              runs={runs}
              handoffs={handoffs}
              onOpenRun={(runId) => applySelection({ kind: 'run', id: runId })}
              onReject={(handoff) => rejectHandoff(handoff)}
            />
          )}

          {selectedVerification && (
            <VerificationDetail
              verification={selectedVerification}
              producerRun={runById.get(selectedVerification.producer_run_id) ?? null}
              verifierRun={runById.get(selectedVerification.run_id) ?? null}
              onOpenRun={(runId) => applySelection({ kind: 'run', id: runId })}
              onRevalidate={lastCompletedProducer && verifierAgents[0]
                ? () => doHandoff(lastCompletedProducer, verifierAgents[0].id, '产物改版后重新验证')
                : undefined}
              onReturn={lastCompletedProducer ? () => setReturnNodeId(lastCompletedProducer.node_id) : undefined}
            />
          )}
        </div>
      </aside>
        </>
      )}

      {dispatchStep && (
        <DispatchDialog
          workspaceId={workspaceId}
          step={dispatchStep}
          agents={agents}
          contextReady={contextReady}
          onClose={() => setDispatchNodeId(null)}
        />
      )}

      {verifyRun && (
        <VerifyDialog
          workspaceId={workspaceId}
          run={verifyRun}
          onClose={() => setVerifyRunId(null)}
          onReject={() => {
            void act(
              () => addMessage.mutateAsync({
                kind: 'decision',
                content: '拒绝验证：退回生产 Agent 修改。',
                meta: { run_id: verifyRunId, action: 'reject' },
              }),
              '已拒绝并退回',
              '退回记录已写入工作记录；可在退回意见里写明不达标项',
            );
            if (lastCompletedProducer) setReturnNodeId(lastCompletedProducer.node_id);
            setVerifyRunId(null);
          }}
        />
      )}
    </div>
  );
}

/* ---------- 左：成员 ---------- */

function MemberCard({
  agent,
  selected,
  onSelect,
  workspaceId,
}: {
  agent: CollabAgent;
  selected: boolean;
  onSelect: () => void;
  workspaceId: string;
}) {
  const toast = useToast();
  const heartbeat = useHeartbeatAgent(workspaceId);
  const updateAgent = useUpdateCollabAgent(workspaceId);
  const revoke = useRevokeCollabAgent(workspaceId);
  const revoked = agent.status === 'revoked';

  return (
    <div className={`cwx-member${selected ? ' is-selected' : ''}${revoked ? ' is-revoked' : ''}`}>
      <button type="button" className="cwx-member-hit" onClick={onSelect}>
        <span className="cwx-member-name">{agent.name}</span>
        <Tag tone={revoked ? 'muted' : agent.online ? 'ok' : 'warn'}>
          {revoked ? '已撤销' : agent.online ? '在线' : '离线'}
        </Tag>
        <span className="cwx-member-role">{ROLE[agent.role] ?? agent.role}</span>
        <span className="cwx-member-meta">
          {agent.runtime || '未登记 Runtime'} · {agent.runtime_version || '版本未报'} · 心跳 {relativeTime(agent.last_seen_at)}
        </span>
        <span className="cwx-member-meta">
          {agent.capabilities.length ? agent.capabilities.join(' / ') : '未声明能力'}
        </span>
      </button>
      <div className="cwx-member-actions">
        <select
          className="wsx-select"
          aria-label={`${agent.name} 派发策略`}
          value={agent.dispatch_policy}
          disabled={revoked || updateAgent.isPending}
          onChange={(event) => void updateAgent.mutateAsync({ agentId: agent.id, dispatch_policy: event.target.value })
            .then(() => toast.push(`${agent.name} 的派发策略改为 ${POLICY[event.target.value] ?? event.target.value}`, 'ok', '策略已更新'))
            .catch((err) => toast.push(messageOf(err, '策略更新失败'), 'error', '策略更新失败'))}
        >
          <option value="manual">每次确认</option>
          <option value="allowed">允许派发</option>
          <option value="blocked">禁止派发</option>
        </select>
        <button
          type="button"
          className="wsx-btn wsx-btn--sm"
          disabled={revoked || heartbeat.isPending}
          onClick={() => void heartbeat.mutateAsync({ agentId: agent.id, host_label: '协作工作区登记' })
            .then(() => toast.push(`${agent.name} 已上报心跳；15 分钟内可派发`, 'ok', 'Runtime 已上线'))
            .catch((err) => toast.push(messageOf(err, '心跳失败'), 'error', '心跳失败'))}
        >
          登记心跳
        </button>
        {!revoked && (
          <button
            type="button"
            className="wsx-link"
            onClick={() => void revoke.mutateAsync(agent.id)
              .then(() => toast.push(`${agent.name} 已撤销，不能再接收派发`, 'ok', '已撤销'))
              .catch((err) => toast.push(messageOf(err, '撤销失败'), 'error', '撤销失败'))}
          >
            撤销
          </button>
        )}
      </div>
    </div>
  );
}

export function RegisterAgentForm({ workspaceId, onDone }: { workspaceId: string; onDone: () => void }) {
  const toast = useToast();
  const register = useRegisterCollabAgent(workspaceId);
  const [form, setForm] = useState({ name: '', role: 'producer', runtime: '', capabilities: '' });

  return (
    <div className="cwx-register">
      <label className="wsx-field">
        <span>名称</span>
        <input className="wsx-input" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="例如 本地验证 Agent" />
      </label>
      <label className="wsx-field">
        <span>角色</span>
        <select className="wsx-select" value={form.role} onChange={(event) => setForm({ ...form, role: event.target.value })}>
          <option value="producer">生产 Agent</option>
          <option value="verifier">验证 Agent</option>
          <option value="manager">管理 Agent</option>
          <option value="observer">观察 Agent</option>
        </select>
      </label>
      <label className="wsx-field">
        <span>Runtime</span>
        <input className="wsx-input" value={form.runtime} onChange={(event) => setForm({ ...form, runtime: event.target.value })} placeholder="local-claude" />
      </label>
      <label className="wsx-field">
        <span>声明能力（逗号分隔）</span>
        <input className="wsx-input" value={form.capabilities} onChange={(event) => setForm({ ...form, capabilities: event.target.value })} placeholder="sales-brief@0.1.0" />
      </label>
      <button
        type="button"
        className="wsx-btn wsx-btn--sm wsx-btn--primary"
        disabled={register.isPending || !form.name.trim()}
        onClick={() => void register.mutateAsync({
          name: form.name,
          role: form.role,
          runtime: form.runtime,
          agent_id: form.runtime || undefined,
          capabilities: form.capabilities.split(',').map((item) => item.trim()).filter(Boolean),
        }).then(() => {
          toast.push('身份已登记；它仍需上报 Runtime 心跳才能接收派发', 'ok', '已登记');
          onDone();
        }).catch((err) => toast.push(messageOf(err, '登记失败'), 'error', '登记失败'))}
      >
        {register.isPending ? '登记中…' : '写入登记'}
      </button>
    </div>
  );
}

/* ---------- 中：过程卡片 ---------- */

function RunCard({
  run,
  selected,
  artifactCount,
  onSelect,
}: {
  run: CollabRun;
  selected: boolean;
  artifactCount: number;
  onSelect: () => void;
}) {
  const status = labelOf(RUN_STATUS, run.status);
  return (
    <button type="button" className={`cwx-card${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <span className="cwx-card-head">
        <span className="cwx-card-who">{run.agent_name}</span>
        <Tag tone="muted">{ROLE[run.actor_role] ?? run.actor_role}</Tag>
        <StatusDot tone={runDot(run.status)} label={status.label} elapsed={elapsed(run.started_at, run.finished_at)} />
      </span>
      <span className="cwx-card-meta">
        <span className="wsx-mono">{run.id}</span>
        <span>第 {run.attempt} 次</span>
        <span>{run.runtime || '未登记 Runtime'}</span>
        <span>产物 {artifactCount}</span>
        {run.verdict && <span>结论 {run.verdict}</span>}
      </span>
      {run.reason && <span className="cwx-card-reason">{run.reason}</span>}
    </button>
  );
}

function HandoffCard({
  handoff,
  fromRun,
  toRun,
  selected,
  onSelect,
}: {
  handoff: CollabHandoff;
  fromRun: CollabRun | null;
  toRun: CollabRun | null;
  selected: boolean;
  onSelect: () => void;
}) {
  const state = labelOf(HANDOFF_STATE, handoff.state);
  const manifest = handoff.checkpoint?.artifact_manifest ?? [];
  return (
    <button type="button" className={`cwx-card is-handoff${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <span className="cwx-card-head">
        <span className="cwx-card-who">
          {fromRun?.agent_name ?? '生产'} → {toRun?.agent_name ?? '验证'}
        </span>
        <Tag tone={state.tone}>{state.label}</Tag>
        <span className="wsx-time">{relativeTime(handoff.created_at)}</span>
      </span>
      <span className="cwx-card-meta">
        <span>携带 {manifest.length} 个产物版本</span>
        {handoff.checkpoint?.manifest_sha256 && <span className="wsx-mono">{shortHash(handoff.checkpoint.manifest_sha256)}</span>}
        <span>控制权：{toRun?.agent_name ?? '待接收'}</span>
      </span>
      {handoff.reason && <span className="cwx-card-reason">{handoff.reason}</span>}
    </button>
  );
}

function VerificationCard({
  verification,
  selected,
  onSelect,
}: {
  verification: CollabVerification;
  selected: boolean;
  onSelect: () => void;
}) {
  const verdict = labelOf(VERDICT, verification.verdict);
  const failed = verification.checklist.filter((item) => item.passed === false).length;
  return (
    <button type="button" className={`cwx-card is-verification${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <span className="cwx-card-head">
        <span className="cwx-card-who">{verification.verifier_agent_name} 的验证结论</span>
        <Tag tone={verdict.tone}>{verdict.label}</Tag>
        {verification.stale && <Tag tone="warn">已过期</Tag>}
        <span className="wsx-time">{relativeTime(verification.created_at)}</span>
      </span>
      <span className="cwx-card-meta">
        <span>核对 {verification.checklist.length} 项</span>
        {failed > 0 && <span>未通过 {failed} 项</span>}
        <span>绑定 {verification.manifest.length} 个产物版本</span>
        <span className="wsx-mono">{shortHash(verification.manifest_sha256)}</span>
      </span>
      {verification.note && <span className="cwx-card-reason">{verification.note}</span>}
    </button>
  );
}

/* ---------- 右：详情 ---------- */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="cwx-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function AgentDetail({
  agent,
  runs,
  workspaceId,
  onOpenRun,
}: {
  agent: CollabAgent;
  runs: CollabRun[];
  workspaceId: string;
  onOpenRun: (runId: string) => void;
}) {
  return (
    <>
      <Section title="身份">
        <div className="cwx-kv">
          <span>名称</span><strong>{agent.name}</strong>
          <span>角色</span><span>{ROLE[agent.role] ?? agent.role}</span>
          <span>状态</span>
          <span>
            <Tag tone={agent.status === 'revoked' ? 'muted' : agent.online ? 'ok' : 'warn'}>
              {agent.status === 'revoked' ? '已撤销' : agent.online ? '在线' : '离线'}
            </Tag>
            <span className="wsx-count"> 心跳 {relativeTime(agent.last_seen_at)}</span>
          </span>
          <span>派发策略</span><span>{POLICY[agent.dispatch_policy] ?? agent.dispatch_policy}</span>
          <span>Agent 标识</span><span className="wsx-mono">{agent.agent_id || agent.agent_key}</span>
        </div>
      </Section>

      <Section title="运行位置">
        <div className="cwx-kv">
          <span>Runtime</span><span>{agent.runtime || '未登记'}</span>
          <span>版本</span><span>{agent.runtime_version || '未上报'}</span>
          <span>模型</span><span>{agent.model || '未上报'}</span>
        </div>
        <p className="wsx-hint">Runtime 是执行环境，由执行者自行选择。</p>
      </Section>

      <Section title="能力与权限">
        <div className="cwx-chips">
          {agent.capabilities.length === 0 && <span className="wsx-empty">未声明能力</span>}
          {agent.capabilities.map((item) => <span key={item} className="cwx-chip wsx-mono">{item}</span>)}
        </div>
        <div className="cwx-chips">
          {agent.permissions.length === 0 && <span className="wsx-empty">未声明权限</span>}
          {agent.permissions.map((item) => <span key={item} className="cwx-chip wsx-mono">{item}</span>)}
        </div>
      </Section>

      <Section title={`执行记录（${runs.length}）`}>
        {runs.length === 0 && <p className="wsx-empty">这个 Agent 还没有执行过。</p>}
        <ul className="cwx-list">
          {[...runs].reverse().map((run) => {
            const status = labelOf(RUN_STATUS, run.status);
            return (
              <li key={run.id}>
                <button type="button" className="wsx-link" onClick={() => onOpenRun(run.id)}>{run.id}</button>
                <Tag tone={status.tone}>{status.label}</Tag>
                <span className="wsx-count">{relativeTime(run.created_at)}</span>
              </li>
            );
          })}
        </ul>
        <p className="wsx-hint">工作 {workspaceId}</p>
      </Section>
    </>
  );
}

function RunDetail({
  workspaceId,
  run,
  step,
  agent,
  artifacts,
  commands,
  events,
  inputs,
  verifiers,
  verification,
  runs,
  handoffs,
  onOpenVerification,
  onWriteVerdict,
}: {
  workspaceId: string;
  run: CollabRun;
  step: WorkspaceStep | null;
  agent: CollabAgent | null;
  artifacts: WorkspaceArtifact[];
  commands: CollabCommand[];
  events: WorkspaceEventItem[];
  inputs: Array<{ id: string; name: string; kind: string; ref: string }>;
  verifiers: CollabAgent[];
  verification: CollabVerification | null;
  runs: CollabRun[];
  handoffs: CollabHandoff[];
  onOpenVerification: (id: string) => void;
  onWriteVerdict: () => void;
}) {
  const toast = useToast();
  const pause = usePauseRun(workspaceId);
  const resume = useResumeRun(workspaceId);
  const ack = useAckCommand(workspaceId);
  const resend = useResendCommand(workspaceId);
  const handoff = useHandoffRun(workspaceId);
  const addMessage = useAddWorkspaceMessage(workspaceId);
  const [target, setTarget] = useState(verifiers[0]?.id ?? '');
  const status = labelOf(RUN_STATUS, run.status);
  const context = run.context ?? {};
  const canHandoff = run.actor_role !== 'verifier' && run.status === 'completed' && verifiers.length > 0;
  const canVerify = run.actor_role === 'verifier' && ACTIVE_RUN.includes(run.status);

  const act = (fn: () => Promise<unknown>, title: string, body: string) => {
    void fn().then(() => toast.push(body, 'ok', title)).catch((err) => toast.push(messageOf(err, '操作失败'), 'error', '操作失败'));
  };

  /* 谁在等 / 卡在哪一步：只用现有 run 状态与关联交接字段推算，不新增接口。 */
  const runByIdLocal = useMemo(() => new Map(runs.map((item) => [item.id, item])), [runs]);
  const waitInfo = useMemo(() => {
    const blockedStep = step?.title ?? run.node_id;
    const mine = handoffs.filter((item) => item.from_run_id === run.id || item.to_run_id === run.id);
    const offered = mine.find((item) => item.state === 'offered');
    let waitParty = '';
    if (run.status === 'queued') waitParty = `${run.agent_name} 拉取指令后开始执行`;
    else if (run.status === 'running') waitParty = `${run.agent_name} 回传产物`;
    else if (run.status === 'paused') waitParty = '你恢复这轮执行后继续';
    else if (run.status === 'failed') waitParty = '你决定重新派发或退回生产';
    else if (offered) {
      const counter = offered.to_run_id === run.id
        ? (runByIdLocal.get(offered.to_run_id)?.agent_name ?? offered.to_agent_id)
        : (runByIdLocal.get(offered.from_run_id)?.agent_name ?? offered.from_agent_id);
      waitParty = offered.to_run_id === run.id ? `等待 ${counter} 接收交接` : `等待 ${counter} 对面接收交接`;
    } else if (run.status === 'completed') waitParty = '下游步骤接手处理';
    else waitParty = '暂无等待方';
    return { waitParty, blockedStep };
  }, [run, handoffs, step, runByIdLocal]);

  const rejectCommand = (command: CollabCommand) => act(
    () => addMessage.mutateAsync({
      kind: 'decision',
      content: `拒绝指令：${COMMAND_TYPE[command.command_type] ?? command.command_type} · ${command.recipient?.name ?? '未指定接收方'}，已退回发起方。`,
      meta: { command_id: command.id, action: 'reject' },
    }),
    '已拒绝并退回',
    '退回记录已写入工作记录；指令状态仍由后端驱动',
  );

  return (
    <>
      <Section title="等待与阻塞">
        <div className="cwx-kv">
          <span>谁在等</span><span>{waitInfo.waitParty}</span>
          <span>阻塞步骤</span><span>{waitInfo.blockedStep}</span>
        </div>
      </Section>

      <Section title="执行">
        <div className="cwx-kv">
          <span>执行者</span>
          <span><strong>{run.agent_name}</strong> · {ROLE[run.actor_role] ?? run.actor_role}</span>
          <span>状态</span>
          <span>
            <Tag tone={status.tone}>{status.label}</Tag>
            {ACTIVE_RUN.includes(run.status) && <span className="wsx-count"> 已用时 {elapsed(run.started_at)}</span>}
          </span>
          <span>实例</span><span className="wsx-mono">{run.id} · 第 {run.attempt} 次</span>
          <span>步骤</span><span>{step?.title ?? run.node_id}</span>
          <span>开始</span><span>{formatDate(run.started_at)}</span>
          {run.finished_at && <><span>结束</span><span>{formatDate(run.finished_at)}</span></>}
          {run.result_id && (
            <>
              <span>执行结果</span>
              <Link className="wsx-link wsx-mono" to={`/deliveries/${encodeURIComponent(run.result_id)}`}>{run.result_id}</Link>
            </>
          )}
          {run.verdict && <><span>结论</span><span>{run.verdict}</span></>}
        </div>
        {run.reason && <p className="cwx-note">{run.reason}</p>}
      </Section>

      <Section title="输入与上下文">
        {step?.instructions && <p className="cwx-note">{step.instructions}</p>}
        <div className="cwx-kv">
          <span>上下文摘要</span><span className="wsx-mono">{shortHash(run.context_digest)}</span>
          {typeof context.goal === 'string' && context.goal && <><span>目标</span><span>{context.goal}</span></>}
          {typeof context.requirement === 'string' && context.requirement && <><span>要求</span><span>{context.requirement}</span></>}
          <span>能力</span><span className="wsx-mono">{run.capability_ref || '未指定'}</span>
        </div>
        <div className="cwx-sub">输入材料 {inputs.length}</div>
        <ul className="cwx-list">
          {inputs.map((input) => (
            <li key={input.id}>
              <span>{input.name}</span>
              <span className="wsx-mono">{input.ref || input.kind}</span>
            </li>
          ))}
          {inputs.length === 0 && <li><span className="wsx-empty">这次执行没有绑定输入材料</span></li>}
        </ul>
        <p className="wsx-hint">上下文是这次派发时的快照；之后工作再改，不会静默改写这次执行。</p>
      </Section>

      <Section title="能力与权限">
        <div className="cwx-kv">
          <span>Runtime</span><span>{run.runtime || agent?.runtime || '未登记'}</span>
          <span>在线</span><span>{agent ? (agent.online ? '在线' : '离线') : '未知'}</span>
          <span>权限</span><span className="wsx-mono">{agent?.permissions.join(' / ') || '未声明'}</span>
          <span>派发策略</span><span>{agent ? POLICY[agent.dispatch_policy] ?? agent.dispatch_policy : '未知'}</span>
        </div>
      </Section>

      <Section title={`产物（${artifacts.length}）`}>
        {artifacts.length === 0 && <p className="wsx-empty">这次执行还没有产物。生产 Agent 回传结果后才会出现在这里。</p>}
        <ul className="cwx-list">
          {artifacts.map((artifact) => (
            <li key={artifact.id}>
              <span>{artifact.name}</span>
              <span className="wsx-mono">v{artifact.version} · {shortHash(artifact.sha256)}</span>
              <span className="wsx-count">{artifact.source}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={`消息与指令（${commands.length}）`}>
        {commands.length === 0 && <p className="wsx-empty">没有与这次执行相关的指令。</p>}
        {commands.map((command) => {
          const delivery = labelOf(COMMAND_STATUS, command.delivery_status);
          const actionable = command.delivery_status === 'pending' || command.delivery_status === 'delivered';
          return (
            <div key={command.id} className={`cwx-cmd${command.delivery_status === 'expired' ? ' is-expired' : ''}`}>
              <div className="cwx-cmd-head">
                <strong>{COMMAND_TYPE[command.command_type] ?? command.command_type}</strong>
                <span className="wsx-count">→ {command.recipient?.name ?? command.recipient?.id}</span>
                <Tag tone={delivery.tone}>{delivery.label}</Tag>
              </div>
              <div className="cwx-cmd-meta">
                <span className="wsx-mono">{command.id}</span>
                <span>尝试 {command.attempts} 次</span>
                <span>{relativeTime(command.created_at)}</span>
              </div>
              {typeof command.payload?.expected_delivery === 'string' && (
                <details className="cwx-cmd-summary">
                  <summary>参数摘要</summary>
                  <p className="wsx-hint">期望回传：{String(command.payload.expected_delivery)}</p>
                </details>
              )}
              <div className="cwx-cmd-actions">
                {actionable && (
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm wsx-btn--primary"
                    disabled={ack.isPending}
                    onClick={() => act(() => ack.mutateAsync({ commandId: command.id, note: '协作工作区确认接收' }), '已确认接收', '指令已标记为本地 Agent 接收')}
                  >
                    允许一次
                  </button>
                )}
                {actionable && (
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm cwx-btn-danger"
                    disabled={addMessage.isPending}
                    onClick={() => rejectCommand(command)}
                  >
                    拒绝
                  </button>
                )}
                {(command.delivery_status === 'expired' || command.delivery_status === 'failed' || command.delivery_status === 'pending') && (
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm"
                    disabled={resend.isPending}
                    onClick={() => act(() => resend.mutateAsync(command.id), '指令已重发', '已重新下发，等待本地 Agent 拉取')}
                  >
                    重发
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </Section>

      <Section title={`执行记录（${events.length}）`}>
        {events.length === 0 && <p className="wsx-empty">还没有事件。</p>}
        {events.map((event) => (
          <details key={event.id} className="wsx-ev">
            <summary>
              <span className="wsx-ev-name">{EVENT_LABEL[event.event_type] ?? event.event_type}</span>
              <span className="wsx-ev-sender">{event.sender?.name ?? event.sender?.id ?? '—'}</span>
              <time className="wsx-time" dateTime={event.created_at}>{relativeTime(event.created_at)}</time>
            </summary>
            <pre className="wsx-ev-payload">{JSON.stringify(event.payload ?? {}, null, 2)}</pre>
          </details>
        ))}
      </Section>

      <Section title="失败与恢复">
        <div className="cwx-actions">
          {run.status === 'running' && (
            <button type="button" className="wsx-btn wsx-btn--sm" disabled={pause.isPending} onClick={() => act(() => pause.mutateAsync({ runId: run.id, note: '协作工作区暂停' }), '已暂停', '运行已标记暂停并保存检查点')}>
              暂停
            </button>
          )}
          {run.status === 'paused' && (
            <button type="button" className="wsx-btn wsx-btn--sm" disabled={resume.isPending} onClick={() => act(() => resume.mutateAsync({ runId: run.id, note: '协作工作区恢复' }), '已恢复', '运行回到执行中，可从检查点继续')}>
              恢复
            </button>
          )}
          {canVerify && (
            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={onWriteVerdict}>写入验证结论</button>
          )}
          {verification && (
            <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => onOpenVerification(verification.id)}>查看验证依据</button>
          )}
        </div>

        {canHandoff && (
          <div className="cwx-handoff-form">
            <label className="wsx-field">
              <span>交接给独立验证 Agent</span>
              <select className="wsx-select" value={target} onChange={(event) => setTarget(event.target.value)}>
                {verifiers.map((item) => (
                  <option key={item.id} value={item.id}>{item.name} · {item.runtime || '未登记 Runtime'}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="wsx-btn wsx-btn--sm wsx-btn--primary"
              disabled={!target || handoff.isPending}
              onClick={() => act(
                () => handoff.mutateAsync({ runId: run.id, to_agent_id: target, reason: '生产完成，交给独立验证', confirm_user_assent: true }),
                '交接已发起',
                '验证实例已创建；输入是产物清单',
              )}
            >
              {handoff.isPending ? '交接中…' : '发起交接'}
            </button>
          </div>
        )}

        <p className="wsx-hint">暂停、恢复立即生效；交接生成一条待下发指令。</p>
      </Section>
    </>
  );
}

function HandoffDetail({
  handoff,
  fromRun,
  toRun,
  artifacts,
  runs,
  handoffs,
  onOpenRun,
  onReject,
}: {
  handoff: CollabHandoff;
  fromRun: CollabRun | null;
  toRun: CollabRun | null;
  artifacts: WorkspaceArtifact[];
  runs: CollabRun[];
  handoffs: CollabHandoff[];
  onOpenRun: (runId: string) => void;
  onReject: (handoff: CollabHandoff) => void;
}) {
  const state = labelOf(HANDOFF_STATE, handoff.state);
  const runName = (runId: string, fallback: string) => runs.find((item) => item.id === runId)?.agent_name ?? fallback;
  const history = handoffs
    .filter((item) => item.id !== handoff.id && (
      item.from_run_id === handoff.from_run_id
      || item.to_run_id === handoff.to_run_id
      || item.from_run_id === handoff.to_run_id
      || item.to_run_id === handoff.from_run_id
    ))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return (
    <>
      <Section title="交接">
        <div className="cwx-kv">
          <span>状态</span><span><Tag tone={state.tone}>{state.label}</Tag></span>
          <span>发出</span>
          <span>
            {fromRun ? <button type="button" className="wsx-link" onClick={() => onOpenRun(fromRun.id)}>{fromRun.agent_name}</button> : '—'}
          </span>
          <span>接收</span>
          <span>
            {toRun ? <button type="button" className="wsx-link" onClick={() => onOpenRun(toRun.id)}>{toRun.agent_name}</button> : '—'}
          </span>
          <span>控制权</span>
          <span>{handoff.state === 'offered' ? `等待 ${toRun?.agent_name ?? '验证 Agent'} 接收` : `${toRun?.agent_name ?? '验证 Agent'} 持有`}</span>
          <span>发起</span><span>{formatDate(handoff.created_at)}</span>
          {handoff.accepted_at && <><span>接收</span><span>{formatDate(handoff.accepted_at)}</span></>}
          {handoff.finished_at && <><span>完成</span><span>{formatDate(handoff.finished_at)}</span></>}
          {handoff.checkpoint?.manifest_sha256 && (
            <><span>清单摘要</span><span className="wsx-mono">{shortHash(handoff.checkpoint.manifest_sha256)}</span></>
          )}
        </div>
        {handoff.reason && <p className="cwx-note">{handoff.reason}</p>}
      </Section>

      <Section title={`携带的产物版本（${artifacts.length}）`}>
        {artifacts.length === 0 && <p className="wsx-empty">这次交接没有绑定产物。</p>}
        <ul className="cwx-list">
          {artifacts.map((artifact) => (
            <li key={artifact.id}>
              <span>{artifact.name}</span>
              <span className="wsx-mono">v{artifact.version} · {shortHash(artifact.sha256)}</span>
            </li>
          ))}
        </ul>
        <p className="wsx-hint">验证输入固定在这批版本上。</p>
      </Section>

      {history.length > 0 && (
        <Section title={`同对象历史交接（${history.length}）`}>
          <ul className="cwx-list">
            {history.map((item) => {
              const itemState = labelOf(HANDOFF_STATE, item.state);
              return (
                <li key={item.id}>
                  <button type="button" className="wsx-link" onClick={() => onOpenRun(item.from_run_id)}>
                    {runName(item.from_run_id, item.from_agent_id)} → {runName(item.to_run_id, item.to_agent_id)}
                  </button>
                  <Tag tone={itemState.tone}>{itemState.label}</Tag>
                  <span className="wsx-count">{relativeTime(item.created_at)}</span>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {handoff.state === 'offered' && (
        <Section title="交接处理">
          <div className="cwx-actions">
            <button type="button" className="wsx-btn wsx-btn--sm cwx-btn-danger" onClick={() => onReject(handoff)}>
              拒绝并退回发起方
            </button>
          </div>
        </Section>
      )}
    </>
  );
}

function VerificationDetail({
  verification,
  producerRun,
  verifierRun,
  onOpenRun,
  onRevalidate,
  onReturn,
}: {
  verification: CollabVerification;
  producerRun: CollabRun | null;
  verifierRun: CollabRun | null;
  onOpenRun: (runId: string) => void;
  onRevalidate?: () => void;
  onReturn?: () => void;
}) {
  const verdict = labelOf(VERDICT, verification.verdict);
  return (
    <>
      <Section title="验证任务">
        <div className="cwx-kv">
          <span>结论</span>
          <span>
            <Tag tone={verdict.tone}>{verdict.label}</Tag>
            {verification.stale && <Tag tone="warn">已过期</Tag>}
          </span>
          <span>验证者</span>
          <span>
            {verifierRun ? <button type="button" className="wsx-link" onClick={() => onOpenRun(verifierRun.id)}>{verification.verifier_agent_name}</button> : verification.verifier_agent_name}
          </span>
          <span>被验证</span>
          <span>
            {producerRun ? <button type="button" className="wsx-link" onClick={() => onOpenRun(producerRun.id)}>{producerRun.agent_name}</button> : '—'}
          </span>
          <span>时间</span><span>{formatDate(verification.created_at)}</span>
          {verification.evidence_result_id && (
            <>
              <span>证据</span>
              <Link className="wsx-link wsx-mono" to={`/deliveries/${encodeURIComponent(verification.evidence_result_id)}`}>{verification.evidence_result_id}</Link>
            </>
          )}
        </div>
        {verification.note && <p className="cwx-note">{verification.note}</p>}
      </Section>

      <Section title={`核对项（${verification.checklist.length}）`}>
        {verification.checklist.length === 0 && <p className="wsx-empty">没有逐项记录。</p>}
        <ul className="cwx-checklist">
          {verification.checklist.map((item, index) => (
            <li key={`${item.item}-${index}`}>
              <Tag tone={item.passed === true ? 'ok' : item.passed === false ? 'danger' : 'muted'}>
                {item.passed === true ? '通过' : item.passed === false ? '未通过' : '未定'}
              </Tag>
              <div>
                <div className="cwx-check-item">{item.item}</div>
                {item.evidence && <div className="cwx-check-evidence">依据：{item.evidence}</div>}
              </div>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={`绑定的产物版本（${verification.manifest.length}）`}>
        <ul className="cwx-list">
          {verification.manifest.map((item) => (
            <li key={`${item.artifact_id}-${item.version}`}>
              <span>{item.name}</span>
              <span className="wsx-mono">v{item.version} · {shortHash(item.sha256)}</span>
              {item.up_to_date === false && <Tag tone="warn">已改版</Tag>}
            </li>
          ))}
        </ul>
        {verification.stale && <p className="wsx-warn">当前产物版本与结论绑定的版本不一致；需要重新交接验证。</p>}
      </Section>

      <Section title="可以做什么">
        <div className="cwx-actions">
          {onRevalidate && (
            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={onRevalidate}>重新交接验证</button>
          )}
          {onReturn && verification.verdict !== 'pass' && (
            <button type="button" className="wsx-btn wsx-btn--sm" onClick={onReturn}>退回生产 Agent</button>
          )}
        </div>
      </Section>
    </>
  );
}

/* ---------- 验证结论写入 ---------- */

function VerifyDialog({
  workspaceId,
  run,
  onClose,
  onReject,
}: {
  workspaceId: string;
  run: CollabRun;
  onClose: () => void;
  onReject: () => void;
}) {
  const toast = useToast();
  const verify = useSubmitRunVerification(workspaceId);
  const [verdict, setVerdict] = useState<'pass' | 'fail' | 'inconclusive'>('pass');
  const [rows, setRows] = useState<Array<{ item: string; passed: boolean; evidence: string }>>([
    { item: '', passed: true, evidence: '' },
  ]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const submit = async () => {
    const checklist = rows
      .map((row) => ({ item: row.item.trim(), passed: row.passed, evidence: row.evidence.trim() }))
      .filter((row) => row.item);
    if (checklist.length === 0) {
      setError('至少写一条核对项：查了什么、依据在哪。');
      return;
    }
    setError('');
    try {
      const result = await verify.mutateAsync({ runId: run.id, verdict, checklist, note });
      toast.push(`结论已写入：${result.verification.verdict} · 绑定 ${result.verification.manifest.length} 个产物版本`, 'ok', '独立验证已记录');
      onClose();
    } catch (err) {
      setError(messageOf(err, '验证结论写入失败'));
    }
  };

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="写入验证结论">
      <div className="wsx-dialog cwx-dialog-wide">
        <div className="wsx-dialog-head">
          <strong>写入验证结论 · {run.agent_name}</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>
        <p className="wsx-hint">
          结论绑定本次交接的产物版本。
        </p>

        <details className="cwx-cmd-summary">
          <summary>参数摘要</summary>
          <div className="cwx-kv">
            <span>执行 Agent</span><span>{run.agent_name}</span>
            <span>执行实例</span><span className="wsx-mono">{run.id}</span>
            <span>步骤</span><span>{run.node_id}</span>
          </div>
        </details>

        <label className="wsx-field">
          <span>结论</span>
          <select className="wsx-select" value={verdict} onChange={(event) => setVerdict(event.target.value as typeof verdict)}>
            <option value="pass">pass · 逐项通过</option>
            <option value="fail">fail · 有未通过项</option>
            <option value="inconclusive">inconclusive · 证据不足</option>
          </select>
        </label>

        <div className="wsx-field">
          <span>核对项</span>
          <div className="cwx-rows">
            {rows.map((row, index) => (
              <div key={index} className="cwx-row">
                <input
                  className="wsx-input"
                  value={row.item}
                  placeholder="查了什么"
                  onChange={(event) => setRows((prev) => prev.map((item, i) => (i === index ? { ...item, item: event.target.value } : item)))}
                />
                <select
                  className="wsx-select"
                  aria-label="是否通过"
                  value={row.passed ? 'pass' : 'fail'}
                  onChange={(event) => setRows((prev) => prev.map((item, i) => (i === index ? { ...item, passed: event.target.value === 'pass' } : item)))}
                >
                  <option value="pass">通过</option>
                  <option value="fail">未通过</option>
                </select>
                <input
                  className="wsx-input"
                  value={row.evidence}
                  placeholder="依据（文件、段落、结果编号）"
                  onChange={(event) => setRows((prev) => prev.map((item, i) => (i === index ? { ...item, evidence: event.target.value } : item)))}
                />
                {rows.length > 1 && (
                  <button type="button" className="wsx-link" onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}>删除</button>
                )}
              </div>
            ))}
          </div>
          <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setRows((prev) => [...prev, { item: '', passed: true, evidence: '' }])}>
            添加核对项
          </button>
        </div>

        <label className="wsx-field">
          <span>说明（可选）</span>
          <textarea className="wsx-textarea" rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
        </label>

        {error && <div className="wsx-block"><p>{error}</p></div>}

        <div className="wsx-dialog-actions">
          <button type="button" className="wsx-btn cwx-btn-danger" onClick={onReject}>拒绝并退回</button>
          <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
          <button type="button" className="wsx-btn wsx-btn--primary" disabled={verify.isPending} onClick={() => void submit()}>
            {verify.isPending ? '写入中…' : '写入验证结论'}
          </button>
        </div>
      </div>
    </div>
  );
}
