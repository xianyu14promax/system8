import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { useAudit } from '../lib/queries';
import { formatDate, toolLabel } from '../lib/format';

export function AuditPage() {
  const [limit, setLimit] = useState(80);
  const audit = useAudit(limit);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '06 设置与审计' }, { label: '操作审计' }]}
        title="操作审计"
        lede="登录、退出、获取能力、记忆读写、Token 生命周期、交付决定与共享变更都会留下服务端记录。这里只显示当前身份的事件。"
        meta={[
          { label: '接口', value: 'GET /api/v1/audit' },
          { label: '显示', value: `${limit} 条上限` },
        ]}
        actions={<>
          <button type="button" className="btn" onClick={() => audit.refetch()} disabled={audit.isFetching}>{audit.isFetching ? '刷新中…' : '刷新'}</button>
          <Link className="btn btn-sm" to="/settings">返回设置</Link>
        </>}
      />

      <Section index="01" title="事件记录" note="tool · ok · detail">
        {audit.isLoading && <Loading />}
        {audit.isError && <ErrorState error={audit.error} retry={() => audit.refetch()} />}
        {audit.data && audit.data.items.length === 0 && (
          <Empty title="还没有审计事件" body="登录后会自动产生第一条；获取能力、写入记忆、签发 Token 也会写入。" />
        )}
        {audit.data && audit.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>结果</th><th>动作</th><th>详情</th><th>时间</th></tr></thead>
              <tbody>
                {audit.data.items.map((event) => (
                  <tr key={event.id}>
                    <td><span className={`pill ${event.ok ? 'pill-pass' : 'pill-fail'}`}>{event.ok ? 'PASS' : 'FAIL'}</span></td>
                    <td>
                      <div className="stack" style={{ gap: 2 }}>
                        <span className="small">{toolLabel[event.tool] ?? event.tool}</span>
                        <span className="mono tiny muted">{event.tool}</span>
                      </div>
                    </td>
                    <td className="mono tiny muted" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>{event.detail || '—'}</td>
                    <td className="mono tiny muted nowrap">{formatDate(event.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {audit.data && audit.data.items.length >= limit && (
          <div className="pager">
            <button type="button" className="btn btn-sm" onClick={() => setLimit((value) => Math.min(value + 80, 200))}>加载更多</button>
          </div>
        )}
      </Section>

      <Section index="02" title="审计边界" note="不含本地全部操作">
        <div className="notice">
          审计只记录与云端交互的动作，不会把用户电脑上的全部本地操作强制上传。
          命令与 Token 明文不进入审计详情。
        </div>
      </Section>
    </>
  );
}
