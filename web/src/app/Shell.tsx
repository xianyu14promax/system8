import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { SessionInfo } from '../lib/types';
import { useLogout } from '../lib/queries';
import { CommandPalette } from '../components/CommandPalette';
import { relativeTime } from '../lib/format';

const NAV = [
  { idx: '01', label: '工作台', to: '/', match: ['/'] },
  {
    idx: '02',
    label: '能力中台',
    to: '/capabilities',
    match: ['/capabilities', '/packages', '/skills', '/standards', '/tools', '/knowledge', '/memory', '/experience'],
  },
  { idx: '03', label: 'Agent 连接', to: '/agent', match: ['/agent'] },
  { idx: '04', label: '身份与权限', to: '/identity', match: ['/identity'] },
  { idx: '05', label: '交付中心', to: '/deliveries', match: ['/deliveries'] },
  { idx: '06', label: '设置与审计', to: '/settings', match: ['/settings', '/audit'] },
];

export function Shell({ session, children }: { session: SessionInfo; children: ReactNode }) {
  const location = useLocation();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const logout = useLogout();

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  const isActive = (match: string[]) => match.some((prefix) => (
    prefix === '/'
      ? location.pathname === '/'
      : location.pathname === prefix || location.pathname.startsWith(`${prefix}/`)
  ));

  const doLogout = async () => {
    setLoggingOut(true);
    try {
      await logout.mutateAsync();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <div className="brand-mark">
            <span style={{ fontFamily: 'var(--serif)', fontWeight: 600, fontSize: 17 }}>能力云</span>
            <span>8</span>
          </div>
          <div className="brand-line">
            <span>SYSTEM 8</span>
            <span>FRONTEND v0.3</span>
          </div>
        </div>

        <nav className="nav" aria-label="主导航">
          {NAV.map((item) => {
            const active = isActive(item.match);
            return (
              <Link key={item.to} to={item.to} className={`nav-item${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined}>
                <span className="nav-idx">{item.idx}</span>
                <span className="nav-label">{item.label}</span>
                <span className="nav-mark" />
              </Link>
            );
          })}
        </nav>

        <div className="rail-foot">
          <div className="identity-chip">
            <div className="identity-name">
              {session.identity.name}
              <span className="mono tiny muted">{session.identity.team}</span>
            </div>
            <div className="identity-meta">
              <span>TOKEN · {session.session.token_label}</span>
              <span>SESSION · {relativeTime(session.session.expires_at)}</span>
            </div>
          </div>
          <div className="rail-actions">
            <button type="button" className="btn btn-sm" onClick={() => setPaletteOpen(true)} title="全局检索（⌘K）">
              <span>检索</span>
              <span className="mono tiny muted">⌘K</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={doLogout} disabled={loggingOut}>
              <span>{loggingOut ? '退出中…' : '退出'}</span>
            </button>
          </div>
        </div>
      </aside>

      <main className="page">{children}</main>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}
