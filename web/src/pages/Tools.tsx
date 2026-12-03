import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton, Empty } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { useAgent } from '../lib/queries';
import { scopeLabel } from '../lib/format';

export function Tools() {
  const agent = useAgent();

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '工具与 MCP' }]}
        title="工具与 MCP"
        lede="云端暴露的工具清单与 MCP 接入参数。工具是否可调用取决于 Token 权限；页面展示的 granted 直接来自后端 scope 校验。"
        meta={[
          { label: '传输', value: agent.data?.endpoint.transport ?? '—' },
          { label: '工具', value: agent.data ? `${agent.data.tools.length} 个` : '—' },
        ]}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="tools" /></div>

      {agent.isLoading && <Section index="00" title="读取 MCP 配置"><Loading /></Section>}
      {agent.isError && <Section index="00" title="读取 MCP 配置"><ErrorState error={agent.error} retry={() => agent.refetch()} /></Section>}

      {agent.data && (
        <>
          <Section index="01" title="MCP 接入" note="同一服务，两种入口">
            <div className="split">
              <div className="endpoint">
                <span className="tag">Endpoint</span>
                <div className="endpoint-url">{agent.data.endpoint.url}</div>
                <div className="row" style={{ marginTop: 8 }}>
                  <CopyButton value={agent.data.endpoint.url} label="复制地址" />
                  <Link className="btn btn-sm" to="/agent">连接诊断</Link>
                </div>
              </div>
              <dl className="stack small soft" style={{ gap: 8 }}>
                <div className="row-between"><dt className="tag">协议</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.endpoint.protocol}</dd></div>
                <div className="row-between"><dt className="tag">鉴权</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.endpoint.auth}</dd></div>
                <div className="row-between"><dt className="tag">传输</dt><dd className="mono" style={{ margin: 0 }}>{agent.data.endpoint.transport}</dd></div>
                <div className="notice" style={{ marginTop: 6 }}>
                  客户端配置示例：HTTP MCP Server，URL 使用上面的地址，请求头 Authorization: Bearer &lt;你的 Token&gt;。
                  Token 保存在你的本机配置中，不经过浏览器存储。
                </div>
              </dl>
            </div>
          </Section>

          <Section index="02" title="工具清单" note={`${agent.data.tools.length} 个 · 权限实时核对`}>
            {agent.data.tools.length === 0 ? (
              <Empty title="MCP 没有返回工具" body="当前服务注册表为空，或该身份没有可读取的工具；这不是加载失败。" />
            ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>工具</th><th>说明</th><th>所需权限</th><th className="right">当前身份</th></tr></thead>
                <tbody>
                  {agent.data.tools.map((tool) => (
                    <tr key={tool.name}>
                      <td>
                        <div className="stack" style={{ gap: 2 }}>
                          <span className="mono small strong">{tool.name}</span>
                          <span className="tiny muted">{tool.title}</span>
                        </div>
                      </td>
                      <td className="small soft" style={{ maxWidth: 480 }}>{tool.description}</td>
                      <td className="mono tiny">{tool.required_scope ?? '无需权限'}</td>
                      <td className="right">
                        {tool.granted
                          ? <Pill status="pass" label="可调用" />
                          : <Pill status="fail" label="缺权限" />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </Section>

          <Section index="03" title="当前身份权限" note="Token 级 scope">
            <div className="chips">
              {agent.data.scopes.map((scope) => (
                <span className="chip" key={scope} title={scopeLabel[scope]}>{scope}</span>
              ))}
            </div>
            <div className="notice" style={{ marginTop: 12 }}>
              工具调用每次都会由 MCP 服务端重新校验 Token 的 scope 与状态；页面上的“可调用”只是预检，不是授权替代品。
            </div>
          </Section>
        </>
      )}
    </>
  );
}
