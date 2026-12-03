import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { useCreateExperience, useDecision, useResult, useShare, useVerify } from '../lib/queries';
import { acceptanceLabel, bytes, decisionLabel, formatDate, relativeTime, shortHash, visibilityLabel } from '../lib/format';
import { useToast } from '../components/toast';
import type { Artifact } from '../lib/types';

function ArtifactItem({ resultId, artifact, index }: { resultId: string; artifact: Artifact; index: number }) {
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/v1/results/${encodeURIComponent(resultId)}/artifacts/${index}`;
  const textLike = /\.(md|txt|json|csv)$/i.test(artifact.name) || (artifact.mime ?? '').startsWith('text/');

  const loadPreview = async () => {
    if (preview) { setPreview(null); return; }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`预览失败：HTTP ${response.status}`);
      const text = await response.text();
      setPreview(text.slice(0, 4000));
    } catch (err) {
      setError(err instanceof Error ? err.message : '预览失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="artifact">
        <div className="stack" style={{ gap: 3 }}>
          <span className="artifact-name">{artifact.name}</span>
          <span className="mono tiny muted">sha256 {shortHash(artifact.sha256, 24)}</span>
        </div>
        <span className="mono tiny muted">{bytes(artifact.size)}</span>
        <span className="tag">{artifact.kind}</span>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
          {textLike && <button type="button" className="btn btn-sm" onClick={loadPreview} disabled={busy}>{preview ? '收起' : busy ? '读取中…' : '预览'}</button>}
          <a className="btn btn-sm" href={`${url}?download=1`} download>下载</a>
          <CopyButton value={artifact.sha256 ?? ''} label="复制哈希" />
        </div>
      </div>
      {error && <div className="field-error" style={{ padding: '4px 0' }}>{error}</div>}
      {preview && <div className="artifact-preview">{preview}</div>}
    </>
  );
}

export function DeliveryDetail() {
  const { id = '' } = useParams();
  const detail = useResult(id);
  const verify = useVerify(id);
  const decision = useDecision();
  const share = useShare();
  const experience = useCreateExperience();
  const toast = useToast();

  const [note, setNote] = useState('');
  const [visibility, setVisibility] = useState<string | null>(null);
  const [expTitle, setExpTitle] = useState('');
  const [expLesson, setExpLesson] = useState('');
  const [expTags, setExpTags] = useState('');
  const [expVisibility, setExpVisibility] = useState('private');

  if (detail.isLoading) return <div className="page"><Loading /></div>;
  if (detail.isError) return <div className="page"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!detail.data) return <div className="page"><Loading /></div>;
  const result = detail.data;
  const artifacts = result.payload?.artifacts ?? [];
  const acceptance = result.payload?.acceptance;
  const currentVisibility = visibility ?? result.visibility;

  const doDecision = async (value: 'accepted' | 'rejected' | 'pending') => {
    try {
      await decision.mutateAsync({ id: result.id, decision: value, note });
      toast.push(`接受决定已更新为「${decisionLabel[value]}」，证据矩阵会立即重新计算。`, 'ok', '决定已记录');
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
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '登记失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '05 交付中心', to: '/deliveries' }, { label: result.run_id }]}
        title={result.task}
        lede={result.summary || '这次交付没有填写摘要。'}
        meta={[
          { label: 'Run ID', value: result.run_id },
          { label: '提交人', value: `${result.person_name || result.person_id} / ${result.team}` },
          { label: 'Agent', value: result.agent },
          { label: '范围', value: visibilityLabel[result.visibility] ?? result.visibility },
          { label: '完成于', value: formatDate(result.finished_at || result.created_at) },
        ]}
        actions={<>
          <button type="button" className="btn" onClick={() => verify.refetch()} disabled={verify.isFetching}>{verify.isFetching ? '核验中…' : '重新核验证据'}</button>
          <Link className="btn" to="/deliveries">返回列表</Link>
        </>}
      />

      <Section index="01" title="结果概要" note={result.capability_pack || '未声明能力包'}>
        <div className="split">
          <div className="stack">
            <div className="row wrap">
              <Pill status={acceptance?.status ?? 'not_run'} label={`Agent 自报：${acceptanceLabel[acceptance?.status ?? 'not_run']}`} />
              <Pill status={result.decision?.decision ?? 'pending'} label={`接受决定：${result.decision ? decisionLabel[result.decision.decision] : '未决定'}`} />
              <span className="tag">{result.artifact_count} 个产物</span>
              {result.payload?.manifest_sha256 && <span className="mono tiny muted">manifest {shortHash(result.payload.manifest_sha256, 16)}</span>}
            </div>
            {result.notes && <div className="notice accent">{result.notes}</div>}
            <div className="notice">
              云端接收、完整性、来源身份、质量标准、接受决定、业务目标分别判定；
              这里不把它们合并成一个「成功」。
            </div>
          </div>
          <div className="stack">
            <span className="tag">事件时间</span>
            <div className="row-between small"><span className="muted">云端入库</span><span className="mono">{formatDate(result.created_at)}</span></div>
            <div className="row-between small"><span className="muted">Agent 完成</span><span className="mono">{formatDate(result.finished_at || result.created_at)}</span></div>
            <div className="row-between small"><span className="muted">接受决定</span><span className="mono">{result.decision ? relativeTime(result.decision.decided_at) : '未决定'}</span></div>
          </div>
        </div>
      </Section>

      <Section index="02" title="证据核验" note="服务端重算 SHA256，不读前端布尔值">
        {verify.isLoading && <Loading />}
        {verify.isError && <ErrorState error={verify.error} retry={() => verify.refetch()} />}
        {verify.data && (
          <div className="evidence">
            {verify.data.checks.map((check, index) => (
              <div className="evidence-row" key={check.key}>
                <span className="evidence-idx">{String(index + 1).padStart(2, '0')}</span>
                <span className="evidence-label">{check.label}</span>
                <Pill status={check.status} label={check.status.toUpperCase()} />
                <span className="evidence-detail">{check.detail}</span>
              </div>
            ))}
          </div>
        )}
        <div className="notice" style={{ marginTop: 12 }}>
          业务目标达成当前没有字段来源，显示 UNKNOWN；不能用文件完整性代替业务结果。
        </div>
      </Section>

      <Section index="03" title="产物" note={`${artifacts.length} 个 · 可预览 / 下载 / 复制哈希`}>
        {artifacts.length === 0 && <div className="notice">这次交付没有携带产物，只有元数据与验收记录。</div>}
        {artifacts.map((artifact, index) => (
          <ArtifactItem key={`${artifact.name}-${index}`} resultId={result.id} artifact={artifact} index={index} />
        ))}
      </Section>

      <Section index="04" title="验收清单" note={acceptance ? `Agent 自报 ${acceptanceLabel[acceptance.status]}` : '未提交验收'}>
        {acceptance?.checklist?.length ? (
          <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
            {acceptance.checklist.map((item, index) => (
              <div className="record" key={index} style={{ gridTemplateColumns: '48px minmax(0, 1fr)', padding: '10px 4px' }}>
                <span className="mono tiny muted">{String(index + 1).padStart(2, '0')}</span>
                <span className="small">{item}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="notice">Agent 没有提交逐项清单。验收状态只能作为自报，不能当作证据。</div>
        )}
        {acceptance?.notes && <div className="notice accent" style={{ marginTop: 12 }}>验收备注：{acceptance.notes}</div>}
        {result.standard && (
          <div className="notice" style={{ marginTop: 12 }}>
            能力包标准 v{result.standard.version} 共 {result.standard.items.length} 个检查项，标准正文见
            <Link to="/standards"> 标准中心</Link>。
          </div>
        )}
      </Section>

      <Section index="05" title="接受决定" note="交付人 / 同团队可决定">
        <div className="split">
          <div className="stack">
            {result.decision ? (
              <div className="notice accent">
                当前：{decisionLabel[result.decision.decision]} · {result.decision.decided_by} · {formatDate(result.decision.decided_at)}
                {result.decision.note && <div className="small" style={{ marginTop: 6 }}>{result.decision.note}</div>}
              </div>
            ) : <div className="notice">尚未做出接受决定。验收通过不等于已被接受。</div>}
            <div className="field">
              <label className="field-label" htmlFor="decision-note">决定备注（可选）</label>
              <input id="decision-note" className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：产物可打开，接受；或缺少业务结果，退回" />
            </div>
            <div className="row wrap">
              <button type="button" className="btn btn-primary" onClick={() => doDecision('accepted')} disabled={decision.isPending}>接受</button>
              <button type="button" className="btn btn-danger" onClick={() => doDecision('rejected')} disabled={decision.isPending}>拒绝</button>
              <button type="button" className="btn" onClick={() => doDecision('pending')} disabled={decision.isPending}>标记待定</button>
            </div>
            <div className="field-hint">决定写入 result_decisions 表，并显示在上面的证据矩阵第 5 项。</div>
          </div>
          <div className="stack">
            <span className="tag">共享范围（仅交付人可改）</span>
            <select className="select" value={currentVisibility} onChange={(event) => setVisibility(event.target.value)} aria-label="共享范围">
              <option value="private">仅自己（private）</option>
              <option value="team">团队共享（team）</option>
              <option value="company">公司共享（company）</option>
            </select>
            <button type="button" className="btn" onClick={doShare} disabled={share.isPending || currentVisibility === result.visibility}>
              {share.isPending ? '更新中…' : '更新共享范围'}
            </button>
            <div className="notice">默认 private。共享范围写入结果记录，列表与检索立即按新范围过滤。</div>
          </div>
        </div>
      </Section>

      <Section index="06" title="经验反馈" note="从这次交付长出来的经验">
        <div className="split">
          <div className="stack">
            <div className="field">
              <label className="field-label" htmlFor="exp-title">标题</label>
              <input id="exp-title" className="input" value={expTitle} onChange={(event) => setExpTitle(event.target.value)} placeholder="例如：交付前先核对产物哈希" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="exp-lesson">经验内容</label>
              <textarea id="exp-lesson" className="textarea" value={expLesson} onChange={(event) => setExpLesson(event.target.value)} placeholder="问题 / 改法 / 下次怎么避免" />
            </div>
          </div>
          <div className="stack">
            <div className="field">
              <label className="field-label" htmlFor="exp-tags">标签（逗号分隔）</label>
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
            <button type="button" className="btn btn-primary" onClick={doExperience} disabled={experience.isPending}>
              {experience.isPending ? '登记中…' : '登记经验'}
            </button>
            <Link className="btn btn-sm" to="/experience">查看经验中心</Link>
          </div>
        </div>
      </Section>
    </>
  );
}
