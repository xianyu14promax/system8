import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

type Tone = 'ok' | 'error';
type Toast = { id: number; title: string; body: string; tone: Tone };

const ToastContext = createContext<{ push: (body: string, tone?: Tone, title?: string) => void } | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const seq = useRef(0);

  const push = useCallback((body: string, tone: Tone = 'ok', title?: string) => {
    seq.current += 1;
    const id = seq.current;
    setItems((prev) => [...prev.slice(-3), { id, body, tone, title: title ?? (tone === 'ok' ? '已完成' : '失败') }]);
    window.setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-stack" role="status" aria-live="polite">
        {items.map((item) => (
          <div className={`toast${item.tone === 'error' ? ' error' : ''}`} key={item.id}>
            <span className="toast-rule" />
            <div>
              <div className="toast-title">{item.title}</div>
              <div className="toast-body">{item.body}</div>
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
