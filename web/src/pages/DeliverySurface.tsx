import { useEffect, useMemo, useState } from 'react';
import {
  useAddWorkspaceMessage,
  useHandoffRun,
  useRevokeWorkspaceDelivery,
  useSaveWorkspacePlan,
  useSubmitWorkspace,
  useUpdateWorkspaceArtifact,
  useWorkspace,
  useWorkspaceArtifactVersions,
  useWorkspaceCollaboration,
  useWorkspaceVerificationState,
} from '../lib/queries';
import type { CollabVerification, WorkspaceArtifact, WorkspaceSubmitResult } from '../lib/types';
import { ApiError } from '../lib/api';
import { Loading } from '../components/ui';
import { useToast } from '../components/toast';
import { Markdown } from '../components/markdown';
import { formatDate, relativeTime, shortHash } from '../lib/format';
import { DispatchDialog } from './WorkSurface';

/* 人机交付工作空间：用户和 Agent 一起把这一版交付做完。
   审阅产物 → 改稿或提意见 → 退回生产 Agent / 要求重新验证 → 部分接受 → 选共享范围 → 绑定最终版本提交。
   全部动作走已有接口：产物改版、消息 decision、计划重置、交接、提交交付、撤回交付。 */

type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'brand';

const VERIFY_STATE: Record<string, { label: string; tone: Tone; say: string }> = {
  not_required: { label: '未开启验证', tone: 'muted', say: '未开启验证，提交不强制结论。' },
  missing: { label: '还没有验证结论', tone: 'warn', say: '已经开启独立验证协作，但还没有覆盖当前产物版本的结论。' },
  stale: { label: '结论已过期', tone: 'warn', say: '产物在验证后改过，需重新验证。' },
  passed: { label: '验证通过', tone: 'ok', say: '验证结论覆盖当前选中的产物版本。' },
  pass: { label: '验证通过', tone: 'ok', say: '验证结论覆盖当前选中的产物版本。' },
  failed: { label: '验证未通过', tone: 'danger', say: '独立验证没有通过；先处理问题，或由你明确覆盖后再提交。' },
  fail: { label: '验证未通过', tone: 'danger', say: '独立验证没有通过；先处理问题，或由你明确覆盖后再提交。' },
  inconclusive: { label: '结论不明确', tone: 'warn', say: '结论不明确；补证据或明确覆盖后再提交。' },
};

const SCOPE: Array<{ value: string; label: string; hint: string }> = [
  { value: 'private', label: '只有我', hint: '交付只留在自己的记录里' },
  { value: 'team', label: '团队', hint: '团队成员可以看到这次交付与产物' },
  { value: 'company', label: '全公司', hint: '公司内可见；请确认内容已经适合大范围共享' },
];

const ACCEPTANCE: Array<{ value: 'pass' | 'fail' | 'not_run'; label: string }> = [
  { value: 'not_run', label: '我没有逐项验收' },
  { value: 'pass', label: '我验收通过' },
  { value: 'fail', label: '我验收不通过' },
];

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${err.message}（${err.status} / ${err.code}）`;
  if (err instanceof Error) return err.message;
  return fallback;
}

function Tag({ tone = 'muted', children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`wsx-tag wsx-tag--${tone}`}>{children}</span>;
}

function CsvTable({ text }: { text: string }) {
  const rows = text.replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim().length > 0)
    .map((line) => line.split(',').map((cell) => cell.trim()));
  if (rows.length === 0) return <p className="wsx-empty">这个产物还没有内容。</p>;
  const [head, ...body] = rows;
  return (
    <div className="dwx-table-wrap">
      <table className="dwx-table">
        <thead>
          <tr>{head.map((cell, index) => <th key={index}>{cell}</th>)}</tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) => (
            <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DeliverySurface({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const toast = useToast();
  const workspace = useWorkspace(workspaceId);
  const collab = useWorkspaceCollaboration(workspaceId);
  const ws = workspace.data;

  const artifacts = useMemo(() => ws?.artifacts ?? [], [ws]);
  const steps = useMemo(() => ws?.plan ?? [], [ws]);
  const runs = collab.data?.runs ?? [];
  const agents = collab.data?.agents ?? [];
  const handoffs = collab.data?.handoffs ?? [];

  const [picked, setPicked] = useState<string[] | null>(null);
  const selectedIds = useMemo(() => {
    if (picked) return picked.filter((id) => artifacts.some((item) => item.id === id));
    return artifacts.filter((item) => (item.content ?? '').trim().length > 0).map((item) => item.id);
  }, [picked, artifacts]);

  const verification = useWorkspaceVerificationState(workspaceId, selectedIds, Boolean(ws));
  const vState = verification.data;
  const vLabel = VERIFY_STATE[vState?.status ?? 'not_required'] ?? { label: vState?.status ?? '未知', tone: 'muted' as Tone, say: '' };
  const blocking = vState
    ? (vState.required ? vState.status !== 'pass' && vState.status !== 'passed' : ['failed', 'fail', 'stale'].includes(vState.status))
    : false;

  const [activeId, setActiveId] = useState<string | null>(null);
  const active: WorkspaceArtifact | null = useMemo(
    () => artifacts.find((item) => item.id === activeId) ?? artifacts.find((item) => selectedIds.includes(item.id)) ?? artifacts[0] ?? null,
    [artifacts, activeId, selectedIds],
  );
  const versions = useWorkspaceArtifactVersions(workspaceId, active?.id ?? null, Boolean(active));
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  const [scope, setScope] = useState('team');
  const [acceptance, setAcceptance] = useState<'pass' | 'fail' | 'not_run'>('not_run');
  const [acceptanceNote, setAcceptanceNote] = useState('');
  const [checklistText, setChecklistText] = useState('');
  const [summary, setSummary] = useState('');
  const checklist = checklistText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const [override, setOverride] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [returnOpen, setReturnOpen] = useState(false);
  const [dispatchStepId, setDispatchStepId] = useState<string | null>(null);
  const [lastSubmit, setLastSubmit] = useState<WorkspaceSubmitResult | null>(null);

  const updateArtifact = useUpdateWorkspaceArtifact(workspaceId);
  const addMessage = useAddWorkspaceMessage(workspaceId);
  const savePlan = useSaveWorkspacePlan(workspaceId);
  const handoffRun = useHandoffRun(workspaceId);
  const submit = useSubmitWorkspace(workspaceId);
  const revoke = useRevokeWorkspaceDelivery(workspaceId);

  useEffect(() => {
    setViewVersion(null);
    setEditing(false);
    setDraft(active?.content ?? '');
  }, [active?.id, active?.version]);

  const producerRuns = runs.filter((run) => run.actor_role !== 'verifier');
  const lastCompletedProducer = [...producerRuns].reverse().find((run) => run.status === 'completed') ?? null;
  const verifier = agents.find((agent) => agent.role === 'verifier' && agent.status !== 'revoked') ?? null;
  const pendingHandoff = handoffs.find((item) => item.state === 'offered') ?? null;
  const latestVerification: CollabVerification | null = vState?.verification ?? null;

  const coverage = useMemo(() => {
    const map = new Map<string, { covered: boolean; changed: boolean }>();
    const byId = new Map(artifacts.map((item) => [item.id, item]));
    for (const item of latestVerification?.manifest ?? []) {
      const current = byId.get(item.artifact_id);
      const changed = current ? current.sha256 !== item.sha256 : item.up_to_date === false;
      map.set(item.artifact_id, { covered: true, changed });
    }
    return map;
  }, [latestVerification, artifacts]);

  const producerOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const execution of ws?.executions ?? []) {
      for (const id of execution.artifact_ids ?? []) {
        map.set(id, execution.result?.agent || execution.run_id || '');
      }
    }
    return map;
  }, [ws?.executions]);

  const canRevalidate = Boolean(lastCompletedProducer && verifier && !pendingHandoff);
  const revalidateBlocked = !lastCompletedProducer
    ? '还没有完成的生产执行，无法发起验证'
    : !verifier
      ? '没有登记验证 Agent'
      : pendingHandoff
        ? '已有交接在等待接收'
        : vState && (vState.status === 'pass' || vState.status === 'passed')
          ? '当前产物版本已有通过结论；改稿后再重新验证'
          : '';

  const togglePick = (id: string) => {
    setPicked((current) => {
      const base = current ?? selectedIds;
      return base.includes(id) ? base.filter((item) => item !== id) : [...base, id];
    });
  };

  const saveDraft = async () => {
    if (!active) return;
    try {
      await updateArtifact.mutateAsync({ artifactId: active.id, content: draft });
      setEditing(false);
      toast.push('产物已改版；此前绑定的验证结论会自动失效，需要重新验证', 'ok', '已保存新版本');
    } catch (err) {
      toast.push(messageOf(err, '保存失败'), 'error', '保存失败');
    }
  };

  const returnToProducer = async () => {
    const text = note.trim();
    if (!text || !lastCompletedProducer) return;
    try {
      await addMessage.mutateAsync({ kind: 'decision', content: `交付审阅退回：${text}` });
      const next = steps.map((step) => (
        step.id === lastCompletedProducer.node_id
          ? { ...step, status: 'pending' as const, run_id: null, note: `交付审阅退回：${text}` }
          : step
      ));
      await savePlan.mutateAsync(next);
      setReturnOpen(false);
      setNote('');
      setDispatchStepId(lastCompletedProducer.node_id);
      toast.push('已写回工作记录并把这个步骤重置为待执行；重新标记上下文就绪后即可再次派发', 'ok', '已退回生产 Agent');
    } catch (err) {
      toast.push(messageOf(err, '退回失败'), 'error', '退回失败');
    }
  };

  const revalidate = async () => {
    if (!lastCompletedProducer || !verifier) return;
    try {
      await handoffRun.mutateAsync({
        runId: lastCompletedProducer.id,
        to_agent_id: verifier.id,
        reason: '交付前要求重新验证当前产物版本',
        confirm_user_assent: true,
      });
      toast.push('已发起交接；验证 Agent 收到指令后开始核对当前版本', 'ok', '已要求重新验证');
    } catch (err) {
      toast.push(messageOf(err, '重新验证失败'), 'error', '重新验证失败');
    }
  };

  const doSubmit = async () => {
    try {
      const result = await submit.mutateAsync({
        artifact_ids: selectedIds,
        visibility: scope,
        acceptance_status: acceptance,
        acceptance_note: acceptanceNote.trim() || undefined,
        checklist,
        summary: summary.trim() || undefined,
        override_verification: override,
        override_note: override ? (acceptanceNote.trim() || summary.trim()) : undefined,
      });
      setLastSubmit(result);
      toast.push('交付已落盘', 'ok', '已提交交付');
    } catch (err) {
      toast.push(messageOf(err, '提交失败'), 'error', '提交失败');
    }
  };

  const dispatchStep = steps.find((step) => step.id === dispatchStepId) ?? null;
  const contextReady = Boolean(collab.data?.prepared_at);

  if (workspace.isLoading || !ws) {
    return <section className="dwx"><div className="wsx-state"><Loading label="正在读取交付内容" /></div></section>;
  }

  const shownVersion = viewVersion === null
    ? null
    : (versions.data?.versions ?? []).find((item) => item.version === viewVersion) ?? null;
  const shownContent = shownVersion ? shownVersion.content : (active?.content ?? '');

  return (
    <section className="dwx" aria-label="交付工作空间">
      <header className="dwx-head">
        <div className="dwx-head-main">
          <div className="dwx-title-row">
            <span className="dwx-title">交付工作空间</span>
            <span className="dwx-sub">{ws.title}</span>
            <Tag tone={vLabel.tone}>{vLabel.label}</Tag>
          </div>
          <p className="dwx-lead">
            在这里逐个产物看、改、提意见，退回生产 Agent 或要求重新验证，
            只接受其中一部分，再决定共享范围并绑定最终版本。
          </p>
        </div>
        <div className="dwx-head-actions">
          <button type="button" className="wsx-btn" onClick={onClose}>返回协作过程</button>
        </div>
      </header>

      <div className="dwx-body">
        {/* 左：这次交什么 / 验证 / 你的决定 */}
        <div className="dwx-left">
          <section className="dwx-block" aria-label="这次交什么">
            <h2 className="dwx-block-title">这次交什么</h2>
            <ul className="dwx-list">
              {artifacts.map((artifact) => {
                const cover = coverage.get(artifact.id);
                const pickedNow = selectedIds.includes(artifact.id);
                return (
                  <li key={artifact.id} className={`dwx-item${active?.id === artifact.id ? ' is-active' : ''}`}>
                    <label className="dwx-pick">
                      <input type="checkbox" checked={pickedNow} onChange={() => togglePick(artifact.id)} />
                      <span className="dwx-item-name">{artifact.name}</span>
                    </label>
                    <button type="button" className="dwx-item-hit" onClick={() => setActiveId(artifact.id)}>
                      <span className="dwx-item-meta">
                        第 {artifact.version} 版 · {shortHash(artifact.sha256)} · {relativeTime(artifact.updated_at)}
                      </span>
                      <span className="dwx-item-meta">
                        {producerOf.get(artifact.id) ? `由 ${producerOf.get(artifact.id)} 产出` : '由你撰写或导入'}
                      </span>
                      <span className="dwx-item-tags">
                        {!pickedNow && <Tag tone="muted">这次不交</Tag>}
                        {cover?.covered && !cover.changed && <Tag tone="ok">验证已覆盖这一版</Tag>}
                        {cover?.covered && cover.changed && <Tag tone="warn">验证后改过</Tag>}
                        {!cover?.covered && pickedNow && vState?.required && <Tag tone="warn">未验证</Tag>}
                      </span>
                    </button>
                  </li>
                );
              })}
              {artifacts.length === 0 && <li className="wsx-empty">这个工作还没有产物。</li>}
            </ul>
            <p className="dwx-hint">取消勾选就是这次不交它。</p>
          </section>

          <section className="dwx-block" aria-label="独立验证">
            <h2 className="dwx-block-title">独立验证</h2>
            <p className="dwx-say">{vLabel.say}</p>
            {pendingHandoff && (
              <p className="dwx-hint">已发起交接，等待验证 Agent 接收指令并核对当前版本；结论写入后这里会更新。</p>
            )}
            {latestVerification && (
              <div className="dwx-verdict">
                <div className="dwx-verdict-line">
                  <Tag tone={latestVerification.verdict === 'pass' ? 'ok' : latestVerification.verdict === 'fail' ? 'danger' : 'warn'}>
                    {latestVerification.verdict === 'pass' ? '通过' : latestVerification.verdict === 'fail' ? '未通过' : '不明确'}
                  </Tag>
                  <span>{latestVerification.verifier_agent_name || '验证 Agent'}</span>
                  <span className="dwx-muted">{formatDate(latestVerification.created_at)}</span>
                </div>
                <ul className="dwx-checklist">
                  {latestVerification.checklist.map((item, index) => (
                    <li key={index}>
                      <span className={item.passed ? 'dwx-ok' : 'dwx-bad'}>{item.passed ? '通过' : '未通过'}</span>
                      <span>{item.item}</span>
                      {item.evidence && <span className="dwx-muted">依据：{item.evidence}</span>}
                    </li>
                  ))}
                </ul>
                {latestVerification.note && <p className="dwx-note">验证说明：{latestVerification.note}</p>}
                <button type="button" className="wsx-link" onClick={() => setEvidenceOpen((open) => !open)}>
                  {evidenceOpen ? '收起绑定版本' : '查看结论绑定的产物版本'}
                </button>
                {evidenceOpen && (
                  <ul className="dwx-manifest">
                    {latestVerification.manifest.map((item) => (
                      <li key={item.artifact_id}>
                        {item.name} · 第 {item.version} 版 · {shortHash(item.sha256)}
                        {coverage.get(item.artifact_id)?.changed && <Tag tone="warn">当前已是新版</Tag>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="dwx-actions">
              <button
                type="button"
                className="wsx-btn wsx-btn--sm"
                disabled={!canRevalidate || Boolean(revalidateBlocked) || handoffRun.isPending}
                onClick={() => void revalidate()}
              >
                {handoffRun.isPending ? '发起中…' : '要求重新验证'}
              </button>
              <button
                type="button"
                className="wsx-btn wsx-btn--sm"
                disabled={!lastCompletedProducer}
                onClick={() => setReturnOpen((open) => !open)}
              >
                退回生产 Agent
              </button>
            </div>
            {revalidateBlocked && <p className="dwx-hint">{revalidateBlocked}</p>}
            {returnOpen && (
              <div className="dwx-return">
                <label className="wsx-field">
                  <span>退回意见（写入工作记录，并把生产步骤重置为待执行）</span>
                  <textarea
                    className="wsx-textarea"
                    rows={3}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="写清哪一段要改、改成什么"
                  />
                </label>
                <div className="dwx-actions">
                  <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setReturnOpen(false)}>取消</button>
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm wsx-btn--primary"
                    disabled={!note.trim() || savePlan.isPending}
                    onClick={() => void returnToProducer()}
                  >
                    {savePlan.isPending ? '处理中…' : '确认退回'}
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="dwx-block" aria-label="你的决定">
            <h2 className="dwx-block-title">你的决定</h2>
            <label className="wsx-field">
              <span>共享范围</span>
              <select className="wsx-select" value={scope} onChange={(event) => setScope(event.target.value)}>
                {SCOPE.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </label>
            <p className="dwx-hint">{SCOPE.find((item) => item.value === scope)?.hint}</p>
            <label className="wsx-field">
              <span>你的验收</span>
              <select
                className="wsx-select"
                value={acceptance}
                onChange={(event) => setAcceptance(event.target.value as 'pass' | 'fail' | 'not_run')}
              >
                {ACCEPTANCE.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </label>
            <label className="wsx-field">
              <span>验收说明（可选）</span>
              <textarea
                className="wsx-textarea"
                rows={2}
                value={acceptanceNote}
                onChange={(event) => setAcceptanceNote(event.target.value)}
                placeholder="你按什么标准看过、还有哪些保留"
              />
            </label>
            <label className="wsx-field">
              <span>交付清单 <em className="wsx-required">必填</em></span>
              <textarea
                className="wsx-textarea"
                rows={3}
                data-testid="submit-checklist"
                value={checklistText}
                onChange={(event) => setChecklistText(event.target.value)}
                placeholder={'每行一条，例如：\n评审意见已逐条回应\n交付内容与验收标准一致'}
              />
              <span className="wsx-field-hint">{checklist.length > 0 ? `已写 ${checklist.length} 条，验收人逐项确认后通过。` : '至少写 1 条；验收人逐项确认后，才能点「通过」。'}</span>
            </label>
            <label className="wsx-field">
              <span>交付摘要（可选）</span>
              <textarea
                className="wsx-textarea"
                rows={2}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
                placeholder="这次交付解决了什么、给谁看"
              />
            </label>
            {blocking && (
              <label className="dwx-override">
                <input type="checkbox" checked={override} onChange={(event) => setOverride(event.target.checked)} />
                <span>我知道验证没有覆盖当前版本，仍然提交；这次覆盖会写进交付记录与事件日志。</span>
              </label>
            )}
            <button
              type="button"
              className="wsx-btn wsx-btn--primary"
              disabled={selectedIds.length === 0 || checklist.length === 0 || submit.isPending || (blocking && !override)}
              title={checklist.length === 0 ? '先写一条交付清单，才能提交交付' : undefined}
              onClick={() => void doSubmit()}
            >
              {submit.isPending ? '提交中…' : `提交交付（${selectedIds.length} 个产物）`}
            </button>
            {selectedIds.length === 0 && <p className="dwx-hint">至少选一个非空产物才能提交。</p>}
            {selectedIds.length > 0 && checklist.length === 0 && <p className="dwx-hint">先写一条交付清单，才能提交交付。</p>}
            {lastSubmit && (
              <div className="dwx-result">
                <strong>这次交付已落盘</strong>
                <p>{lastSubmit.message}</p>
                <p className="dwx-muted">
                  交付号 {lastSubmit.delivery.run_id} · 范围 {lastSubmit.visibility} · 产物 {lastSubmit.delivery.artifact_manifest?.length ?? selectedIds.length} 个
                </p>
              </div>
            )}
          </section>

          <section className="dwx-block" aria-label="已提交的交付">
            <h2 className="dwx-block-title">已提交的交付</h2>
            {ws.deliveries.length === 0 && <p className="wsx-empty">还没有提交过交付。</p>}
            <ul className="dwx-list">
              {[...ws.deliveries].reverse().map((delivery) => (
                <li key={delivery.id} className="dwx-item">
                  <span className="dwx-item-name">
                    {delivery.run_id}
                    {delivery.revoked_at && <Tag tone="muted">已撤回</Tag>}
                    {delivery.verification_override && <Tag tone="warn">覆盖了验证</Tag>}
                    {delivery.verification_id && <Tag tone="ok">绑定验证</Tag>}
                  </span>
                  <span className="dwx-item-meta">
                    范围 {delivery.visibility} · 验收 {delivery.acceptance_status} · {relativeTime(delivery.created_at)}
                  </span>
                  {(delivery.artifact_manifest?.length ?? 0) > 0 && (
                    <span className="dwx-item-meta">
                      {(delivery.artifact_manifest ?? []).map((item) => `${item.name} v${item.version}`).join('、')}
                    </span>
                  )}
                  {!delivery.revoked_at && (
                    <button
                      type="button"
                      className="wsx-link"
                      disabled={revoke.isPending}
                      onClick={() => void revoke.mutateAsync(delivery.id).catch((err) => toast.push(messageOf(err, '撤回失败'), 'error', '撤回失败'))}
                    >
                      撤回这次交付
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </div>

        {/* 右：产物审阅与改稿 */}
        <div className="dwx-right">
          {!active && <p className="wsx-empty">选一个产物开始审阅。</p>}
          {active && (
            <>
              <header className="dwx-doc-head">
                <div>
                  <span className="dwx-doc-name">{active.name}</span>
                  <span className="dwx-item-meta">
                    第 {active.version} 版 · {shortHash(active.sha256)} · {active.chars} 字 · {relativeTime(active.updated_at)}
                  </span>
                </div>
                <div className="dwx-doc-tools">
                  {(versions.data?.versions?.length ?? 0) > 1 && (
                    <select
                      className="wsx-select"
                      aria-label="查看历史版本"
                      value={viewVersion ?? active.version}
                      onChange={(event) => setViewVersion(Number(event.target.value))}
                    >
                      {(versions.data?.versions ?? []).map((item) => (
                        <option key={item.version} value={item.version}>
                          第 {item.version} 版{item.is_current ? '（当前）' : ''}
                        </option>
                      ))}
                    </select>
                  )}
                  {!editing && active.editable && viewVersion === null && (
                    <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => { setDraft(active.content ?? ''); setEditing(true); }}>
                      直接改稿
                    </button>
                  )}
                </div>
              </header>

              {shownVersion && !shownVersion.is_current && (
                <p className="dwx-warn-line">
                  你在看第 {shownVersion.version} 版（{relativeTime(shownVersion.created_at)}）；当前版本是第 {active.version} 版。
                </p>
              )}

              {editing ? (
                <div className="dwx-editor">
                  <textarea
                    className="wsx-textarea dwx-editor-area"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    aria-label="产物正文"
                  />
                  <div className="dwx-actions">
                    <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setEditing(false)}>取消</button>
                    <button
                      type="button"
                      className="wsx-btn wsx-btn--sm wsx-btn--primary"
                      disabled={updateArtifact.isPending || draft === (active.content ?? '')}
                      onClick={() => void saveDraft()}
                    >
                      {updateArtifact.isPending ? '保存中…' : '保存为新版本'}
                    </button>
                    <span className="dwx-hint">改稿会让已有验证结论失效，需要重新验证。</span>
                  </div>
                </div>
              ) : (
                <div className="dwx-doc">
                  {active.kind === 'markdown' && <Markdown text={shownContent} />}
                  {active.kind === 'csv' && <CsvTable text={shownContent} />}
                  {active.kind !== 'markdown' && active.kind !== 'csv' && <pre className="dwx-pre">{shownContent}</pre>}
                </div>
              )}

              <section className="dwx-feedback" aria-label="对这一段的意见">
                <label className="wsx-field">
                  <span>对这份产物的意见</span>
                  <textarea
                    className="wsx-textarea"
                    rows={2}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="哪一段不达标、要生产 Agent 改成什么"
                  />
                </label>
                <div className="dwx-actions">
                  <button
                    type="button"
                    className="wsx-btn wsx-btn--sm"
                    disabled={!note.trim() || !lastCompletedProducer || savePlan.isPending}
                    onClick={() => void returnToProducer()}
                  >
                    退回给生产 Agent 修订
                  </button>
                  <span className="dwx-hint">
                    {lastCompletedProducer
                      ? '会写一条决定记录、把生产步骤重置为待执行，并打开重新派发。'
                      : '还没有完成的生产执行，退回后需要先派发一次生产。'}
                  </span>
                </div>
              </section>
            </>
          )}
        </div>
      </div>

      {dispatchStep && (
        <DispatchDialog
          workspaceId={workspaceId}
          step={dispatchStep}
          agents={agents}
          contextReady={contextReady}
          onClose={() => setDispatchStepId(null)}
        />
      )}
    </section>
  );
}
