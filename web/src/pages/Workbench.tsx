import { Link } from 'react-router-dom';
import { PageHead, Section, Pill, Empty, Loading, ErrorState } from '../components/ui';
import { useOverview, useResults } from '../lib/queries';
import { acceptanceLabel, decisionLabel, formatDate, relativeTime, toolLabel, visibilityLabel } from '../lib/format';

export function Workbench() {
  const overview = useOverview();
  const recent = useResults({});

  if (overview.isLoading) return <div className="page"><Loading /></div>;
  if (overview.isError) return <div className="page"><ErrorState error={overview.error} retry={() => overview.refetch()} /></div>;
  if (!overview.data) return <div className="page"><Loading /></div>;
  const data = overview.data;

  const recentItems = (recent.data?.items ?? []).slice(0, 6);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '01 工作台' }]}
        title="工作台"
        lede="能力、连接与交付的真实状态。这里没有经营驾驶舱，也没有员工排名；每个数字都对应一条可核对的记录。"
        meta={[
          { label: '身份', value: `${data.identity.name} / ${data.identity.team}` },
          { label: '会话到期', value: relativeTime(data.session.expires_at) },
          { label: '最近同步', value: data.results.last_sync_at ? relativeTime(data.results.last_sync_at) : '尚无交付' },
          { label: 'Token 到期', value: relativeTime(data.session.token_expires_at) },
        ]}
        actions={<>
          <Link className="btn btn-primary" to="/deliveries/new">提交一次交付</Link>
          <Link className="btn" to="/capabilities">浏览能力目录</Link>
        </>}
      />

      <Section index="01" title="能力与知识台账" note="真实计数 · 按当前身份 ACL">
        <div className="split">
          <div>
            <div className="ledger">
              <Link className="ledger-row" to="/capabilities">
                <span className="ledger-num">{data.capabilities.visible}</span>
                <span className="ledger-label"><b>可见能力包</b> · 当前身份可读取的能力包数量</span>
                <span className="tag">能力发现 →</span>
              </Link>
              <Link className="ledger-row" to="/packages">
                <span className="ledger-num">{data.capabilities.acquired}</span>
                <span className="ledger-label"><b>已获取</b> · 你主动获取的能力包。获取不等于安装，也不等于验证</span>
                <span className="tag">能力包 →</span>
              </Link>
              <Link className="ledger-row" to="/skills">
                <span className="ledger-num">{data.capabilities.skills}</span>
                <span className="ledger-label"><b>技能条目</b> · 随能力包发布的 SKILL.md 数量</span>
                <span className="tag">技能 →</span>
              </Link>
              <Link className="ledger-row" to="/knowledge">
                <span className="ledger-num">{data.knowledge.docs}</span>
                <span className="ledger-label"><b>知识文档</b> · 来自 {data.knowledge.collections} 个可见集合，检索时逐条 ACL 过滤</span>
                <span className="tag">知识 →</span>
              </Link>
            </div>
          </div>

          <div className="stack">
            <div className="card card-tight">
              <div className="card-head">
                <span className="card-title">待处理</span>
                <span className="section-note section-note-right">
                  {data.results.undecided} 项待决定{data.tokens.expiring_7d > 0 ? ` · ${data.tokens.expiring_7d} 个 Token 将到期` : ''}
                </span>
              </div>
              <div className="stack" style={{ gap: 10 }}>
                {data.signals.undecided.length === 0 && (
                  <div className="notice">没有等待接受决定的交付。验收通过但未决定的交付会出现在这里。</div>
                )}
                {data.signals.undecided.map((item) => (
                  <Link key={item.id} to={`/deliveries/${encodeURIComponent(item.id)}`} className="row-between" style={{ alignItems: 'flex-start' }}>
                    <span className="stack" style={{ gap: 2 }}>
                      <span className="small strong">{item.task}</span>
                      <span className="mono tiny muted">{item.run_id}</span>
                    </span>
                    <span className="pill pill-warn">待接受</span>
                  </Link>
                ))}
                {data.tokens.expiring_7d > 0 && (
                  <Link to="/identity" className="warn-strip">
                    <span className="mono">TOKEN</span>
                    <span>{data.tokens.expiring_7d} 个 Token 在 7 天内到期，去身份页处理。</span>
                  </Link>
                )}
              </div>
            </div>

            <div className="card card-tight">
              <div className="card-head">
                <span className="card-title">协作范围</span>
              </div>
              <div className="stack small soft" style={{ gap: 8 }}>
                <div className="row-between"><span>我的交付</span><span className="mono">{data.results.owned}</span></div>
                <div className="row-between"><span>团队共享</span><span className="mono">{data.results.team_shared}</span></div>
                <div className="row-between"><span>公司共享</span><span className="mono">{data.results.company_shared}</span></div>
                <div className="notice" style={{ marginTop: 6 }}>
                  共享范围由交付人选择，默认仅自己。群组成员关系不会被当作数据访问权限。
                </div>
              </div>
            </div>
          </div>
        </div>
      </Section>

      <Section index="02" title="最近交付" note={recent.data ? `可见 ${recent.data.total} 条` : undefined} action={<Link className="btn btn-sm" to="/deliveries">全部交付</Link>}>
        {recent.isLoading && <Loading />}
        {recent.isError && <ErrorState error={recent.error} retry={() => recent.refetch()} />}
        {recent.data && recentItems.length === 0 && (
          <Empty
            title="还没有交付记录"
            body="交付只包含你主动同步的结果。用交付中心上传一个真实产物，这里才会出现第一条记录。"
            action={<Link className="btn" to="/deliveries/new">去提交</Link>}
          />
        )}
        {recentItems.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>任务 / run_id</th>
                  <th>Agent</th>
                  <th>范围</th>
                  <th>验收</th>
                  <th>接受</th>
                  <th className="right">产物</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {recentItems.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link to={`/deliveries/${encodeURIComponent(item.id)}`} className="stack" style={{ gap: 2 }}>
                        <span className="strong">{item.task}</span>
                        <span className="mono tiny muted">{item.run_id}</span>
                      </Link>
                    </td>
                    <td className="mono small">{item.agent}</td>
                    <td className="small">{visibilityLabel[item.visibility] ?? item.visibility}</td>
                    <td><Pill status={item.acceptance?.status ?? 'not_run'} label={acceptanceLabel[item.acceptance?.status ?? 'not_run']} /></td>
                    <td><Pill status={item.decision ?? 'pending'} label={item.decision ? decisionLabel[item.decision] : '未决定'} /></td>
                    <td className="right num-col">{item.artifact_count}</td>
                    <td className="mono tiny muted nowrap">{formatDate(item.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section index="03" title="Agent 与连接" note="来自真实交付记录，不推断在线状态" action={<Link className="btn btn-sm" to="/agent">连接配置</Link>}>
        {data.agents.length === 0 ? (
          <Empty
            title="还没有 Runtime 证据"
            body="只有当本地 Agent 真实提交过交付，云端才知道它用过哪个 Runtime。离线不等于失败，这里也不显示在线率。"
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Runtime / Agent</th><th className="right">交付次数</th><th>能力包</th><th>最近一次</th></tr>
              </thead>
              <tbody>
                {data.agents.map((agent) => (
                  <tr key={agent.agent}>
                    <td className="mono small">{agent.agent}</td>
                    <td className="right num-col">{agent.runs}</td>
                    <td className="mono tiny muted">{agent.capability_packs.join(' · ') || '—'}</td>
                    <td className="mono tiny muted">{agent.last_at ? relativeTime(agent.last_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section index="04" title="最近操作" note="服务端审计 · 仅当前身份" action={<Link className="btn btn-sm" to="/audit">审计日志</Link>}>
        {data.audit.length === 0 ? (
          <div className="notice">还没有审计记录。登录、获取能力、写入记忆、签发 Token 都会留下记录。</div>
        ) : (
          <div className="stack" style={{ gap: 0 }}>
            {data.audit.map((event) => (
              <div key={event.id} className="row-between" style={{ padding: '10px 2px', borderBottom: '1px solid var(--rule)' }}>
                <div className="row" style={{ gap: 10 }}>
                  <span className={`pill ${event.ok ? 'pill-pass' : 'pill-fail'}`}>{event.ok ? 'OK' : 'FAIL'}</span>
                  <span className="small">{toolLabel[event.tool] ?? event.tool}</span>
                  {event.detail && <span className="mono tiny muted truncate" style={{ maxWidth: 320 }}>{event.detail}</span>}
                </div>
                <span className="mono tiny muted nowrap">{formatDate(event.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>
    </>
  );
}
