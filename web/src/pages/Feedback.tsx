import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { Drawer } from '../components/overlays';
import { useMyFeedback, useFeedbackDetail, useSession, useUpdateFeedbackStatus } from '../lib/queries';
import { ApiError } from '../lib/api';
import { useToast } from '../components/toast';
import {
  formatDate,
  feedbackKindLabel,
  feedbackStatusLabel,
  ratingLabel,
} from '../lib/format';
import type { FeedbackStatus } from '../lib/types';

const KIND_OPTIONS = [
  ['usage', '使用反馈'],
  ['installation', '安装问题'],
  ['runtime', 'Runtime 问题'],
  ['documentation', '文档问题'],
  ['quality', '质量问题'],
  ['suggestion', '改进建议'],
  ['other', '其他'],
] as const;

const STATUS_OPTIONS: Array<[FeedbackStatus, string]> = [
  ['submitted', '待受理'],
  ['reviewed', '已查看'],
  ['resolved', '已解决'],
];

const FLOW: Array<{ key: FeedbackStatus; label: string }> = [
  { key: 'submitted', label: '提交反馈' },
  { key: 'reviewed', label: '发布者查看 / 回复' },
  { key: 'resolved', label: '标记解决' },
];

const STATUS_INDEX: Record<FeedbackStatus, number> = { submitted: 0, reviewed: 1, resolved: 2 };

function FeedbackTimeline({ detail }: { detail: NonNullable<ReturnType<typeof useFeedbackDetail>['data']> }) {
  const current = STATUS_INDEX[detail.status] ?? 0;
  return (
    <div className="stack" style={{ gap: 10 }}>
      {FLOW.map((step, index) => {
        const reached = index <= current;
        const time =
          step.key === 'submitted' ? detail.created_at
          : step.key === 'reviewed' ? detail.responded_at
          : detail.status === 'resolved' ? detail.updated_at
          : null;
        const body =
          step.key === 'submitted' ? detail.message
          : step.key === 'reviewed'
            ? (detail.response_note || '还没有回复。')
            : '当前状态：已解决。';
        return (
          <div className="record" key={step.key} style={{ gridTemplateColumns: 'minmax(0, 1fr)', border: 0, gap: 3 }}>
            <div className="record-main">
              <span className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    display: 'inline-block',
                    background: reached ? 'var(--app-brand)' : 'var(--app-border-subtle)',
                  }}
                />
                <span className="strong">{step.label}</span>
                <span className="tiny muted">{time ? formatDate(time) : '未记录'}</span>
              </span>
              {step.key === 'reviewed' && detail.responded_by && (
                <span className="tiny muted">处理人：{detail.responded_by}</span>
              )}
              <span className="small soft">{body}</span>
            </div>
          </div>
        );
      })}
      <div className="tiny muted">最近更新：{detail.updated_at ? formatDate(detail.updated_at) : '未记录'}</div>
    </div>
  );
}

function FeedbackDetailDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const detail = useFeedbackDetail(id ?? '');
  const session = useSession();
  const statusMutation = useUpdateFeedbackStatus();
  const toast = useToast();
  const [status, setStatus] = useState<FeedbackStatus>('submitted');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (detail.data) {
      setStatus(detail.data.status);
      setNote(detail.data.response_note);
      setFormError(null);
    }
  }, [detail.data]);

  const scopes = session.data?.session.scopes ?? session.data?.identity.scopes ?? [];
  const isPublisher = scopes.includes('capability:publish');

  const save = async () => {
    if (!detail.data) return;
    setFormError(null);
    try {
      await statusMutation.mutateAsync({ id: detail.data.id, status, note: note.trim() });
      toast.push('反馈状态已更新。', 'ok', '已更新');
      await detail.refetch();
    } catch (error) {
      setFormError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '更新失败');
    }
  };

  return (
    <Drawer open={Boolean(id)} onClose={onClose} kicker="FEEDBACK DETAIL" title={detail.data ? `${detail.data.capability_name ?? detail.data.capability_key} · v${detail.data.version}` : '反馈详情'}>
      {detail.isLoading && <Loading label="读取反馈详情" />}
      {detail.isError && <ErrorState error={detail.error} retry={() => detail.refetch()} />}
      {detail.data && (
        <div className="stack">
          <div className="row wrap" style={{ gap: 10 }}>
            <Pill status={detail.data.status === 'resolved' ? 'pass' : detail.data.status === 'reviewed' ? 'warn' : 'unknown'} label={feedbackStatusLabel[detail.data.status]} />
            <span className="small muted">{feedbackKindLabel[detail.data.kind] ?? detail.data.kind} · {ratingLabel(detail.data.rating)}</span>
            <span className="tiny muted">提交于 {formatDate(detail.data.created_at)}</span>
          </div>

          <div className="field">
            <span className="field-label">流转时间线</span>
            <FeedbackTimeline detail={detail.data} />
          </div>

          <div className="field">
            <span className="field-label">反馈内容</span>
            <div className="small soft">{detail.data.message}</div>
          </div>

          {isPublisher ? (
            <div className="card">
              <div className="card-head"><span className="card-title">状态流转（发布者）</span></div>
              <div className="stack">
                <div className="search-line" style={{ gridTemplateColumns: '160px 1fr' }}>
                  <div className="field">
                    <label className="field-label" htmlFor="fb-status-flow">状态</label>
                    <select id="fb-status-flow" className="select" value={status} onChange={(e) => setStatus(e.target.value as FeedbackStatus)}>
                      {STATUS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="fb-reply">回复备注（可选）</label>
                    <input id="fb-reply" className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="写给反馈人的回复" />
                  </div>
                </div>
                {formError && (
                  <div className="error-box" role="alert">
                    <div className="error-title">更新失败</div>
                    <div className="error-body">{formError}</div>
                  </div>
                )}
                <div>
                  <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={statusMutation.isPending}>
                    {statusMutation.isPending ? '保存中…' : '更新状态与回复'}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="notice">
              状态由发布者受理后更新；当前身份只读。
            </div>
          )}

          <Link className="btn btn-sm" to={`/capabilities/${detail.data.capability_key}`}>查看能力详情</Link>
        </div>
      )}
    </Drawer>
  );
}

export function Feedback() {
  const list = useMyFeedback();
  const [status, setStatus] = useState('');
  const [kind, setKind] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  const items = useMemo(() => {
    const rows = list.data?.items ?? [];
    return rows.filter((row) => (!status || row.status === status) && (!kind || row.kind === kind));
  }, [list.data, status, kind]);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '我的反馈' }]}
        title="我的反馈"
        lede="只列出你自己提交的反馈；发布者受理后会更新状态与回复。"      />

      <Section index="01" title="反馈列表" note={`筛选后 ${items.length} 条`}>
        <div className="search-line" style={{ gridTemplateColumns: '180px 180px auto', marginBottom: 14 }}>
          <div className="field">
            <label className="field-label" htmlFor="fb-status">按状态筛选</label>
            <select id="fb-status" className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">全部状态</option>
              {STATUS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="fb-kind">按类型筛选</label>
            <select id="fb-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">全部类型</option>
              {KIND_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
        </div>

        {list.isLoading && <Loading label="读取我的反馈" />}
        {list.isError && <ErrorState error={list.error} retry={() => list.refetch()} />}
        {list.data && items.length === 0 && (
          <Empty
            title={list.data.items.length === 0 ? '还没有提交过反馈' : '没有符合筛选条件的反馈'}
            body="先在能力详情页获取并使用某个能力，再基于实际版本提交反馈。"
            action={<Link className="btn" to="/capabilities">浏览能力目录</Link>}
          />
        )}
        {list.data && items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: '30%' }}>能力 / 内容</th>
                  <th style={{ width: '12%' }}>版本</th>
                  <th style={{ width: '16%' }}>类型</th>
                  <th style={{ width: '14%' }}>状态</th>
                  <th style={{ width: '16%' }}>时间</th>
                </tr>
              </thead>
              <tbody className="records">
                {items.map((row) => (
                  <tr
                    key={row.id}
                    className="record record-link"
                    onClick={() => setOpenId(row.id)}
                  >
                    <td>
                      <div className="record-main">
                        <span className="record-title">{row.capability_name ?? row.capability_key}</span>
                        <span className="record-sub">{row.message}</span>
                        {row.response_note && <span className="small soft">已收到回复：{row.response_note}</span>}
                      </div>
                    </td>
                    <td className="mono small">v{row.version}</td>
                    <td className="small muted">{feedbackKindLabel[row.kind] ?? row.kind}</td>
                    <td><Pill status={row.status === 'resolved' ? 'pass' : row.status === 'reviewed' ? 'warn' : 'unknown'} label={feedbackStatusLabel[row.status]} /></td>
                    <td className="mono tiny muted">{formatDate(row.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <FeedbackDetailDrawer id={openId} onClose={() => setOpenId(null)} />
    </>
  );
}
