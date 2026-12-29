import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CopyButton, ErrorState, Loading } from '../components/ui';
import { Dialog, Drawer } from '../components/overlays';
import { useToast } from '../components/toast';
import {
  useAgent,
  useDiscoverCapabilities,
  useSaveWorkspacePlan,
  useWorkspace,
  useWorkspaceCollaboration,
  useWorkspaceHandoff,
  useWorkspaces,
} from '../lib/queries';
import type {
  CollabAgent,
  CollabHandoff,
  CollabRun,
  CollabVerification,
  WorkspaceStep,
  WorkspaceStepKind,
  WorkspaceStepStatus,
} from '../lib/types';
import { capName, formatDate, formatDuration, relativeTime, runtimeLabel, workspaceStatusLabel } from '../lib/format';
import { ObjectRefs, PageSource } from '../components/evidence';

/* 计划编排工作区：按 Temporal「Recent Workflows」口径列执行记录，一行一次执行。
   点一行在右侧属性面板看该步骤的配置、执行记录与证据；计划节点的增改仍在右侧面板里做。
   选中节点写进 URL（?workspace=&node=），刷新或分享链接都停在同一节点上。 */

const ACTIVE_RUN = ['queued', 'running', 'paused'];

type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'brand';
type Label = { label: string; tone: Tone };

type Scope = 'all' | 'mine' | 'active' | 'done' | 'failed';

const KIND_LABEL: Record<WorkspaceStepKind, string> = {
  input: '准备输入',
  compose: '起草',
  review: '独立验证',
  handoff: '交接',
  manual: '人工',
};

const KIND_HINT: Record<WorkspaceStepKind, string> = {
  input: '把要求与材料整理成上下文。',
  compose: '由生产 Agent 用指定能力做出产物。',
  review: '由独立验证 Agent 检查产物；验证实例只能通过交接创建。',
  handoff: '把产物连同版本交给下一步的人，记录控制权转移。',
  manual: '由你自己完成，Agent 不代做。',
};

const STATUS_LABEL: Record<WorkspaceStepStatus, Label> = {
  pending: { label: '待执行', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '阻塞', tone: 'warn' },
};

const WORK_STATUS: Record<string, Label> = {
  draft: { label: '草稿', tone: 'muted' },
  active: { label: '进行中', tone: 'brand' },
  paused: { label: '已暂停', tone: 'warn' },
  ready: { label: '上下文已就绪', tone: 'brand' },
  submitted: { label: '已提交', tone: 'ok' },
  closed: { label: '已归档', tone: 'ok' },
};

const CONDITION_LABEL: Record<WorkspaceStep['condition'], string> = {
  always: '总是执行',
  success: '上游成功后',
  failure: '上游失败后',
};

const ROLE_LABEL: Record<string, string> = {
  producer: '生产 Agent',
  verifier: '验证 Agent',
  manager: '管理 Agent',
  observer: '观察 Agent',
};

const ROLE_SHORT: Record<string, string> = {
  producer: '生产',
  verifier: '验证',
  manager: '管理',
  observer: '观察',
};

const RUN_LABEL: Record<string, Label> = {
  queued: { label: '待接收', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  paused: { label: '已暂停', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const HANDOFF_LABEL: Record<string, Label> = {
  offered: { label: '待接收', tone: 'warn' },
  accepted: { label: '已接收', tone: 'brand' },
  finished: { label: '已完成', tone: 'ok' },
  declined: { label: '被拒绝', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const VERDICT_LABEL: Record<string, Label> = {
  pass: { label: '验证通过', tone: 'ok' },
  fail: { label: '验证未通过', tone: 'danger' },
  inconclusive: { label: '结论不明确', tone: 'warn' },
};

function Tag({ tone = 'muted', children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`wsx-tag wsx-tag--${tone}`}>{children}</span>;
}

function messageOf(err: unknown, fallback: string) {
  return err instanceof Error ? err.message : fallback;
}

export function PlanSurface() {
  const [search, setSearch] = useSearchParams();
  const toast = useToast();

  const list = useWorkspaces();
  const workspaceId = search.get('workspace') ?? list.data?.items[0]?.id ?? '';
  const nodeParam = search.get('node') ?? '';
  const workspace = useWorkspace(workspaceId);
  const collab = useWorkspaceCollaboration(workspaceId);
  const capabilities = useDiscoverCapabilities({});
  const agent = useAgent();
  const save = useSaveWorkspacePlan(workspaceId);
  const ws = workspace.data;

  const [steps, setSteps] = useState<WorkspaceStep[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [handoffStep, setHandoffStep] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);

  const [query, setQuery] = useState('');
  const [timeRange, setTimeRange] = useState<'all' | '7d'>('all');
  const [scope, setScope] = useState<Scope>('all');

  const loadedId = useRef('');

  const handoff = useWorkspaceHandoff(workspaceId, handoffStep, handoffOpen);

  /* 服务端计划是唯一真相：换工作或保存成功后整份覆盖；有未保存改动时不覆盖。
     地址栏里的 node 决定落哪个节点；失效的 node 回退第一个并把它从地址栏清掉。 */
  useEffect(() => {
    if (!ws) return;
    if (ws.id !== loadedId.current) {
      loadedId.current = ws.id;
      setSteps(ws.plan);
      setDirty(false);
      const wanted = nodeParam && ws.plan.some((step) => step.id === nodeParam) ? nodeParam : (ws.plan[0]?.id ?? null);
      setSelectedId(wanted);
      if (nodeParam && wanted !== nodeParam) {
        const next = new URLSearchParams(search);
        next.delete('node');
        setSearch(next, { replace: true });
      }
      return;
    }
    if (dirty) return;
    setSteps(ws.plan);
  }, [ws, dirty, nodeParam, search, setSearch]);

  /* 地址栏返回/前进或外部粘贴链接时，选中项跟着 node 走；没有 node 参数不清空当前选择。 */
  useEffect(() => {
    if (!nodeParam) return;
    setSelectedId((prev) => (steps.some((step) => step.id === nodeParam) ? nodeParam : prev));
  }, [nodeParam, steps]);

  const agents = useMemo<CollabAgent[]>(
    () => (collab.data?.agents ?? []).filter((item) => item.status !== 'revoked'),
    [collab.data],
  );
  const agentByKey = useMemo(() => new Map(agents.map((item) => [item.agent_key, item])), [agents]);
  const agentNameById = useMemo(() => new Map(agents.map((item) => [item.agent_id, item.name])), [agents]);

  const stepById = useMemo(() => new Map(steps.map((step) => [step.id, step])), [steps]);

  const runsByStep = useMemo(() => {
    const map = new Map<string, CollabRun[]>();
    for (const run of collab.data?.runs ?? []) {
      const bucket = map.get(run.node_id) ?? [];
      bucket.push(run);
      map.set(run.node_id, bucket);
    }
    for (const bucket of map.values()) bucket.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    return map;
  }, [collab.data]);

  const runNodeById = useMemo(
    () => new Map((collab.data?.runs ?? []).map((run) => [run.id, run.node_id])),
    [collab.data],
  );

  /* 产物按执行记录归到步骤：executions.step_id 就是步骤标识，不依赖 run_id 的两种口径。 */
  const producedByStep = useMemo(() => {
    const artifactById = new Map((ws?.artifacts ?? []).map((item) => [item.id, item.name]));
    const map = new Map<string, string[]>();
    for (const execution of ws?.executions ?? []) {
      const names = (execution.artifact_ids ?? [])
        .map((id) => artifactById.get(id))
        .filter((name): name is string => Boolean(name));
      if (!names.length) continue;
      const bucket = map.get(execution.step_id) ?? [];
      for (const name of names) if (!bucket.includes(name)) bucket.push(name);
      map.set(execution.step_id, bucket);
    }
    return map;
  }, [ws]);

  const capabilityItems = capabilities.data?.items ?? [];
  const runtimes = useMemo(() => {
    const set = new Set<string>();
    for (const item of agent.data?.runtimes ?? []) if (item.agent) set.add(item.agent);
    for (const item of agents) if (item.runtime) set.add(item.runtime);
    return [...set];
  }, [agent.data, agents]);

  const allRuns = useMemo(() => collab.data?.runs ?? [], [collab.data]);

  /* 列表口径：搜索（执行 ID / Agent / 步骤标题）+ 时间范围 + 范围筛选；新的排在前面。 */
  const filteredRuns = useMemo(() => {
    const q = query.trim().toLowerCase();
    const cutoff = timeRange === '7d' ? Date.now() - 7 * 24 * 60 * 60 * 1000 : null;
    return allRuns
      .filter((run) => {
        const step = stepById.get(run.node_id);
        const hay = [run.id, run.agent_name, step?.title ?? '', step ? KIND_LABEL[step.kind] : '']
          .join(' ')
          .toLowerCase();
        if (q && !hay.includes(q)) return false;
        const ts = Date.parse(run.started_at || run.created_at);
        if (cutoff && Number.isFinite(ts) && ts < cutoff) return false;
        if (scope === 'mine' && run.agent_id !== agent.data?.identity.id) return false;
        if (scope === 'active' && !ACTIVE_RUN.includes(run.status)) return false;
        if (scope === 'done' && run.status !== 'completed') return false;
        if (scope === 'failed' && !['failed', 'cancelled'].includes(run.status)) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.started_at || b.created_at) - Date.parse(a.started_at || a.created_at));
  }, [allRuns, query, timeRange, scope, stepById, agent.data]);

  const scopeCounts = useMemo(() => ({
    all: allRuns.length,
    mine: allRuns.filter((run) => run.agent_id === agent.data?.identity.id).length,
    active: allRuns.filter((run) => ACTIVE_RUN.includes(run.status)).length,
    done: allRuns.filter((run) => run.status === 'completed').length,
    failed: allRuns.filter((run) => ['failed', 'cancelled'].includes(run.status)).length,
  }), [allRuns, agent.data]);

  const stepRuns = (id: string) => runsByStep.get(id) ?? [];
  const producedNames = (id: string) => producedByStep.get(id) ?? [];

  const selected = steps.find((step) => step.id === selectedId) ?? null;
  const selectedAgent = selected?.agent_id ? agentByKey.get(selected.agent_id) ?? null : null;

  const expectedOutput = useMemo(() => {
    const cap = ws?.context?.capability;
    if (!cap || !selected?.capability) return '';
    if (`${cap.key}@${cap.version}` !== selected.capability) return '';
    const names = (cap.outputs ?? []).map((item) => `${item.name}${item.required ? '' : '（可选）'}`);
    return names.join('、');
  }, [ws, selected]);

  const activeStep = steps.find((step) => step.status === 'running') ?? null;

  const updateStep = (id: string, patch: Partial<WorkspaceStep>) => {
    setSteps((prev) => prev.map((step) => (step.id === id ? { ...step, ...patch } : step)));
    setDirty(true);
    setError('');
  };

  const selectWorkspace = (id: string) => {
    if (id === workspaceId) return;
    if (dirty) {
      setError('先把当前计划保存，或放弃修改，再切换工作。');
      return;
    }
    setError('');
    setSearch({ workspace: id });
  };

  /* 选中节点 = 面板状态，写进地址栏；换工作时不带 node。 */
  const selectNode = (id: string | null) => {
    setSelectedId(id);
    const next = new URLSearchParams(search);
    if (id) next.set('node', id);
    else next.delete('node');
    setSearch(next, { replace: true });
  };

  const addNode = () => {
    const nextNumber = steps.reduce((max, step) => {
      const match = step.id.match(/node-(\d+)/);
      return Math.max(max, match ? Number(match[1]) : 0);
    }, 0) + 1;
    const id = `node-${nextNumber}`;
    const node: WorkspaceStep = {
      id,
      title: '新步骤',
      kind: 'compose',
      capability: '',
      runtime: '',
      instructions: '',
      status: 'pending',
      depends_on: [],
      condition: 'success',
      result_id: null,
      note: '',
      agent_id: '',
      run_id: null,
      x: 0,
      y: 0,
    };
    setSteps((prev) => [...prev, node]);
    selectNode(id);
    setDirty(true);
    setError('');
  };

  const deleteNode = (id: string) => {
    setSteps((prev) => prev
      .filter((step) => step.id !== id)
      .map((step) => ({ ...step, depends_on: step.depends_on.filter((dep) => dep !== id) })));
    selectNode(null);
    setDirty(true);
  };

  const savePlan = async () => {
    if (!workspaceId) return;
    setError('');
    try {
      await save.mutateAsync(steps);
      setDirty(false);
      toast.push('刷新或重新打开仍然保留。保存会让上下文就绪标记作废，派发前回工作面重新准备。', 'ok', '计划已保存');
    } catch (err) {
      setError(messageOf(err, '计划保存失败'));
    }
  };

  const discard = () => {
    if (!ws) return;
    setSteps(ws.plan);
    setDirty(false);
    setError('');
    setSelectedId((prev) => (prev && ws.plan.some((step) => step.id === prev) ? prev : ws.plan[0]?.id ?? null));
    toast.push('已回到上次保存的计划。', 'ok', '未保存改动已丢弃');
  };

  const applyTemplate = (preset: 'four' | 'five') => {
    const cap = ws?.context?.capability ? `${ws.context.capability.key}@${ws.context.capability.version}` : '';
    const producer = agents.find((item) => item.role === 'producer') ?? null;
    const verifier = agents.find((item) => item.role === 'verifier') ?? null;
    const base = (index: number) => ({ x: 60, y: 40 + index * 200 });
    const bound = (step: WorkspaceStep, target: CollabAgent | null): WorkspaceStep => (
      target
        ? { ...step, agent_id: target.agent_key, runtime: target.runtime }
        : step
    );
    const four: WorkspaceStep[] = [
      {
        id: 'node-1', title: '准备输入', kind: 'input', capability: '', runtime: '',
        instructions: '把这件工作的要求与材料整理进上下文。', status: 'pending', depends_on: [],
        condition: 'always', result_id: null, note: '', agent_id: '', run_id: null, ...base(0),
      },
      bound({
        id: 'node-2', title: '起草产物', kind: 'compose', capability: cap, runtime: '',
        instructions: '按能力说明起草产物。', status: 'pending', depends_on: ['node-1'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(1),
      }, producer),
      bound({
        id: 'node-3', title: '独立验证', kind: 'review', capability: '', runtime: '',
        instructions: '逐项核对产物：要求项齐全、无敏感信息。', status: 'pending', depends_on: ['node-2'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(2),
      }, verifier),
      {
        id: 'node-4', title: '人工提交交付', kind: 'manual', capability: '', runtime: '',
        instructions: '我审阅产物、确认共享范围并提交交付。', status: 'pending', depends_on: ['node-3'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(3),
      },
    ];
    const five: WorkspaceStep[] = [
      four[0],
      four[1],
      bound({
        id: 'node-3', title: '把产物交给验证 Agent', kind: 'handoff', capability: '', runtime: '',
        instructions: '交接时写清交给谁、为什么交、产物版本是什么。', status: 'pending', depends_on: ['node-2'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(2),
      }, producer),
      bound({
        id: 'node-4', title: '独立验证', kind: 'review', capability: '', runtime: '',
        instructions: '在交接来的产物版本上核对，结论要绑定版本与 SHA256。', status: 'pending', depends_on: ['node-3'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(3),
      }, verifier),
      {
        id: 'node-5', title: '人工提交交付', kind: 'manual', capability: '', runtime: '',
        instructions: '我审阅产物、确认共享范围并提交交付。', status: 'pending', depends_on: ['node-4'],
        condition: 'success', result_id: null, note: '', agent_id: '', run_id: null, ...base(4),
      },
    ];
    const next = preset === 'four' ? four : five;
    setSteps(next);
    setSelectedId(next[0].id);
    setDirty(true);
    setTemplateOpen(false);
    setError('');
    toast.push('模板已套用到计划；点保存计划才会写入。', 'ok', '模板已套用');
  };

  const selectedRuns = selected ? stepRuns(selected.id) : [];
  const selectedHandoffs: CollabHandoff[] = selected
    ? (collab.data?.handoffs ?? []).filter((item) => runNodeById.get(item.from_run_id) === selected.id || runNodeById.get(item.to_run_id) === selected.id)
    : [];
  const selectedVerifications: CollabVerification[] = selected
    ? (collab.data?.verifications ?? []).filter((item) => runNodeById.get(item.run_id) === selected.id)
    : [];

  if (list.isLoading) {
    return <div className="plx"><div className="wsx-state"><Loading label="正在读取工作" /></div></div>;
  }

  if (!list.isError && (list.data?.items.length ?? 0) === 0) {
    return (
      <div className="plx">
        <div className="wsx-state">
          <div className="plx-blank">
            <strong>还没有工作可以编排</strong>
            <p>计划编排挂在某件真实工作上。先建一件工作，再回来写它怎么被执行。</p>
            <Link className="wsx-btn wsx-btn--primary" to="/">去工作入口</Link>
          </div>
        </div>
      </div>
    );
  }

  if (workspace.isError || !ws) {
    return (
      <div className="plx">
        <div className="wsx-state">
          {workspace.isError ? <ErrorState error={workspace.error} retry={() => workspace.refetch()} /> : <Loading label="正在读取计划" />}
        </div>
      </div>
    );
  }

  const workStatus = WORK_STATUS[ws.status] ?? { label: ws.status, tone: 'muted' as Tone };

  const scopeItems: Array<{ key: Scope; label: string }> = [
    { key: 'all', label: '全部执行' },
    { key: 'mine', label: '我这个身份' },
    { key: 'active', label: '进行中' },
    { key: 'done', label: '已完成' },
    { key: 'failed', label: '失败/已取消' },
  ];

  return (
    <div className="plx">
      <main className="plx-main">
        <header className="wsx-head plx-head">
          <div className="wsx-head-main">
            <div className="wsx-title-row plx-title-row">
              <h1 className="plx-title">计划编排</h1>
              <select
                className="wsx-select plx-work-select"
                value={ws.id}
                aria-label="选择工作"
                onChange={(event) => selectWorkspace(event.target.value)}
              >
                {(list.data?.items ?? []).map((item) => (
                  <option key={item.id} value={item.id}>{item.title}</option>
                ))}
              </select>
              <Tag tone={workStatus.tone}>{workStatus.label}</Tag>
              <span className={`plx-dirty${dirty ? ' is-dirty' : ''}`}>{dirty ? '有未保存改动' : '与已保存一致'}</span>
              {activeStep && <Tag tone="brand">当前执行：{activeStep.title}</Tag>}
            </div>
            <p className="wsx-goal">{ws.goal || '这件工作还没有写目标；计划里的步骤会缺少上下文。'}</p>
            <p className="plx-lead">
              一行一次执行：状态、执行编号、类型、起止时间分开列。点一行在右侧看步骤配置与证据。
            </p>
          </div>
          <div className="wsx-head-actions plx-head-actions">
            <button type="button" className="wsx-btn" onClick={addNode}>添加节点</button>
            <button type="button" className="wsx-btn" onClick={() => setTemplateOpen(true)}>套用模板</button>
            {dirty && <button type="button" className="wsx-btn wsx-btn--ghost" onClick={discard}>放弃修改</button>}
            <button
              type="button"
              className="wsx-btn wsx-btn--primary"
              onClick={() => void savePlan()}
              disabled={!dirty || save.isPending}
            >
              {save.isPending ? '保存中…' : '保存计划'}
            </button>
            <Link className="wsx-link" to={`/collab?workspace=${ws.id}`}>协作过程</Link>
          </div>
        </header>

        {error && <div className="plx-error" role="alert">{error}</div>}

        <div className="plx-body">
          <nav className="plx-scope" aria-label="执行范围">
            {scopeItems.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`plx-scope-btn${scope === item.key ? ' is-active' : ''}`}
                onClick={() => setScope(item.key)}
              >
                <span>{item.label}</span>
                <span className="plx-scope-count">{scopeCounts[item.key]}</span>
              </button>
            ))}
          </nav>

          <div className="plx-list-wrap">
            <div className="plx-toolbar">
              <label className="field plx-search">
                <span className="field-label">搜索</span>
                <input
                  className="wsx-input"
                  value={query}
                  placeholder="按执行 ID、Agent、步骤标题"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">时间范围</span>
                <select
                  className="wsx-select"
                  value={timeRange}
                  onChange={(event) => setTimeRange(event.target.value as 'all' | '7d')}
                >
                  <option value="all">全部</option>
                  <option value="7d">近 7 天</option>
                </select>
              </label>
              <button
                type="button"
                className="wsx-btn"
                onClick={() => { void collab.refetch(); void workspace.refetch(); }}
              >
                刷新
              </button>
            </div>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>状态</th><th>执行编号</th><th>类型</th><th>开始</th><th>结束</th></tr>
                </thead>
                <tbody className="records">
                  {filteredRuns.length === 0 && (
                    <tr>
                      <td colSpan={5} className="muted small" style={{ padding: '18px 12px' }}>
                        这个计划还没有执行记录。
                      </td>
                    </tr>
                  )}
                  {filteredRuns.map((run) => {
                    const step = stepById.get(run.node_id);
                    const label = RUN_LABEL[run.status] ?? { label: run.status, tone: 'muted' as Tone };
                    const typeLabel = step ? KIND_LABEL[step.kind] : (ROLE_LABEL[run.actor_role] ?? run.actor_role);
                    return (
                      <tr
                        key={run.id}
                        className={selectedId === run.node_id ? 'is-selected' : ''}
                        onClick={() => selectNode(step?.id ?? run.node_id)}
                      >
                        <td><Tag tone={label.tone}>{label.label}</Tag></td>
                        <td><span className="mono small" title={run.id}>#{run.id.slice(-6)}</span></td>
                        <td className="small">{typeLabel}</td>
                        <td className="mono tiny muted">{formatDate(run.started_at || run.created_at)}</td>
                        <td className="mono tiny muted">{run.finished_at ? formatDate(run.finished_at) : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </main>

      <aside className="plx-inspector" aria-label="步骤属性">
        <div className="plx-inspector-head">
          <h2>步骤属性</h2>
          {selected && <span className="tiny muted">第 {steps.findIndex((s) => s.id === selected.id) + 1} 步</span>}
        </div>
        <div className="plx-inspector-body">
          {!selected && (
            <div className="plx-blank is-small">
              <strong>还没选步骤</strong>
              <p>点列表里的执行记录，看它的配置、执行记录与证据。</p>
            </div>
          )}

          {selected && (
            <>
              <section className="plx-sec">
                <h3>这一步做什么</h3>
                <label className="wsx-field" htmlFor="plx-title">
                  <span>标题</span>
                  <input
                    id="plx-title"
                    className="wsx-input"
                    value={selected.title}
                    onChange={(event) => updateStep(selected.id, { title: event.target.value })}
                  />
                </label>
                <div className="plx-grid2">
                  <label className="wsx-field" htmlFor="plx-kind">
                    <span>步骤类型</span>
                    <select
                      id="plx-kind"
                      className="wsx-select"
                      value={selected.kind}
                      onChange={(event) => updateStep(selected.id, { kind: event.target.value as WorkspaceStepKind })}
                    >
                      {(Object.keys(KIND_LABEL) as WorkspaceStepKind[]).map((kind) => (
                        <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="wsx-field" htmlFor="plx-status">
                    <span>计划状态</span>
                    <select
                      id="plx-status"
                      className="wsx-select"
                      value={selected.status}
                      onChange={(event) => updateStep(selected.id, { status: event.target.value as WorkspaceStepStatus })}
                    >
                      {selected.status === 'done' && <option value="done">已完成</option>}
                      {(['pending', 'running', 'blocked', 'failed'] as WorkspaceStepStatus[]).map((status) => (
                        <option key={status} value={status}>{STATUS_LABEL[status].label}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="plx-hint">{KIND_HINT[selected.kind]}</p>
                <label className="wsx-field" htmlFor="plx-instructions">
                  <span>步骤说明（写清要产出什么、完成条件）</span>
                  <textarea
                    id="plx-instructions"
                    className="wsx-textarea"
                    rows={4}
                    value={selected.instructions}
                    placeholder="例如：产出 brief.md 与 brief.csv，含交付周期、风险与报价；不写客户隐私。"
                    onChange={(event) => updateStep(selected.id, { instructions: event.target.value })}
                  />
                </label>
              </section>

              <section className="plx-sec">
                <h3>谁来做 · 用什么 · 产出什么</h3>
                <div className="plx-bind" data-bind="summary">
                  <span className="plx-bind-step">{selected.title}</span>
                  <span className="plx-bind-arrow" aria-hidden="true">→</span>
                  <span className={selectedAgent ? '' : 'is-missing'}>{selectedAgent ? selectedAgent.name : '未绑定 Agent'}</span>
                  <span className="plx-bind-arrow" aria-hidden="true">→</span>
                  <span className={selected.runtime ? 'mono' : 'mono is-missing'}>{selected.runtime ? runtimeLabel[selected.runtime] ?? '已登记环境' : '执行环境未指定'}</span>
                  <span className="plx-bind-arrow" aria-hidden="true">→</span>
                  <span className={selected.capability ? 'mono' : 'mono is-missing'}>{selected.capability ? `${capName(selected.capability.split('@')[0])}${selected.capability.includes('@') ? ` ${selected.capability.split('@')[1]}` : ''}` : '能力未绑定'}</span>
                  <span className="plx-bind-arrow" aria-hidden="true">→</span>
                  <span className={producedNames(selected.id).length || expectedOutput ? '' : 'is-missing'}>
                    {producedNames(selected.id).length ? producedNames(selected.id).join('、') : (expectedOutput || '产出未声明')}
                  </span>
                </div>

                <label className="wsx-field" htmlFor="plx-agent">
                  <span>执行 Agent（登记在你本地的真实身份）</span>
                  <select
                    id="plx-agent"
                    className="wsx-select"
                    value={selected.agent_id ?? ''}
                    onChange={(event) => {
                      const next = agents.find((item) => item.agent_key === event.target.value) ?? null;
                      updateStep(selected.id, {
                        agent_id: next?.agent_key ?? '',
                        runtime: next ? next.runtime : selected.runtime,
                      });
                    }}
                  >
                    <option value="">未绑定 Agent</option>
                    {agents.map((item) => (
                      <option key={item.id} value={item.agent_key}>
                        {item.name} · {ROLE_SHORT[item.role] ?? item.role}
                      </option>
                    ))}
                    {selected.agent_id && !agentByKey.has(selected.agent_id) && (
                      <option value={selected.agent_id}>原绑定 Agent（已不在名册）</option>
                    )}
                  </select>
                </label>
                {agents.length === 0 && (
                  <p className="plx-hint">
                    这件工作还没有登记 Agent。<Link className="wsx-link" to={`/collab?workspace=${ws.id}`}>先去协作过程登记</Link>，这里才能把步骤绑到具体的人。
                  </p>
                )}
                {selectedAgent && (
                  <p className="plx-hint">
                    {selectedAgent.name} 声明能力：{selectedAgent.capabilities.length ? selectedAgent.capabilities.join(' / ') : '未声明'}；
                    运行位置：{selectedAgent.runtime ? runtimeLabel[selectedAgent.runtime] ?? '已登记环境' : '未登记'}；{selectedAgent.online ? '最近有心跳' : '最近没有心跳'}。
                  </p>
                )}

                <div className="plx-grid2">
                  <label className="wsx-field" htmlFor="plx-runtime">
                    <span>执行环境</span>
                    <select
                      id="plx-runtime"
                      className="wsx-select"
                      value={selected.runtime}
                      onChange={(event) => updateStep(selected.id, { runtime: event.target.value })}
                    >
                      <option value="">未指定</option>
                      {runtimes.map((item) => <option key={item} value={item}>{runtimeLabel[item] ?? item}</option>)}
                      {selected.runtime && !runtimes.includes(selected.runtime) && (
                        <option value={selected.runtime}>{runtimeLabel[selected.runtime] ?? '原执行环境'}</option>
                      )}
                    </select>
                  </label>
                  <label className="wsx-field" htmlFor="plx-capability">
                    <span>使用能力</span>
                    <select
                      id="plx-capability"
                      className="wsx-select"
                      value={selected.capability}
                      onChange={(event) => updateStep(selected.id, { capability: event.target.value })}
                    >
                      <option value="">不绑定能力</option>
                      {capabilityItems.map((item) => (
                        <option key={item.capability_key} value={`${item.capability_key}@${item.current_version}`}>
                          {capName(item.capability_key, item.name)} · v{item.current_version}
                        </option>
                      ))}
                      {selected.capability && !capabilityItems.some((item) => `${item.capability_key}@${item.current_version}` === selected.capability) && (
                        <option value={selected.capability}>原绑定能力（已下架）</option>
                      )}
                    </select>
                  </label>
                </div>
                {expectedOutput && (
                  <p className="plx-hint">工作上下文里这项能力声明会产出：{expectedOutput}。</p>
                )}

                {!selected.agent_id && (
                  <p className="plx-warn">这一步还没绑定 Agent，派发后会停在计划里。</p>
                )}
                {selected.kind === 'review' && selectedAgent && selectedAgent.role !== 'verifier' && (
                  <p className="plx-warn">验证步骤交给生产 Agent 会失去独立性。验证实例必须由交接创建，直接派发会被服务端拒绝。</p>
                )}
                {selected.kind !== 'review' && selectedAgent && selectedAgent.role === 'verifier' && (
                  <p className="plx-warn">验证 Agent 不承接生产步骤；它只在交接后进入验证步骤。</p>
                )}
                {selected.capability && selectedAgent && selectedAgent.capabilities.length > 0
                  && !selectedAgent.capabilities.some((item) => item === selected.capability || item.split('@')[0] === selected.capability.split('@')[0]) && (
                  <p className="plx-warn">
                    这个 Agent 没有声明「{selected.capability}」，派发时“能力匹配”这一项会不通过。
                  </p>
                )}
                {selected.runtime && selectedAgent && selectedAgent.runtime && selected.runtime !== selectedAgent.runtime && (
                  <p className="plx-warn">Runtime 和这个 Agent 登记的不一致；实际派发用的是 Agent 登记的 {selectedAgent.runtime}。</p>
                )}
              </section>

              <section className="plx-sec">
                <h3>什么时候执行</h3>
                <label className="wsx-field" htmlFor="plx-condition">
                  <span>执行条件（针对上游结果）</span>
                  <select
                    id="plx-condition"
                    className="wsx-select"
                    value={selected.condition}
                    onChange={(event) => updateStep(selected.id, { condition: event.target.value as WorkspaceStep['condition'] })}
                  >
                    {(Object.keys(CONDITION_LABEL) as Array<keyof typeof CONDITION_LABEL>).map((condition) => (
                      <option key={condition} value={condition}>{CONDITION_LABEL[condition]}</option>
                    ))}
                  </select>
                </label>
                <div className="wsx-field">
                  <span>上游依赖</span>
                  <div className="plx-deps">
                    {steps.filter((step) => step.id !== selected.id).map((step) => (
                      <label key={step.id} className="plx-dep">
                        <input
                          type="checkbox"
                          checked={selected.depends_on.includes(step.id)}
                          onChange={() => updateStep(selected.id, {
                            depends_on: selected.depends_on.includes(step.id)
                              ? selected.depends_on.filter((id) => id !== step.id)
                              : [...selected.depends_on, step.id],
                          })}
                        />
                        <span>{step.title}</span>
                      </label>
                    ))}
                    {steps.length <= 1 && <span className="plx-hint">还没有别的节点。</span>}
                  </div>
                </div>
              </section>

              <section className="plx-sec">
                <h3>已经发生的执行</h3>
                {selectedRuns.length === 0 && <p className="plx-hint">这一步还没有真实执行实例。派发在协作过程里做，这里只读展示。</p>}
                {selectedRuns.map((run) => {
                  const label = RUN_LABEL[run.status] ?? { label: run.status, tone: 'muted' as Tone };
                  return (
                    <div className={`plx-run is-${run.status}`} key={run.id} data-run={run.id}>
                      <div className="plx-run-head">
                        <span>{run.agent_name}</span>
                        <Tag tone={label.tone}>{label.label}</Tag>
                        <span className="wsx-mono" title={run.id}>#{run.id.slice(-6)}</span>
                      </div>
                      <div className="plx-run-meta">
                        <span>{ROLE_LABEL[run.actor_role] ?? run.actor_role}</span>
                        <span>{run.runtime ? runtimeLabel[run.runtime] ?? '已登记的运行环境' : '运行环境未登记'}</span>
                        <span>第 {run.attempt} 次</span>
                        <span>{relativeTime(run.created_at)}</span>
                        <span>
                          {run.finished_at
                            ? `耗时 ${formatDuration(run.started_at || run.created_at, run.finished_at)}`
                            : `已用 ${formatDuration(run.started_at || run.created_at, null)}`}
                        </span>
                      </div>
                      {run.reason && <p className="plx-run-reason">{run.reason}</p>}
                      {run.verdict && <p className="plx-run-reason">结论：{run.verdict}</p>}
                    </div>
                  );
                })}
                {producedNames(selected.id).length > 0 && (
                  <p className="plx-hint">这一步产出的产物：{producedNames(selected.id).join('、')}。</p>
                )}
                {selectedHandoffs.length > 0 && (
                  <div className="plx-evidence">
                    <span className="plx-evidence-title">交接</span>
                    {selectedHandoffs.map((item) => {
                      const label = HANDOFF_LABEL[item.state] ?? { label: item.state, tone: 'muted' as Tone };
                      return (
                        <div key={item.id} className="plx-evidence-row">
                          <Tag tone={label.tone}>{label.label}</Tag>
                          <span className="wsx-mono">{agentNameById.get(item.from_agent_id) ?? item.from_agent_id} → {agentNameById.get(item.to_agent_id) ?? item.to_agent_id}</span>
                          <span>{relativeTime(item.created_at)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {selectedVerifications.length > 0 && (
                  <div className="plx-evidence">
                    <span className="plx-evidence-title">验证结论</span>
                    {selectedVerifications.map((item) => {
                      const label = VERDICT_LABEL[item.verdict] ?? { label: item.verdict, tone: 'muted' as Tone };
                      return (
                        <div key={item.id} className="plx-evidence-row">
                          <Tag tone={label.tone}>{label.label}</Tag>
                          <span>{item.verifier_agent_name}</span>
                          <span>核对 {item.checklist.length} 项</span>
                          {item.stale && <span className="plx-warn-inline">结论已过期</span>}
                        </div>
                      );
                    })}
                  </div>
                )}
                <label className="wsx-field" htmlFor="plx-result">
                  <span>关联真实执行结果</span>
                  <input
                    id="plx-result"
                    className="wsx-input mono"
                    value={selected.result_id ?? ''}
                    placeholder="本地 Agent 回报成功后才能填；标记完成必须有关联结果"
                    onChange={(event) => updateStep(selected.id, { result_id: event.target.value.trim() || null })}
                  />
                </label>
                {selected.result_id && (
                  <Link className="wsx-link" to={`/deliveries/${encodeURIComponent(selected.result_id)}`}>
                    打开这次执行的结果与产物 →
                  </Link>
                )}
                {selected.note && <p className="plx-hint">步骤备注：{selected.note}</p>}
              </section>

              <section className="plx-sec plx-sec--actions">
                <div className="plx-actions">
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm"
                    onClick={() => { setHandoffStep(selected.id); setHandoffOpen(true); }}
                  >
                    生成任务书
                  </button>
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm"
                    disabled={selected.status === 'done'}
                    title={selected.status === 'done' ? '已完成步骤先重置才能标记' : undefined}
                    onClick={() => updateStep(selected.id, { status: 'done' })}
                  >
                    标记已完成
                  </button>
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm"
                    onClick={() => updateStep(selected.id, { status: 'pending', result_id: null, note: '' })}
                  >
                    重置状态
                  </button>
                  <button type="button" className="wsx-btn wsx-btn--sm plx-danger" onClick={() => deleteNode(selected.id)}>
                    删除节点
                  </button>
                </div>
                <p className="plx-hint">
                  标记完成需同时填真实交付编号。
                  <Link className="wsx-link" to={`/collab?workspace=${ws.id}`}>去协作过程推进 →</Link>
                </p>
              </section>
            </>
          )}
        </div>
      </aside>

      <ObjectRefs
        title="计划所属对象"
        api="GET /api/v1/workspaces/:id"
        refs={ws?.id ? [{
          type: 'Work',
          id: ws.id,
          label: ws.title,
          status: workspaceStatusLabel[ws.status] ?? ws.status,
          at: formatDate(ws.updated_at ?? ''),
          to: `/work/${encodeURIComponent(ws.id)}`,
        }] : []}
        emptyReason="暂无数据（当前计划未绑定工作）"
      />
      <ObjectRefs
        title="执行记录"
        api="GET /api/v1/workspaces/:id/collaboration"
        refs={allRuns.map((run) => ({
          type: 'Run',
          id: run.id,
          status: RUN_LABEL[run.status]?.label ?? run.status,
          at: relativeTime(run.started_at || run.created_at),
          to: `/work/${encodeURIComponent(ws.id)}?tab=executions`,
        }))}
        emptyReason="这个计划还没有执行记录"
      />
      <PageSource
        product="Temporal Recent Workflows（状态胶囊 / 计划 ID / 类型 / 起止两列）"
        shot="F:\System8-Research-Tmp\22-workflow-engine\screenshots\temporal-workflows-list.png"
      />

      <Dialog
        open={templateOpen}
        title="套用计划模板"
        kicker="只改计划，保存后才写入"
        onClose={() => setTemplateOpen(false)}
      >
        <div className="plx-templates">
          <p className="plx-hint">
            模板会替换全部节点（含已执行步骤）；要保留当前计划，先保存一份。
          </p>
          <button type="button" className="plx-template" onClick={() => applyTemplate('four')}>
            <strong>标准四步</strong>
            <span>准备输入 → 起草 → 独立验证 → 人工提交</span>
            <em>把已有的生产 Agent 与验证 Agent 直接写进对应步骤。</em>
          </button>
          <button type="button" className="plx-template" onClick={() => applyTemplate('five')}>
            <strong>含交接的五步</strong>
            <span>准备输入 → 起草 → 交接给验证 → 独立验证 → 人工提交</span>
            <em>验证实例必须由交接创建时，用这一套。</em>
          </button>
        </div>
      </Dialog>

      <Drawer
        open={handoffOpen}
        title="步骤任务书"
        kicker="基于已保存的计划生成"
        onClose={() => setHandoffOpen(false)}
      >
        {handoff.isLoading && <Loading label="正在生成任务书" />}
        {handoff.isError && <ErrorState error={handoff.error} retry={() => handoff.refetch()} />}
        {handoff.data && (
          <div className="stack">
            <CopyButton value={handoff.data.markdown} label="复制任务书" />
            <pre className="plx-handoff">{handoff.data.markdown}</pre>
            <p className="plx-hint">任务书按已保存的计划生成。</p>
          </div>
        )}
      </Drawer>
    </div>
  );
}
