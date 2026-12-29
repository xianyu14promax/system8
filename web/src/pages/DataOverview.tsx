import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { PageHead } from '../components/ui';
import { formatDate, relativeTime } from '../lib/format';
import '../styles/dataops.css';

/**
 * 数据中台 · 第一屏：五个数字 + 三个动作 + 待审核队列。
 * 一个会话一张卡：卡里能读完，不用点进去 —— 审核是「读完再判」，不是对着表格行点勾。
 */

type Overview = {
  total: number;
  unprocessed: number;
  pending: number;
  accepted: number;
  rejected: number;
  reviewed: number;
  progress: number;
  adoption_rate: number | null;
  adoption_note: string;
  last_import: { id: string; source: string; file_name: string; row_count: number; created_at: string } | null;
};

type Staging = {
  id: string;
  source: string;
  session_id: string;
  start_time: string;
  end_time: string;
  original_text: string;
  cleaned_text: string;
  messages: Array<{ role: string; content: string; at?: string }>;
  auto_question: string;
  auto_answer: string;
  auto_category: string;
  auto_quality_score: number | null;
  auto_flags: Record<string, unknown>;
  human_question: string;
  human_answer: string;
  human_category: string;
  human_quality_score: number | null;
  status: 'pending' | 'submitted' | 'discarded';
  tags: string[];
  reject_reason: string;
  reviewer_id: string;
  reviewed_at: string;
  diff_fields: string[];
};

const TAGS: Array<[string, string]> = [
  ['sales', '销售话术'],
  ['course', '课程咨询'],
  ['objection', '异议处理'],
  ['deal', '成交转化'],
  ['followup', '客户跟进'],
  ['qa', '问答'],
  ['knowledge', '知识分享'],
];

const TAG_LABEL = Object.fromEntries(TAGS);
const STATUS_LABEL: Record<Staging['status'], string> = { pending: '待审核', submitted: '已通过', discarded: '已拒绝' };
const ROLE_LABEL: Record<string, string> = { customer: '客户', sales: '销售', agent: '客服', system: '系统' };

type PipelineItem = {
  name: string;
  upstream: string;
  method: string;
  downstream: string;
  last_success_at: string;
  lag_events: number;
  failures: number;
  owner: string;
  note: string;
};

type PipelinePayload = {
  lag_events: number;
  max_seq: number;
  events_total: number;
  items: PipelineItem[];
};

type ServiceItem = {
  name: string;
  endpoint: string;
  group: string;
  service: string;
  calls: number;
  failed: number;
  last_caller: string;
  last_caller_name: string;
  last_called_at: string;
  metered: boolean;
};

type ServicesPayload = { items: ServiceItem[] };

type QualityRule = {
  id: string;
  name: string;
  kind: string;
  kind_label: string;
  target_type: string;
  target_type_label: string;
  target_id: string;
  target_name: string;
  target_href: string;
  enabled: boolean;
  run_count: number;
  last_run: { status: string; detail: string; observed: string; triggered_by: string; ran_at: string } | null;
};

type QualityPayload = {
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    never: number;
    last_run_at: string;
    monitored_objects: number;
  };
  items: QualityRule[];
};

function useQuality() {
  return useQuery({
    queryKey: ['data-quality'],
    queryFn: ({ signal }) => api.get<QualityPayload>('/api/v1/data/quality', signal),
  });
}

function usePipeline() {
  return useQuery({
    queryKey: ['data-pipeline'],
    queryFn: ({ signal }) => api.get<PipelinePayload>('/api/v1/data/pipeline', signal),
  });
}

function useServices() {
  return useQuery({
    queryKey: ['data-services'],
    queryFn: ({ signal }) => api.get<ServicesPayload>('/api/v1/data/services', signal),
  });
}

type MetricAssetLite = { id: string; name: string; sensitivity: string; owner?: string; owner_name?: string };

function useMetricAssets() {
  return useQuery({
    queryKey: ['data-assets', 'metric'],
    queryFn: ({ signal }) => api.get<{ items: MetricAssetLite[] }>('/api/v1/data/assets?type=metric', signal),
  });
}

function useOverview() {
  return useQuery({
    queryKey: ['data-overview'],
    queryFn: ({ signal }) => api.get<Overview>('/api/v1/data/overview', signal),
  });
}

function useQueue() {
  return useQuery({
    queryKey: ['data-staging', 'pending'],
    queryFn: ({ signal }) => api.get<{ items: Staging[] }>('/api/v1/data/staging?status=pending', signal),
  });
}

function localTime(value: string) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function DataOverview() {
  const queryClient = useQueryClient();
  const overview = useOverview();
  const queue = useQueue();
  const pipeline = usePipeline();
  const services = useServices();
  const metricAssets = useMetricAssets();
  const quality = useQuality();
  const [mode, setMode] = useState<'bubbles' | 'cleaned' | 'original'>('bubbles');
  const [edits, setEdits] = useState<Record<string, { question: string; answer: string; category: string; score: string }>>({});
  const [tags, setTags] = useState<Record<string, string[]>>({});
  const [rejecting, setRejecting] = useState<Record<string, boolean>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [error, setError] = useState('');

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['data-overview'] });
    void queryClient.invalidateQueries({ queryKey: ['data-staging'] });
  };

  const process = useMutation({
    mutationFn: (all: boolean) => api.post<{ processed: number; remaining: number }>('/api/v1/data/staging/process', { all }),
    onSuccess: () => refresh(),
    onError: (err) => setError(String((err as Error).message)),
  });

  const decide = useMutation({
    mutationFn: (input: { id: string; decision: 'accept' | 'reject'; tags?: string[]; reason?: string }) =>
      api.post(`/api/v1/data/staging/${encodeURIComponent(input.id)}/decide`, {
        decision: input.decision,
        tags: input.tags ?? [],
        reason: input.reason ?? '',
      }),
    onSuccess: () => {
      setError('');
      refresh();
    },
    onError: (err) => setError(String((err as Error).message)),
  });

  const saveEdit = useMutation({
    mutationFn: (input: { id: string; body: Record<string, unknown> }) =>
      api.post(`/api/v1/data/staging/${encodeURIComponent(input.id)}/edit`, input.body),
    onSuccess: () => refresh(),
    onError: (err) => setError(String((err as Error).message)),
  });

  const runQuality = useMutation({
    mutationFn: (id?: string) => api.post<QualityPayload>('/api/v1/data/quality/run', id ? { id } : { all: true }),
    onSuccess: () => {
      setError('');
      void queryClient.invalidateQueries({ queryKey: ['data-quality'] });
      void queryClient.invalidateQueries({ queryKey: ['metric'] });
    },
    onError: (err) => setError(String((err as Error).message)),
  });

  const qualitySummary = quality.data?.summary;

  const stats = overview.data;
  const items = queue.data?.items ?? [];
  const pipelineFailures = (pipeline.data?.items ?? []).reduce((sum, item) => sum + item.failures, 0);
  const serviceFailures = (services.data?.items ?? []).reduce((sum, item) => sum + item.failed, 0);
  const metricAssetItems = metricAssets.data?.items ?? [];
  const sensitiveAssets = metricAssetItems.filter((item) => item.sensitivity && item.sensitivity !== '内部').length;
  const assetOwners = new Set(metricAssetItems.map((item) => item.owner_name || item.owner).filter(Boolean)).size;

  const fieldOf = (row: Staging) => edits[row.id] ?? {
    question: row.human_question || row.auto_question,
    answer: row.human_answer || row.auto_answer,
    category: row.human_category || row.auto_category,
    score: String(row.human_quality_score ?? row.auto_quality_score ?? ''),
  };

  const diffCount = (row: Staging) => {
    const current = fieldOf(row);
    let count = 0;
    if (current.question.trim() && current.question.trim() !== row.auto_question) count += 1;
    if (current.answer.trim() && current.answer.trim() !== row.auto_answer) count += 1;
    if (current.category && current.category !== row.auto_category) count += 1;
    if (current.score && Number(current.score) !== Number(row.auto_quality_score ?? 0)) count += 1;
    return count;
  };

  const thread = useMemo(() => (row: Staging) => {
    if (mode === 'original') return <pre className="dop-raw">{row.original_text}</pre>;
    if (mode === 'cleaned') return <pre className="dop-raw">{row.cleaned_text}</pre>;
    return row.messages.map((message, index) => (
      <div className={`dop-bubble dop-bubble--${message.role}`} key={`${row.id}-${index}`}>
        <small>{ROLE_LABEL[message.role] ?? message.role}</small>
        {message.content}
      </div>
    ));
  }, [mode]);

  return (
    <div className="page dop-page">
      <PageHead
        title="数据中台"
        crumb={[{ label: 'System 8' }, { label: '数据' }, { label: '数据中台' }]}
        actions={(
          <div className="dop-actions">
            <Link className="dop-btn" to="/data/import">导入新批次</Link>
            <Link className="dop-btn" to="/data/export">导出数据</Link>
            <button
              type="button"
              className="dop-btn"
              disabled={process.isPending}
              onClick={() => process.mutate(false)}
            >
              {process.isPending ? '处理中…' : '处理下一批'}
            </button>
            <button
              type="button"
              className="dop-btn dop-btn--primary"
              disabled={process.isPending}
              onClick={() => process.mutate(true)}
            >
              一键处理全部
            </button>
          </div>
        )}
      />

      {overview.isError && <div className="dop-error">读不到概览：{String((overview.error as Error)?.message ?? overview.error)}</div>}
      {error && <div className="dop-error">操作没成功：{error}</div>}

      <p className="dop-hint" data-testid="data-stats">
        总会话 {stats?.total ?? '—'} · 未处理 {stats?.unprocessed ?? '—'} · 待审核 {stats?.pending ?? '—'} · 已通过 {stats?.accepted ?? '—'} · 已拒绝 {stats?.rejected ?? '—'}
      </p>

      {(stats?.total ?? 0) > 0 && (
        <div className="dop-progress">
          <div className="dop-progress-bar"><span style={{ width: `${stats?.progress ?? 0}%` }} /></div>
          <span className="dop-progress-meta">
            已审 {(stats?.reviewed ?? 0)} / {stats?.total ?? 0}（{stats?.progress ?? 0}%）
            {stats?.adoption_rate === null || stats?.adoption_rate === undefined
              ? ' · 人工采纳率：还不能算'
              : ` · 人工采纳率 ${stats.adoption_rate}%`}
          </span>
        </div>
      )}
      {stats?.adoption_note && <p className="dop-hint">{stats.adoption_note}</p>}
      {stats?.last_import?.source === 'seed-demo' && (
        <p className="dop-hint">
          最近一次导入在 {relativeTime(stats.last_import.created_at)}，是示例批次，不是真实语料。
        </p>
      )}

      <section className="dop-health" aria-label="数据中台体检">
        <Link className="dop-health-cell" to="/data/assets">
          <span>指标资产</span>
          <strong>{metricAssets.isLoading ? '—' : metricAssetItems.length}</strong>
          <small>敏感 {sensitiveAssets} 项 · {assetOwners} 位负责人</small>
        </Link>
        <div className={`dop-health-cell${pipelineFailures > 0 ? ' is-bad' : ''}`}>
          <span>链路失败</span>
          <strong>{pipeline.isLoading ? '—' : pipelineFailures}</strong>
          <small>{pipeline.data?.items.length ?? 0} 条链路 · 延迟 {pipeline.data?.lag_events ?? 0} 事件</small>
        </div>
        <div className={`dop-health-cell${serviceFailures > 0 ? ' is-bad' : ''}`}>
          <span>供给失败</span>
          <strong>{services.isLoading ? '—' : serviceFailures}</strong>
          <small>{services.data?.items.length ?? 0} 个取数口</small>
        </div>
        <a className={`dop-health-cell${(qualitySummary?.failed ?? 0) > 0 ? ' is-bad' : ''}`} href="#dop-quality">
          <span>质量异常</span>
          <strong>{quality.isLoading ? '—' : qualitySummary?.failed ?? 0}</strong>
          <small>{qualitySummary ? `${qualitySummary.total} 条 · 通过 ${qualitySummary.passed}` : '—'}</small>
        </a>
        <Link className="dop-health-cell" to="/data/import">
          <span>最近导入</span>
          <strong>{stats?.last_import ? stats.last_import.row_count : '—'}</strong>
          <small>{stats?.last_import ? `${stats.last_import.source} · ${relativeTime(stats.last_import.created_at)}` : '还没有导入批次'}</small>
        </Link>
      </section>

      <section className="dop-ops" id="dop-ops" aria-label="加工链路与服务供给">
        <div className="dop-panel">
          <div className="dop-panel-head">
            <h2>链路（加工）</h2>
            <span>{pipeline.data?.items.length ?? 0} 条 · 延迟 {pipeline.data?.lag_events ?? 0}</span>
          </div>
          {pipeline.isLoading && <div className="dop-panel-empty">正在读取链路…</div>}
          {pipeline.isError && <div className="dop-panel-empty">读不到链路。</div>}
          {pipeline.data?.items.length === 0 && <div className="dop-panel-empty">还没有加工链路。</div>}
          {(pipeline.data?.items ?? []).map((item) => (
            <div className="dop-panel-row" key={item.name}>
              <div className="dop-panel-main">
                <strong>{item.name}</strong>
                <span className="mono">{item.upstream} → {item.downstream}</span>
              </div>
              <div className="dop-panel-meta">
                {item.failures > 0 ? <span className="dop-panel-bad">失败 {item.failures}</span> : <span>失败 0</span>}
                <span title={item.note}>{item.lag_events} 事件延迟</span>
                <span title={item.note}>{item.last_success_at ? formatDate(item.last_success_at) : item.failures > 0 ? '未成功' : '未运行'}</span>
              </div>
            </div>
          ))}
        </div>

        <div className="dop-panel">
          <div className="dop-panel-head">
            <h2>服务（供给）</h2>
            <span>{services.data?.items.length ?? 0} 个取数口</span>
          </div>
          {services.isLoading && <div className="dop-panel-empty">正在读取服务…</div>}
          {services.isError && <div className="dop-panel-empty">读不到服务。</div>}
          {services.data?.items.length === 0 && <div className="dop-panel-empty">还没有供给服务。</div>}
          {(services.data?.items ?? []).map((item) => (
            <div className="dop-panel-row" key={item.endpoint}>
              <div className="dop-panel-main">
                <strong>{item.name}</strong>
                <span className="mono">{item.endpoint}</span>
              </div>
              <div className="dop-panel-meta">
                <span>调用 {item.calls}</span>
                <span className={item.failed > 0 ? 'dop-panel-bad' : ''}>失败 {item.failed}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="dop-quality" id="dop-quality" aria-label="数据质量监控">
        <div className="dop-panel-head">
          <div>
            <h2>数据质量</h2>
            <span className="dop-quality-sub">
              {quality.data
                ? `${qualitySummary?.total ?? 0} 条 · 异常 ${qualitySummary?.failed ?? 0} · ${qualitySummary?.last_run_at ? relativeTime(qualitySummary.last_run_at) : '未运行'}`
                : '—'}
            </span>
          </div>
          <button
            type="button"
            className="dop-btn dop-btn--primary"
            disabled={runQuality.isPending || quality.isLoading}
            onClick={() => runQuality.mutate(undefined)}
          >
            {runQuality.isPending ? '运行中…' : '运行全部检查'}
          </button>
        </div>
        {quality.isLoading && <div className="dop-panel-empty">正在读取质量规则…</div>}
        {quality.isError && <div className="dop-panel-empty">读不到质量规则。</div>}
        {quality.data && quality.data.items.length === 0 && <div className="dop-panel-empty">还没有质量规则。</div>}
        {quality.data && quality.data.items.length > 0 && (
          <div className="dop-quality-table-wrap">
            <table className="dop-quality-table">
              <thead>
                <tr>
                  <th>监控对象</th>
                  <th>规则</th>
                  <th>最近结果</th>
                  <th>说明</th>
                  <th>最近检查</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {quality.data.items.map((rule) => {
                  const status = rule.last_run?.status;
                  const label = status === 'pass' ? '通过'
                    : status === 'fail' || status === 'error' ? '异常'
                      : status === 'skip' ? '跳过'
                        : '未运行';
                  return (
                    <tr key={rule.id}>
                      <td>
                        {rule.target_href
                          ? <Link className="dop-quality-target" to={rule.target_href}>{rule.target_name}</Link>
                          : <span className="dop-quality-target">{rule.target_name}</span>}
                        <span className="dop-quality-kind">{rule.target_type_label}</span>
                      </td>
                      <td>
                        <div className="strong">{rule.name}</div>
                        <span className="dop-quality-kind">{rule.kind_label} · 运行 {rule.run_count} 次</span>
                      </td>
                      <td><span className={`dop-q-badge dop-q-${status ?? 'never'}`}>{label}</span></td>
                      <td className="dop-quality-detail">{rule.last_run?.detail ?? '未运行'}</td>
                      <td className="mono dop-quality-time">{rule.last_run ? formatDate(rule.last_run.ran_at) : '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="dop-btn dop-btn--sm"
                          disabled={runQuality.isPending}
                          onClick={() => runQuality.mutate(rule.id)}
                        >
                          运行
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="dop-card-toolbar" style={{ marginTop: 18 }}>
        <span>队列显示：</span>
        <div className="dop-seg">
          <button type="button" aria-pressed={mode === 'bubbles'} onClick={() => setMode('bubbles')}>分色气泡</button>
          <button type="button" aria-pressed={mode === 'cleaned'} onClick={() => setMode('cleaned')}>显示清洗后</button>
          <button type="button" aria-pressed={mode === 'original'} onClick={() => setMode('original')}>显示原始</button>
        </div>
        {queue.isFetching && <span>正在读取暂存区…</span>}
      </div>

      <div className="dop-queue">
        {!queue.isLoading && items.length === 0 && (
          <div className="dop-empty">暂无暂存区对话。请先点击“处理下一批会话”。</div>
        )}
        {items.map((row) => {
          const field = fieldOf(row);
          const selected = tags[row.id] ?? (row.tags.length ? row.tags : (row.auto_category ? [row.auto_category] : []));
          const diffs = diffCount(row);
          return (
            <article className="dop-card" key={row.id}>
              <button
                type="button"
                className="dop-btn dop-btn--primary dop-card-approve"
                disabled={decide.isPending}
                onClick={() => decide.mutate({ id: row.id, decision: 'accept', tags: selected })}
              >
                审核通过
              </button>

              <div className="dop-card-head">
                <span className="dop-card-session">会话ID：{row.session_id}</span>
                <span className="dop-chip dop-chip--score">AI 评分 {row.auto_quality_score ?? '—'}</span>
                <span className="dop-chip dop-chip--ai">
                  AI 标签 {row.auto_category ? (TAG_LABEL[row.auto_category] ?? row.auto_category) : '未分类'}
                </span>
                <span className={`dop-chip dop-chip--${row.status}`}>{STATUS_LABEL[row.status]}</span>
                <span className="dop-chip dop-chip--time">{localTime(row.start_time)} – {localTime(row.end_time)}</span>
                <span className="dop-chip">{row.source === 'seed-demo' ? '示例批次' : row.source === 'paste' ? '粘贴导入' : '上传文件'}</span>
              </div>

              <div className="dop-thread">{thread(row)}</div>

              <div className="dop-edit">
                <div className="dop-field">
                  <label>
                    问题（人订正）
                    {field.question === row.auto_question && <span className="dop-ai-mark">✨ 机器建议</span>}
                  </label>
                  <input
                    value={field.question}
                    onChange={(event) => setEdits((prev) => ({ ...prev, [row.id]: { ...field, question: event.target.value } }))}
                    onBlur={() => saveEdit.mutate({ id: row.id, body: { human_question: field.question } })}
                  />
                </div>
                <div className="dop-field">
                  <label>
                    分类（人订正）
                    {field.category === row.auto_category && <span className="dop-ai-mark">✨ 机器建议</span>}
                  </label>
                  <select
                    value={field.category}
                    onChange={(event) => {
                      const value = event.target.value;
                      setEdits((prev) => ({ ...prev, [row.id]: { ...field, category: value } }));
                      saveEdit.mutate({ id: row.id, body: { human_category: value } });
                    }}
                  >
                    <option value="">未分类</option>
                    {TAGS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                </div>
                <div className="dop-field dop-field--wide">
                  <label>
                    答案（人订正）
                    {field.answer === row.auto_answer && <span className="dop-ai-mark">✨ 机器建议</span>}
                  </label>
                  <textarea
                    value={field.answer}
                    onChange={(event) => setEdits((prev) => ({ ...prev, [row.id]: { ...field, answer: event.target.value } }))}
                    onBlur={() => saveEdit.mutate({ id: row.id, body: { human_answer: field.answer } })}
                  />
                </div>
                <div className="dop-field">
                  <label>评分（人订正，0–10）</label>
                  <input
                    inputMode="decimal"
                    value={field.score}
                    onChange={(event) => setEdits((prev) => ({ ...prev, [row.id]: { ...field, score: event.target.value } }))}
                    onBlur={() => {
                      const num = Number(field.score);
                      if (Number.isFinite(num)) saveEdit.mutate({ id: row.id, body: { human_quality_score: num } });
                    }}
                  />
                </div>
                <div className="dop-field">
                  <label>人改了几处</label>
                  <div><span className="dop-diff">{diffs} 处</span>{diffs > 0 && <span className="dop-hint">（{row.diff_fields.join('、') || '待保存后回显'}）</span>}</div>
                </div>
              </div>

              <div className="dop-card-foot">
                <div className="dop-tags">
                  {TAGS.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className="dop-tag"
                      aria-pressed={selected.includes(key)}
                      onClick={() => setTags((prev) => {
                        const current = prev[row.id] ?? selected;
                        return {
                          ...prev,
                          [row.id]: current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
                        };
                      })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {!rejecting[row.id] ? (
                  <button type="button" className="dop-btn dop-btn--danger" onClick={() => setRejecting((prev) => ({ ...prev, [row.id]: true }))}>
                    拒绝
                  </button>
                ) : (
                  <div className="dop-reject-box">
                    <textarea
                      placeholder="拒绝理由（必填，会留在记录里）"
                      value={reasons[row.id] ?? ''}
                      onChange={(event) => setReasons((prev) => ({ ...prev, [row.id]: event.target.value }))}
                    />
                    <button
                      type="button"
                      className="dop-btn dop-btn--danger"
                      disabled={!reasons[row.id]?.trim() || decide.isPending}
                      onClick={() => decide.mutate({ id: row.id, decision: 'reject', reason: reasons[row.id] ?? '' })}
                    >
                      确认拒绝
                    </button>
                    <button type="button" className="dop-btn" onClick={() => setRejecting((prev) => ({ ...prev, [row.id]: false }))}>
                      取消
                    </button>
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

