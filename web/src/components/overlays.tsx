import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

function useDismiss(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handler);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);
}

export function Dialog({
  open,
  title,
  kicker,
  onClose,
  children,
  footer,
  wide = false,
  className,
}: {
  open: boolean;
  title: ReactNode;
  kicker?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  className?: string;
}) {
  useDismiss(open, onClose);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const input = panelRef.current?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, select, button');
    input?.focus();
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div className="overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={`panel${wide ? ' is-wide' : ''}${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '对话框'} ref={panelRef}>
        <div className="panel-head">
          <div>
            {kicker && <div className="kicker" style={{ marginBottom: 4 }}>{kicker}</div>}
            <h2 className="display" style={{ fontSize: 22 }}>{title}</h2>
          </div>
          <button type="button" className="btn btn-quiet btn-sm" onClick={onClose} aria-label="关闭">关闭</button>
        </div>
        <div className="panel-body">{children}</div>
        {footer && <div className="panel-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Drawer({
  open,
  title,
  kicker,
  onClose,
  children,
}: {
  open: boolean;
  title: ReactNode;
  kicker?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useDismiss(open, onClose);
  if (!open) return null;
  return createPortal(
    <>
      <div className="drawer-overlay" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : '侧边面板'}>
        <div className="drawer-head">
          {kicker && <div className="kicker">{kicker}</div>}
          <div className="row-between">
            <h2 className="display" style={{ fontSize: 20 }}>{title}</h2>
            <button type="button" className="btn btn-quiet btn-sm" onClick={onClose} aria-label="关闭">关闭</button>
          </div>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>,
    document.body,
  );
}
