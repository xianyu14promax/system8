import type { ReactNode } from 'react';

export type TabItem = { key: string; label: string; count?: number };

/** 分区 tab 条：带计数，只在不切换路由的页内使用。 */
export function TabsBar({
  items,
  current,
  onChange,
}: {
  items: TabItem[];
  current: string;
  onChange: (key: string) => void;
}) {
  return (
    <nav className="hub-tabs" role="tablist" aria-label="分区">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={current === item.key}
          className={`hub-tab${current === item.key ? ' is-active' : ''}`}
          onClick={() => onChange(item.key)}
        >
          {item.label}
          {typeof item.count === 'number' && item.count > 0
            ? <span className="hub-count">{item.count}</span>
            : null}
        </button>
      ))}
    </nav>
  );
}

/** 对象字段栅格：label 左、值右，一行一条；不是表格，也不带表头。 */
export function FieldGrid({
  rows,
  columns = 2,
}: {
  rows: Array<{ label: string; value: ReactNode; mono?: boolean }>;
  columns?: number;
}) {
  return (
    <dl className="kv-grid" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {rows.map((row) => (
        <div className="kv-row" key={row.label}>
          <dt>{row.label}</dt>
          <dd className={row.mono ? 'mono' : undefined}>{row.value === null || row.value === undefined || row.value === '' ? '—' : row.value}</dd>
        </div>
      ))}
    </dl>
  );
}
