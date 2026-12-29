import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../../components/ui';
import { usePublisherCapabilities, usePublisherFeedback } from '../../lib/queries';
import { capName, formatDate, lifecycleLabel, draftStatusLabel } from '../../lib/format';
import type { PublisherCapabilityItem } from '../../lib/types';

function FeedbackCount({ name }: { name: string }) {
  const feedback = usePublisherFeedback(name);
  if (feedback.isLoading) return <span className="tiny muted">…</span>;
  if (feedback.isError) return <span className="tiny muted" title="反馈数量读取失败">—</span>;
  return <span className="mono small">{feedback.data?.counts.total ?? 0} 条</span>;
}

function PublisherRow({ item }: { item: PublisherCapabilityItem }) {
  const unpublished = item.lifecycle === 'unpublished';
  return (
    <tr className="record">
      <td>
        <div className="record-main">
          <Link className="record-title" to={`/publisher/${item.capability_key}`}>{capName(item.capability_key, item.name)}</Link>
          <span className="record-sub">{item.description || '暂无用途说明'}</span>
        </div>
      </td>
      <td>
        <div className="stack" style={{ gap: 4 }}>
          <span className="sr-only">生命周期</span>
          <Pill status={unpublished ? 'warn' : 'pass'} label={lifecycleLabel[item.lifecycle] ?? item.lifecycle} />
          <span className="tiny muted">当前 v{item.current_version ?? '—'}</span>
        </div>
      </td>
      <td>
        <div className="stack" style={{ gap: 4 }}>
          <span className="small muted">版本 {item.versions_count} 个 · 草稿 {item.drafts_count} 个</span>
          {item.drafts.slice(0, 2).map((draft) => (
            <span className="mono tiny" key={draft.id}>
              v{draft.version} · {draftStatusLabel[draft.status] ?? draft.status}
            </span>
          ))}
        </div>
      </td>
      <td><FeedbackCount name={item.capability_key} /></td>
      <td className="mono tiny muted">最近发布 {formatDate(item.last_published_at)}</td>
      <td>
        <div className="record-end">
          <Link className="btn btn-sm" to={`/publisher/${item.capability_key}`}>打开详情</Link>
          <Link className="btn btn-sm btn-quiet" to={`/publisher/new?capability=${encodeURIComponent(item.capability_key)}${item.current_version ? `&from=${encodeURIComponent(item.current_version)}` : ''}`}>新建草稿</Link>
        </div>
      </td>
    </tr>
  );
}

export function PublisherHome() {
  const list = usePublisherCapabilities();

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '发布者工作台' }]}
        title="发布者工作台"
        lede="管理能力标识、版本、草稿与反馈收件箱。"
        actions={<Link className="btn btn-primary" to="/publisher/new">新建能力草稿</Link>}
      />

      <Section index="01" title="能力管理列表" note={list.data ? `${list.data.total} 个` : undefined}>
        {list.isLoading && <Loading label="读取发布者能力清单" />}
        {list.isError && <ErrorState error={list.error} retry={() => list.refetch()} />}
        {list.data && list.data.items.length === 0 && (
          <Empty
            title="还没有任何受管能力"
            body="从空白草稿开始：填写能力标识、技能、说明、权限与运行环境，校验通过后再发布。"
            action={<Link className="btn" to="/publisher/new">创建第一个草稿</Link>}
          />
        )}
        {list.data && list.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: '26%' }}>能力</th>
                  <th style={{ width: '16%' }}>生命周期</th>
                  <th style={{ width: '22%' }}>版本 / 草稿</th>
                  <th style={{ width: '12%' }}>反馈</th>
                  <th style={{ width: '16%' }}>最近发布</th>
                  <th style={{ width: '16%' }}>操作</th>
                </tr>
              </thead>
              <tbody className="records">
                {list.data.items.map((item) => <PublisherRow key={item.capability_key} item={item} />)}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );
}

