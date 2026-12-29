import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CopyButton, ErrorState, Loading } from '../components/ui';
import { Drawer } from '../components/overlays';
import { useToast } from '../components/toast';
import {
  useAckCommand,
  useAgent,
  useDiscoverCapabilities,
  useDispatchGate,
  useDispatchRun,
  useHandoffRun,
  useHeartbeatAgent,
  usePauseRun,
  useRegisterCollabAgent,
  useResendCommand,
  useResumeRun,
  useSaveWorkspacePlan,
  useSubmitRunVerification,
  useUpdateCollabAgent,
  useUpdateWorkspace,
  useWorkspace,
  useWorkspaceCollaboration,
  useWorkspaceEvents,
  useWorkspaceHandoff,
  useWorkspaces,
} from '../lib/queries';
import type {
  CollabRun,
  Collaboration,
  DispatchGate,
  Workspace,
  WorkspaceStep,
  WorkspaceStepKind,
  WorkspaceStepStatus,
} from '../lib/types';
import { relativeTime } from '../lib/format';

const STEP_KIND_LABEL: Record<WorkspaceStepKind, string> = {
  input: '准备输入',
  compose: '起草',
  review: '检查',
  handoff: '交接',
  manual: '人工',
};

const STEP_STATUS_LABEL: Record<WorkspaceStepStatus, string> = {
  pending: '待执行',
  running: '执行中',
  done: '已完成',
  failed: '失败',
  blocked: '阻塞',
};

const CONDITION_LABEL = {
  always: '总是',
  success: '上游成功',
  failure: '上游失败',
};

const WORKSPACE_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  paused: '已暂停',
  ready: '待提交',
  submitted: '已提交',
};

function nodeById(steps: WorkspaceStep[], id: string | null) {
  return steps.find((step) => step.id === id) ?? null;
}

export function Collaboration() {
  const [search] = useSearchParams();
  const workspaces = useWorkspaces();
  const initialId = search.get('workspace') ?? '';
  const [workspaceId, setWorkspaceId] = useState(initialId);
  const workspace = useWorkspace(workspaceId);
  const save = useSaveWorkspacePlan(workspaceId);
  const updateWorkspace = useUpdateWorkspace(workspaceId);
  const capabilities = useDiscoverCapabilities({});
  const agent = useAgent();
  const toast = useToast();
  const [steps, setSteps] = useState<WorkspaceStep[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffStep, setHandoffStep] = useState<string | null>(null);
  const [error, setError] = useState('');
  const drag = useRef<{ id: string; pointerId: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const handoff = useWorkspaceHandoff(workspaceId, handoffStep, handoffOpen);
  const collab = useWorkspaceCollaboration(workspaceId);
  const collabNodes = collab.data?.nodes ?? [];

  useEffect(() => {
    if (!workspaceId && workspaces.data?.items?.length) {
      setWorkspaceId(workspaces.data.items[0].id);
    }
  }, [workspaceId, workspaces.data]);

  useEffect(() => {
    if (workspace.data) {
      setSteps(workspace.data.plan);
      setDirty(false);
      setSelectedId(workspace.data.plan[0]?.id ?? null);
    }
  }, [workspace.data]);

  const selected = nodeById(steps, selectedId);
  const runtimes = agent.data?.runtimes ?? [];
  const capabilityItems = capabilities.data?.items ?? [];

  const updateStep = (id: string, patch: Partial<WorkspaceStep>) => {
    setSteps((prev) => prev.map((step) => (step.id === id ? { ...step, ...patch } : step)));
    setDirty(true);
    setError('');
  };

  const addNode = () => {
    const nextNumber = steps.reduce((max, step) => {
      const match = step.id.match(/node-(\d+)/);
      return Math.max(max, match ? Number(match[1]) : 0);
    }, 0) + 1;
    const id = `node-${nextNumber}`;
    const maxY = steps.reduce((max, step) => Math.max(max, step.y), 0);
    const node: WorkspaceStep = {
      id,
      title: '新节点',
      kind: 'compose',
      capability: '',
      runtime: '',
      instructions: '',
      status: 'pending',
      depends_on: [],
      condition: 'success',
      result_id: null,
      note: '',
      x: 80,
      y: maxY + 150,
    };
    setSteps((prev) => [...prev, node]);
    setSelectedId(id);
    setDirty(true);
  };

  const deleteNode = (id: string) => {
    setSteps((prev) => prev
      .filter((step) => step.id !== id)
      .map((step) => ({ ...step, depends_on: step.depends_on.filter((dep) => dep !== id) })));
    setSelectedId(null);
    setDirty(true);
  };

  const connect = (id: string) => {
    if (!connectFrom) {
      setConnectFrom(id);
      return;
    }
    if (connectFrom === id) {
      setConnectFrom(null);
      return;
    }
    setSteps((prev) => prev.map((step) => (
      step.id === id && !step.depends_on.includes(connectFrom)
        ? { ...step, depends_on: [...step.depends_on, connectFrom] }
        : step
    )));
    setConnectFrom(null);
    setDirty(true);
  };

  const savePlan = async () => {
    if (!workspaceId) return;
    setError('');
    try {
      await save.mutateAsync(steps);
      setDirty(false);
      toast.push('执行计划已保存到工作。刷新后仍然保留。', 'ok', '计划已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '计划保存失败');
    }
  };

  const toggleWorkspaceRun = async () => {
    if (!workspaceId || !workspace.data) return;
    if (workspace.data.status === 'submitted') {
      toast.push('已提交，不能重新执行；先撤回交付或新建工作。', 'error', '执行已锁定');
      return;
    }
    const paused = workspace.data.status === 'paused';
    try {
      if (dirty) { await save.mutateAsync(steps); setDirty(false); }
      const runnable = steps.find((step) => step.status === 'failed')
        ?? steps.find((step) => step.status === 'pending' && step.depends_on.every((dep) => steps.find((item) => item.id === dep)?.status === 'done'));
      let nextSteps = steps;
      if (runnable) {
        nextSteps = steps.map((step) => step.id === runnable.id ? { ...step, status: 'running' as WorkspaceStepStatus, note: '已派发到本地 Runtime，等待执行回报' } : step);
        setSteps(nextSteps);
        await save.mutateAsync(nextSteps);
        setDirty(false);
      }
      if (workspace.data.status !== 'active') await updateWorkspace.mutateAsync({ status: 'active' });
      setHandoffStep(runnable?.id ?? null);
      setHandoffOpen(true);
      toast.push(
        paused ? '工作已恢复，当前节点已重新派发。' : '当前节点已设为执行中，任务书已打开。',
        'ok',
        paused ? '已恢复' : '等待本地执行',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法更新工作状态');
    }
  };

  const runSelectedNode = async () => {
    if (!selected || !workspace.data) return;
    if (workspace.data.status === 'submitted') {
      toast.push('已提交，不能重新执行；先撤回交付或新建工作。', 'error', '执行已锁定');
      return;
    }
    try {
      const nextSteps = steps.map((step) => step.id === selected.id
        ? { ...step, status: 'running' as WorkspaceStepStatus, note: '已派发到本地 Runtime，等待执行回报' }
        : step);
      setSteps(nextSteps);
      await save.mutateAsync(nextSteps);
      setDirty(false);
      if (workspace.data.status !== 'active') await updateWorkspace.mutateAsync({ status: 'active' });
      setHandoffStep(selected.id);
      setHandoffOpen(true);
      toast.push(`节点「${selected.title}」已标为执行中；任务书已打开。`, 'ok', '等待本地执行');
    } catch (err) {
      setError(err instanceof Error ? err.message : '节点派发失败');
    }
  };

  const pauseWorkspace = async () => {
    if (!workspaceId || !workspace.data) return;
    try {
      await updateWorkspace.mutateAsync({ status: 'paused' });
      if (steps.some((step) => step.status === 'running')) {
        const nextSteps = steps.map((step) => step.status === 'running'
          ? { ...step, status: 'blocked' as WorkspaceStepStatus, note: '工作已暂停，等待恢复或重跑' }
          : step);
        setSteps(nextSteps);
        await save.mutateAsync(nextSteps);
        setDirty(false);
      }
      toast.push('工作已暂停；运行中的节点标记为阻塞，计划和产物保留。', 'ok', '已暂停');
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂停失败');
    }
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>, step: WorkspaceStep) => {
    if (event.button !== 0) return;
    setSelectedId(step.id);
    if ((event.target as HTMLElement).closest('button')) return;
    drag.current = { id: step.id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: step.x, y: step.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    setSteps((prev) => prev.map((step) => (
      step.id === current.id
        ? { ...step, x: Math.max(0, Math.round(current.x + dx)), y: Math.max(0, Math.round(current.y + dy)) }
        : step
    )));
    setDirty(true);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === event.pointerId) {
      drag.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const edges = steps.flatMap((target) => target.depends_on.map((sourceId) => {
    const source = nodeById(steps, sourceId);
    return source ? { source, target } : null;
  }).filter(Boolean) as Array<{ source: WorkspaceStep; target: WorkspaceStep }>);

  const canvasWidth = Math.max(900, steps.reduce((max, step) => Math.max(max, step.x + 280), 0));
  const canvasHeight = Math.max(520, steps.reduce((max, step) => Math.max(max, step.y + 170), 0));

  if (workspaces.isLoading) return <div className="collab-empty"><Loading label="正在读取工作" /></div>;
  if (workspaces.data && workspaces.data.items.length === 0) {
    return (
      <div className="collab-empty">
        <div className="collab-empty-title">协作画布还没有工作</div>
        <p>先创建一个工作，再回来编排节点。</p>
        <Link to="/" className="btn">去工作入口</Link>
      </div>
    );
  }

  return (
    <div className="collab">
      <header className="collab-head">
        <div className="collab-head-main">
          <div className="collab-kicker">协作</div>
          <div className="collab-title-row">
            <h1>执行画布</h1>
            {workspace.data && <span className="collab-ws-status">{WORKSPACE_STATUS_LABEL[workspace.data.status] ?? workspace.data.status}</span>}
            <span className={`collab-dirty${dirty ? ' is-dirty' : ''}`}>{dirty ? '未保存的计划' : '计划已保存'}</span>
          </div>
          <p>拖动、连线、配置后保存；执行由你本地 Agent 完成。</p>
        </div>
        <div className="collab-head-actions">
          <select
            className="select collab-ws-select"
            value={workspaceId}
            onChange={(event) => { setWorkspaceId(event.target.value); setDirty(false); setError(''); }}
            aria-label="选择工作"
          >
            {(workspaces.data?.items ?? []).map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
          <button type="button" className={`btn btn-sm${connectFrom ? ' btn-active' : ''}`} onClick={() => setConnectFrom(connectFrom ? null : (selected?.id ?? ''))} disabled={!selected}>
            {connectFrom ? '点目标节点完成连线' : '连线'}
          </button>
          <button type="button" className="btn btn-sm" onClick={addNode}>添加节点</button>
          <button type="button" className="btn btn-sm" onClick={() => void savePlan()} disabled={!dirty || save.isPending}>
            {save.isPending ? '保存中…' : '保存计划'}
          </button>
          {workspace.data && (
            <>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void toggleWorkspaceRun()}
                disabled={updateWorkspace.isPending || workspace.data.status === 'submitted'}
                title={workspace.data.status === 'submitted' ? '已提交；如需重新执行，先在工作空间撤回交付或新建工作。' : undefined}
              >
                {workspace.data.status === 'submitted'
                  ? '已提交，不可重新执行'
                  : workspace.data.status === 'paused'
                    ? '恢复执行'
                    : workspace.data.status === 'active'
                      ? '继续执行'
                      : '开始执行'}
              </button>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => void pauseWorkspace()} disabled={updateWorkspace.isPending || workspace.data.status === 'paused' || workspace.data.status === 'submitted'}>
                暂停
              </button>
            </>
          )}
        </div>
      </header>

      {workspace.data?.status === 'submitted' && (
        <div className="collab-notice" role="note">
          已提交，执行已锁定。若要重新执行，先在
          <Link to={`/work/${workspace.data.id}`}>工作空间</Link>
          撤回交付，或另建一个工作。
        </div>
      )}

      {error && <div className="collab-error" role="alert">{error}</div>}
      {workspace.isError && <div className="collab-error"><ErrorState error={workspace.error} retry={() => workspace.refetch()} /></div>}

      <div className="collab-body">
        <div className="collab-canvas-wrap">
          <div
            ref={canvasRef}
            className="collab-canvas"
            style={{ width: canvasWidth, height: canvasHeight }}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <div className="collab-canvas-note">
              拖动节点调整布局 · 选中节点后点“连线”再点目标节点添加依赖
            </div>
            <svg className="collab-edges" width={canvasWidth} height={canvasHeight} aria-hidden="true">
              {edges.map(({ source, target }) => {
                const x1 = source.x + 208;
                const y1 = source.y + 46;
                const x2 = target.x - 4;
                const y2 = target.y + 46;
                return (
                  <g key={`${source.id}-${target.id}`}>
                    <path
                      d={`M ${x1} ${y1} C ${x1 + 50} ${y1}, ${x2 - 50} ${y2}, ${x2} ${y2}`}
                      className={target.condition === 'failure' ? 'is-failure' : target.condition === 'always' ? 'is-always' : ''}
                    />
                    <circle cx={x2} cy={y2} r="3" className="collab-edge-dot" />
                  </g>
                );
              })}
            </svg>

            {steps.map((step) => (
              <div
                key={step.id}
                className={`collab-node${selectedId === step.id ? ' is-selected' : ''}${connectFrom === step.id ? ' is-connecting' : ''} is-${step.status}`}
                style={{ left: step.x, top: step.y }}
                onPointerDown={(event) => onPointerDown(event, step)}
                onClick={() => { if (connectFrom) connect(step.id); else setSelectedId(step.id); }}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setSelectedId(step.id); }}
              >
                <div className="collab-node-head">
                  <span className={`collab-node-dot is-${step.status}`} />
                  <span className="collab-node-kind">{STEP_KIND_LABEL[step.kind]}</span>
                  {step.result_id && <span className="collab-node-evidence">有执行</span>}
                </div>
                <div className="collab-node-title">{step.title}</div>
                <div className="collab-node-meta">
                  {step.capability ? <span className="mono">{step.capability}</span> : <span>无能力</span>}
                  <span>{STEP_STATUS_LABEL[step.status]}</span>
                </div>
                {(() => {
                  const bound = collabNodes.find((item) => item.node_id === step.id);
                  return bound?.agent_name ? (
                    <div className="collab-node-agent">
                      <span>{bound.agent_name}</span>
                      {bound.run_status && <span className={`collab-run-badge is-${bound.run_status}`}>{RUN_STATUS_LABEL[bound.run_status] ?? bound.run_status}</span>}
                    </div>
                  ) : null;
                })()}
                {step.depends_on.length > 0 && <div className="collab-node-deps">依赖 {step.depends_on.length} 个节点</div>}
              </div>
            ))}
          </div>
        </div>

        <aside className="collab-inspector" aria-label="节点属性">
          <div className="collab-inspector-head">
            <h2>节点属性</h2>
            {selected && <span className="mono collab-node-id">{selected.id}</span>}
          </div>
          {!selected && (
            <div className="collab-empty-inspector">
              <p>选择画布上的节点，或添加一个新节点。</p>
              {steps.length === 0 && <p>这个工作还没有执行计划。</p>}
            </div>
          )}
          {selected && (
            <div className="collab-fields">
              <div className="field"><label className="field-label" htmlFor="node-title">节点标题</label><input id="node-title" className="input" value={selected.title} onChange={(event) => updateStep(selected.id, { title: event.target.value })} /></div>
              <div className="grid-2">
                <div className="field"><label className="field-label" htmlFor="node-kind">类型</label><select id="node-kind" className="select" value={selected.kind} onChange={(event) => updateStep(selected.id, { kind: event.target.value as WorkspaceStepKind })}>
                  {(Object.keys(STEP_KIND_LABEL) as WorkspaceStepKind[]).map((kind) => <option key={kind} value={kind}>{STEP_KIND_LABEL[kind]}</option>)}
                </select></div>
                <div className="field"><label className="field-label" htmlFor="node-status">状态</label><select id="node-status" className="select" value={selected.status} onChange={(event) => updateStep(selected.id, { status: event.target.value as WorkspaceStepStatus })}>
                  {selected.status === 'done' && <option value="done">已完成</option>}
                  {(['pending', 'running', 'blocked', 'error'] as WorkspaceStepStatus[]).map((status) => <option key={status} value={status}>{STEP_STATUS_LABEL[status]}</option>)}
                </select></div>
              </div>
              <div className="field"><label className="field-label" htmlFor="node-capability">使用能力</label><select id="node-capability" className="select" value={selected.capability} onChange={(event) => updateStep(selected.id, { capability: event.target.value })}>
                <option value="">不指定能力</option>
                {capabilityItems.map((item) => <option key={item.capability_key} value={`${item.capability_key}@${item.current_version}`}>{item.name} · v{item.current_version}</option>)}
                {selected.capability && !capabilityItems.some((item) => `${item.capability_key}@${item.current_version}` === selected.capability) && <option value={selected.capability}>{selected.capability}</option>}
              </select></div>
              <div className="field"><label className="field-label" htmlFor="node-runtime">执行 Runtime</label><select id="node-runtime" className="select" value={selected.runtime} onChange={(event) => updateStep(selected.id, { runtime: event.target.value })}>
                <option value="">未指定</option>
                {runtimes.map((item) => <option key={item.agent} value={item.agent}>{item.agent}</option>)}
                {selected.runtime && !runtimes.some((item) => item.agent === selected.runtime) && <option value={selected.runtime}>{selected.runtime}</option>}
              </select></div>
              <div className="field"><label className="field-label" htmlFor="node-instructions">节点说明</label><textarea id="node-instructions" className="input textarea" rows={5} value={selected.instructions} onChange={(event) => updateStep(selected.id, { instructions: event.target.value })} placeholder="写清这一步要产出什么、完成条件…" /></div>
              <div className="grid-2">
                <div className="field"><label className="field-label" htmlFor="node-condition">执行条件</label><select id="node-condition" className="select" value={selected.condition} onChange={(event) => updateStep(selected.id, { condition: event.target.value as WorkspaceStep['condition'] })}>
                  {(Object.keys(CONDITION_LABEL) as Array<keyof typeof CONDITION_LABEL>).map((condition) => <option key={condition} value={condition}>{CONDITION_LABEL[condition]}</option>)}
                </select></div>
                <div className="field"><span className="field-label">连线依赖</span><div className="collab-deps">
                  {steps.filter((step) => step.id !== selected.id).map((step) => (
                    <label key={step.id} className="collab-dep-check">
                      <input
                        type="checkbox"
                        checked={selected.depends_on.includes(step.id)}
                        onChange={() => updateStep(selected.id, {
                          depends_on: selected.depends_on.includes(step.id)
                            ? selected.depends_on.filter((id) => id !== step.id)
                            : [...selected.depends_on, step.id],
                        })}
                      />
                      {step.title}
                    </label>
                  ))}
                  {steps.length <= 1 && <span className="ws-hint">还没有其他节点。</span>}
                </div></div>
              </div>
              <div className="field"><label className="field-label" htmlFor="node-result">关联执行结果 result_id</label><input id="node-result" className="input mono" value={selected.result_id ?? ''} onChange={(event) => updateStep(selected.id, { result_id: event.target.value.trim() || null })} placeholder="粘贴本地 Agent 主动回报的真实 result id" /></div>
              <div className="collab-io">
                <div className="collab-io-head"><span>节点输入输出</span><span className="mono">{selected.id}</span></div>
                <div className="collab-io-block">
                  <span>输入</span>
                  <p>目标：{workspace.data?.goal || '工作还没有写目标。'}</p>
                  <p>上游：{selected.depends_on.length ? selected.depends_on.map((id) => nodeById(steps, id)?.title ?? id).join('、') : '无上游，从工作上下文开始'}</p>
                  <p>材料：{(workspace.data?.inputs ?? []).length} 项输入 · {workspace.data?.context.capability ? `${workspace.data.context.capability.key}@${workspace.data.context.capability.version}` : '未绑定能力'}</p>
                </div>
                <div className="collab-io-block">
                  <span>输出</span>
                  <p>{selected.result_id ? '已关联真实执行结果；可打开交付证据核对。' : '尚无真实执行结果。节点完成必须关联 result_id。'}</p>
                </div>
              </div>
              {selected.result_id && (
                <div className="collab-linked">
                  <span className="field-label">已关联执行</span>
                  <Link to={`/deliveries/${encodeURIComponent(selected.result_id)}`} className="mono">{selected.result_id}</Link>
                </div>
              )}
              <div className="collab-inspector-actions">
                <button type="button" className="btn btn-sm" onClick={() => { setHandoffStep(selected.id); setHandoffOpen(true); }}>生成任务书</button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void runSelectedNode()}
                  disabled={save.isPending || workspace.data?.status === 'submitted' || selected.status === 'done'}
                >
                  {selected.status === 'failed' || selected.status === 'blocked' ? '从失败处重跑' : '派发到本地执行'}
                </button>
                <button type="button" className="btn btn-sm btn-quiet" disabled={!selected.result_id || selected.status === 'done'} onClick={() => updateStep(selected.id, { status: 'done' })}>标记为已完成</button>
                <button type="button" className="btn btn-sm btn-quiet" onClick={() => updateStep(selected.id, { status: 'pending', result_id: null })}>重置状态</button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => deleteNode(selected.id)}>删除节点</button>
              </div>
              <div className="collab-inspector-note">节点标记完成需关联真实 result_id，执行结果在工作空间关联。</div>
            </div>
          )}
        </aside>
      </div>

      {workspace.data && (
        <CollabConsole
          workspaceId={workspaceId}
          workspace={workspace.data}
          steps={steps}
          selectedId={selectedId}
          collab={collab.data}
        />
      )}

      <footer className="collab-foot">
        <span>{steps.length} 个节点 · {edges.length} 条依赖</span>
        <span className="mono">{workspace.data ? `工作 ${workspace.data.id}` : ''}</span>
        <span>{workspace.data ? `更新于 ${relativeTime(workspace.data.updated_at)}` : ''}</span>
        <Link to={workspaceId ? `/work/${workspaceId}` : '/'} className="collab-back">回到工作空间 →</Link>
      </footer>

      <Drawer open={handoffOpen} title="节点交接任务书" kicker="交给本地 Agent" onClose={() => setHandoffOpen(false)}>
        {handoff.isLoading && <Loading label="正在生成任务书" />}
        {handoff.isError && <ErrorState error={handoff.error} retry={() => handoff.refetch()} />}
        {handoff.data && (
          <div className="stack">
            <CopyButton value={handoff.data.markdown} label="复制任务书" />
            <pre className="ws-handoff">{handoff.data.markdown}</pre>
            <div className="ws-dialog-note">任务书按已保存的计划生成；先保存计划再看。</div>
          </div>
        )}
      </Drawer>
    </div>
  );
}

const AGENT_ROLE_LABEL: Record<string, string> = {
  producer: '生产 Agent',
  verifier: '验证 Agent',
  manager: '管理 Agent',
  observer: '观察 Agent',
};

const RUN_STATUS_LABEL: Record<string, string> = {
  queued: '待接收',
  running: '执行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const CHECK_LABEL: Record<string, string> = {
  context_prepared: '上下文已就绪',
  capability_match: '能力匹配',
  permission: '权限允许',
  runtime_available: 'Runtime 可用',
  user_assent: '你同意派发',
};

function GateRow({ id, check }: { id: string; check: DispatchGate['checks'][keyof DispatchGate['checks']] }) {
  return (
    <div className={`collab-gate-row${check.ok ? ' is-ok' : ' is-block'}`} data-check={id}>
      <span className="collab-gate-dot" aria-hidden="true">{check.ok ? '✓' : '✕'}</span>
      <div className="collab-gate-main">
        <div className="collab-gate-title">{CHECK_LABEL[id] ?? id}{check.ok ? '' : ` · ${check.reason ?? '未通过'}`}</div>
        <div className="collab-gate-detail">{check.detail}</div>
      </div>
    </div>
  );
}

function CollabConsole({
  workspaceId,
  workspace,
  steps,
  selectedId,
  collab,
}: {
  workspaceId: string;
  workspace: Workspace;
  steps: WorkspaceStep[];
  selectedId: string | null;
  collab: Collaboration | undefined;
}) {
  const toast = useToast();
  const dispatch = useDispatchRun(workspaceId);
  const heartbeat = useHeartbeatAgent(workspaceId);
  const updateAgent = useUpdateCollabAgent(workspaceId);
  const register = useRegisterCollabAgent(workspaceId);
  const handoff = useHandoffRun(workspaceId);
  const pause = usePauseRun(workspaceId);
  const resume = useResumeRun(workspaceId);
  const verify = useSubmitRunVerification(workspaceId);
  const ack = useAckCommand(workspaceId);
  const resend = useResendCommand(workspaceId);
  const events = useWorkspaceEvents(workspaceId);
  const [nodeId, setNodeId] = useState(selectedId ?? (workspace.plan[0]?.id ?? ''));
  const [agentId, setAgentId] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState('');
  const [error, setError] = useState('');
  const [verifyRun, setVerifyRun] = useState<CollabRun | null>(null);
  const [verdict, setVerdict] = useState<'pass' | 'fail' | 'inconclusive'>('pass');
  const [checklist, setChecklist] = useState('');
  const [verifyNote, setVerifyNote] = useState('');
  const [newAgent, setNewAgent] = useState({ name: '', role: 'producer', runtime: '', capabilities: '' });
  const [formOpen, setFormOpen] = useState(false);

  useEffect(() => {
    if (selectedId) setNodeId(selectedId);
  }, [selectedId]);

  useEffect(() => {
    if (agentId || !collab?.agents?.length) return;
    const first = collab.agents.find((item) => item.status !== 'revoked');
    if (first) setAgentId(first.id);
  }, [agentId, collab?.agents]);

  useEffect(() => {
    if (handoffTarget || !collab?.workflow?.verifier_agent) return;
    setHandoffTarget(collab.workflow.verifier_agent.id);
  }, [handoffTarget, collab?.workflow?.verifier_agent]);

  const agents = collab?.agents ?? [];
  const node = steps.find((step) => step.id === nodeId) ?? null;
  const reviewNode = Boolean(node && node.kind === 'review');
  const candidates = agents.filter((item) => item.status !== 'revoked' && (reviewNode ? item.role === 'verifier' : item.role !== 'verifier'));
  const gate = useDispatchGate(workspaceId, nodeId, agentId, confirm);
  const gateData = gate.data && gate.data.node_id === nodeId && gate.data.agent?.id === agentId ? gate.data : null;
  const gateError = gate.error instanceof Error ? gate.error.message : '';
  const runs = [...(collab?.runs ?? [])].reverse();
  const verifiers = agents.filter((item) => item.role === 'verifier' && item.status !== 'revoked');

  const fail = (err: unknown, fallback: string) => setError(err instanceof Error ? err.message : fallback);

  const doDispatch = async () => {
    if (!nodeId || !agentId) return;
    setError('');
    try {
      const result = await dispatch.mutateAsync({ node_id: nodeId, agent_id: agentId, confirm_user_assent: confirm, note: '从协作画布派发' });
      setConfirm(false);
      toast.push(
        result.duplicate
          ? `这次派发已存在：实例 ${result.run.id}（幂等返回，没有产生重复执行）`
          : `已派发：实例 ${result.run.id} · 命令 ${result.command.id}`,
        'ok',
        result.duplicate ? '幂等返回' : '已记录真实实例',
      );
    } catch (err) {
      fail(err, '派发失败');
    }
  };

  const doHandoff = async (run: CollabRun) => {
    if (!handoffTarget) return;
    setError('');
    try {
      const result = await handoff.mutateAsync({ runId: run.id, to_agent_id: handoffTarget, reason: '生产完成，交给独立验证', confirm_user_assent: true });
      toast.push(`已交接：验证实例 ${result.run.id}`, 'ok', '控制权已转移');
    } catch (err) {
      fail(err, '交接失败');
    }
  };

  const doVerify = async () => {
    if (!verifyRun) return;
    const items = checklist.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!items.length) {
      setError('至少写一条核对项：每行一条，写清查了什么、依据在哪。');
      return;
    }
    setError('');
    try {
      const result = await verify.mutateAsync({
        runId: verifyRun.id,
        verdict,
        checklist: items.map((line) => ({ item: line, passed: verdict === 'pass', evidence: line })),
        note: verifyNote,
      });
      toast.push(`验证结论已写入：${result.verification.verdict} · 绑定 ${result.verification.manifest.length} 个产物版本`, 'ok', '独立验证已记录');
      setVerifyRun(null);
      setChecklist('');
      setVerifyNote('');
    } catch (err) {
      fail(err, '验证结论写入失败');
    }
  };

  return (
    <section className="collab-console" aria-label="多 Agent 协作控制台">
      <div className="collab-console-bar">
        <div>
          <strong>多 Agent 协作</strong>
          <span className="collab-console-note">Agent 在你本地运行</span>
        </div>
        <span className={`collab-console-pill${collab?.workflow?.requires_independent_verification ? ' is-on' : ''}`}>
          {collab?.workflow?.requires_independent_verification ? '已开启独立验证' : '未开启独立验证'}
        </span>
      </div>

      {error && <div className="collab-error" role="alert">{error}</div>}

      <div className="collab-console-grid">
        <div className="collab-panel">
          <div className="collab-panel-head">
            <span>Agent 身份</span>
            <button type="button" className="ws-text-btn" onClick={() => setFormOpen((prev) => !prev)}>{formOpen ? '收起登记' : '登记 Agent'}</button>
          </div>
          {agents.length === 0 && <div className="ws-hint">还没有 Agent 身份。先登记一个生产 Agent 和一个验证 Agent。</div>}
          {agents.map((item) => (
            <div className={`collab-agent-row${item.status === 'revoked' ? ' is-revoked' : ''}`} key={item.id} data-agent={item.agent_key}>
              <span className={`s8-dot ${item.online ? 'is-configured' : 'is-unset'}`} aria-hidden="true" />
              <div className="collab-agent-main">
                <div className="collab-agent-name">
                  {item.name}
                  <span className="collab-tag">{AGENT_ROLE_LABEL[item.role] ?? item.role}</span>
                  {item.status === 'revoked' && <span className="collab-tag is-danger">已撤销</span>}
                </div>
                <div className="collab-agent-meta mono">{item.runtime || '未登记 Runtime'} · {item.runtime_version || '版本未报'} · {item.online ? '在线' : '离线'}</div>
                <div className="collab-agent-caps">{item.capabilities.length ? item.capabilities.join(' / ') : '未声明能力'}{item.permissions.length ? ` · ${item.permissions.join('/')}` : ''}</div>
              </div>
              <div className="collab-agent-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  aria-label={`为 ${item.name} 登记心跳`}
                  disabled={heartbeat.isPending || item.status === 'revoked'}
                  onClick={() => void heartbeat.mutateAsync({ agentId: item.id, host_label: '浏览器登记' })
                    .then(() => toast.push(`${item.name} 已上报心跳；15 分钟内可派发`, 'ok', 'Runtime 已上线'))
                    .catch((err) => fail(err, '心跳失败'))}
                >
                  登记心跳
                </button>
                <select
                  className="select collab-policy"
                  aria-label={`${item.name} 派发策略`}
                  value={item.dispatch_policy}
                  disabled={updateAgent.isPending || item.status === 'revoked'}
                  onChange={(event) => void updateAgent.mutateAsync({ agentId: item.id, dispatch_policy: event.target.value })
                    .catch((err) => fail(err, '策略更新失败'))}
                >
                  <option value="manual">每次确认</option>
                  <option value="allowed">允许派发</option>
                  <option value="blocked">禁止派发</option>
                </select>
              </div>
            </div>
          ))}

          {formOpen && (
            <div className="collab-agent-form">
              <div className="grid-2">
                <div className="field"><label className="field-label" htmlFor="new-agent-name">名称</label><input id="new-agent-name" className="input" value={newAgent.name} onChange={(event) => setNewAgent({ ...newAgent, name: event.target.value })} placeholder="例如 本地验证 Agent" /></div>
                <div className="field"><label className="field-label" htmlFor="new-agent-role">角色</label><select id="new-agent-role" className="select" value={newAgent.role} onChange={(event) => setNewAgent({ ...newAgent, role: event.target.value })}>
                  <option value="producer">生产 Agent</option><option value="verifier">验证 Agent</option><option value="manager">管理 Agent</option><option value="observer">观察 Agent</option>
                </select></div>
              </div>
              <div className="grid-2">
                <div className="field"><label className="field-label" htmlFor="new-agent-runtime">Runtime</label><input id="new-agent-runtime" className="input mono" value={newAgent.runtime} onChange={(event) => setNewAgent({ ...newAgent, runtime: event.target.value })} placeholder="local-claude" /></div>
                <div className="field"><label className="field-label" htmlFor="new-agent-caps">声明能力</label><input id="new-agent-caps" className="input mono" value={newAgent.capabilities} onChange={(event) => setNewAgent({ ...newAgent, capabilities: event.target.value })} placeholder="sales-brief@0.1.0, 逗号分隔" /></div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={register.isPending || !newAgent.name.trim()}
                onClick={() => void register.mutateAsync({
                  name: newAgent.name,
                  role: newAgent.role,
                  runtime: newAgent.runtime,
                  agent_id: newAgent.runtime || undefined,
                  capabilities: newAgent.capabilities.split(',').map((item) => item.trim()).filter(Boolean),
                }).then(() => {
                  setNewAgent({ name: '', role: 'producer', runtime: '', capabilities: '' });
                  setFormOpen(false);
                  toast.push('Agent 身份已登记；它仍需上报 Runtime 心跳才能接收派发。', 'ok', '已登记');
                }).catch((err) => fail(err, '登记失败'))}
              >
                {register.isPending ? '登记中…' : '写入 Agent 登记'}
              </button>
            </div>
          )}
        </div>

        <div className="collab-panel">
          <div className="collab-panel-head"><span>派发条件</span></div>
          <div className="grid-2">
            <div className="field"><label className="field-label" htmlFor="collab-dispatch-node">执行节点</label><select id="collab-dispatch-node" className="select" value={nodeId} onChange={(event) => { setNodeId(event.target.value); setError(''); }}>
              {steps.map((step) => <option key={step.id} value={step.id}>{step.title} · {STEP_STATUS_LABEL[step.status]}</option>)}
            </select></div>
            {!reviewNode && (
              <div className="field"><label className="field-label" htmlFor="collab-dispatch-agent">交给哪个 Agent</label><select id="collab-dispatch-agent" className="select" value={agentId} onChange={(event) => { setAgentId(event.target.value); setError(''); }}>
                {(candidates.length ? candidates : agents).map((item) => <option key={item.id} value={item.id}>{item.name} · {AGENT_ROLE_LABEL[item.role] ?? item.role}</option>)}
                {candidates.length === 0 && agents.length > 0 && <option value="">没有匹配角色的 Agent</option>}
              </select></div>
            )}
          </div>
          {reviewNode && (
            <div className="collab-notice">
              验证节点不直接派发：先让生产 Agent 完成执行，再在它的实例上点“交接给验证 Agent”。
              直接派发会被服务端拒绝（REVIEW_REQUIRES_HANDOFF），因为验证实例必须绑定一次明确的产物交接。
            </div>
          )}
          {!reviewNode && (
            <>
          {!collab?.prepared_at && <div className="ws-hint">先到工作空间把上下文“准备就绪”，否则派发会被拒绝（CONTEXT_NOT_PREPARED）。</div>}
          {gateError && <div className="collab-gate-error">{gateError}</div>}
          {gateData && (
            <div className="collab-gates">
              <GateRow id="context_prepared" check={gateData.checks.context_prepared} />
              <GateRow id="capability_match" check={gateData.checks.capability_match} />
              <GateRow id="permission" check={gateData.checks.permission} />
              <GateRow id="runtime_available" check={gateData.checks.runtime_available} />
              <GateRow id="user_assent" check={gateData.checks.user_assent} />
            </div>
          )}
          {!gateData && !gateError && <div className="ws-hint">选好节点和 Agent 后，这里会显示服务端给出的五项判断。</div>}
          <label className="ws-check-row collab-assent">
            <input id="collab-confirm-assent" type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
            <span>我确认把这一步派发给这个 Agent（同一次派发重试不会产生第二个执行实例）</span>
          </label>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void doDispatch()} disabled={dispatch.isPending || !gateData?.ready}>
            {dispatch.isPending ? '派发中…' : '派发到本地 Agent'}
          </button>
          {gateData && !gateData.ready && <div className="ws-hint">还差：{gateData.blockers.map((item) => CHECK_LABEL[item] ?? item).join('、')}</div>}
            </>
          )}
        </div>

        <div className="collab-panel">
          <div className="collab-panel-head"><span>执行实例</span><span className="mono">{runs.length} 个</span></div>
          {runs.length === 0 && <div className="ws-hint">还没有真实执行实例。派发后这里会记录 Agent、Runtime、命令与状态。</div>}
          {runs.slice(0, 6).map((run) => {
            const boundNode = steps.find((step) => step.id === run.node_id);
            const canVerify = run.actor_role === 'verifier' && ['queued', 'running', 'paused'].includes(run.status);
            return (
              <div className={`collab-run-row is-${run.status}`} key={run.id} data-run={run.id}>
                <div className="collab-run-head">
                  <span>{run.agent_name}</span>
                  <span className={`collab-run-badge is-${run.status}`}>{RUN_STATUS_LABEL[run.status] ?? run.status}</span>
                </div>
                <div className="collab-run-meta mono">{run.id} · {boundNode?.title ?? run.node_id} · {run.runtime || '未登记'} · 第 {run.attempt} 次</div>
                {run.verdict && <div className="collab-run-verdict">结论：{run.verdict}</div>}
                {run.reason && <div className="collab-run-reason">{run.reason}</div>}
                <div className="collab-run-actions">
                  {run.status === 'running' && (
                    <button type="button" className="btn btn-sm btn-quiet" disabled={pause.isPending} onClick={() => void pause.mutateAsync({ runId: run.id, note: '手动暂停' }).then(() => toast.push('已暂停并保存检查点', 'ok', '可恢复')).catch((err) => fail(err, '暂停失败'))}>暂停</button>
                  )}
                  {run.status === 'paused' && (
                    <button type="button" className="btn btn-sm btn-quiet" disabled={resume.isPending} onClick={() => void resume.mutateAsync({ runId: run.id }).then(() => toast.push('已从检查点恢复', 'ok', '继续执行')).catch((err) => fail(err, '恢复失败'))}>恢复</button>
                  )}
                  {run.actor_role !== 'verifier' && run.status === 'completed' && verifiers.length > 0 && (
                    <>
                      <select className="select collab-run-target" aria-label="选择验证 Agent" value={handoffTarget} onChange={(event) => setHandoffTarget(event.target.value)}>
                        {verifiers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                      <button type="button" className="btn btn-sm" disabled={handoff.isPending} onClick={() => void doHandoff(run)}>交接给验证 Agent</button>
                    </>
                  )}
                  {canVerify && (
                    <button type="button" className="btn btn-sm" onClick={() => { setVerifyRun(run); setError(''); }}>写入验证结论</button>
                  )}
                </div>
              </div>
            );
          })}
          {collab?.handoffs?.length ? (
            <div className="collab-handoff-line">
              {collab.handoffs.slice(-2).map((item) => (
                <div key={item.id} className="mono">{item.from_agent_id} → {item.to_agent_id} · {item.state}</div>
              ))}
            </div>
          ) : null}
        </div>

        <div className="collab-panel">
          <div className="collab-panel-head"><span>命令与事件</span><span className="mono">Command / Event</span></div>
          {collab?.pending_commands?.length === 0 && <div className="ws-hint">没有待投递命令。</div>}
          {(collab?.pending_commands ?? []).slice(0, 4).map((command) => (
            <div className="collab-command-row" key={command.id} data-command={command.id}>
              <div className="mono">{command.command_type} · {command.recipient.name || command.recipient.id}</div>
              <div className="collab-command-meta">{command.delivery_status} · {command.id}</div>
              <div className="collab-run-actions">
                {(command.delivery_status === 'pending' || command.delivery_status === 'delivered') && (
                  <button type="button" className="btn btn-sm btn-quiet" disabled={ack.isPending} onClick={() => void ack.mutateAsync({ commandId: command.id, note: '本地 Agent 已接收' }).then(() => toast.push('已确认接收', 'ok', '命令已确认')).catch((err) => fail(err, '确认失败'))}>确认接收</button>
                )}
                {(command.delivery_status === 'expired' || command.delivery_status === 'failed') && (
                  <button type="button" className="btn btn-sm btn-quiet" disabled={resend.isPending} onClick={() => void resend.mutateAsync(command.id).then(() => toast.push('已重新投递，最多 3 次', 'ok', '已续期')).catch((err) => fail(err, '重发失败'))}>重新投递</button>
                )}
              </div>
            </div>
          ))}
          <div className="collab-events">
            {(events.data?.items ?? []).slice(-6).reverse().map((item) => (
              <div className="collab-event-row" key={item.id}>
                <span className="mono">{item.event_type}</span>
                <span>{relativeTime(item.created_at)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <Drawer open={Boolean(verifyRun)} title="独立验证结论" kicker={verifyRun ? `${verifyRun.agent_name} · ${verifyRun.id}` : ''} onClose={() => setVerifyRun(null)}>
        {verifyRun && (
          <div className="stack">
            <div className="ws-dialog-note">结论绑定本次交接的产物版本。</div>
            <div className="field"><label className="field-label" htmlFor="verify-verdict">结论</label><select id="verify-verdict" className="select" value={verdict} onChange={(event) => setVerdict(event.target.value as typeof verdict)}>
              <option value="pass">pass · 逐项通过</option>
              <option value="fail">fail · 有未通过项</option>
              <option value="inconclusive">inconclusive · 证据不足</option>
            </select></div>
            <div className="field"><label className="field-label" htmlFor="verify-checklist">核对项（每行一条，写清查了什么与依据）</label><textarea id="verify-checklist" className="input textarea" rows={5} value={checklist} onChange={(event) => setChecklist(event.target.value)} placeholder={'简报包含交付周期与风险 · brief.md 第 3-5 行\n未写入客户手机号与地址 · 全文检查'} /></div>
            <div className="field"><label className="field-label" htmlFor="verify-note">说明（可选）</label><textarea id="verify-note" className="input textarea" rows={2} value={verifyNote} onChange={(event) => setVerifyNote(event.target.value)} /></div>
            <button type="button" className="btn" disabled={verify.isPending} onClick={() => void doVerify()}>{verify.isPending ? '写入中…' : '写入验证结论'}</button>
          </div>
        )}
      </Drawer>
    </section>
  );
}
