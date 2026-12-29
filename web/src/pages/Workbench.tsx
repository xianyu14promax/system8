import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  useAgent,
  useDiscoverCapabilities,
  useKnowledgeSearch,
  useMyCapabilities,
  useOverview,
  useResults,
} from '../lib/queries';
import {
  acceptanceLabel,
  decisionLabel,
  formatDate,
  relativeTime,
} from '../lib/format';
import { PageHead, Section, Pill, Empty, Loading, ErrorState } from '../components/ui';
import type {
  CapDiscoveryItem,
  ExperienceItem,
  MyCapabilityItem,
  SkillEntry,
  StandardEntry,
  ToolInfo,
} from '../lib/types';

function includes(needle: string, ...values: Array<unknown>): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return false;
  return values.some((value) => String(value ?? '').toLowerCase().includes(q));
}

function runtimeNames(item: MyCapabilityItem, discovery?: CapDiscoveryItem): string[] {
  const reported = (item.installations ?? []).map((row) => row.runtime).filter(Boolean);
  if (reported.length > 0) return [...new Set(reported)];
  const declared = (item.runtimes ?? discovery?.runtimes ?? []).map((row) => row.runtime).filter(Boolean);
  return [...new Set(declared)];
}

function verificationPill(item: MyCapabilityItem) {
  if (item.verified) return <Pill status="pass" label="已验证" />;
  if ((item.verification?.records ?? 0) > 0) {
    return <Pill status={item.verification?.last_status === 'fail' ? 'fail' : 'warn'} label="有记录 · 未通过" />;
  }
  return <Pill status="not_run" label="未验证" />;
}

function HomeSearch({ discover }: { discover: ReturnType<typeof useDiscoverCapabilities> }) {
  const [query, setQuery] = useState('');
  const q = query.trim();
  const active = q.length > 0;

  const capabilities = useQuery({
    queryKey: ['home-search-capabilities', q],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapDiscoveryItem[] }>(
      `/api/v1/capabilities?q=${encodeURIComponent(q)}`,
      signal,
    ),
    enabled: active,
  });

  const knowledge = useKnowledgeSearch(q, '', 'hybrid');

  const skills = useQuery({
    queryKey: ['home-search-skills'],
    queryFn: ({ signal }) => api.get<{ total: number; items: SkillEntry[] }>('/api/v1/skills', signal),
    enabled: active,
  });

  const standards = useQuery({
    queryKey: ['home-search-standards'],
    queryFn: ({ signal }) => api.get<{ total: number; items: StandardEntry[] }>('/api/v1/standards', signal),
    enabled: active,
  });

  const experiences = useQuery({
    queryKey: ['home-search-experiences'],
    queryFn: ({ signal }) => api.get<{ items: ExperienceItem[] }>('/api/v1/experiences', signal),
    enabled: active,
  });

  const agent = useQuery({
    queryKey: ['home-search-agent'],
    queryFn: ({ signal }) => api.get<{
      endpoint: { url: string; transport: string; auth: string; protocol: string };
      tools: ToolInfo[];
    }>('/api/v1/agent', signal),
    enabled: active,
  });

  const capItems = active ? (capabilities.data?.items ?? []).slice(0, 5) : [];
  const knowledgeItems = active ? (knowledge.data?.items ?? []).slice(0, 4) : [];
  const skillMatches = active
    ? (skills.data?.items ?? []).filter((item) => includes(q, item.name, item.title, item.description, item.pack))
    : [];
  const standardMatches = active
    ? (standards.data?.items ?? []).filter((item) => includes(q, item.name, item.raw, ...item.items.map((row) => row.text)))
    : [];
  const experienceMatches = active
    ? (experiences.data?.items ?? []).filter((item) => includes(q, item.title, item.lesson, ...item.tags))
    : [];
  const toolMatches = active
    ? (agent.data?.tools ?? []).filter((item) => includes(q, item.name, item.title, item.description, item.required_scope))
    : [];
  const skillItems = skillMatches.slice(0, 4);
  const standardItems = standardMatches.slice(0, 4);
  const experienceItems = experienceMatches.slice(0, 4);
  const toolItems = toolMatches.slice(0, 4);
  const mcpItems = active && agent.data && includes(
    q,
    'mcp',
    '模型上下文',
    '接入',
    agent.data.endpoint.url,
    agent.data.endpoint.transport,
    agent.data.endpoint.protocol,
  ) ? [agent.data.endpoint] : [];

  const total = capItems.length + knowledgeItems.length + skillItems.length + standardItems.length + experienceItems.length + toolItems.length + mcpItems.length;
  const searching = capabilities.isLoading || knowledge.isLoading || skills.isLoading || standards.isLoading || experiences.isLoading || agent.isLoading;
  const searchFailed = capabilities.isError || knowledge.isError || skills.isError || standards.isError || experiences.isError || agent.isError;

  const defaultItems = (discover.data?.items ?? []).slice(0, 5);

  return (
    <div className="home-search">
      <div className="home-search-box">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索能力包、Skill、Knowledge、Tool、MCP、Standard、Experience"
          aria-label="全局能力搜索"
          autoComplete="off"
        />
        {query && (
          <button type="button" className="home-search-clear" onClick={() => setQuery('')} aria-label="清空搜索">
            清空
          </button>
        )}
      </div>
      <div className="home-search-scope" aria-label="搜索范围">
        {['能力包', 'Skill', 'Knowledge', 'Tool', 'MCP', 'Standard', 'Experience'].map((label) => (
          <span key={label} className="chip">{label}</span>
        ))}
        <span className="home-search-note">检索走真实 API，结果按当前身份 ACL 过滤。</span>
      </div>

      {active && (
        <div className="home-search-results" aria-live="polite">
          {searching && <div className="home-search-loading">正在检索…</div>}
          {!searching && searchFailed && (
            <div className="notice">部分内容没有取到，已保留其他结果，可稍后重试。</div>
          )}
          {!searching && total === 0 && (
            <Empty
              title="没有匹配结果"
              action={<Link className="btn btn-sm" to="/capabilities">浏览能力目录</Link>}
            />
          )}

          {capItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>能力包</span><span>{capabilities.data?.total ?? capItems.length} 个匹配</span></div>
              {capItems.map((item) => (
                <Link key={item.name} className="home-result-row" to={`/capabilities/${encodeURIComponent(item.name)}`}>
                  <span className="home-result-kind">能力</span>
                  <span className="home-result-main">
                    <span className="strong">{item.name}</span>
                    <span className="small muted">{item.description}</span>
                  </span>
                  <span className="home-result-state">{item.acquired ? '已获取' : '未获取'} · v{item.current_version}</span>
                </Link>
              ))}
            </div>
          )}

          {skillItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>Skill</span><span>{skillMatches.length} 条匹配</span></div>
              {skillItems.map((item) => (
                <Link key={`${item.pack}-${item.name}`} className="home-result-row" to={`/skills`}>
                  <span className="home-result-kind">Skill</span>
                  <span className="home-result-main">
                    <span className="strong">{item.name}</span>
                    <span className="small muted">{item.title} · {item.pack}@{item.pack_version}</span>
                  </span>
                  <span className="home-result-state">查看技能</span>
                </Link>
              ))}
            </div>
          )}

          {knowledgeItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>Knowledge</span><span>{knowledge.data?.total ?? knowledgeItems.length} 条匹配</span></div>
              {knowledgeItems.map((item) => (
                <Link key={item.chunk_id} className="home-result-row" to={`/data/knowledge/${encodeURIComponent(item.doc_id)}`}>
                  <span className="home-result-kind">知识</span>
                  <span className="home-result-main">
                    <span className="strong">{item.title}</span>
                    <span className="small muted">{item.snippet}</span>
                  </span>
                  <span className="home-result-state">{item.source}</span>
                </Link>
              ))}
            </div>
          )}

          {toolItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>Tool</span><span>{toolMatches.length} 条匹配</span></div>
              {toolItems.map((item) => (
                <Link key={item.name} className="home-result-row" to="/tools">
                  <span className="home-result-kind">工具</span>
                  <span className="home-result-main">
                    <span className="strong mono">{item.name}</span>
                    <span className="small muted">{item.title} · {item.description}</span>
                  </span>
                  <span className="home-result-state">{item.granted ? '当前可调用' : '缺少权限'}</span>
                </Link>
              ))}
            </div>
          )}

          {mcpItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>MCP</span><span>接入点</span></div>
              {mcpItems.map((item) => (
                <Link key={item.url} className="home-result-row" to="/tools">
                  <span className="home-result-kind">MCP</span>
                  <span className="home-result-main">
                    <span className="strong mono">{item.url}</span>
                    <span className="small muted">{item.protocol} · {item.transport} · {item.auth}</span>
                  </span>
                  <span className="home-result-state">查看接入配置</span>
                </Link>
              ))}
            </div>
          )}

          {standardItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>Standard</span><span>{standardMatches.length} 条匹配</span></div>
              {standardItems.map((item) => (
                <Link key={`${item.name}-${item.version}`} className="home-result-row" to="/standards">
                  <span className="home-result-kind">标准</span>
                  <span className="home-result-main">
                    <span className="strong">{item.name}</span>
                    <span className="small muted">{item.source} · v{item.version}</span>
                  </span>
                  <span className="home-result-state">查看验收清单</span>
                </Link>
              ))}
            </div>
          )}

          {experienceItems.length > 0 && (
            <div className="home-result-group">
              <div className="home-result-head"><span>Experience</span><span>{experienceMatches.length} 条匹配</span></div>
              {experienceItems.map((item) => (
                <Link key={item.id} className="home-result-row" to="/experience">
                  <span className="home-result-kind">经验</span>
                  <span className="home-result-main">
                    <span className="strong">{item.title}</span>
                    <span className="small muted">{item.lesson}</span>
                  </span>
                  <span className="home-result-state">{item.tags.join(' · ') || '经验记录'}</span>
                </Link>
              ))}
            </div>
          )}
        </div>
      )}

      {!active && (
        <div className="home-catalog">
          <div className="home-result-head">
            <span>能力目录</span>
            <span>{discover.data ? `${discover.data.total} 个当前身份可读` : '读取中…'}</span>
          </div>
          {discover.isError && <ErrorState error={discover.error} retry={() => discover.refetch()} />}
          {defaultItems.length === 0 && !discover.isLoading && !discover.isError && (
            <Empty title="当前没有可读能力" />
          )}
          {defaultItems.map((item) => (
            <Link key={item.name} className="home-cap-row" to={`/capabilities/${encodeURIComponent(item.name)}`}>
              <span className="home-cap-main">
                <span className="row" style={{ gap: 8 }}>
                  <span className="strong">{item.name}</span>
                  <Pill status={item.acquired ? 'pass' : 'plain'} label={item.acquired ? '已获取' : '未获取'} />
                </span>
                <span className="small muted">{item.description}</span>
                <span className="chips">
                  <span className="chip">{item.category}</span>
                  {item.runtimes.slice(0, 3).map((runtime) => <span key={runtime.runtime} className="chip">{runtime.runtime}</span>)}
                </span>
              </span>
              <span className="home-cap-version">v{item.current_version}</span>
              <span className="home-cap-arrow">查看详情 →</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

export function Workbench() {
  const overview = useOverview();
  const mine = useMyCapabilities();
  const discover = useDiscoverCapabilities({});
  const recent = useResults({});
  const agent = useAgent();

  const discoveryByKey = useMemo(
    () => new Map((discover.data?.items ?? []).map((item) => [item.capability_key, item])),
    [discover.data],
  );

  if (overview.isLoading) return <div className="page"><Loading /></div>;
  if (overview.isError) return <div className="page"><ErrorState error={overview.error} retry={() => overview.refetch()} /></div>;
  if (!overview.data) return <div className="page"><Loading /></div>;

  const data = overview.data;
  const recentItems = (recent.data?.items ?? []).slice(0, 4);
  const mineItems = mine.data?.items ?? [];
  const installedNames = mineItems.filter((item) => item.installed).map((item) => item.name || item.capability_key);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '工作台' }]}
        title="工作台"
        lede="找到能力，确认权限，接到自己的 Agent。"
        meta={[
          { label: '当前身份', value: `${data.identity.name} / ${data.identity.team}` },
          { label: '会话状态', value: `有效 · ${relativeTime(data.session.expires_at)}到期` },
        ]}
        actions={<div className="home-actions">
          <Link className="btn btn-primary" to="/capabilities">浏览能力</Link>
          <Link className="btn" to="/capabilities/mine">我的能力</Link>
          <Link className="btn" to="/agent">连接 Agent</Link>
          <Link className="btn" to="/deliveries">我的交付</Link>
        </div>}
      />

      <Section index="01" title="找能力">
        <HomeSearch discover={discover} />
        <div className="home-quick">
          <Link className="home-quick-link" to="/deliveries/new">提交交付 →</Link>
          <Link className="home-quick-link" to="/feedback">我的反馈 →</Link>
          <Link className="home-quick-link" to="/verifications">验证记录 →</Link>
        </div>
      </Section>

      <Section index="02" title="我的能力" action={mine.data ? <span className="mono tiny muted">{mine.data.total} 项</span> : undefined}>
        {mine.isLoading && <Loading />}
        {mine.isError && <ErrorState error={mine.error} retry={() => mine.refetch()} />}
        {mine.data && mineItems.length === 0 && (
          <Empty
            title="当前尚未获取能力"
            body="打开能力详情确认权限后才会出现获取记录。"
            action={<Link className="btn btn-primary" to="/capabilities">浏览能力目录</Link>}
          />
        )}
        {mineItems.length > 0 && (
          <div className="home-mine-list">
            {mineItems.map((item) => {
              const discovery = discoveryByKey.get(item.capability_key);
              const runtimes = runtimeNames(item, discovery);
              const updateVersion = item.update?.available ? item.update.to_version : null;
              return (
                <div className="home-mine-row" key={item.capability_key}>
                  <div className="home-mine-main">
                    <div className="row wrap" style={{ gap: 8 }}>
                      <Link className="strong" to={`/capabilities/${encodeURIComponent(item.capability_key)}`}>
                        {item.name || item.capability_key}
                      </Link>
                      <span className="mono tiny muted">{item.capability_key}</span>
                      {item.unavailable && <Pill status="fail" label="版本不可读" />}
                      {updateVersion && <Pill status="warn" label={`有新版本 v${updateVersion}`} />}
                    </div>
                    <span className="small muted">
                      {discovery?.description || '已获取能力'} · 获取于 {formatDate(item.acquired_at)}
                    </span>
                    <div className="chips">
                      <span className="chip">锁定 v{item.version}</span>
                      {item.dependencies?.length ? <span className="chip">{item.dependencies.length} 个依赖</span> : null}
                      {runtimes.map((runtime) => <span key={runtime} className="chip">{runtime}</span>)}
                    </div>
                  </div>

                  <div className="home-mine-status">
                    <div className="home-status-cell">
                      <span className="home-status-label">安装</span>
                      {item.installed
                        ? <Pill status="pass" label={`已回报 · ${item.installations?.length ?? 0} 个 Runtime`} />
                        : <Pill status="not_run" label="未回报安装" />}
                    </div>
                    <div className="home-status-cell">
                      <span className="home-status-label">验证</span>
                      {verificationPill(item)}
                    </div>
                    <div className="home-status-cell">
                      <span className="home-status-label">Runtime</span>
                      <span className="mono tiny muted">{runtimes.length ? runtimes.join(' / ') : '目录未声明'}</span>
                    </div>
                  </div>

                  <div className="home-mine-actions">
                    {updateVersion && (
                      <Link className="btn btn-sm" to={`/capabilities/${encodeURIComponent(item.capability_key)}/update`}>查看更新</Link>
                    )}
                    <Link className="btn btn-sm" to={`/capabilities/${encodeURIComponent(item.capability_key)}`}>打开详情</Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section index="03" title="本地 Agent" action={<Link className="btn btn-sm" to="/agent">连接诊断</Link>}>
        {agent.isLoading && <Loading />}
        {agent.isError && <ErrorState error={agent.error} retry={() => agent.refetch()} />}
        {agent.data && (
          <div className="home-agent">
            <div className="home-agent-main">
              <div className="home-field">
                <span className="home-field-label">MCP 接入点</span>
                <span className="mono small">{agent.data.endpoint.url}</span>
                <span className="tiny muted">{agent.data.endpoint.protocol} · {agent.data.endpoint.transport} · {agent.data.endpoint.auth}</span>
              </div>
              <div className="home-field">
                <span className="home-field-label">最近一次交付回报</span>
                <span className="small">{agent.data.last_sync_at ? relativeTime(agent.data.last_sync_at) : '尚无连接记录'}</span>
                <span className="tiny muted">来自交付记录。</span>
              </div>
              <div className="home-field">
                <span className="home-field-label">已获取能力的本地安装回报</span>
                {installedNames.length > 0
                  ? <span className="chips">{installedNames.map((name) => <span className="chip" key={name}>{name}</span>)}</span>
                  : <span className="small muted">尚无安装回报</span>}
              </div>
            </div>
            <div className="home-agent-side">
              <span className="home-field-label">见过的 Runtime</span>
              {agent.data.runtimes.length > 0 ? (
                <span className="chips">
                  {agent.data.runtimes.map((runtime) => (
                    <span className="chip" key={runtime.agent} title={runtime.last_at ? `最近回报 ${formatDate(runtime.last_at)}` : undefined}>
                      {runtime.agent}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="small muted">尚无连接记录</span>
              )}
              <span className="notice">System8 无权控制你的电脑，也不会替你启动或停止 Agent。</span>
              <Link className="btn btn-sm" to="/tools">工具与 MCP</Link>
            </div>
          </div>
        )}
      </Section>

      <Section index="04" title="最近使用与交付" action={<Link className="btn btn-sm" to="/deliveries">全部交付</Link>}>
        {recent.isLoading && <Loading />}
        {recent.isError && <ErrorState error={recent.error} retry={() => recent.refetch()} />}
        {recent.data && recentItems.length === 0 && (
          <Empty
            title="还没有主动提交的交付"
            body="用交付中心上传真实产物后，这里才会出现记录。"
            action={<Link className="btn btn-primary" to="/deliveries/new">提交第一次交付</Link>}
          />
        )}
        {recentItems.length > 0 && (
          <div className="home-delivery-list">
            {recentItems.map((item) => (
              <Link key={item.id} className="home-delivery-row" to={`/deliveries/${encodeURIComponent(item.id)}`}>
                <span className="home-delivery-main">
                  <span className="strong">{item.task}</span>
                  <span className="mono tiny muted">{item.run_id}</span>
                  <span className="small muted">{item.capability_pack || '未声明能力'} · {item.agent}</span>
                </span>
                <span className="home-delivery-state">
                  <Pill status={item.acceptance?.status ?? 'not_run'} label={acceptanceLabel[item.acceptance?.status ?? 'not_run']} />
                  <Pill status={item.decision ?? 'pending'} label={item.decision ? decisionLabel[item.decision] : '未决定'} />
                </span>
                <span className="home-delivery-meta">
                  <span className="mono tiny muted">{item.artifact_count} 个产物</span>
                  <span className="mono tiny muted">{formatDate(item.created_at)}</span>
                </span>
                <span className="home-delivery-arrow">详情 →</span>
              </Link>
            ))}
          </div>
        )}
      </Section>
    </>
  );
}

