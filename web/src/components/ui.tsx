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
  crumb?: Array<{ label: string; to?: string }>;
  title: string;
  lede?: ReactNode;
  meta?: Array<{ label: string; value: ReactNode }>;
  actions?: ReactNode;
}) {
  // 页头不再渲染自述式 lede：页面里的信息应放进 meta、字段栅格或对象本身。
  // lede 入参仅为兼容旧调用点保留。
  void lede;
  // 顶栏已经显示「分区 / 当前页」，页头再放一遍面包屑属于重复；crumb 入参仅为兼容旧调用点保留。
  void crumb;
  // 页头只放用户能用的信息：接口路径、请求方法这类实现细节不出现在界面上。
  const visibleMeta = (meta ?? []).filter((item) => {
    if (item.label === '接口' || item.label === '端点' || item.label === 'API') return false;
    return !/^(GET|POST|PUT|PATCH|DELETE)\s+\/api\//i.test(String(item.value ?? ''));
  });
  return (
    <header className="page-head">
      <div className="page-head-main">
        <h1 className="display page-title">{title}</h1>
      </div>
      {visibleMeta.length > 0 || actions ? (
        <div className="head-meta">
          {actions && <div className="head-actions">{actions}</div>}
          {visibleMeta.length > 0 && (
            <dl className="meta-grid">
              {visibleMeta.map((item) => (
                <div className="meta-cell" key={item.label}>
                  <dt>{item.label}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      ) : null}
    </header>
  );
}

export function Section({
  index,
  title,
  note,
  action,
  className,
  children,
}: {
  index: string;
  title: string;
  note?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`section${className ? ` ${className}` : ''}`}>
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

export type DotTone = 'running' | 'hold' | 'idle' | 'done' | 'fail';

/** 6px 状态点；running 呼吸，done 显示灰勾。 */
export function StatusDot({ tone, label, elapsed }: { tone: DotTone; label?: ReactNode; elapsed?: string }) {
  return (
    <span className={`sdot-wrap sdot-wrap-${tone}`}>
      {tone === 'done'
        ? <span className="sdot-done" aria-hidden="true">✓</span>
        : <span className={`sdot sdot-${tone}`} aria-hidden="true" />}
      {label ? <span className="sdot-label">{label}</span> : null}
      {elapsed ? <span className="sdot-elapsed">{elapsed}</span> : null}
    </span>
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
