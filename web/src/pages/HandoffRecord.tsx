import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Loading, ErrorState, Pill, Empty } from '../components/ui';
import { useHandoff, useDecideHandoff, useSession } from '../lib/queries';
import { ApiError } from '../lib/api';
import { bytes, formatDate, relativeTime, shortHash } from '../lib/format';
import '../styles/handoff.css';

const STATUS_LABEL: Record<string, string> = {
  pending: '待接收',
  accepted: '已接收',
  rejected: '已打回',
};

const EVENT_LABEL: Record<string, string> = {
  'handoff.created': '交出去了',
  'handoff.accepted': '接收',
  'handoff.rejected': '打回',
};

function eventRejectReason(payload: Record<string, unknown>): string {
  const reason = payload.reject_reason;
  if (typeof reason === 'string' && reason.trim()) return reason;
  const fallback = payload.reason;
  return typeof fallback === 'string' ? fallback : '';
}

function Avatar({ name }: { name: string }) {
  return <span className="hof-avatar" aria-hidden="true">{(name || '?').slice(0, 1).toUpperCase()}</span>;
}

export function HandoffRecord() {
  const { id = '' } = useParams();
  const detail = useHandoff(id);
  const decide = useDecideHandoff();
  const session = useSession();

  const [rejectReason, setRejectReason] = useState('');
  const [showReject, setShowReject] = useState(false);
  const [actionError, setActionError] = useState('');

  if (detail.isLoading) return <div className="hof-page"><Loading label="正在读取交接单" /></div>;
  if (detail.isError) return <div className="hof-page"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!detail.data) return <div className="hof-page"><ErrorState error={new Error('交接单不存在')} /></div>;

  const { handoff, assignment, events } = detail.data;
  const me = session.data?.identity.id ?? '';
  const isRecipient = handoff.to_person === me;
  const canAct = handoff.status === 'pending' && isRecipient;

  const statusLabel = STATUS_LABEL[handoff.status] ?? handoff.status;
  const assignmentTitle = assignment?.title || handoff.assignment_title || '';

  const handleAccept = async () => {
    setActionError('');
    try {
      await decide.mutateAsync({ id: handoff.id, decision: 'accept' });
    } catch (error) {
      setActionError(error instanceof ApiError ? error.message : error instanceof Error ? error.message : '接收失败');
    }
  };

  const rejectTrim = rejectReason.trim();
  const handleReject = async () => {
    if (!rejectTrim) return;
    setActionError('');
    try {
      await decide.mutateAsync({ id: handoff.id, decision: 'reject', reject_reason: rejectTrim });
      setShowReject(false);
      setRejectReason('');
    } catch (error) {
      setActionError(error instanceof ApiError ? error.message : error instanceof Error ? error.message : '打回失败');
    }
  };

  const timeline = events.slice().sort((a, b) => a.seq - b.seq);

  return (
    <div className="hof-page">
      <header className="hof-head">
        <nav className="hof-crumb" aria-label="面包屑">
          <Link to={`/work/${encodeURIComponent(handoff.workspace_id)}?tab=handoffs`}>交接单</Link>
          <span className="hof-sep">/</span>
          <span>详情</span>
        </nav>
        <div className="hof-title-row">
          <h1 className="hof-title">
            {handoff.artifact_name}
            <span className="mono hof-title-version"> v{handoff.artifact_version}</span>
          </h1>
          <Pill status={handoff.status} label={statusLabel} />
        </div>
        <p className="hof-sub">
          {handoff.from_name} → {handoff.to_name}
          <span className="hof-sub-dot">·</span>
          所属工作
          <Link to={`/work/${encodeURIComponent(handoff.workspace_id)}`}>{handoff.workspace_title}</Link>
        </p>
      </header>

      <div className="hof-grid">
        <main className="hof-main">
          <section className="hof-card">
            <header className="hof-card-head">
              <h2 className="hof-card-title">产物版本</h2>
              <span className="hof-card-note mono">v{handoff.artifact_version}</span>
            </header>
            <dl className="hof-facts">
              <div className="hof-fact">
                <dt>文件名</dt>
                <dd>{handoff.artifact_name}</dd>
              </div>
              <div className="hof-fact">
                <dt>版本</dt>
                <dd className="mono">v{handoff.artifact_version}</dd>
              </div>
              <div className="hof-fact">
                <dt>哈希</dt>
                <dd className="mono" title={handoff.artifact_sha256}>{shortHash(handoff.artifact_sha256, 16)}</dd>
              </div>
              <div className="hof-fact">
                <dt>大小</dt>
                <dd>{bytes(handoff.artifact_size)}</dd>
              </div>
              <div className="hof-fact">
                <dt>产出时间</dt>
                <dd>{formatDate(handoff.artifact_created_at)}</dd>
              </div>
            </dl>
            {handoff.artifact_content ? (
              <pre className="hof-content">{handoff.artifact_content}</pre>
            ) : (
              <Empty title="产物正文为空" />
            )}
          </section>

          <section className="hof-card">
            <header className="hof-card-head">
              <h2 className="hof-card-title">交接说明</h2>
            </header>
            {handoff.note ? <p className="hof-note">{handoff.note}</p> : <p className="hof-note hof-note-empty">交接时没有写说明</p>}
          </section>

          <section className="hof-card">
            <header className="hof-card-head">
              <h2 className="hof-card-title">处理动作</h2>
            </header>
            {canAct ? (
              <>
                <div className="hof-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={handleAccept}
                    disabled={decide.isPending}
                  >
                    {decide.isPending ? '提交中…' : '接收'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    onClick={() => setShowReject((value) => !value)}
                    disabled={decide.isPending}
                  >
                    打回
                  </button>
                </div>
                {showReject && (
                  <div className="hof-reject">
                    <label className="field-label" htmlFor="hof-reject-reason">打回理由（≤2000 字）</label>
                    <textarea
                      id="hof-reject-reason"
                      className="textarea"
                      maxLength={2000}
                      value={rejectReason}
                      onChange={(event) => setRejectReason(event.target.value)}
                      placeholder="说明哪里不通过、需要补什么"
                    />
                    <div className="hof-reject-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={handleReject}
                        disabled={!rejectTrim || decide.isPending}
                      >
                        {decide.isPending ? '提交中…' : '确认打回'}
                      </button>
                      <span className="hof-reject-count">{rejectReason.length}/2000</span>
                    </div>
                  </div>
                )}
                {actionError && <p className="hof-error" role="alert">{actionError}</p>}
              </>
            ) : (
              <>
                <p className="hof-conclusion">
                  {handoff.status === 'pending' && '等待接收人处理。'}
                  {handoff.status === 'accepted' && `${handoff.decided_by_name} 在 ${formatDate(handoff.decided_at)} 接收了。`}
                  {handoff.status === 'rejected' && `${handoff.decided_by_name} 在 ${formatDate(handoff.decided_at)} 打回了。`}
                </p>
                {handoff.status === 'rejected' && handoff.reject_reason && (
                  <blockquote className="hof-quote">{handoff.reject_reason}</blockquote>
                )}
              </>
            )}
          </section>

          <section className="hof-card">
            <header className="hof-card-head">
              <h2 className="hof-card-title">时间线</h2>
              <span className="hof-card-note">{timeline.length} 条事件</span>
            </header>
            {timeline.length === 0 ? (
              <Empty title="还没有事件记录" />
            ) : (
              <ol className="hof-timeline">
                {timeline.map((event) => {
                  const reason = eventRejectReason(event.payload);
                  return (
                    <li className="hof-tl-item" key={event.seq}>
                      <span className="hof-tl-actor">{event.actor_name}</span>
                      <span>· {EVENT_LABEL[event.event_type] ?? event.event_type}</span>
                      <span className="hof-tl-time">{relativeTime(event.created_at)}</span>
                      {event.event_type === 'handoff.rejected' && reason && (
                        <div className="hof-tl-reason">{reason}</div>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </main>

        <aside className="hof-aside">
          <section className="hof-card hof-aside-card">
            <div className="hof-aside-row">
              <Avatar name={handoff.from_name} />
              <div>
                <div className="hof-aside-name">{handoff.from_name}</div>
                <div className="hof-aside-sub">{relativeTime(handoff.created_at)}</div>
              </div>
            </div>
            <div className="hof-aside-row">
              <Avatar name={handoff.to_name} />
              <div>
                <div className="hof-aside-name">{handoff.to_name}</div>
                <div className="hof-aside-sub">接收人</div>
              </div>
            </div>
          </section>

          <section className="hof-card hof-aside-card">
            <dl className="hof-aside-facts">
              <div className="hof-aside-fact">
                <dt>验收人</dt>
                <dd>{handoff.decided_by_name || '还没拍板'}</dd>
              </div>
              <div className="hof-aside-fact">
                <dt>所属分工</dt>
                <dd>
                  {assignmentTitle ? (
                    <Link to={`/work/${encodeURIComponent(handoff.workspace_id)}?tab=assignments`}>{assignmentTitle}</Link>
                  ) : (
                    '没有挂分工项'
                  )}
                </dd>
              </div>
              <div className="hof-aside-fact">
                <dt>工作</dt>
                <dd>
                  <Link to={`/work/${encodeURIComponent(handoff.workspace_id)}`}>{handoff.workspace_title}</Link>
                </dd>
              </div>
            </dl>
          </section>
        </aside>
      </div>    </div>
  );
}
