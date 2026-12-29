import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  useMetric,
  useMetricQuery,
  useMetricCheck,
  type MetricItem,
  type MetricBasis,
  type MetricDetailPayload,
} from '../lib/queries';
import { formatDate, relativeTime } from '../lib/format';
import { PageHead, Loading, ErrorState } from '../components/ui';
import { ObBlock, ObFacts, ObTable, ObPill, ObEmpty, ObStat } from '../components/objectpage';
import { useToast } from '../components/toast';
import '../styles/dataassets.css';

/* ---------- 资产库：指标 / 底层表 / API / 看板（接口形状照 src/metrics.mjs，不前端算数） ---------- */

type AssetType = 'metric' | 'table' | 'api' | 'dashboard';

type AssetItem = {
  id: string;
  name: string;
  description: string;
  domain: string;
  sensitivity: string;
  owner: string;
  owner_name: string;
  last_updated: string;
  value?: number;
  unit?: string;
  rows?: number;
  endpoint?: string;
  drill_to?: string;
  favorited?: boolean;
};

type AssetPayload = {
  type: AssetType;
  items: AssetItem[];
  emptyReason?: string;
};

const KIND_LABEL: Record<string, string> = { atomic: '原子', derived: '派生', composite: '复合' };
const KIND_TONE: Record<string, 'ok' | 'brand' | 'muted'> = { atomic: 'ok', derived: 'brand', composite: 'muted' };

type MetricRecord = MetricItem & {
  formula_ref?: string;
  formula_text?: string;
  usage?: string;
  owner_name?: string;
  sensitivity?: string;
  call_count?: number;
  failed_count?: number;
  last_call_at?: string;
  distinct_value_count?: number;
};

type RelatedMetric = { id: string; name: string; kind: string; drill_to: string };

type MetricDetail = Omit<MetricDetailPayload, 'basis'> & {
  metric: MetricRecord;
  basis: MetricBasis[];
  related: RelatedMetric[];
};

const ASSET_TABS: Array<{ key: AssetType; label: string; icon: string }> = [
  { key: 'metric', label: '指标', icon: '指' },
  { key: 'table', label: '底层表', icon: '表' },
  { key: 'api', label: 'API', icon: 'API' },
  { key: 'dashboard', label: '看板', icon: '看' },
];

function assetHref(to: string) {
  if (!to) return '';
  if (to.startsWith('/data/assets/')) return to;
  if (to.startsWith('/data/')) return `/data/assets/${to.slice('/data/'.length)}`;
  return to;
}

function assetQueryOptions(type: AssetType) {
  return {
    queryKey: ['data-assets', type],
    queryFn: ({ signal }: { signal: AbortSignal }) => api.get<AssetPayload>(`/api/v1/data/assets?type=${encodeURIComponent(type)}`, signal),
  };
}

function QualityBadge({ status }: { status?: string }) {
  const label = status === 'pass' ? '通过'
    : status === 'fail' || status === 'error' ? '异常'
      : status === 'skip' ? '跳过'
        : '未运行';
  return <span className={`da-q-badge da-q-${status ?? 'never'}`}>{label}</span>;
}

export function DataAssetList() {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<'all' | 'favorite'>('all');
  const [type, setType] = useState<AssetType>('metric');
  const [query, setQuery] = useState('');
  const [domain, setDomain] = useState('');
  const [sensitivity, setSensitivity] = useState('');
  const assetQueries = useQueries({ queries: ASSET_TABS.map((tab) => assetQueryOptions(tab.key)) });
  const activeQuery = assetQueries[ASSET_TABS.findIndex((tab) => tab.key === type)] ?? assetQueries[0];
  const activeTab = ASSET_TABS.find((tab) => tab.key === type) ?? ASSET_TABS[0];
  const items = activeQuery.data?.items ?? [];
  const domains = [...new Set(items.map((item) => item.domain).filter(Boolean))];
  const sensitivities = [...new Set(items.map((item) => item.sensitivity).filter(Boolean))];
  const keyword = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (scope === 'favorite' && !item.favorited) return false;
    if (domain && item.domain !== domain) return false;
    if (sensitivity && item.sensitivity !== sensitivity) return false;
    if (!keyword) return true;
    return [item.name, item.description, item.domain, item.owner, item.owner_name, item.endpoint ?? '']
      .join(' ')
      .toLowerCase()
      .includes(keyword);
  });
  const totalAssets = assetQueries.reduce((sum, item) => sum + (item.data?.items.length ?? 0), 0);
  const favoriteCount = assetQueries.reduce(
    (sum, item) => sum + (item.data?.items ?? []).filter((asset) => asset.favorited).length,
    0,
  );
  const metricItems = assetQueries[0]?.data?.items ?? [];
  const sensitiveCount = metricItems.filter((item) => item.sensitivity && item.sensitivity !== '内部').length;

  const favorite = useMutation({
    mutationFn: (input: { asset_type: AssetType; asset_id: string; favorited: boolean }) =>
      api.post<{ favorited: boolean }>('/api/v1/data/assets/favorite', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['data-assets'] });
      void queryClient.invalidateQueries({ queryKey: ['metric'] });
    },
  });

  const toggleFavorite = (item: AssetItem) => {
    favorite.mutate({ asset_type: type, asset_id: item.id, favorited: !item.favorited });
  };

  const pickType = (next: AssetType) => {
    setType(next);
    setDomain('');
    setSensitivity('');
  };

  return (
    <div className="da-page">
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '数据', to: '/data' }, { label: '资产库' }]}
        title="资产库"
      />

      <div className="da-catalog">
        <nav className="da-directory" aria-label="资产目录">
          <div className="da-dir-heading">资产目录</div>
          <button
            type="button"
            className={`da-dir-node${scope === 'all' ? ' is-on' : ''}`}
            aria-pressed={scope === 'all'}
            onClick={() => setScope('all')}
          >
            <span>资产总数（各类型合计）</span>
            <span className="da-dir-count">{totalAssets}</span>
          </button>
          <button
            type="button"
            className={`da-dir-node${scope === 'favorite' ? ' is-on' : ''}`}
            aria-pressed={scope === 'favorite'}
            onClick={() => setScope('favorite')}
          >
            <span>我的收藏</span>
            <span className="da-dir-count">{favoriteCount}</span>
          </button>
          <div className="da-dir-label">按类型</div>
          {ASSET_TABS.map((tab, index) => (
            <button
              key={tab.key}
              type="button"
              className={`da-dir-node da-dir-type${type === tab.key && scope === 'all' ? ' is-on' : ''}`}
              aria-pressed={type === tab.key}
              onClick={() => { setScope('all'); pickType(tab.key); }}
            >
              <span className="da-dir-icon">{tab.icon}</span>
              <span>{tab.label}</span>
              <span className="da-dir-count">{assetQueries[index]?.data?.items.length ?? '—'}</span>
            </button>
          ))}
          <div className="da-dir-foot">
            共 {totalAssets} 项资产 · 敏感 {sensitiveCount} 项
          </div>
        </nav>

        <div className="da-asset-main">
          <div className="da-asset-toolbar">
            <input
              className="input da-asset-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索资产"
              aria-label="搜索资产"
            />
            <select className="select da-asset-filter" value={domain} onChange={(event) => setDomain(event.target.value)} aria-label="按数据域筛选">
              <option value="">全部数据域</option>
              {domains.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
            <select className="select da-asset-filter" value={sensitivity} onChange={(event) => setSensitivity(event.target.value)} aria-label="按密级筛选">
              <option value="">全部密级</option>
              {sensitivities.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
            <span className="da-asset-summary" title="当前类型下筛出的数量 / 当前类型总数">
              {activeTab.label} 当前显示 {filtered.length}/{items.length}
            </span>
          </div>

          <div className="da-asset-list-head">
            <strong>{scope === 'favorite' ? '我的收藏' : activeTab.label}</strong>
          </div>

          {activeQuery.isLoading && <Loading label="正在读取资产清单" />}
          {activeQuery.isError && <ErrorState error={activeQuery.error} retry={() => activeQuery.refetch()} />}

          {activeQuery.data && filtered.length === 0 && (
            <ObBlock title={scope === 'favorite' ? '我的收藏' : activeTab.label}>
              <ObEmpty>
                {scope === 'favorite' ? '暂无收藏' : '暂无匹配'}
              </ObEmpty>
            </ObBlock>
          )}

          {activeQuery.data && filtered.length > 0 && type === 'dashboard' && (
            <ObBlock title="看板">
              <ObEmpty>{activeQuery.data.emptyReason || '暂无看板'}</ObEmpty>
            </ObBlock>
          )}

          {activeQuery.data && filtered.length > 0 && type !== 'dashboard' && (
            <div className="da-dir-list">
              {filtered.map((item) => {
                const detailTo = item.drill_to ? assetHref(item.drill_to) : '';
                const title = detailTo
                  ? <Link className="da-dir-title" to={detailTo}>{item.name}</Link>
                  : <span className="da-dir-title">{item.name}</span>;
                return (
                  <div className="da-dir-row" key={item.id}>
                    <span className={`da-dir-glyph da-dir-glyph--${type}`}>{activeTab.icon}</span>
                    <div className="da-dir-body">
                      <div className="da-dir-top">
                        {title}
                        <span className="da-dir-badge">{item.domain}</span>
                        {item.sensitivity && item.sensitivity !== '内部' && (
                          <span className="da-dir-badge da-dir-badge--sensitive">{item.sensitivity}</span>
                        )}
                        {item.favorited && <span className="da-dir-badge da-dir-badge--fav">已收藏</span>}
                      </div>
                      <p className="da-dir-desc">
                        {type === 'api' && item.endpoint ? <span className="mono da-endpoint">{item.endpoint}</span> : item.description}
                      </p>
                      <div className="da-dir-meta">
                        <span>负责人 {item.owner_name || item.owner}</span>
                        {item.last_updated && <span>更新 {formatDate(item.last_updated)}</span>}
                        {item.endpoint && type !== 'api' && <span className="mono">{item.endpoint}</span>}
                      </div>
                    </div>
                    {type === 'metric' && (
                      <div className="da-dir-value">
                        <strong>{item.value ?? '—'}</strong>
                        <span>{item.unit || '当前值'}</span>
                      </div>
                    )}
                    {type === 'table' && (
                      <div className="da-dir-value">
                        <strong>{item.rows ?? '—'}</strong>
                        <span>行</span>
                      </div>
                    )}
                    <div className="da-dir-actions">
                      <button
                        type="button"
                        className={`da-fav-btn${item.favorited ? ' is-on' : ''}`}
                        aria-pressed={Boolean(item.favorited)}
                        disabled={favorite.isPending}
                        onClick={() => toggleFavorite(item)}
                      >
                        {item.favorited ? '★ 已收藏' : '☆ 收藏'}
                      </button>
                      {detailTo && <Link className="da-dir-open" to={detailTo}>查看 →</Link>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------- /data/:name：指标记录页（C 壳） ---------- */

type CheckResult = { status: string; detail: string; conflict: boolean };

export function DataMetricRecord() {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const detail = useMetric(name);
  const query = useMetricQuery(name);
  const check = useMetricCheck(name);
  const toast = useToast();

  const [tab, setTab] = useState<'profile' | 'related' | 'history' | 'quality' | 'usage' | 'lineage'>('profile');
  const [checkResult, setCheckResult] = useState<CheckResult | null>(null);

  const favorite = useMutation({
    mutationFn: (favorited: boolean) => api.post<{ favorited: boolean }>('/api/v1/data/assets/favorite', {
      asset_type: 'metric',
      asset_id: name,
      favorited,
    }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['metric', name] });
      void queryClient.invalidateQueries({ queryKey: ['data-assets'] });
    },
  });

  const runRule = useMutation({
    mutationFn: (ruleId: string) => api.post<{ ran: number; results: Array<{ rule_id: string; status: string; detail: string }> }>(
      '/api/v1/data/quality/run',
      { id: ruleId },
    ),
    onSuccess: (res) => {
      const last = res.results[0];
      if (last) {
        const tone = last.status === 'pass' ? 'ok' : last.status === 'skip' ? 'ok' : 'error';
        const title = last.status === 'pass' ? '检查通过' : last.status === 'skip' ? '已跳过' : '检查异常';
        toast.push(last.detail, tone, title);
      }
      void queryClient.invalidateQueries({ queryKey: ['metric', name] });
      void queryClient.invalidateQueries({ queryKey: ['data-quality'] });
    },
    onError: (err) => toast.push(err instanceof Error ? err.message : '质量检查失败', 'error'),
  });

  if (detail.isLoading) return <Loading />;
  if (detail.isError) return <ErrorState error={detail.error} />;
  if (!detail.data) return <ErrorState error={new Error('指标不存在')} />;

  const data = detail.data as MetricDetail;
  const metric = data.metric;
  const qualityRules = data.quality?.rules ?? [];
  const qualityFailed = qualityRules.filter((rule) => rule.last_run?.status === 'fail' || rule.last_run?.status === 'error').length;
  const qualityPassed = qualityRules.filter((rule) => rule.last_run?.status === 'pass').length;

  const basisGroups = Object.values(data.basis.reduce<Record<string, { type: string; count: number; to: string }>>((acc, basis) => {
    const entry = acc[basis.type] ?? { type: basis.type, count: 0, to: basis.to };
    entry.count += 1;
    acc[basis.type] = entry;
    return acc;
  }, {}));

  const runQuery = () => {
    query.mutate(undefined, {
      onSuccess: (res) => toast.push(`已取数：${res.value} ${res.unit}`, 'ok', '取数完成'),
      onError: (err) => toast.push(err instanceof Error ? err.message : '取数失败', 'error'),
    });
  };

  const runCheck = () => {
    check.mutate(undefined, {
      onSuccess: (res: CheckResult) => setCheckResult(res),
      onError: (err) => toast.push(err instanceof Error ? err.message : '口径检查失败', 'error'),
    });
  };

  const eventRows = [
    ...data.calls.map((call) => ({
      key: `call-${call.called_at}-${call.person_id}`,
      kindLabel: '取数记录',
      label: `${call.person_id} 取值 ${call.value}`,
      at: call.called_at,
      status: call.source,
    })),
    ...data.checks.map((item) => ({
      key: `check-${item.ran_at}-${item.name}`,
      kindLabel: '一致性检查',
      label: item.name,
      at: item.ran_at,
      status: item.status,
    })),
  ];

  const tabs: Array<[typeof tab, string]> = [
    ['profile', '属性信息'],
    ['related', '相关指标'],
    ['history', '变更次数'],
    ['quality', '质量'],
    ['usage', '使用说明'],
    ['lineage', '血缘关系'],
  ];

  return (
    <div className="da-page">
      <nav className="crumb da-crumb" aria-label="面包屑">
        <Link to="/data">数据</Link>
        <span className="sep">/</span>
        <Link to="/data/assets">资产库</Link>
        <span className="sep">/</span>
        <span>{metric.name}</span>
      </nav>
      {checkResult?.conflict && (
        <div className="da-alert" role="alert">口径冲突：{checkResult.detail}</div>
      )}

      <div className="pt-record-head">
        <div>
          <h1>{metric.name}</h1>
          <p className="pt-joined">
            <ObPill tone={KIND_TONE[metric.kind] ?? 'muted'}>{KIND_LABEL[metric.kind] ?? metric.kind}</ObPill>
            <span className="pt-joined-sep" />
            <span className="mono">{metric.unit || '—'}</span>
            {metric.sensitivity && metric.sensitivity !== '内部' && (
              <><span className="pt-joined-sep" /><span className="da-dir-badge da-dir-badge--sensitive">{metric.sensitivity}</span></>
            )}
          </p>
        </div>
        <div className="da-head-side">
          <div className="da-head-actions">
            <button type="button" className="btn btn-sm btn-primary" onClick={runQuery} disabled={query.isPending}>
              {query.isPending ? '取数中…' : '取数'}
            </button>
            <button type="button" className="btn btn-sm btn-quiet" onClick={runCheck} disabled={check.isPending}>
              {check.isPending ? '检查中…' : '口径检查'}
            </button>
            <button
              type="button"
              className={`btn btn-sm btn-quiet da-fav-btn${data.favorite ? ' is-on' : ''}`}
              aria-pressed={Boolean(data.favorite)}
              disabled={favorite.isPending}
              onClick={() => favorite.mutate(!data.favorite)}
            >
              {data.favorite ? '★ 已收藏' : '☆ 收藏'}
            </button>
          </div>
          <div className="pt-tabs">
            {tabs.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`pt-tab${tab === key ? ' is-on' : ''}`}
                onClick={() => setTab(key)}
              >
                {label}
                {key === 'quality' && qualityFailed > 0 && <span className="da-tab-dot" aria-label={`${qualityFailed} 条异常`} />}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="pt-grid">
        <div className="pt-list">
          {tab === 'profile' && (
            <>
              <ObBlock title="指标口径">
                <p className="da-definition">{metric.definition}</p>
                <div className="da-formula-wrap">
                  <span className="da-formula-label">计算逻辑</span>
                  <pre className="da-formula">{metric.formula_text || '—'}</pre>
                </div>
              </ObBlock>
              <ObBlock title="技术属性">
                <ObFacts cols={2} rows={[
                  { label: '类型', value: KIND_LABEL[metric.kind] ?? metric.kind },
                  { label: '单位', value: metric.unit || '—' },
                  { label: '刷新', value: metric.refresh || '—' },
                  { label: '依赖', value: metric.depends_on.length ? metric.depends_on.join('、') : '—' },
                ]} />
              </ObBlock>
              <ObBlock title="管理属性">
                <ObFacts cols={2} rows={[
                  { label: '负责人', value: metric.owner_name || metric.owner },
                  { label: '密级', value: metric.sensitivity || '—' },
                  { label: '最近取值', value: metric.as_of ? formatDate(metric.as_of) : '—' },
                ]} />
              </ObBlock>
            </>
          )}

          {tab === 'related' && (
            <ObBlock title="相关指标" note={`${data.related.length} 个`}>
              {data.related.length === 0 ? <ObEmpty>暂无</ObEmpty> : (
                <ObTable head={['名称', '类型', '口径']}>
                  {data.related.map((item) => (
                    <tr key={item.id} className="pt-row" onClick={() => navigate(assetHref(item.drill_to))}>
                      <td><Link className="pt-link" to={assetHref(item.drill_to)}>{item.name}</Link></td>
                      <td>{KIND_LABEL[item.kind] ?? item.kind}</td>
                      <td>—</td>
                    </tr>
                  ))}
                </ObTable>
              )}
            </ObBlock>
          )}

          {tab === 'history' && (
            <ObBlock title="变更次数">
              <div className="da-stats">
                <ObStat label="变更值种类" value={metric.distinct_value_count ?? 0} />
                <ObStat label="被调用" value={metric.call_count ?? 0} />
              </div>
              {data.history.length === 0 ? <ObEmpty>暂无快照</ObEmpty> : (
                <ObTable head={['取值', '计算时间']}>
                  {data.history.map((item, idx) => (
                    <tr key={idx} className="pt-row">
                      <td className="num">{item.value}</td>
                      <td className="mono">{formatDate(item.computed_at)}</td>
                    </tr>
                  ))}
                </ObTable>
              )}
            </ObBlock>
          )}

          {tab === 'quality' && (
            <ObBlock title="质量规则" note={`${qualityRules.length} 条 · 异常 ${qualityFailed}`}>
              {qualityRules.length === 0 ? <ObEmpty>暂无规则</ObEmpty> : (
                <ObTable head={['规则', '最近结果', '说明', '最近检查', '操作']}>
                  {qualityRules.map((rule) => (
                    <tr key={rule.id} className="pt-row">
                      <td>
                        <div className="strong">{rule.name}</div>
                        <div className="da-sub">{rule.kind_label} · 已运行 {rule.run_count} 次</div>
                      </td>
                      <td><QualityBadge status={rule.last_run?.status} /></td>
                      <td className="da-definition">{rule.last_run?.detail ?? '未运行'}</td>
                      <td className="mono">{rule.last_run ? formatDate(rule.last_run.ran_at) : '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          disabled={runRule.isPending}
                          onClick={() => runRule.mutate(rule.id)}
                        >
                          {runRule.isPending ? '运行中…' : '运行'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </ObTable>
              )}
            </ObBlock>
          )}

          {tab === 'usage' && (
            <ObBlock title="使用说明">
              <p className="da-definition">{metric.usage || '—'}</p>
            </ObBlock>
          )}

          {tab === 'lineage' && (
            <>
              <ObBlock title="血缘图">
                <div className="da-lg" role="img" aria-label={`${metric.name} 血缘图`}>
                  <div className="da-lg-col">
                    <span className="da-lg-colhead">来源表</span>
                    {data.sources.length === 0 ? <div className="da-lg-node is-empty">无</div> : data.sources.map((source) => (
                      <div className="da-lg-node" key={source.table}>
                        <strong className="mono">{source.table}</strong>
                        <span>{source.rows} 行 · {source.note}</span>
                      </div>
                    ))}
                  </div>
                  <span className="da-lg-arrow" aria-hidden="true">→</span>
                  <div className="da-lg-col">
                    <span className="da-lg-colhead">构成对象</span>
                    {basisGroups.length === 0 ? <div className="da-lg-node is-empty">无</div> : basisGroups.map((group) => (
                      <div className="da-lg-node" key={group.type}>
                        <strong>{group.type}</strong>
                        <span>{group.count} 个对象</span>
                      </div>
                    ))}
                  </div>
                  <span className="da-lg-arrow" aria-hidden="true">→</span>
                  <div className="da-lg-col">
                    <span className="da-lg-colhead">当前指标</span>
                    <div className="da-lg-node da-lg-node--center">
                      <strong>{metric.name}</strong>
                      <span>{metric.value} {metric.unit} · {KIND_LABEL[metric.kind] ?? metric.kind}</span>
                    </div>
                  </div>
                  <span className="da-lg-arrow" aria-hidden="true">→</span>
                  <div className="da-lg-col">
                    <span className="da-lg-colhead">取数出口</span>
                    <div className="da-lg-node">
                      <strong>指标取数 API</strong>
                      <span className="mono">POST /api/v1/metrics/{metric.id}/query</span>
                    </div>
                    <div className="da-lg-node">
                      <strong>调用方</strong>
                      <span>{data.calls.length === 0 ? '暂无调用' : `${new Set(data.calls.map((call) => call.person_id)).size} 个身份 · ${relativeTime(data.calls[0].called_at)}`}</span>
                    </div>
                  </div>
                </div>
              </ObBlock>

              <ObBlock title="构成对象" note={`${data.basis.length} 个`}>
                {data.basis.length === 0 ? <ObEmpty>暂无</ObEmpty> : (
                  <div className="da-lineage">
                    {data.basis.map((basis) => (
                      <Link key={`${basis.type}-${basis.id}`} className="da-lineage-row" to={assetHref(basis.to)}>
                        <span className="evb-badge">{basis.type}</span>
                        <span className="da-lineage-label">{basis.label}</span>
                        {basis.status ? <span className="evb-status">{basis.status}</span> : null}
                        <span className="da-lineage-at">{basis.at ? relativeTime(basis.at) : ''}</span>
                      </Link>
                    ))}
                  </div>
                )}
              </ObBlock>
              <ObBlock title="事件">
                {eventRows.length === 0 ? <ObEmpty>暂无记录</ObEmpty> : (
                  <ObTable head={['类别', '说明', '时间', '状态']}>
                    {eventRows.map((row) => (
                      <tr key={row.key} className="pt-row">
                        <td>{row.kindLabel}</td>
                        <td>{row.label}</td>
                        <td className="mono">{formatDate(row.at)}</td>
                        <td>{row.status || '—'}</td>
                      </tr>
                    ))}
                  </ObTable>
                )}
              </ObBlock>
            </>
          )}
        </div>

        <aside className="pt-peek">
          <ObBlock title="用数统计">
            <ObFacts cols={1} rows={[
              { label: '被调用', value: metric.call_count ?? 0 },
              { label: '失败', value: metric.failed_count ?? 0 },
              { label: '最近调用', value: metric.last_call_at ? relativeTime(metric.last_call_at) : '暂无' },
            ]} />
          </ObBlock>
          <ObBlock title="质量状态">
            {qualityRules.length === 0 ? <div className="da-sub">暂无规则</div> : (
              <ObFacts cols={1} rows={[
                { label: '规则', value: qualityRules.length },
                { label: '通过', value: qualityPassed },
                { label: '异常', value: qualityFailed },
              ]} />
            )}
          </ObBlock>
          <ObBlock title="基本信息">
            <ObFacts cols={1} rows={[
              { label: '负责人', value: metric.owner_name || metric.owner },
              { label: '密级', value: metric.sensitivity || '—' },
              { label: '更新', value: metric.as_of ? formatDate(metric.as_of) : '—' },
            ]} />
          </ObBlock>
        </aside>
      </div>
    </div>
  );
}