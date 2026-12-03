import { useDeferredValue, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { useResults } from '../lib/queries';
import { acceptanceLabel, decisionLabel, formatDate, visibilityLabel } from '../lib/format';

export function Deliveries() {
  const [query, setQuery] = useState('');
  const [acceptance, setAcceptance] = useState('');
  const [visibility, setVisibility] = useState('');
  const deferred = useDeferredValue(query);
  const results = useResults({ q: deferred, acceptance, visibility });

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '05 交付中心' }]}
        title="交付中心"
        lede="只展示你主动同步到云端的结果。云端是否接收、文件是否完整、来源身份、质量标准、接受决定是分开的状态，不合并成一个成功标签。"
        meta={[
          { label: '接口', value: 'GET /api/v1/results' },
          { label: '可见', value: results.data ? `${results.data.total} 条` : '—' },
          { label: '默认范围', value: 'private' },
        ]}
        actions={<Link className="btn btn-primary" to="/deliveries/new">提交交付</Link>}
      />

      <Section index="01" title="筛选" note="查询走服务端，结果按 ACL 预过滤">
        <div className="search-line">
          <div className="field">
            <label className="field-label" htmlFor="result-q">关键词</label>
            <input
              id="result-q"
              className="input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="run_id / 任务 / Agent / 摘要"
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="result-acceptance">验收状态</label>
            <select id="result-acceptance" className="select" value={acceptance} onChange={(event) => setAcceptance(event.target.value)}>
              <option value="">全部</option>
              <option value="pass">通过</option>
              <option value="fail">失败</option>
              <option value="not_run">未运行</option>
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="result-visibility">共享范围</label>
            <select id="result-visibility" className="select" value={visibility} onChange={(event) => setVisibility(event.target.value)}>
              <option value="">全部</option>
              <option value="private">仅自己</option>
              <option value="team">团队</option>
              <option value="company">公司</option>
            </select>
          </div>
        </div>
      </Section>

      <Section index="02" title="交付记录" note={results.data ? `${results.data.total} 条` : undefined}>
        {results.isLoading && <Loading />}
        {results.isError && <ErrorState error={results.error} retry={() => results.refetch()} />}
        {results.data && results.data.items.length === 0 && (
          <Empty
            title={deferred || acceptance || visibility ? '没有匹配的交付' : '还没有交付记录'}
            body={deferred || acceptance || visibility
              ? '调整筛选条件。可见范围之外的结果不会出现在这里，即使知道 run_id 也无法通过 URL 读取。'
              : '交付必须由你主动提交：上传产物，云端计算并核对 SHA256，然后才生成记录。'}
            action={<Link className="btn" to="/deliveries/new">提交第一条</Link>}
          />
        )}
        {results.data && results.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>任务 / run_id</th>
                  <th>提交人</th>
                  <th>Agent</th>
                  <th>范围</th>
                  <th>验收</th>
                  <th>接受</th>
                  <th className="right">产物</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {results.data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link to={`/deliveries/${encodeURIComponent(item.id)}`} className="stack" style={{ gap: 2 }}>
                        <span className="strong">{item.task}</span>
                        <span className="mono tiny muted">{item.run_id}</span>
                      </Link>
                    </td>
                    <td className="small">{item.person_name || item.person_id}</td>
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

      <Section index="03" title="交付边界" note="不是中央任务看板">
        <div className="notice">
          交付中心不展示未经你同意上传的执行过程，也不是团队任务分配看板。
          只有你在本页或本地 Agent 主动同步的结果才会存在；默认共享范围是 private。
        </div>
      </Section>
    </>
  );
}
