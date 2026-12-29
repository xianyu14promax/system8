import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { useAgent, useDiagnostics, useRevokeSession, useSession } from '../lib/queries';
import { capName, formatDate, relativeTime, runtimeLabel, scopeLabel } from '../lib/format';
import { useToast } from '../components/toast';
import type { DiagnosticsResult } from '../lib/types';

type StepTone = 'pass' | 'warn' | 'fail' | 'unknown';

export function AgentPage() {
  const agent = useAgent();
  const diagnostics = useDiagnostics();
  const session = useSession();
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

  const steps = useMemo(() => {
    const configTone: StepTone = agent.data ? 'pass' : 'unknown';
    const configDetail = agent.data
      ? `${agent.data.endpoint.url} · ${agent.data.identity.id} / ${agent.data.identity.team}`
      : '尚未读取接入配置';

    let handshakeTone: StepTone = 'unknown';
    let handshakeDetail = '尚未发起探测';
    if (result) {
      if (result.mode === 'anonymous_probe') {
        handshakeTone = result.auth_enforced ? 'pass' : 'fail';
        handshakeDetail = `HTTP ${result.http_status ?? '—'} · 鉴权${result.auth_enforced ? '生效' : '未生效'}`;
      } else {
        handshakeTone = result.connected ? 'pass' : 'fail';
        handshakeDetail = result.connected
          ? `CONNECTED · ${result.identity?.id ?? '—'} · ${result.tool_count ?? 0} tools`
          : `FAILED · ${result.error ?? result.detail ?? '—'}`;
      }
    }

    const credentialTone: StepTone = session.data?.session.token_label ? 'pass' : 'unknown';
    const credentialDetail = session.data
      ? `${session.data.session.token_label} · 到期 ${formatDate(session.data.session.token_expires_at)}`
      : '尚未读取会话凭据';

    const tools = agent.data?.tools ?? [];
    const toolsTone: StepTone = tools.length > 0 ? 'pass' : 'unknown';
    const toolsDetail = tools.length > 0
      ? `${tools.length} 个工具：${tools.slice(0, 4).map((tool) => tool.name).join(', ')}${tools.length > 4 ? ' …' : ''}`
      : '暂无可用工具';

    return [
      { name: '配置', tone: configTone, detail: configDetail },
      { name: '握手', tone: handshakeTone, detail: handshakeDetail },
      { name: '凭据', tone: credentialTone, detail: credentialDetail },
      { name: '工具', tone: toolsTone, detail: toolsDetail },
    ];
  }, [agent.data, result, session.data]);

  const diagnosticPack = useMemo(() => {
    const lines: string[] = [];
    lines.push(`诊断时间：${formatDate(new Date().toISOString())}`);
    if (agent.data) {
      lines.push(`身份：${agent.data.identity.id} / ${agent.data.identity.team}`);
      lines.push(`端点：${agent.data.endpoint.url}（${agent.data.endpoint.transport}）`);
      lines.push('配置：已读取');
    }
    if (result) {
      lines.push(`握手：${result.mode === 'anonymous_probe' ? '匿名探测' : '认证握手'}`);
      if (typeof result.http_status === 'number') lines.push(`HTTP 状态：${result.http_status}`);
      if (typeof result.auth_enforced === 'boolean') lines.push(`鉴权生效：${result.auth_enforced ? 'YES' : 'NO'}`);
      if (typeof result.connected === 'boolean') lines.push(`连接：${result.connected ? 'CONNECTED' : 'FAILED'}`);
      if (result.identity) lines.push(`握手身份：${result.identity.id} / ${result.identity.team}`);
      if (typeof result.tool_count === 'number') lines.push(`工具数：${result.tool_count}`);
      if (result.tools?.length) lines.push(`工具：${result.tools.join(', ')}`);
      if (result.error) lines.push(`错误：${result.error}`);
      if (result.detail) lines.push(`详情：${result.detail}`);
    }
    if (session.data) {
      lines.push(`凭据：${session.data.session.token_label} · 到期 ${formatDate(session.data.session.token_expires_at)}`);
    }
    if (agent.data) {
      lines.push(`工具清单：${agent.data.tools.map((tool) => tool.name).join(', ')}`);
      lines.push(`运行时交付：${agent.data.runtimes.length} 个；浏览器会话：${agent.data.sessions.length} 个`);
    }
    return lines.join('\n');
  }, [agent.data, result, session.data]);

  return (
    <>
      <PageHead
        title="连接诊断"
      />

      {agent.isLoading && <Section index="00" title="读取接入信息"><Loading /></Section>}
      {agent.isError && <Section index="00" title="读取接入信息"><ErrorState error={agent.error} retry={() => agent.refetch()} /></Section>}

      {agent.data && (
        <>
          <div className="ladder" style={{ marginBottom: 14 }}>
            {steps.map((step) => (
              <div key={step.name} className={`ladder-step ${step.tone === 'unknown' ? 'unknown' : step.tone}`}>
                <div className="ladder-name">{step.name}</div>
                <div className="ladder-state">{step.tone === 'pass' ? '通过' : step.tone === 'fail' ? '异常' : '待执行'}</div>
                <div className="ladder-detail">{step.detail}</div>
              </div>
            ))}
          </div>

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
                  按客户端的官方文档填 MCP 服务地址；鉴权用访问凭据。
                  浏览器不保存明文凭据，会话只留登录态。
                </div>
              </div>
              <div className="stack">
                <span className="tag">身份绑定</span>
                <dl className="stack small" style={{ gap: 6 }}>
                  <div className="row-between"><dt className="muted">身份</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.identity.id}</dd></div>
                  <div className="row-between"><dt className="muted">团队</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.identity.team}</dd></div>
                  <div className="row-between"><dt className="muted">授权范围</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.scopes.length}</dd></div>
                </dl>
                <div className="chips">
                  {agent.data.scopes.map((scope) => <span className="chip" key={scope} title={scope}>{scopeLabel[scope] ?? scope}</span>)}
                </div>
              </div>
            </div>
          </Section>

          <Section index="02" title="连接诊断" note="真实请求">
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
              <div className="row" style={{ gap: 8, marginTop: 8 }}>
                <CopyButton value={diagnosticPack} label="复制诊断包" />
                <span className="tiny muted">包含配置、握手、凭据与工具清单</span>
              </div>
              <div className="notice">匿名探测期望拿到 401；认证握手会用你输入的 Token 调 whoami 并列出工具。</div>
            </div>
          </Section>

          <Section index="03" title="运行环境证据" note="只统计真实交付">
            {agent.data.runtimes.length === 0 ? (
              <div className="notice">还没有交付记录。</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>运行环境</th><th className="right">交付数</th><th>能力包</th><th>最近一次</th></tr></thead>
                  <tbody>
                    {agent.data.runtimes.map((runtime) => (
                      <tr key={runtime.agent}>
                        <td className="small">{runtimeLabel[runtime.agent] ?? '已登记的客户端'}</td>
                        <td className="right num-col">{runtime.runs}</td>
                        <td className="tiny muted">
                          {runtime.capability_packs.length
                            ? runtime.capability_packs.map((pack) => `${capName(pack.split('@')[0])}${pack.includes('@') ? ` ${pack.split('@')[1]}` : ''}`).join(' · ')
                            : '—'}
                        </td>
                        <td className="tiny muted">{runtime.last_at ? formatDate(runtime.last_at) : '—'}</td>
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
                  {agent.data.sessions.map((sessionRow) => (
                    <tr key={sessionRow.id}>
                      <td className="mono tiny">{sessionRow.id.slice(0, 10)}… {sessionRow.current && <span className="pill pill-pass" style={{ marginLeft: 6 }}>当前</span>}</td>
                      <td className="mono tiny muted">{formatDate(sessionRow.created_at)}</td>
                      <td className="mono tiny muted">{relativeTime(sessionRow.last_seen_at)}</td>
                      <td className="tiny muted truncate" style={{ maxWidth: 260 }}>{sessionRow.user_agent || '—'}</td>
                      <td className="right">
                        <button type="button" className="btn btn-sm" onClick={() => revokeSession(sessionRow.id)} disabled={revoke.isPending}>撤销</button>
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
