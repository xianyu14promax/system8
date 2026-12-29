import type { ReactNode } from 'react';

/* 对象页公共件（三屏共用）。
   硬规则：
   1. 字段 label 在上、值在下（ObFacts），不用 label 左值右拉满。
   2. tab 计数永远渲染，0 也显示（ObTabs）。
   3. tab 只挂有内容的；计数 0 是结论，不是空。
   4. 状态只用 ObPill，颜色只取 app.css 的 --app-* 令牌。 */

export type ObTone = 'ok' | 'warn' | 'danger' | 'muted' | 'brand';

export function ObPill({ tone = 'muted', children }: { tone?: ObTone; children: ReactNode }) {
  return <span className={`ob-pill ob-pill--${tone}`}>{children}</span>;
}

export type ObFact = { label: string; value: ReactNode; mono?: boolean; wide?: boolean };

/** 事实栅格：label 上、值下，窄列；一屏排 3 列，宽字段跨列。 */
export function ObFacts({ rows, cols = 3, testId }: { rows: ObFact[]; cols?: number; testId?: string }) {
  return (
    <dl className="ob-facts" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }} data-testid={testId}>
      {rows.map((row, index) => (
        <div className={`ob-fact${row.wide ? ' ob-fact--wide' : ''}`} key={`${row.label}-${index}`}>
          <dt>{row.label}</dt>
          <dd className={row.mono ? 'mono' : undefined} title={typeof row.value === 'string' ? row.value : undefined}>
            {row.value === null || row.value === undefined || row.value === '' ? '—' : row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export type ObTabItem = { key: string; label: string; count?: number };

/** 分区 tab：计数永远显示，0 也显示。 */
export function ObTabs({
  items,
  current,
  onChange,
  testId,
}: {
  items: ObTabItem[];
  current: string;
  onChange: (key: string) => void;
  testId?: string;
}) {
  return (
    <nav className="ob-tabs" role="tablist" aria-label="分区" data-testid={testId}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={current === item.key}
          className={`ob-tab${current === item.key ? ' is-on' : ''}`}
          data-testid={`tab-${item.key}`}
          onClick={() => onChange(item.key)}
        >
          <span>{item.label}</span>
          {typeof item.count === 'number' ? <span className="ob-tab-count" data-testid={`tab-count-${item.key}`}>{item.count}</span> : null}
        </button>
      ))}
    </nav>
  );
}

/** 分块：标题 + 右侧动作 + 内容；块与块之间只用一条细线。 */
export function ObBlock({
  title,
  note,
  action,
  children,
  className,
  testId,
}: {
  title: string;
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section className={`ob-block${className ? ` ${className}` : ''}`} data-testid={testId}>
      <header className="ob-block-head">
        <h2 className="ob-block-title">{title}</h2>
        {note ? <span className="ob-block-note">{note}</span> : null}
        {action ? <span className="ob-block-action">{action}</span> : null}
      </header>
      {children}
    </section>
  );
}

/** 表格壳：表头在壳里，行由调用方给 <tr>。 */
export function ObTable({ head, children, testId }: { head: ReactNode[]; children: ReactNode; testId?: string }) {
  return (
    <div className="ob-tablewrap">
      <table className="ob-table" data-testid={testId}>
        <thead>
          <tr>
            {head.map((cell, index) => (
              <th key={index} scope="col">{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** 证据行：左 label、右值（值多为 mono 的哈希/时间/ID）。 */
export function ObEvidence({ rows }: { rows: Array<{ k: string; v: ReactNode; mono?: boolean }> }) {
  return (
    <dl className="ob-evidence">
      {rows.map((row, index) => (
        <div className="ob-evidence-row" key={`${row.k}-${index}`}>
          <dt>{row.k}</dt>
          <dd className={row.mono ? 'mono' : undefined}>{row.v === '' || row.v === null || row.v === undefined ? '—' : row.v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 细进度条：通过率、占比用。 */
export function ObBar({ value, max = 100, tone = 'brand' }: { value: number; max?: number; tone?: ObTone }) {
  const pct = max <= 0 ? 0 : Math.max(0, Math.min(100, Math.round((value / max) * 100)));
  return (
    <span className={`ob-bar ob-bar--${tone}`} role="img" aria-label={`${pct}%`}>
      <span className="ob-bar-fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

/** 顶部大数字：一个数 + 一句限定语，不放装饰说明。 */
export function ObStat({ label, value, sub, tone = 'plain' }: { label: string; value: ReactNode; sub?: ReactNode; tone?: ObTone | 'plain' }) {
  return (
    <div className={`ob-stat ob-stat--${tone}`}>
      <div className="ob-stat-label">{label}</div>
      <div className="ob-stat-value">{value}</div>
      {sub ? <div className="ob-stat-sub">{sub}</div> : null}
    </div>
  );
}

/** 空态：一句话说清为什么空。 */
export function ObEmpty({ children }: { children: ReactNode }) {
  return <p className="ob-empty">{children}</p>;
}