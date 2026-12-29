import { Fragment, useMemo, useState } from 'react';
import { PageHead, Loading, ErrorState, Empty, CopyButton } from '../components/ui';
import { useAudit, useRevokeToken } from '../lib/queries';
import { useToast } from '../components/toast';
import { capName, formatDate, plainSentence, toolLabel } from '../lib/format';

function personLabel(id: string): string {
  const name = id.replace(/^person-/, '');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

type AuditRow = {
  id: number;
  person_id: string | null;
  token_id: string | null;
  tool: string;
  ok: number;
  detail: string | null;
  created_at: string;
};

function countBy(list: AuditRow[], pick: (row: AuditRow) => string | null) {
  const map = new Map<string, number>();
  for (const row of list) {
    const key = pick(row);
    if (!key) continue;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function Facet({
  title,
  items,
  active,
  onPick,
}: {
  title: string;
  items: Array<[string, number]>;
  active: string | null;
  onPick: (value: string) => void;
}) {
  const max = items.reduce((acc, [, count]) => Math.max(acc, count), 0) || 1;
  if (items.length === 0) return null;
  return (
    <div className="audit-facet">
      <div className="audit-facet-head">
        <span>{title}</span>
        <span className="audit-facet-total">{items.length}</span>
      </div>
      {items.slice(0, 8).map(([label, count]) => (
        <button
          key={label}
          type="button"
          className={`audit-facet-row${active === label ? ' is-active' : ''}`}
          aria-pressed={active === label}
          title={active === label ? `取消「${label}」筛选` : `只看「${label}」`}
          onClick={() => onPick(label)}
        >
          <span className="audit-facet-fill" style={{ width: `${Math.max(8, Math.round((count / max) * 78))}%` }} aria-hidden="true" />
          <span className="audit-facet-label">{label}</span>
          <span className="audit-facet-count">{count}</span>
        </button>
      ))}
    </div>
  );
}

const DETAIL_KEY: Record<string, string> = {
  'pref.quote_structure': '引用结构偏好',
  mode: '方式',
  capability: '能力包',
  version: '版本',
  scope: '权限',
  ttl_days: '有效天数',
  source: '结论来源',
  integrity: '完整性',
};

const DETAIL_VALUE: Record<string, string> = {
  'pref.quote_structure': '引用结构偏好',
  password: '密码登录',
  session: '会话',
  insufficient: '信息不足',
  pass: '通过',
  fail: '失败',
  ok: '成功',
  yes: '是',
  no: '否',
};

function detailText(part: string): string {
  const at = part.indexOf('@');
  if (at > 0 && !part.includes('=')) {
    return `${capName(part.slice(0, at))} ${part.slice(at)}`;
  }
  return DETAIL_VALUE[part] ?? plainSentence(part);
}

function DetailParts({ text }: { text: string | null }) {
  if (!text) return <span className="tiny muted">—</span>;
  const parts = text.split(/\s+/).filter(Boolean);
  return (
    <span className="audit-parts">
      {parts.map((part, index) => {
        const eq = part.indexOf('=');
        if (eq === -1) {
          return <span key={index} className="audit-part tiny">{detailText(part)}</span>;
        }
        const key = part.slice(0, eq);
        const value = part.slice(eq + 1);
        return (
          <span key={index} className="audit-part tiny">
            <span className="audit-part-key">{DETAIL_KEY[key] ?? '详情'}</span>
            {DETAIL_VALUE[value] ?? value}
          </span>
        );
      })}
    </span>
  );
}

export function AuditPage() {
  const [limit, setLimit] = useState(80);
  const audit = useAudit(limit);
  const revoke = useRevokeToken();
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [personFilter, setPersonFilter] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState<string | null>(null);
  const [resultFilter, setResultFilter] = useState<string | null>(null);
  const [tokenFilter, setTokenFilter] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);

  const rows = useMemo<AuditRow[]>(() => (audit.data?.items ?? []) as AuditRow[], [audit.data]);

  const actionOf = (row: AuditRow) => toolLabel[row.tool] ?? '其他操作';
  const resultOf = (row: AuditRow) => (row.ok ? '成功' : '失败');

  const searched = rows.filter((event) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [event.person_id, event.token_id, event.tool, actionOf(event), event.detail].some((field) =>
      String(field ?? '').toLowerCase().includes(q),
    );
  });

  const filtered = searched.filter((event) => {
    if (personFilter && event.person_id !== personFilter) return false;
    if (tokenFilter && event.token_id !== tokenFilter) return false;
    if (actionFilter && actionOf(event) !== actionFilter) return false;
    if (resultFilter && resultOf(event) !== resultFilter) return false;
    return true;
  });

  const facets = useMemo(() => ({
    person: countBy(searched, (row) => row.person_id),
    action: countBy(searched, actionOf),
    result: countBy(searched, resultOf),
  }), [searched]);

  const toggle = (current: string | null, next: string) => (current === next ? null : next);
  const hasFilter = Boolean(personFilter || tokenFilter || actionFilter || resultFilter);

  const revokeToken = async (tokenId: string) => {
    if (!window.confirm('吊销后这枚凭据立即失效，用它建立的会话下次请求就会掉线。确定吊销？')) return;
    try {
      await revoke.mutateAsync(tokenId);
      toast.push('凭据已吊销，后续请求会被拒绝。', 'ok', '已吊销');
      void audit.refetch();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '吊销失败', 'error', '吊销失败');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '治理' }, { label: '审计日志' }]}
        title="审计日志"        actions={<>
          <button type="button" className="btn" onClick={() => audit.refetch()} disabled={audit.isFetching}>{audit.isFetching ? '刷新中…' : '刷新'}</button>
        </>}
      />

      <div className="audit-layout">
        <aside className="audit-facets" aria-label="审计分面">
          <Facet title="操作者" items={facets.person} active={personFilter} onPick={(value) => setPersonFilter(toggle(personFilter, value))} />
          <Facet title="动作" items={facets.action} active={actionFilter} onPick={(value) => setActionFilter(toggle(actionFilter, value))} />
          <Facet title="结果" items={facets.result} active={resultFilter} onPick={(value) => setResultFilter(toggle(resultFilter, value))} />
          {tokenFilter && (
            <div className="audit-facet">
              <div className="audit-facet-head"><span>凭据</span></div>
              <button type="button" className="audit-facet-row is-active" onClick={() => setTokenFilter(null)} title="取消该凭据筛选">
                <span className="audit-facet-label mono tiny">{tokenFilter}</span>
                <span className="audit-facet-count">×</span>
              </button>
            </div>
          )}
        </aside>

        <div className="audit-main">
          <div className="search-line">
            <div className="field">
              <input
                id="audit-search"
                className="input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜操作者、凭据、工具或详情"
                aria-label="搜索审计事件"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {hasFilter && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => { setPersonFilter(null); setActionFilter(null); setResultFilter(null); setTokenFilter(null); }}
              >
                清除筛选
              </button>
            )}
            <span className="audit-count">{audit.data ? `${filtered.length} / ${rows.length} 条` : '—'}</span>
          </div>

          {audit.isLoading && <Loading />}
          {audit.isError && <ErrorState error={audit.error} retry={() => audit.refetch()} />}
          {audit.data && rows.length === 0 && <Empty title="还没有审计事件" />}
          {audit.data && rows.length > 0 && filtered.length === 0 && (
            <Empty title="没有匹配的记录" body="调整左侧分面或搜索条件后再试。" />
          )}
          {audit.data && filtered.length > 0 && (
            <div className="table-wrap">
              <table className="table audit-table">
                <thead>
                  <tr><th>时间</th><th>操作者</th><th>动作</th><th>结果</th><th>详情</th><th className="right">凭据</th></tr>
                </thead>
                <tbody>
                  {filtered.map((event) => (
                    <Fragment key={event.id}>
                      <tr
                        className={`is-clickable${expanded === event.id ? ' is-open' : ''}`}
                        onClick={() => setExpanded((current) => (current === event.id ? null : event.id))}
                      >
                        <td className="mono tiny muted nowrap">{formatDate(event.created_at)}</td>
                        <td>
                          {event.person_id ? (
                            <button
                              type="button"
                              className="audit-link"
                              title="只看这个操作者"
                              onClick={(clickEvent) => { clickEvent.stopPropagation(); setPersonFilter(toggle(personFilter, event.person_id as string)); }}
                            >
                              {personLabel(event.person_id)}
                            </button>
                          ) : <span className="tiny muted">—</span>}
                        </td>
                        <td className="small">{actionOf(event)}</td>
                        <td>
                          <span className={`audit-result${event.ok ? '' : ' is-fail'}`}>
                            <span className="audit-result-dot" aria-hidden="true" />
                            {resultOf(event)}
                          </span>
                        </td>
                        <td className="audit-detail-cell"><DetailParts text={event.detail} /></td>
                        <td className="right tiny muted nowrap">
                          {event.token_id ? `凭据 …${event.token_id.slice(-4)}` : '—'}
                        </td>
                      </tr>
                      {expanded === event.id && (
                        <tr className="audit-expand">
                          <td colSpan={6}>
                            <dl className="kv-grid">
                              <div className="kv"><span className="dt">时间</span><span className="dd mono tiny">{formatDate(event.created_at)}</span></div>
                              <div className="kv"><span className="dt">操作者</span><span className="dd">{event.person_id ? personLabel(event.person_id) : '—'}</span></div>
                              <div className="kv"><span className="dt">动作</span><span className="dd">{actionOf(event)}</span></div>
                              <div className="kv"><span className="dt">结果</span><span className="dd">{resultOf(event)}</span></div>
                              <div className="kv">
                                <span className="dt">凭据</span>
                                <span className="dd tiny">
                                  {event.token_id ? `…${event.token_id.slice(-4)}` : '—'}
                                  {event.token_id && <CopyButton value={event.token_id} label="复制" />}
                                </span>
                              </div>
                            </dl>
                            <div className="kv audit-expand-detail">
                              <span className="dt">详情</span><span className="dd"><DetailParts text={event.detail} /></span>
                            </div>
                            {!event.ok && event.token_id && (
                              <div className="kv audit-expand-detail">
                                <span className="dt">处置</span>
                                <span className="dd">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger"
                                    disabled={revoke.isPending}
                                    onClick={() => void revokeToken(event.token_id as string)}
                                  >
                                    {revoke.isPending ? '吊销中…' : '吊销这枚凭据'}
                                  </button>
                                  <span className="tiny muted" style={{ marginLeft: 8 }}>
                                    用在失败事件上：先断掉正在被滥用的凭据，再查原因。
                                  </span>
                                </span>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {audit.data && rows.length >= limit && (
            <div className="pager">
              <button type="button" className="btn btn-sm" onClick={() => setLimit((value) => Math.min(value + 80, 200))}>加载更多</button>
            </div>
          )}
        </div>
      </div>    </>
  );
}
