import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../../components/ui';
import { Dialog } from '../../components/overlays';
import {
  usePublisherCapability,
  usePublisherFeedback,
  useSetLifecycle,
  useUpdateFeedbackStatus,
} from '../../lib/queries';
import { ApiError } from '../../lib/api';
import { useToast } from '../../components/toast';
import {
  formatDate,
  shortHash,
  draftStatusLabel,
  feedbackKindLabel,
  feedbackStatusLabel,
  ratingLabel,
} from '../../lib/format';
import type { FeedbackItem } from '../../lib/types';

const ACTION_LABELS: Record<string, string> = {
  'version.published': '版本发布',
  'draft.created': '草稿创建',
  'draft.updated': '草稿更新',
  'draft.validated': '草稿校验',
  'draft.discarded': '草稿丢弃',
  'capability.unpublished': '能力下架',
  'capability.republished': '重新上架',
};

function FeedbackInboxRow({ item, onStatus }: { item: FeedbackItem; onStatus: (id: string, status: 'submitted' | 'reviewed' | 'resolved', note: string) => void }) {
  const [status, setStatus] = useState(item.status);
  const [note, setNote] = useState(item.response_note);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await onStatus(item.id, status, note);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="record" style={{ gridTemplateColumns: 'minmax(0, 1.5fr) 130px 1fr 220px' }}>
      <div className="record-main">
        <span className="record-title" style={{ fontSize: 14 }}>
          {feedbackKindLabel[item.kind] ?? item.kind} · v{item.version}
          <span className="mono tiny muted" style={{ marginLeft: 8 }}>{ratingLabel(item.rating)}</span>
        </span>
        <span className="record-sub">{item.message}</span>
        <span className="tiny muted">提交于 {formatDate(item.created_at)}</span>
        {item.response_note && (
          <span className="small soft">发布者回复：{item.response_note}{item.responded_by ? `（${item.responded_by} · ${formatDate(item.responded_at)}）` : ''}</span>
        )}
      </div>
      <div><Pill status={item.status === 'resolved' ? 'pass' : item.status === 'reviewed' ? 'warn' : 'unknown'} label={feedbackStatusLabel[item.status]} /></div>
      <div className="field">
        <label className="field-label">回复备注</label>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="写给反馈人的回复（可选）" />
      </div>
      <div className="record-end" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
        <select className="select" value={status} onChange={(e) => setStatus(e.target.value as 'submitted' | 'reviewed' | 'resolved')}>
          <option value="submitted">待受理</option>
          <option value="reviewed">已查看</option>
          <option value="resolved">已解决</option>
        </select>
        <button type="button" className="btn btn-sm" disabled={saving} onClick={save}>更新状态与回复</button>
      </div>
    </div>
  );
}

export function PublisherDetail() {
  const { name = '' } = useParams();
  const toast = useToast();
  const detail = usePublisherCapability(name);
  const feedback = usePublisherFeedback(name);
  const lifecycle = useSetLifecycle(name);
  const statusMutation = useUpdateFeedbackStatus();

  const [lifecycleOpen, setLifecycleOpen] = useState<null | 'unpublished' | 'published'>(null);
  const [reason, setReason] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const data = detail.data;
  const unpublished = data?.lifecycle.state === 'unpublished';

  const confirmLifecycle = async () => {
    if (!lifecycleOpen) return;
    setActionError(null);
    try {
      const result = await lifecycle.mutateAsync({ state: lifecycleOpen, reason });
      toast.push(result.message, 'ok', lifecycleOpen === 'unpublished' ? '已下架' : '已重新上架');
      setLifecycleOpen(null);
      setReason('');
    } catch (error) {
      setActionError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '操作失败');
    }
  };

  const handleStatus = async (id: string, next: 'submitted' | 'reviewed' | 'resolved', replyNote: string) => {
    try {
      await statusMutation.mutateAsync({ id, status: next, note: replyNote });
      toast.push('反馈状态已更新。', 'ok', '已受理');
    } catch (error) {
      toast.push(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '更新失败', 'error', '受理失败');
      throw error;
    }
  };

  if (detail.isLoading) return <div className="page"><Loading label="读取发布者详情" /></div>;
  if (detail.isError) return <div className="page"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!data) {
    return (
      <div className="page">
        <Empty title="能力不存在" body="能力不存在或无权读取。" action={<Link className="btn" to="/publisher">返回工作台</Link>} />
      </div>
    );
  }

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '发布者工作台', to: '/publisher' }, { label: data.capability_key }]}
        title={data.capability_key}
        lede={`当前 v${data.current_version ?? '—'}；已发布版本不可覆盖。`}        actions={
          <>
            <Link
              className="btn"
              to={`/publisher/new?capability=${encodeURIComponent(data.capability_key)}${data.current_version ? `&from=${encodeURIComponent(data.current_version)}` : ''}`}
            >新建草稿</Link>
            {unpublished ? (
              <button type="button" className="btn btn-primary" onClick={() => { setReason(''); setLifecycleOpen('published'); }}>重新上架</button>
            ) : (
              <button type="button" className="btn btn-danger" onClick={() => { setReason(''); setLifecycleOpen('unpublished'); }}>下架</button>
            )}
          </>
        }
      />

      <Section index="01" title="版本历史">
        {data.versions.length === 0 && <div className="notice">还没有已发布版本。</div>}
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>版本</th><th>状态</th><th>内容哈希</th><th>发布时间</th><th>发布者</th><th>技能数</th><th>备注</th></tr></thead>
            <tbody>
              {data.versions.map((row) => (
                <tr key={row.version}>
                  <td className="mono small">v{row.version}</td>
                  <td><Pill status={row.status === 'deprecated' ? 'warn' : 'pass'} label={row.status} /></td>
                  <td className="mono tiny" title={row.content_hash}>{shortHash(row.content_hash, 10)}</td>
                  <td className="mono tiny muted">{row.published_at ? formatDate(row.published_at) : '—'}</td>
                  <td className="mono small">{row.published_by ?? '—'}</td>
                  <td className="num-col">{row.skills.length}</td>
                  <td className="small soft">{row.release_notes || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section index="02" title="草稿列表" note={`${data.drafts.length} 个`}>
        {data.drafts.length === 0 && <div className="notice">暂无草稿。</div>}
        <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
          {data.drafts.map((draft) => (
            <div className="record" key={draft.id} style={{ gridTemplateColumns: 'minmax(0, 1.4fr) 120px 160px 180px' }}>
              <div className="record-main">
                <Link className="record-title mono" to={`/publisher/drafts/${draft.id}`}>v{draft.version}</Link>
                <span className="record-sub">{draft.note || '无备注'}</span>
                <span className="tiny muted">创建者 {draft.created_by} · 更新于 {formatDate(draft.updated_at)}</span>
              </div>
              <div><Pill status={draft.status === 'published' ? 'pass' : draft.status === 'discarded' ? 'fail' : 'warn'} label={draftStatusLabel[draft.status]} /></div>
              <div className="small muted">{draft.files_count} 个文件</div>
              <div className="record-end">
                {draft.status === 'draft'
                  ? <Link className="btn btn-sm" to={`/publisher/drafts/${draft.id}`}>打开编辑器</Link>
                  : <span className="tiny muted">已锁定</span>}
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Section index="03" title="发布事件时间线" note={`${data.events.length} 条`}>
        {data.events.length === 0 && <div className="notice">暂无事件记录。</div>}
        <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
          {data.events.map((event) => (
            <div className="record" key={event.id} style={{ gridTemplateColumns: '180px 140px 1fr 180px' }}>
              <div className="record-main">
                <span className="record-title" style={{ fontSize: 14 }}>{ACTION_LABELS[event.action] ?? event.action}</span>
                <span className="record-sub mono">{event.version ? `v${event.version}` : '—'}</span>
              </div>
              <div className="mono small">{event.actor_id}</div>
              <div className="small soft">
                {Object.entries(event.detail).map(([key, value]) => (
                  <span className="mono tiny" key={key} style={{ marginRight: 10 }}>{key}: {typeof value === 'string' ? value : JSON.stringify(value)}</span>
                ))}
              </div>
              <div className="mono tiny muted">{formatDate(event.created_at)}</div>
            </div>
          ))}
        </div>
      </Section>

      <Section
        index="04"
        title="反馈收件箱"
        note={feedback.data ? `共 ${feedback.data.counts.total} 条 · 待受理 ${feedback.data.counts.submitted} · 已查看 ${feedback.data.counts.reviewed} · 已解决 ${feedback.data.counts.resolved}` : undefined}
      >
        {feedback.isLoading && <Loading label="读取反馈" />}
        {feedback.isError && <ErrorState error={feedback.error} retry={() => feedback.refetch()} />}
        {feedback.data && feedback.data.items.length === 0 && (
          <Empty title="暂无反馈" body="用户提交反馈后会出现在这里。" />
        )}
        {feedback.data && feedback.data.items.length > 0 && (
          <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
            {feedback.data.items.map((item) => (
              <FeedbackInboxRow key={item.id} item={item} onStatus={handleStatus} />
            ))}
          </div>
        )}
      </Section>

      <Dialog
        open={lifecycleOpen !== null}
        title={lifecycleOpen === 'unpublished' ? '确认下架该能力？' : '确认重新上架？'}
        kicker="LIFECYCLE"
        onClose={() => setLifecycleOpen(null)}
        footer={<>
          <button type="button" className="btn" onClick={() => setLifecycleOpen(null)} disabled={lifecycle.isPending}>取消</button>
          <button type="button" className={lifecycleOpen === 'unpublished' ? 'btn btn-danger' : 'btn btn-primary'} onClick={confirmLifecycle} disabled={lifecycle.isPending}>
            {lifecycle.isPending ? '处理中…' : '确认'}
          </button>
        </>}
      >
        <div className="stack">
          {lifecycleOpen === 'unpublished' ? (
            <div className="notice accent">
              下架后<strong>禁止新获取</strong>该能力；已获取记录、本地安装副本与历史验证记录<strong>保留不变</strong>。
              目录中将不再向新用户展示。
            </div>
          ) : (
            <div className="notice">重新上架后，目录再次展示，新用户可以获取该能力。</div>
          )}
          <div className="field">
            <label className="field-label" htmlFor="lifecycle-reason">原因说明（可选）</label>
            <textarea id="lifecycle-reason" className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="记录本次上下架的原因" />
          </div>
          {actionError && (
            <div className="error-box" role="alert">
              <div className="error-title">操作失败</div>
              <div className="error-body">{actionError}</div>
            </div>
          )}
        </div>
      </Dialog>
    </>
  );
}
