import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { useLogout, useMeta, useSession, useAudit } from '../lib/queries';
import { formatDate, relativeTime, toolLabel } from '../lib/format';

export function Settings() {
  const meta = useMeta();
  const session = useSession();
  const audit = useAudit(8);
  const logout = useLogout();

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '06 设置与审计' }]}
        title="设置与审计"
        lede="这里没有装饰性的开关。只展示真实的服务信息、会话状态、已声明边界，以及可追溯的操作记录。"
        meta={[
          { label: '服务', value: meta.data?.service ?? '—' },
          { label: 'API', value: meta.data?.api ?? '—' },
          { label: '版本', value: meta.data?.version ?? '—' },
        ]}
      />

      {meta.isLoading && <Section index="00" title="读取服务信息"><Loading /></Section>}
      {meta.isError && <Section index="00" title="读取服务信息"><ErrorState error={meta.error} retry={() => meta.refetch()} /></Section>}

      {meta.data && (
        <Section index="01" title="云端连接" note="单机原型，仅回环地址">
          <div className="split">
            <div className="endpoint">
              <span className="tag">MCP Endpoint</span>
              <div className="endpoint-url">{meta.data.mcp_url}</div>
              <div className="row" style={{ marginTop: 8 }}>
                <CopyButton value={meta.data.mcp_url} label="复制地址" />
                <Link className="btn btn-sm" to="/agent">连接诊断</Link>
              </div>
            </div>
            <div className="stack small">
              <div className="row-between"><span className="muted">API 版本</span><span className="mono">{meta.data.api}</span></div>
              <div className="row-between"><span className="muted">会话有效期</span><span className="mono">{meta.data.session_ttl_hours} 小时</span></div>
              <div className="row-between"><span className="muted">Token 作用域</span><span className="mono">{meta.data.scopes.length} 项</span></div>
              <div className="notice" style={{ marginTop: 8 }}>
                当前服务只监听 127.0.0.1，不对外网暴露；这不是生产部署形态。
              </div>
            </div>
          </div>
        </Section>
      )}

      <Section index="02" title="会话与安全" note="HttpOnly Cookie">
        {session.data && (
          <div className="split">
            <div className="stack small">
              <div className="row-between"><span className="muted">身份</span><span className="mono">{session.data.identity.id} / {session.data.identity.team}</span></div>
              <div className="row-between"><span className="muted">登录 Token</span><span className="mono">{session.data.session.token_label}</span></div>
              <div className="row-between"><span className="muted">Token 到期</span><span className="mono">{formatDate(session.data.session.token_expires_at)}（{relativeTime(session.data.session.token_expires_at)}）</span></div>
              <div className="row-between"><span className="muted">会话到期</span><span className="mono">{formatDate(session.data.session.expires_at)}</span></div>
              <div className="notice">
                浏览器只持有不透明 session id；Token 明文不会写入 localStorage 或 cookie。
                Token 撤销或过期后，服务端下一次请求就会使会话失效。
              </div>
            </div>
            <div className="stack">
              <span className="tag">会话操作</span>
              <button type="button" className="btn btn-danger" onClick={() => logout.mutate()} disabled={logout.isPending}>
                {logout.isPending ? '退出中…' : '退出当前会话'}
              </button>
              <Link className="btn btn-sm" to="/identity">管理 Token 与会话</Link>
            </div>
          </div>
        )}
      </Section>

      <Section index="03" title="已声明边界" note="未实现就写未运行">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>能力</th><th>状态</th><th>说明</th></tr></thead>
            <tbody>
              <tr><td>能力安装 / 验证证据回传</td><td><Pill status="unknown" label="未实现" /></td><td className="small soft">需要本地 Agent 回传安装与验证证据；当前没有该通道，前端不会显示已安装/已验证。</td></tr>
              <tr><td>能力包 manifest 依赖 / 输入输出</td><td><Pill status="unknown" label="契约缺口" /></td><td className="small soft">manifest 只有基础字段，依赖图与 Runtime 矩阵无法从真实数据生成。</td></tr>
              <tr><td>业务目标达成判定</td><td><Pill status="unknown" label="未实现" /></td><td className="small soft">结果模型没有目标与达成证据字段，证据矩阵第 6 项固定 UNKNOWN。</td></tr>
              <tr><td>经验验证与适用范围</td><td><Pill status="unknown" label="未实现" /></td><td className="small soft">经验只有正文、标签、来源与可见性，没有独立验证流程。</td></tr>
              <tr><td>团队 / 组织权限模型</td><td><Pill status="unknown" label="未实现" /></td><td className="small soft">当前 ACL 基于 visibility + team 字段，不把群组成员关系当作权限。</td></tr>
              <tr><td>审计导出 / 保留策略</td><td><Pill status="unknown" label="未实现" /></td><td className="small soft">审计可读，但没有导出与保留期配置。</td></tr>
            </tbody>
          </table>
        </div>
      </Section>

      <Section index="04" title="最近审计" note="仅当前身份" action={<Link className="btn btn-sm" to="/audit">完整日志</Link>}>
        {audit.isLoading && <Loading />}
        {audit.isError && <ErrorState error={audit.error} retry={() => audit.refetch()} />}
        {audit.data && (
          <div className="stack" style={{ gap: 0 }}>
            {audit.data.items.slice(0, 5).map((event) => (
              <div key={event.id} className="row-between" style={{ padding: '9px 2px', borderBottom: '1px solid var(--rule)' }}>
                <div className="row" style={{ gap: 10 }}>
                  <span className={`pill ${event.ok ? 'pill-pass' : 'pill-fail'}`}>{event.ok ? 'OK' : 'FAIL'}</span>
                  <span className="small">{toolLabel[event.tool] ?? event.tool}</span>
                </div>
                <span className="mono tiny muted">{formatDate(event.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>
    </>
  );
}
