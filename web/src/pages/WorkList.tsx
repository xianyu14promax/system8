import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loading, ErrorState } from '../components/ui';
import { SessionGroupedList } from '../components/SessionOverview';
import { useThreads } from '../lib/queries';
import '../styles/worklist.css';
import '../styles/tasks.css';

/* 全部会话：只有一套会话流，按状态分组（等你回 / 在干 / 最近）。 */
export function WorkList() {
  const threads = useThreads();
  const [q, setQ] = useState('');
  const items = threads.data?.items ?? [];
  const counts = threads.data?.counts;

  const keyword = q.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!keyword) return items;
    return items.filter((item) => `${item.title} ${item.goal ?? ''} ${item.owner_name ?? ''} ${item.last_message_preview ?? ''} ${(item.member_names ?? []).join(' ')} ${item.session_state_label ?? ''}`.toLowerCase().includes(keyword));
  }, [items, keyword]);

  return (
    <div className="wlc" data-testid="work-cards-page">
      <header className="wlc-head">
        <div className="wlc-head-main">
          <h1 className="wlc-title">全部会话</h1>
          <p className="wlc-sub">
            {counts
              ? `共 ${counts.total} 条会话：等你回 ${counts.needs_input ?? 0}，在干 ${counts.working ?? 0}`
              : '正在读取…'}
          </p>
        </div>
        <div className="wlc-head-actions">
          <input
            className="wlc-q"
            value={q}
            aria-label="搜索会话"
            placeholder="搜索"
            onChange={(event) => setQ(event.target.value)}
          />
          <Link className="wlc-new" to="/">+ 新会话</Link>
        </div>
      </header>

      {threads.isLoading && items.length === 0 && <Loading label="正在读取会话" />}
      {threads.isError && <ErrorState error={threads.error} retry={() => void threads.refetch()} />}

      {threads.data && (
        <div className="wlc-unified" data-testid="thread-unified-list">
          {filtered.length === 0 && items.length > 0 ? (
            <div className="so-empty">没有匹配的会话，换个关键词试试。</div>
          ) : (
            <SessionGroupedList items={filtered} emptyText="还没有会话，回到任务首页说一句直接开工。" />
          )}
        </div>
      )}
    </div>
  );
}
