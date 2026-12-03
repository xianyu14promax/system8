import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { useAgent, useDiagnostics, useRevokeSession } from '../lib/queries';
import { formatDate, relativeTime, scopeLabel } from '../lib/format';
import { useToast } from '../components/toast';
import type { DiagnosticsResult } from '../lib/types';

export function AgentPage() {
  const agent = useAgent();
  const diagnostics = useDiagnostics();
  const revoke = useRevokeSession();
  const toast = useToast();
  const [token, setToken] = useState('');
  const [result, setResult] = useState<DiagnosticsResult | null>(null);

  const runProbe = async (withToken: boolean) => {
    setResult(null);
    try {
      const data = await diagnostics.mutateAsync(withToken ? token.trim() : '');
      setResult(data);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '诊断失败', 'error');
    }
  };

  const revokeSession = async (id: string) => {
    try {
      await revoke.mutateAsync(id);
      toast.push('浏览器会话已撤销，对应 Cookie 立即失效。', 'ok', '会话撤销');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '撤销失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '03 Agent 连接' }]}
        title="Agent 连接"
        lede="这里只管理接入参数、身份与诊断，不控制你的电脑。Agent 离线不等于工作失败；云端不调度本地 Runtime。"
        meta={[
          { label: '传输', value: agent.data?.endpoint.transport ?? '—' },
          { label: '最近同步', value: agent.data?.last_sync_at ? relativeTime(agent.data.last_sync_at) : '尚无' },
          { label: '实测 Runtime', value: agent.data ? `${agent.data.runtimes.length} 个` : '—' },
        ]}
      />

      {agent.isLoading && <Section index="00" title="读取接入信息"><Loading /></Section>}
      {agent.isError && <Section index="00" title="读取接入信息"><ErrorState error={agent.error} retry={() => agent.refetch()} /></Section>}

      {agent.data && (
        <>
          <Section index="01" title="接入配置" note="Token 存在你的本机配置里">
            <div className="split">
              <div className="stack">
                <div className="endpoint">
                  <span className="tag">MCP URL</span>
                  <div className="endpoint-url">{agent.data.endpoint.url}</div>
                  <div className="row" style={{ marginTop: 8 }}>
                    <CopyButton value={agent.data.endpoint.url} label="复制地址" />
                    <Link className="btn btn-sm" to="/tools">工具清单</Link>
                  </div>
                </div>
                <div className="notice">
                  客户端按 Runtime 官方文档配置 HTTP MCP Server；鉴权使用 Bearer Token。
                  浏览器端不保存 Token，会话只保存 HttpOnly Cookie。
                </div>
              </div>
              <div className="stack">
                <span className="tag">身份绑定</span>
                <dl className="stack small" style={{ gap: 6 }}>
                  <div className="row-between"><dt className="muted">Person</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.identity.id}</dd></div>
                  <div className="row-between"><dt className="muted">Team</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.identity.team}</dd></div>
                  <div className="row-between"><dt className="muted">Scopes</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.scopes.length}</dd></div>
                </dl>
                <div className="chips">
                  {agent.data.scopes.map((scope) => <span className="chip" key={scope} title={scopeLabel[scope]}>{scope}</span>)}
                </div>
              </div>
            </div>
          </Section>

          <Section index="02" title="连接诊断" note="真实请求，不是状态图标">
            <div className="stack">
              <div className="search-line">
                <div className="field">
                  <label className="field-label" htmlFor="diag-token">用于握手的 Token（可选，仅本次请求使用）</label>
                  <input
                    id="diag-token"
                    className="input mono"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder="cc_… 不在浏览器保存"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <button type="button" className="btn" onClick={() => runProbe(false)} disabled={diagnostics.isPending}>匿名探测</button>
                <button type="button" className="btn btn-primary" onClick={() => runProbe(true)} disabled={diagnostics.isPending || !token.trim()}>
                  {diagnostics.isPending ? '诊断中…' : '认证握手'}
                </button>
              </div>

              {result && (
                <div className="card" style={{ marginTop: 8 }}>
                  <div className="card-head">
                    <span className="card-title">{result.mode === 'anonymous_probe' ? '匿名探测结果' : '认证握手结果'}</span>
                    {(result.auth_enforced || result.connected) && <Pill status="pass" label="通过" />}
                    {(result.auth_enforced === false || result.connected === false) && <Pill status="fail" label="异常" />}
                  </div>
                  {result.mode === 'anonymous_probe' ? (
                    <div className="stack small" style={{ gap: 6 }}>
                      <div className="row-between"><span className="muted">HTTP 状态</span><span className="mono">{result.http_status}</span></div>
                      <div className="row-between"><span className="muted">鉴权是否生效</span><span className="mono">{result.auth_enforced ? 'YES' : 'NO'}</span></div>
                      <div className="notice">{result.detail}</div>
                    </div>
                  ) : (
                    <div className="stack small" style={{ gap: 6 }}>
                      <div className="row-between"><span className="muted">连接</span><span className="mono">{result.connected ? 'CONNECTED' : 'FAILED'}</span></div>
                      {result.identity && <div className="row-between"><span className="muted">身份</span><span className="mono">{result.identity.id} / {result.identity.team}</span></div>}
                      {typeof result.tool_count === 'number' && <div className="row-between"><span className="muted">工具数</span><span className="mono">{result.tool_count}</span></div>}
                      {result.tools && <div className="mono tiny muted" style={{ overflowWrap: 'anywhere' }}>{result.tools.join(' · ')}</div>}
                      {result.error && <div className="error-box"><div className="error-title">握手失败</div><div className="error-body">{result.error}</div></div>}
                    </div>
                  )}
                </div>
              )}
              <div className="notice">匿名探测期望拿到 401；认证握手会用你输入的 Token 调 whoami 并列出工具。</div>
            </div>
          </Section>

          <Section index="03" title="Runtime 证据" note="只统计真实交付">
            {agent.data.runtimes.length === 0 ? (
              <div className="notice">还没有交付记录，无法证明任何 Runtime 与你协作过。离线或未配置不会显示为失败。</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>Runtime</th><th className="right">交付数</th><th>能力包</th><th>最近一次</th></tr></thead>
                  <tbody>
                    {agent.data.runtimes.map((runtime) => (
                      <tr key={runtime.agent}>
                        <td className="mono small">{runtime.agent}</td>
                        <td className="right num-col">{runtime.runs}</td>
                        <td className="mono tiny muted">{runtime.capability_packs.join(' · ') || '—'}</td>
                        <td className="mono tiny muted">{runtime.last_at ? formatDate(runtime.last_at) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section index="04" title="浏览器会话" note="服务端会话，可单独撤销">
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>会话</th><th>创建</th><th>最近活动</th><th>客户端</th><th className="right">操作</th></tr></thead>
                <tbody>
                  {agent.data.sessions.map((session) => (
                    <tr key={session.id}>
                      <td className="mono tiny">{session.id.slice(0, 10)}… {session.current && <span className="pill pill-pass" style={{ marginLeft: 6 }}>当前</span>}</td>
                      <td className="mono tiny muted">{formatDate(session.created_at)}</td>
                      <td className="mono tiny muted">{relativeTime(session.last_seen_at)}</td>
                      <td className="tiny muted truncate" style={{ maxWidth: 260 }}>{session.user_agent || '—'}</td>
                      <td className="right">
                        <button type="button" className="btn btn-sm" onClick={() => revokeSession(session.id)} disabled={revoke.isPending}>撤销</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        </>
      )}
    </>
  );
}
