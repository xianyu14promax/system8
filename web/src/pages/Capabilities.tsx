import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { useCapabilities } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';

export function Capabilities() {
  const [query, setQuery] = useState('');
  const caps = useCapabilities(query);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '能力发现' }]}
        title="能力发现"
        lede="云端发布的能力包目录。读取、搜索、查看详情都受后端 ACL 约束；获取是一个显式动作，不代表已安装或已验证。"
        meta={[
          { label: '接口', value: 'GET /api/v1/capabilities' },
          { label: '可见', value: caps.data ? `${caps.data.total} 个能力包` : '—' },
        ]}
      />
      <div style={{ paddingTop: 18 }}>
        <HubTabs current="capabilities" />
      </div>

      <Section
        index="01"
        title="能力包目录"
        note={caps.data ? `共 ${caps.data.total} 个 · 结果按名称过滤` : undefined}
        action={<input
          className="input mono"
          style={{ width: 260 }}
          placeholder="按名称或说明过滤"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="过滤能力包"
        />}
      >
        {caps.isLoading && <Loading />}
        {caps.isError && <ErrorState error={caps.error} retry={() => caps.refetch()} />}
        {caps.data && caps.data.items.length === 0 && (
          <Empty
            title="没有匹配的能力包"
            body="过滤只作用于当前身份可见的能力包。换一个关键词，或检查能力包目录是否已经发布。"
          />
        )}
        {caps.data && caps.data.items.length > 0 && (
          <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
            {caps.data.items.map((pack) => (
              <div className="cap-row" key={pack.name}>
                <div>
                  <Link to={`/capabilities/${pack.name}`} className="cap-name">{pack.name}</Link>
                  <div className="cap-desc">{pack.description}</div>
                  <div className="cap-skills">
                    {(pack.skills ?? []).map((skill) => (
                      <span className="chip" key={skill.name}>{skill.title}</span>
                    ))}
                    {(pack.skills ?? []).length === 0 && <span className="tag">无技能条目</span>}
                  </div>
                </div>
                <div className="stack" style={{ gap: 2 }}>
                  <span className="tag">版本</span>
                  <span className="mono small">v{pack.version}</span>
                </div>
                <div className="stack" style={{ gap: 2 }}>
                  <span className="tag">可见性</span>
                  <span className="small">{visibilityLabel[pack.visibility] ?? pack.visibility}</span>
                </div>
                <div className="stack" style={{ gap: 6, justifyItems: 'start' }}>
                  {pack.acquired
                    ? <Pill status="pass" label={`已获取 ${formatDate(pack.acquired.acquired_at).slice(0, 10)}`} />
                    : <Pill status="not_run" label="未获取" />}
                  <Link className="btn btn-sm" to={`/capabilities/${pack.name}`}>查看详情</Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section index="02" title="状态口径" note="四个状态不能合并">
        <div className="ladder">
          <div className="ladder-step pass">
            <span className="ladder-idx">01</span>
            <span className="ladder-name">已发布</span>
            <span className="ladder-state">PUBLISHED</span>
            <span className="ladder-detail">能力包目录中存在 manifest，且当前身份可读。</span>
          </div>
          <div className="ladder-step">
            <span className="ladder-idx">02</span>
            <span className="ladder-name">已获取</span>
            <span className="ladder-state">ACQUIRED</span>
            <span className="ladder-detail">你在此页面点击获取后写入 acquisition 记录。</span>
          </div>
          <div className="ladder-step unknown">
            <span className="ladder-idx">03</span>
            <span className="ladder-name">已安装</span>
            <span className="ladder-state">INSTALLED · 无证据通道</span>
            <span className="ladder-detail">需要本地 Agent 回传安装证据；当前接口未实现，因此始终不显示。</span>
          </div>
          <div className="ladder-step unknown">
            <span className="ladder-idx">04</span>
            <span className="ladder-name">已验证</span>
            <span className="ladder-state">VERIFIED · 无证据通道</span>
            <span className="ladder-detail">需要一次真实使用与验收证据；没有证据就不给绿色状态。</span>
          </div>
        </div>
      </Section>
    </>
  );
}
