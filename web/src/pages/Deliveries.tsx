import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Loading, ErrorState, Empty } from '../components/ui';
import { Drawer } from '../components/overlays';
import { useDeliveryDesk, useResults } from '../lib/queries';
import { DeliveryNew } from './DeliveryNew';
import { relativeTime } from '../lib/format';
import '../styles/deliveries.css';

/* 交付：一张一行 = 一件交出去、等人看的东西。
   行上只有标题、谁交的、什么时候、结论（待验收 / 验收通过 / 被打回 / 已撤回），点进去再展开证据。 */

export function Deliveries() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [q, setQ] = useState('');
  const desk = useDeliveryDesk();
  const results = useResults({});

  const entries = desk.entries;
  const resultById = useMemo(
    () => new Map((results.data?.items ?? []).map((item) => [item.id, item])),
    [results.data],
  );
  const workspaceById = useMemo(
    () => new Map(desk.workspaces.map((workspace) => [workspace.id, workspace])),
    [desk.workspaces],
  );

  const filtered = useMemo(() => {
    const keyword = q.trim().toLowerCase();
    if (!keyword) return entries;
    return entries.filter((entry) => {
      const person = entry.personName || entry.result?.person_name || '';
      return `${entry.workspaceTitle} ${person}`.toLowerCase().includes(keyword);
    });
  }, [entries, q]);

  const openNew = () => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    next.set('new', '1');
    return next;
  });

  const closeNew = () => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    next.delete('new');
    return next;
  }, { replace: true });

  return (
    <div className="dlc" data-testid="delivery-list">
      <header className="dlc-head">
        <div className="dlc-head-main">
          <h1 className="dlc-title">交付</h1>
          <p className="dlc-sub">{desk.isLoading ? '正在读取…' : `共 ${entries.length} 件`}</p>
        </div>
        <div className="dlc-head-actions">
          <input
            className="dlc-q"
            value={q}
            aria-label="搜索交付"
            placeholder="搜索"
            onChange={(event) => setQ(event.target.value)}
          />
          <button type="button" className="dlc-new" onClick={openNew}>+ 提交交付</button>
        </div>
      </header>

      {desk.isLoading && <Loading label="正在读取交付" />}
      {desk.isError && <ErrorState error={desk.error} retry={() => void desk.refetch()} />}

      {!desk.isLoading && !desk.isError && entries.length === 0 && (
        <Empty title="还没有交付" body="交付要在工作里提交，提交后才进这里。" />
      )}

      {!desk.isLoading && !desk.isError && entries.length > 0 && filtered.length === 0 && (
        <Empty
          title="没有匹配的交付"
          body="换个关键词试试。"
          action={<button type="button" className="btn btn-sm" onClick={() => setQ('')}>清除搜索</button>}
        />
      )}

      {filtered.length > 0 && (
        <ul className="dlc-list">
          {filtered.map((entry) => {
            const delivery = entry.delivery;
            const resultId = delivery.result_id;
            const decided = entry.result?.decision ?? resultById.get(resultId)?.decision ?? delivery.decision?.decision ?? null;
            const state = entry.revoked ? '已撤回' : decided === 'accepted' ? '验收通过' : decided === 'rejected' ? '被打回' : '待验收';
            const tone = entry.revoked ? 'muted' : decided === 'accepted' ? 'ok' : decided === 'rejected' ? 'danger' : 'warn';
            const workspace = workspaceById.get(entry.workspaceId);
            const person = entry.personName || entry.result?.person_name || workspace?.owner_name || (workspace?.is_mine ? '我' : '—');
            const to = resultId
              ? `/tasks/${encodeURIComponent(entry.workspaceId)}?tab=accept&result=${encodeURIComponent(resultId)}`
              : `/tasks/${encodeURIComponent(entry.workspaceId)}`;
            return (
              <li key={delivery.id}>
                <Link className="dlc-row" to={to} data-testid="delivery-row">
                  <span className="dlc-row-main">
                    <span className="dlc-row-title">{entry.workspaceTitle}</span>
                    <span className="dlc-row-sub">{person} · {relativeTime(delivery.created_at)}</span>
                  </span>
                  <span className={`dlc-state is-${tone}`}>{state}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      <Drawer open={searchParams.get('new') === '1'} onClose={closeNew} title="提交交付">
        <div className="sheet-body">
          <DeliveryNew />
        </div>
      </Drawer>
    </div>
  );
}