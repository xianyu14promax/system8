import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '../lib/api';
import { toneFor } from '../lib/format';

export function PageHead({
  crumb,
  title,
  lede,
  meta,
  actions,
}: {
  crumb: Array<{ label: string; to?: string }>;
  title: string;
  lede?: ReactNode;
  meta?: Array<{ label: string; value: ReactNode }>;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div>
        <nav className="crumb" aria-label="面包屑">
          {crumb.map((item, index) => (
            <span key={`${item.label}-${index}`} className="row" style={{ gap: 8 }}>
              {index > 0 && <span className="sep">/</span>}
              {item.to ? <Link to={item.to}>{item.label}</Link> : <span>{item.label}</span>}
            </span>
          ))}
        </nav>
        <h1 className="display page-title">{title}</h1>
        {lede && <div className="lede">{lede}</div>}
        {actions && <div className="row wrap" style={{ marginTop: 18 }}>{actions}</div>}
      </div>
      {meta && meta.length > 0 && (
        <dl className="head-meta">
          {meta.map((item) => (
            <div className="meta-row" key={item.label}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </header>
  );
}

export function Section({
  index,
  title,
  note,
  action,
  children,
}: {
  index: string;
  title: string;
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section">
      <div className="section-head">
        <span className="section-index">{index}</span>
        <h2 className="section-title">{title}</h2>
        {note && <span className="section-note">{note}</span>}
        {action && <span style={{ marginLeft: note ? 12 : 'auto' }}>{action}</span>}
      </div>
      {children}
    </section>
  );
}

export function Pill({ status, label }: { status?: string | null; label?: ReactNode }) {
  const tone = toneFor(status);
  return <span className={`pill pill-${tone === 'plain' ? 'plain' : tone}`}>{label ?? status ?? 'unknown'}</span>;
}

export function Empty({ title, body, action }: { title: string; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-title">{title}</div>
      {body && <div className="empty-body">{body}</div>}
      {action && <div style={{ marginTop: 6 }}>{action}</div>}
    </div>
  );
}

export function Loading({ label = '正在读取真实数据' }: { label?: string }) {
  return (
    <div className="skeleton" aria-busy="true" aria-label={label}>
      <div className="skeleton-line" style={{ width: '34%' }} />
      <div className="skeleton-line" style={{ width: '82%' }} />
      <div className="skeleton-line" style={{ width: '64%' }} />
      <div className="skeleton-line" style={{ width: '48%' }} />
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error ?? '未知错误');
  const code = error instanceof ApiError ? `${error.status} / ${error.code}` : 'REQUEST_FAILED';
  return (
    <div className="error-box" role="alert">
      <div className="error-title">请求失败 · {code}</div>
      <div className="error-body">{message}</div>
      {retry && (
        <div style={{ marginTop: 4 }}>
          <button type="button" className="btn btn-sm" onClick={retry}>重试</button>
        </div>
      )}
    </div>
  );
}

export function Tabs({ items, current }: { items: Array<{ label: string; to: string; key?: string }>; current: string }) {
  return (
    <nav className="tabs" aria-label="能力中台分区">
      {items.map((item) => (
        <Link key={item.to} to={item.to} className={`tab${item.key === current ? ' active' : ''}`}>
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function CopyButton({ value, label = '复制' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? '已复制' : label}
    </button>
  );
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="mono" title={title}>{children}</span>;
}
