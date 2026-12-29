import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Loading, ErrorState, Pill, CopyButton, Empty } from '../components/ui';
import { Dialog } from '../components/overlays';
import { Markdown } from '../components/markdown';
import { useCreateExperience, useDecision, useResult, useSession, useShare, useVerify, useWorkspace } from '../lib/queries';
import { acceptanceLabel, bytes, capName, decisionLabel, formatDate, shortHash, teamName, visibilityLabel } from '../lib/format';
import { useToast } from '../components/toast';
import { DiffRows } from '../components/DiffRows';
import { diffLines } from '../lib/diff';
import type { Artifact } from '../lib/types';
import { deliveryBadges, deliveryDepth } from '../lib/deliverydesk';

function isTextArtifact(artifact: Artifact) {
  return /\.(md|txt|json|csv|log|yml|yaml)$/i.test(artifact.name) || (artifact.mime ?? '').startsWith('text/');
}

function PrimaryArtifact({ resultId, artifact, index }: { resultId: string; artifact: Artifact; index: number }) {
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const readable = isTextArtifact(artifact);
  const url = `/api/v1/results/${encodeURIComponent(resultId)}/artifacts/${index}`;

  useEffect(() => {
    setText('');
    setError('');
    if (!readable) return;
    let cancelled = false;
    setLoading(true);
    fetch(url, { credentials: 'same-origin' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`预览失败：HTTP ${response.status}`);
        const value = await response.text();
        if (!cancelled) setText(value);
      })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : '预览失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [url, readable]);

  return (
    <div className="dlv-preview">
      <div className="dlv-preview-head">
        <div className="dlv-preview-title">
          <span>{artifact.name}</span>
          <span className="tag">{artifact.kind}</span>
          {artifact.size != null && <span className="mono dlv-preview-size">{bytes(artifact.size)}</span>}
        </div>
        <div className="dlv-preview-actions">
          <a className="btn btn-sm" href={`${url}?download=1`} download>下载</a>
          <CopyButton value={artifact.sha256 ?? ''} label="复制哈希" />
        </div>
      </div>
      <div className="dlv-preview-body">
        {!readable && (
          <div className="dlv-preview-empty">
            <div>这种类型的产物不能在这里直接预览。</div>
            <a className="btn btn-sm" href={`${url}?download=1`} download>下载后查看</a>
          </div>
        )}
        {readable && loading && <div className="dlv-preview-loading"><Loading label="正在读取产物正文" /></div>}
        {readable && error && <div className="dlv-preview-empty"><div>{error}</div><a className="btn btn-sm" href={`${url}?download=1`} download>下载原文件</a></div>}
        {readable && !loading && !error && (
          text.trim()
            ? <div className="dlv-markdown"><Markdown text={text} /></div>
            : <div className="dlv-preview-empty">产物是空的。</div>
        )}
      </div>
      <div className="dlv-preview-foot">
        <span className="mono">sha256 {artifact.sha256 ? shortHash(artifact.sha256, 32) : '未记录'}</span>
        <span>只读交付快照；要改内容，请回到工作空间修改后重新提交。</span>
      </div>
    </div>
  );
}

type DetailTab = 'overview' | 'artifacts' | 'versions' | 'verify' | 'share' | 'record';

const DETAIL_TABS: Array<{ key: DetailTab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'artifacts', label: '产物' },
  { key: 'versions', label: '版本' },
  { key: 'verify', label: '验证' },
  { key: 'share', label: '共享' },
  { key: 'record', label: '记录' },
];

export function DeliveryDetail({ resultId, embedded = false }: { resultId?: string; embedded?: boolean } = {}) {
  const params = useParams();
  const id = resultId || params.id || '';
  const navigate = useNavigate();
  const detail = useResult(id);
  const workspace = useWorkspace(detail.data?.workspace_id ?? '');
  const activeVersions = (workspace.data?.deliveries ?? []).filter((delivery) => !delivery.revoked_at);
  const currentVersionIndex = detail.data ? activeVersions.findIndex((delivery) => delivery.result_id === detail.data?.id) : -1;
  const versionNumber = currentVersionIndex >= 0 ? currentVersionIndex + 1 : 0;
  const previousDelivery = versionNumber > 1 ? activeVersions[versionNumber - 2] : null;
  const previous = useResult(previousDelivery?.result_id ?? '');
  const verify = useVerify(id);
  const decision = useDecision();
  const share = useShare();
  const experience = useCreateExperience();
  const session = useSession();
  const toast = useToast();

  const [selected, setSelected] = useState(0);
  const [note, setNote] = useState('');
  const [visibility, setVisibility] = useState<string | null>(null);
  const [expOpen, setExpOpen] = useState(false);
  const [expTitle, setExpTitle] = useState('');
  const [expLesson, setExpLesson] = useState('');
  const [expTags, setExpTags] = useState('');
  const [expVisibility, setExpVisibility] = useState('private');
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareState, setCompareState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [compareError, setCompareError] = useState('');
  const [currentText, setCurrentText] = useState('');
  const [previousText, setPreviousText] = useState('');
  const [tab, setTab] = useState<DetailTab>('overview');
  const [checkedMap, setCheckedMap] = useState<Record<number, boolean>>({});

  useEffect(() => {
    setCheckedMap({});
    setNote('');
  }, [id]);

  useEffect(() => {
    if (!compareOpen || !detail.data) return;
    const currentArtifact = (detail.data.payload?.artifacts ?? [])[selected];
    const oldArtifact = (previous.data?.payload?.artifacts ?? []).find((artifact) => artifact.name === currentArtifact?.name)
      ?? (previous.data?.payload?.artifacts ?? [])[0];
    if (!currentArtifact || !previous.data || !oldArtifact) {
      setCompareState('error');
      setCompareError('上一版没有可比较的产物正文。');
      return;
    }
    let cancelled = false;
    setCompareState('loading');
    setCompareError('');
    const currentIndex = (detail.data.payload?.artifacts ?? []).indexOf(currentArtifact);
    const oldIndex = (previous.data.payload?.artifacts ?? []).indexOf(oldArtifact);
    Promise.all([
      fetch(`/api/v1/results/${encodeURIComponent(detail.data.id)}/artifacts/${currentIndex}`, { credentials: 'same-origin' }).then((response) => {
        if (!response.ok) throw new Error(`当前版本读取失败（${response.status}）`);
        return response.text();
      }),
      fetch(`/api/v1/results/${encodeURIComponent(previous.data.id)}/artifacts/${oldIndex}`, { credentials: 'same-origin' }).then((response) => {
        if (!response.ok) throw new Error(`上一版读取失败（${response.status}）`);
        return response.text();
      }),
    ])
      .then(([nextText, oldText]) => {
        if (!cancelled) {
          setCurrentText(nextText);
          setPreviousText(oldText);
          setCompareState('ready');
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setCompareError(error instanceof Error ? error.message : '版本比较失败');
          setCompareState('error');
        }
      });
    return () => { cancelled = true; };
  }, [compareOpen, detail.data, previous.data, selected]);

  if (detail.isLoading) return <div className="dlv-loading"><Loading label="正在读取交付" /></div>;
  if (detail.isError) return <div className="dlv-loading"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!detail.data) return <div className="dlv-loading"><Loading label="正在读取交付" /></div>;

  const result = detail.data;
  const artifacts = result.payload?.artifacts ?? [];
  const acceptance = result.payload?.acceptance;
  const checklist = (acceptance?.checklist ?? []).map((item) => String(item ?? '').trim()).filter(Boolean);
  const checkedCount = checklist.reduce((sum, _item, index) => sum + (checkedMap[index] ? 1 : 0), 0);
  const allChecked = checklist.length === 0 || checkedCount === checklist.length;
  const myId = session.data?.identity.id ?? '';
  const isSubmitter = Boolean(myId && result.person_id === myId);
  const concluded = result.decision?.decision === 'accepted' || result.decision?.decision === 'rejected';
  const currentVisibility = visibility ?? result.visibility;
  const selectedArtifact = artifacts[selected] ?? artifacts[0] ?? null;
  const summary = result.payload?.summary?.trim() || result.summary?.trim();

  const referenceText = [
    `【交付】${result.task}`,
    `第 ${versionNumber} / ${activeVersions.length} 版`,
  ].join('\n');

  const doDecision = async (value: 'accepted' | 'rejected' | 'pending') => {
    try {
      await decision.mutateAsync({
        id: result.id,
        decision: value,
        note,
        checklist_confirmed: value === 'accepted' && checklist.length > 0 ? allChecked : undefined,
      });
      toast.push(`接受决定已记录为「${decisionLabel[value]}」，证据已按新决定重算。`, 'ok', '决定已记录');
      setNote('');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error');
    }
  };

  const doShare = async () => {
    try {
      await share.mutateAsync({ id: result.id, visibility: currentVisibility });
      toast.push(`共享范围已改为「${visibilityLabel[currentVisibility]}」，服务端记录已更新。`, 'ok', '范围已更新');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '共享失败', 'error');
    }
  };

  const doExperience = async () => {
    if (!expTitle.trim() || !expLesson.trim()) {
      toast.push('经验标题与内容都不能为空。', 'error', '参数校验');
      return;
    }
    try {
      await experience.mutateAsync({
        id: result.id,
        title: expTitle.trim(),
        lesson: expLesson.trim(),
        tags: expTags.split(',').map((tag) => tag.trim()).filter(Boolean),
        visibility: expVisibility,
      });
      toast.push('经验已登记，可在经验中心看到。', 'ok', '已登记');
      setExpTitle('');
      setExpLesson('');
      setExpTags('');
      setExpOpen(false);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '登记失败', 'error');
    }
  };

  const currentDelivery = (workspace.data?.deliveries ?? []).find((item) => item.result_id === result.id && !item.revoked_at)
    ?? (workspace.data?.deliveries ?? []).find((item) => item.result_id === result.id);
  const currentExecution = currentDelivery && currentDelivery.run_id
    ? (workspace.data?.executions ?? []).find((item) => item.run_id === currentDelivery.run_id) ?? null
    : null;
  const currentBadges = currentDelivery
    ? deliveryBadges(currentDelivery, currentExecution, result.decision?.decision ?? null, deliveryDepth(workspace.data?.context, workspace.data?.title ?? ''))
    : [];
  const summaryOverride = workspace.data?.acceptance_summary?.override ?? null;
  const summaryOverrideActive = Boolean(summaryOverride?.active);

  return (
    <div className={`dlv dlv2${embedded ? ' is-embedded' : ''}`}>
      <header className="dlv-head" style={embedded ? { flexDirection: 'column', alignItems: 'stretch', gap: 10 } : undefined}>
        <div className="dlv-head-main" style={embedded ? { minWidth: 0, width: '100%' } : undefined}>
          <Link to="/tasks?view=delivered" className="dlv-back">← 交付</Link>
          <div className="kicker">{concluded ? '交付详情 · 验收已定稿' : isSubmitter ? '交付详情 · 等别人验收' : '交付详情 · 待你判定'}</div>
          <div className="dlv-title-row" style={embedded ? { flexWrap: 'wrap' } : undefined}>
            <div className="dlv-title" style={embedded ? { wordBreak: 'break-word', whiteSpace: 'normal', flex: '1 1 auto', minWidth: 0 } : undefined}>{result.task}</div>
            {concluded && result.decision ? (
              <Pill status={result.decision.decision} label={`验收结论 ${decisionLabel[result.decision.decision]}`} />
            ) : (
              <Pill status={acceptance?.status ?? 'not_run'} label={`自报 ${acceptanceLabel[acceptance?.status ?? 'not_run']}`} />
            )}
            <span className="dlv-visibility">{visibilityLabel[result.visibility] ?? result.visibility}</span>
          </div>
          <div className="dlv-meta">
            <span>{result.person_name || '—'} · {teamName(result.team)}</span>
            <span>{formatDate(result.finished_at || result.created_at)}</span>
            {result.capability_pack && <span>{capName(result.capability_pack, null)}</span>}
            {versionNumber > 0 && <span>第 {versionNumber} / {activeVersions.length} 版</span>}
          </div>
        </div>
        <div className="dlv-head-actions" style={embedded ? { flexWrap: 'wrap', justifyContent: 'flex-start', width: '100%' } : undefined}>
          {activeVersions.length > 1 && (
            <select
              className="select dlv-version-select"
              value={result.id}
              onChange={(event) => {
                const next = event.target.value;
                navigate(result.workspace_id
                  ? `/tasks/${encodeURIComponent(result.workspace_id)}?tab=accept&result=${encodeURIComponent(next)}`
                  : '/tasks?view=delivered');
              }}
              aria-label="选择交付版本"
            >
              {activeVersions.map((delivery, index) => (
                <option key={delivery.id} value={delivery.result_id}>
                  第 {index + 1} 版
                </option>
              ))}
            </select>
          )}
          <CopyButton value={referenceText} label="复制引用" />
          <button type="button" className="btn btn-sm" onClick={() => verify.refetch()} disabled={verify.isFetching}>
            {verify.isFetching ? '核验中…' : '重新核验证据'}
          </button>
          {previousDelivery && (
            <button type="button" className="btn btn-sm" onClick={() => setCompareOpen(true)} disabled={!previous.data}>
              与上一版比较
            </button>
          )}
          {result.workspace_id && (
            <Link className="btn btn-sm btn-quiet" to={`/work/${result.workspace_id}`}>
              {isSubmitter && workspace.data?.status !== 'closed' ? '回到工作空间编辑' : '查看工作空间'}
            </Link>
          )}
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setExpOpen(true)}>登记经验</button>
        </div>
      </header>

      <nav className="tabs dlv2-tabs" role="tablist" aria-label="交付详情分区">
        {DETAIL_TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={`tab${tab === item.key ? ' active' : ''}`}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <section className="dlv2-judge" aria-label="交付判定">
        <div className="dlv2-judge-state">
          <span className="dlv2-judge-label">当前结论</span>
          <Pill
            status={result.decision?.decision ?? 'pending'}
            label={result.decision ? decisionLabel[result.decision.decision] : '待验收'}
          />
          {result.decision && (
            <span className="tiny muted">{result.decision.decided_by} · {formatDate(result.decision.decided_at)}</span>
          )}
        </div>
        {currentDelivery && (
          <div className="dlv2-judge-state" data-testid="delivery-honest-badges">
            {currentBadges.map((badge) => (
              <Pill
                key={badge.key}
                status={badge.key === 'execution' ? (badge.state === 'matched' ? 'pass' : 'not_run') : badge.key === 'quality' ? (badge.state === 'matched' ? 'pass' : badge.state === 'rejected' ? 'fail' : 'pending') : (badge.state === 'matched' ? 'accepted' : badge.state === 'rejected' ? 'rejected' : 'pending')}
                label={`${badge.label}：${badge.text}`}
              />
            ))}
          </div>
        )}
        {(summaryOverrideActive || currentDelivery?.verification_override) && (
          <p className="dlv2-judge-hint" data-testid="delivery-override-note">
            人工覆盖（不等于验证通过）：由 {summaryOverride?.by || currentDelivery?.override_by || '提交人'} 覆盖
            {(summaryOverride?.at || currentDelivery?.override_at) ? ` · ${formatDate(summaryOverride?.at || currentDelivery?.override_at)}` : ''}。
            理由：{summaryOverride?.note || currentDelivery?.override_note || '未填写覆盖理由'}
          </p>
        )}
        {concluded && result.decision ? (
          <p className="dlv2-judge-hint">
            结论已定稿：{decisionLabel[result.decision.decision]}（{result.decision.decided_by} · {formatDate(result.decision.decided_at)}）
            {result.decision.note ? ` —— ${result.decision.note}` : ''}。要改结果，请提交一个新版本；旧版本的验收记录不会被改写。
          </p>
        ) : isSubmitter ? (
          <p className="dlv2-judge-hint">
            {result.visibility === 'private'
              ? '这是你提交的交付，当前是「仅自己」——同团队的人看不到也验收不了。在「共享」里改成团队共享（或在工作右侧把可见范围改成团队共享）。'
              : '这是你提交的交付。验收要由同团队的其他成员来做，提交人不能自己批。'}
          </p>
        ) : (
          <>
            {checklist.length > 0 ? (
              <div className="dlv2-gate" data-testid="delivery-checklist-gate">
                <div className="dlv2-gate-head">
                  <strong>通过前逐项确认交付清单</strong>
                  <span data-testid="delivery-checklist-count">{checkedCount}/{checklist.length} 已确认</span>
                </div>
                <ul className="dlv2-gate-list">
                  {checklist.map((item, index) => (
                    <li key={index}>
                      <label>
                        <input
                          type="checkbox"
                          checked={Boolean(checkedMap[index])}
                          onChange={() => setCheckedMap((prev) => ({ ...prev, [index]: !prev[index] }))}
                        />
                        <span>{item}</span>
                      </label>
                    </li>
                  ))}
                </ul>
                <span className="dlv2-gate-hint">
                  {allChecked
                    ? '清单已全部确认，可以通过；发现问题仍可写理由打回。'
                    : `还有 ${checklist.length - checkedCount} 项未确认，全部勾选后才能点「通过」。`}
                </span>
              </div>
            ) : (
              <p className="dlv2-judge-hint">这条交付没有附清单（旧交付）；可直接通过，或写清缺什么打回。</p>
            )}
            <input
              className="input dlv2-judge-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="判定理由：通过可不填，打回必须写清缺什么"
              aria-label="判定理由"
            />
            <div className="dlv2-judge-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="decision-accept"
                onClick={() => doDecision('accepted')}
                disabled={decision.isPending || (checklist.length > 0 && !allChecked)}
                title={checklist.length > 0 && !allChecked ? `先逐项确认清单（还剩 ${checklist.length - checkedCount} 项）` : '通过这份交付'}
              >
                通过
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => doDecision('rejected')}
                disabled={decision.isPending || !note.trim()}
                title={note.trim() ? '打回给提交人' : '先写清缺什么再打回'}
              >
                打回
              </button>
            </div>
          </>
        )}
      </section>

      <div className="dlv2-panel">
        {tab === 'overview' && (
          <div className="dlv2-grid">
            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>结果摘要</h4><span className="dlv-sec-note">本次结果概览</span></div>
              {summary ? <p className="dlv2-paragraph">{summary}</p> : <Empty title="这条交付没有填写摘要" />}
              {result.notes && <div className="dlv-note dlv-notes-full">{result.notes.replace(/工作空间\s*ws_[a-z0-9]+\b/gi, '工作空间').replace(/\bws_[a-z0-9]+\b/gi, '工作空间').replace(/Runtime 未登记；?/g, '')}</div>}
            </section>

            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>验收自报</h4><span className="dlv-sec-note">{acceptance ? `提交时自报 ${acceptanceLabel[acceptance.status]}` : '未提交'}</span></div>
              {concluded && result.decision && (
                <div className="dlv-acceptance-decision">
                  <div><span className="muted">人工验收结论 </span><b>{decisionLabel[result.decision.decision]}</b> · {result.decision.decided_by} · {formatDate(result.decision.decided_at)}</div>
                  {result.decision.note && <div className="dlv-acceptance-note">{result.decision.note}</div>}
                </div>
              )}
              {acceptance?.checklist?.length ? (
                <ol className="dlv-checklist">
                  {acceptance.checklist.map((item, index) => <li key={index}>{item}</li>)}
                </ol>
              ) : <div className="dlv-note">{concluded ? '提交方未附逐项清单；验收结论以上方人工验收为准。' : '没有提交逐项清单，验收状态为自报。'}</div>}
              {acceptance?.notes && <div className="dlv-acceptance-note">{acceptance.notes}</div>}
            </section>

            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>来源</h4><span className="dlv-sec-note">提交信息</span></div>
              <div className="dlv-source-row"><span>生成方式</span><span>{result.origin === 'workspace' ? '工作空间主动提交' : '本地 Agent 回传'}</span></div>
              {result.workspace_id && (
                <div className="dlv-source-row">
                  <span>工作</span>
                  <Link to={`/work/${result.workspace_id}`}>{result.workspace_title || '工作空间'}</Link>
                </div>
              )}
              <div className="dlv-source-row"><span>提交方</span><span>{result.agent === 'workspace-user' ? (isSubmitter ? '本人' : result.person_name || '提交人') : result.agent}</span></div>
              <div className="dlv-source-row"><span>范围</span><span>{visibilityLabel[result.visibility] ?? result.visibility}</span></div>
            </section>
          </div>
        )}

        {tab === 'artifacts' && (
          artifacts.length === 0 ? (
            <Empty title="没有可预览的产物" />
          ) : (
            <div className="dlv-artifacts dlv2-artifacts">
              <div className="dlv-aside-head">
                <h3>本次产物</h3>
                <span>{artifacts.length}</span>
              </div>
              <div className="dlv-artifact-list">
                {artifacts.map((artifact, index) => (
                  <button
                    key={`${artifact.name}-${index}`}
                    type="button"
                    className={`dlv-artifact-row${selectedArtifact?.name === artifact.name ? ' active' : ''}`}
                    onClick={() => setSelected(index)}
                  >
                    <span className="dlv-artifact-name">{artifact.name}</span>
                    <span className="dlv-artifact-kind">{artifact.kind}{artifact.size != null ? ` · ${bytes(artifact.size)}` : ''}</span>
                    <span className="dlv-artifact-hash mono">{artifact.sha256 ? shortHash(artifact.sha256, 16) : '无哈希'}</span>
                  </button>
                ))}
              </div>
              <div className="dlv2-artifact-preview">
                {selectedArtifact && (
                  <PrimaryArtifact resultId={result.id} artifact={selectedArtifact} index={Math.max(0, artifacts.indexOf(selectedArtifact))} />
                )}
              </div>
            </div>
          )
        )}

        {tab === 'versions' && (
          activeVersions.length <= 1 ? (
            <Empty title="当前交付只有一个版本" body="再次提交后并列展示各版本。" />
          ) : (
            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>版本列表</h4><span className="dlv-sec-note">同一交付的各次提交</span></div>
              <div className="dlv2-version-list">
                {activeVersions.map((delivery, index) => {
                  const current = delivery.result_id === result.id;
                  return (
                    <button
                      key={delivery.id}
                      type="button"
                      className={`dlv2-version-row${current ? ' is-current' : ''}`}
                      onClick={() => navigate(`/deliveries/${encodeURIComponent(delivery.result_id)}`)}
                    >
                      <span className="dlv2-version-no">第 {index + 1} 版</span>
                      <span className="dlv2-version-time">{formatDate(delivery.created_at)}</span>
                      {current && <Pill status="pass" label="当前" />}
                    </button>
                  );
                })}
              </div>
            </section>
          )
        )}

        {tab === 'verify' && (
          <div className="dlv2-grid">
            <section className="dlv-sec">
              <div className="dlv-sec-head">
                <h4>证据核验</h4>
                <span className="dlv-sec-note">服务端重算{verify.data?.verified_at ? ` · ${formatDate(verify.data.verified_at)}` : ''}</span>
              </div>
              {verify.isLoading && <Loading label="正在核验证据" />}
              {verify.isError && <ErrorState error={verify.error} retry={() => verify.refetch()} />}
              {!verify.isLoading && !verify.isError && !verify.data && (
                <Empty title="当前没有核验报告" body="点头部「重新核验证据」即可生成完整性与身份核对结果。" />
              )}
              {verify.data && (
                <div className="dlv-evidence">
                  {verify.data.checks.map((check) => (
                    <div className="dlv-evidence-row" key={check.key}>
                      <div className="dlv-evidence-top">
                        <span>{check.label}</span>
                        <Pill status={check.status} label={check.status.toUpperCase()} />
                      </div>
                      <div className="dlv-evidence-detail">{check.detail}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {verify.data && verify.data.integrity?.length > 0 && (
              <section className="dlv-sec">
                <div className="dlv-sec-head"><h4>完整性比对</h4><span className="dlv-sec-note">逐产物哈希</span></div>
                <div className="dlv-evidence">
                  {verify.data.integrity.map((row, index) => (
                    <div className="dlv-evidence-row" key={`${row.name}-${index}`}>
                      <div className="dlv-evidence-top">
                        <span>{row.name}</span>
                        <Pill status={row.status} label={row.status.toUpperCase()} />
                      </div>
                      <div className="dlv-evidence-detail">{row.detail}</div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {tab === 'share' && (
          <div className="dlv2-grid">
            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>共享范围</h4><span className="dlv-sec-note">{isSubmitter ? '跟工作共用同一个范围' : '只有提交人能改'}</span></div>
              <select className="select" value={currentVisibility} onChange={(event) => setVisibility(event.target.value)} aria-label="共享范围" disabled={!isSubmitter}>
                <option value="private">仅自己</option>
                <option value="team">团队共享</option>
                <option value="company">公司共享</option>
              </select>
              <div className="dlv-decision-actions">
                <button type="button" className="btn btn-sm" onClick={doShare} disabled={!isSubmitter || share.isPending || currentVisibility === result.visibility}>
                  {share.isPending ? '更新中…' : '更新共享范围'}
                </button>
              </div>
              <div className="dlv-note">{isSubmitter ? '保存后工作与交付一起按新范围过滤：改成团队共享，同团队同事才能在交付里看到并验收。' : '共享范围由提交人决定；验收请在上方判定条操作。'}</div>
            </section>

            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>来源身份</h4><span className="dlv-sec-note">谁提交的</span></div>
              <div className="dlv-source-row"><span>生成方式</span><span>{result.origin === 'workspace' ? '工作空间主动提交' : '本地 Agent 回传'}</span></div>
              {result.workspace_id && (
                <div className="dlv-source-row">
                  <span>工作</span>
                  <Link to={`/work/${result.workspace_id}`}>{result.workspace_title || '工作空间'}</Link>
                </div>
              )}
              <div className="dlv-source-row"><span>提交人</span><span>{result.person_name || '—'} · {teamName(result.team)}</span></div>
              <div className="dlv-source-row"><span>提交方</span><span>{result.agent === 'workspace-user' ? (isSubmitter ? '本人' : result.person_name || '提交人') : result.agent}</span></div>
            </section>
          </div>
        )}

        {tab === 'record' && (
          <div className="dlv2-grid">
            <section className="dlv-sec">
              <div className="dlv-sec-head"><h4>决定记录</h4><span className="dlv-sec-note">历次判定</span></div>
              {(!result.decision_history || result.decision_history.length === 0) && !result.decision && (
                <Empty title="还没有留下判定" body="在上方判定条里通过或打回，记录会落在这里。" />
              )}
              <div className="dlv2-version-list">
                {(result.decision_history ?? []).map((entry, index) => (
                  <div className="dlv2-version-row" key={`${entry.result_id}-${index}`}>
                    <span className="dlv2-version-no">{decisionLabel[entry.decision]}</span>
                    <span className="dlv2-version-run">{entry.decided_by}</span>
                    <span className="dlv2-version-time">{formatDate(entry.decided_at)}</span>
                    {entry.note && <span className="dlv2-version-note">{entry.note}</span>}
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}
      </div>
      <Dialog open={expOpen} title="登记经验" kicker="从这次交付长出来的经验" onClose={() => setExpOpen(false)}>
        <div className="field">
          <label className="field-label" htmlFor="exp-title">标题</label>
          <input id="exp-title" className="input" value={expTitle} onChange={(event) => setExpTitle(event.target.value)} placeholder="例如：交付前先核对产物哈希" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="exp-lesson">经验内容</label>
          <textarea id="exp-lesson" className="textarea" value={expLesson} onChange={(event) => setExpLesson(event.target.value)} placeholder="问题 / 改法 / 下次怎么避免" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="exp-tags">标签</label>
          <input id="exp-tags" className="input" value={expTags} onChange={(event) => setExpTags(event.target.value)} placeholder="验收, 上传" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="exp-visibility">经验可见性</label>
          <select id="exp-visibility" className="select" value={expVisibility} onChange={(event) => setExpVisibility(event.target.value)}>
            <option value="private">仅自己</option>
            <option value="team">团队</option>
            <option value="company">公司</option>
          </select>
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => setExpOpen(false)}>取消</button>
          <button type="button" className="btn btn-primary" onClick={doExperience} disabled={experience.isPending}>
            {experience.isPending ? '登记中…' : '登记经验'}
          </button>
        </div>
      </Dialog>

      <Dialog open={compareOpen} title="版本比较" kicker={previousDelivery ? `${previousDelivery.run_id} → ${result.run_id}` : '上一版与当前版'} onClose={() => setCompareOpen(false)}>
        {compareState === 'loading' && <Loading label="正在读取两版产物正文" />}
        {compareState === 'error' && <div className="dlv-preview-empty">{compareError}</div>}
        {compareState === 'ready' && (
          <DiffRows
            rows={diffLines(previousText, currentText)}
            scope={`result:${result.id}:${selectedArtifact?.name ?? selected}`}
            workspaceId={result.workspace_id ?? null}
          />
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => setCompareOpen(false)}>关闭</button>
          {result.workspace_id && <Link className="btn btn-primary" to={`/work/${result.workspace_id}`}>去工作空间编辑</Link>}
        </div>
      </Dialog>
    </div>
  );
}
