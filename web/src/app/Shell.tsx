import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { SessionInfo } from '../lib/types';
import { useAgent, useHubSummary, useLogout, useThreadMeta, useWorkspaces } from '../lib/queries';
import { CommandPalette } from '../components/CommandPalette';
import type { FleetTab } from '../components/AgentFleet';
import { relativeTime } from '../lib/format';

type NavChild = { label: string; to: string; match: string; exact?: boolean; publishOnly?: boolean; alsoMatch?: string[] };
type NavSection = {
  key: string;
  label: string;
  to: string;
  match: string[];
  icon: 'chat' | 'work' | 'content' | 'capability' | 'collab' | 'data' | 'delivery' | 'messages' | 'settings';
  children: NavChild[];
};

const NAV: NavSection[] = [
  {
    key: 'tasks',
    label: '任务',
    to: '/',
    match: ['/', '/tasks', '/chat', '/work', '/deliveries', '/plan', '/handoffs', '/verifications'],
    icon: 'work',
    children: [],
  },
  {
    key: 'data',
    label: '资料',
    to: '/data/knowledge',
    match: ['/data', '/knowledge', '/collab/parties', '/collab/contracts', '/parties', '/memory', '/experience'],
    icon: 'data',
    children: [
      { label: '知识库', to: '/data/knowledge', match: '/data/knowledge', alsoMatch: ['/knowledge'] },
      { label: '记忆', to: '/memory', match: '/memory' },
      { label: '经验', to: '/experience', match: '/experience' },
      { label: '客户与合同', to: '/collab/parties', match: '/collab/parties', alsoMatch: ['/collab/contracts', '/parties', '/contracts'] },
      { label: '数据与资产', to: '/data', match: '/data', exact: true, alsoMatch: ['/data/assets', '/data/import', '/data/export'] },
    ],
  },
  {
    key: 'automation',
    label: '自动化',
    to: '/automation',
    match: ['/automation'],
    icon: 'collab',
    children: [],
  },
  {
    key: 'connect',
    label: '连接',
    to: '/models',
    match: ['/models', '/capabilities', '/publisher', '/skills', '/standards', '/feedback', '/packages', '/agents', '/gateway', '/agent', '/connect', '/tools'],
    icon: 'capability',
    children: [
      { label: '本地 AI 接入', to: '/connect', match: '/connect', alsoMatch: ['/agents', '/agent', '/tools'] },
      { label: '模型与网关', to: '/models', match: '/models', alsoMatch: ['/gateway'] },
      { label: '能力与标准', to: '/capabilities', match: '/capabilities', alsoMatch: ['/publisher', '/skills', '/standards', '/feedback', '/packages'] },
    ],
  },
  {
    key: 'settings',
    label: '治理',
    to: '/governance',
    match: ['/identity', '/audit', '/governance', '/collab/team', '/team'],
    icon: 'settings',
    children: [
      { label: '团队协作', to: '/collab/team', match: '/collab/team' },
      { label: '身份与权限', to: '/identity', match: '/identity' },
      { label: '治理体检', to: '/governance', match: '/governance' },
      { label: '审计日志', to: '/audit', match: '/audit' },
    ],
  },
];

function Icon({ name }: { name: NavSection['icon'] }) {
  const common = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  if (name === 'chat') {
    return <svg {...common} aria-hidden="true"><path d="M2.2 3.2h11.6v7.4H7.4l-3 2.6v-2.6H2.2z" /><path d="M5.2 6.1h5.6M5.2 8.1h3.6" /></svg>;
  }
  if (name === 'work') {
    return <svg {...common} aria-hidden="true"><rect x="2" y="3.5" width="12" height="9" rx="1.2" /><path d="M5 3.5V2.5h6v1" /><path d="M2 7.5h12" /></svg>;
  }
  if (name === 'content') {
    return <svg {...common} aria-hidden="true"><path d="M3.5 2h6l3.5 3.5V14H3.5z" /><path d="M9.5 2v3.5H13" /><path d="M5.8 8.5h5M5.8 11h3.2" /></svg>;
  }
  if (name === 'capability') {
    return <svg {...common} aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></svg>;
  }
  if (name === 'collab') {
    return <svg {...common} aria-hidden="true"><circle cx="3" cy="8" r="1.8" /><circle cx="13" cy="3.5" r="1.8" /><circle cx="13" cy="12.5" r="1.8" /><path d="M4.8 8l6.4-3.7M4.8 8l6.4 3.7" /></svg>;
  }
  if (name === 'data') {
    return <svg {...common} aria-hidden="true"><ellipse cx="8" cy="3.4" rx="5.5" ry="1.9" /><path d="M2.5 3.4v9.2c0 1 2.5 1.9 5.5 1.9s5.5-.9 5.5-1.9V3.4" /><path d="M2.5 8c0 1 2.5 1.9 5.5 1.9s5.5-.9 5.5-1.9" /></svg>;
  }
  if (name === 'messages') {
    return <svg {...common} aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.4" /><path d="M2 9h3l1 1.7h4l1-1.7h3" /></svg>;
  }
  if (name === 'delivery') {
    return <svg {...common} aria-hidden="true"><path d="M8 1.8l5.8 3.1v6.2L8 14.2l-5.8-3.1V4.9z" /><path d="M2.4 5l5.6 3 5.6-3M8 8v6" /></svg>;
  }
  return <svg {...common} aria-hidden="true"><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" /></svg>;
}

function pathMatches(pathname: string, match: string, exact = false) {
  if (match === '/') return pathname === '/';
  if (exact) return pathname === match || pathname === `${match}/`;
  return pathname === match || pathname.startsWith(`${match}/`);
}

function childMatches(child: NavChild, pathname: string) {
  return pathMatches(pathname, child.match, child.exact) || (child.alsoMatch ?? []).some((prefix) => pathMatches(pathname, prefix));
}

export function Shell({ session, children }: { session: SessionInfo; children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [tabs, setTabs] = useState<FleetTab[]>(() => {
    try {
      const raw = sessionStorage.getItem('s8.tabs');
      return raw ? (JSON.parse(raw) as FleetTab[]) : [];
    } catch {
      return [];
    }
  });
  const logout = useLogout();
  const agent = useAgent();
  const workspaces = useWorkspaces();


  useEffect(() => {
    try {
      sessionStorage.setItem('s8.tabs', JSON.stringify(tabs));
    } catch {
      /* 私密模式下不持久化 */
    }
  }, [tabs]);

  const openWorkTab = (tab: FleetTab, suffix = '') => {
    setTabs((current) => (current.some((row) => row.id === tab.id) ? current : [...current, tab].slice(-8)));
    navigate(`/tasks/${encodeURIComponent(tab.id)}${suffix}`);
  };

  const isWorkPath = (id: string) => location.pathname === `/tasks/${encodeURIComponent(id)}` || location.pathname === `/work/${encodeURIComponent(id)}`;
  const closeWorkTab = (id: string) => {
    setTabs((current) => {
      const next = current.filter((row) => row.id !== id);
      if (isWorkPath(id)) {
        const fallback = next[next.length - 1];
        navigate(fallback ? `/tasks/${encodeURIComponent(fallback.id)}` : '/tasks');
      }
      return next;
    });
  };

  const canPublish = session.identity.scopes.includes('capability:publish');
  const activeSection = NAV.find((section) => section.match.some((prefix) => pathMatches(location.pathname, prefix))) ?? NAV[0];
  const currentChild = activeSection.children.find((child) => childMatches(child, location.pathname));
  const workspaceId = location.pathname.startsWith('/work/') || location.pathname.startsWith('/tasks/')
    ? decodeURIComponent(location.pathname.split('/')[2] ?? '')
    : '';
  const threadMeta = useThreadMeta(workspaceId);

  const fullBleed = location.pathname === '/'
    || location.pathname.startsWith('/chat')
    || location.pathname.startsWith('/tasks/')
    || location.pathname.startsWith('/work/')
    || location.pathname.startsWith('/inbox')
    || location.pathname.startsWith('/collab')
    || location.pathname.startsWith('/plan')
    || location.pathname.startsWith('/data')
    || location.pathname.startsWith('/messages')
    || location.pathname.startsWith('/handoffs')
    || /^\/deliveries\/[^/]+/.test(location.pathname);
  const deliveredView = location.pathname === '/tasks' && new URLSearchParams(location.search).get('view') === 'delivered';
  const title = location.pathname === '/inbox'
    ? '收件箱'
    : location.pathname === '/tasks'
      ? (deliveredView ? '交付' : '全部任务')
      : location.pathname.startsWith('/chat')
        ? '对话'
        : workspaceId
    ? (threadMeta.data?.title ?? (location.pathname.startsWith('/work/') ? '工作空间' : '任务'))
    : location.pathname === '/collab'
      ? '执行画布'
      : location.pathname.startsWith('/plan')
        ? '计划编排'
        : location.pathname.startsWith('/data')
          ? (location.pathname === '/data'
            ? '数据与资产'
            : location.pathname === '/data/import'
              ? '数据导入'
              : location.pathname === '/data/export'
                ? '数据导出'
                : location.pathname.startsWith('/data/knowledge')
                  ? '知识库'
                  : location.pathname.startsWith('/data/assets')
                    ? (location.pathname.split('/').filter(Boolean).length > 2 ? '指标详情' : '数据与资产')
                    : '数据与资产')
          : location.pathname.startsWith('/collab/parties') || location.pathname.startsWith('/collab/contracts') || location.pathname === '/parties' || location.pathname === '/contracts'
            ? '客户与合同'
            : location.pathname === '/capabilities/mine'
              ? '我的能力'
          : location.pathname.startsWith('/messages/agents')
            ? 'Agent 消息'
            : location.pathname.startsWith('/messages')
              ? '消息中台'
            : location.pathname.startsWith('/knowledge')
            ? '知识库'
          : location.pathname.startsWith('/handoffs')
            ? '交接单'
            : location.pathname.startsWith('/deliveries')
            ? '交付'
            : location.pathname === '/memory'
              ? '记忆'
              : location.pathname === '/experience'
                ? '经验'
                : location.pathname === '/verifications'
                  ? '验证'
                  : location.pathname.startsWith('/capabilities/') && location.pathname !== '/capabilities/mine'
                    ? '能力详情'
                    : (currentChild?.label ?? activeSection.label);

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

  useEffect(() => {
    setNoticeOpen(false);
    setUserOpen(false);
    setNavOpen(false);
  }, [location.pathname]);

  const agentConfigured = Boolean(agent.data?.runtimes?.length);
  const agentLast = agent.data?.last_sync_at;
  const agentLabel = agent.isLoading && !agent.data
    ? 'Agent'
    : agent.isError && !agent.data
      ? '连接状态未知'
      : agentConfigured
        ? 'Agent 已配置'
        : 'Agent 未配置';
  const agentTitle = agentLast
    ? `最近一次主动回报：${relativeTime(agentLast)}`
    : '还没有主动回报记录。';

  const recentNotices = (workspaces.data?.items ?? []).slice(0, 4);
  const hubSummary = useHubSummary();
  const hubUnread = hubSummary.data?.unread ?? 0;
  const actionCount = hubSummary.data?.action ?? 0;
  const badgeCount = actionCount;

  const isChatRail = location.pathname.startsWith('/chat');
  const doLogout = async () => {
    setLoggingOut(true);
    try {
      await logout.mutateAsync();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className={`s8-shell${isChatRail ? ' is-chat-rail' : ''}`}>
      <header className="s8-topbar">
        <div className="s8-topbar-left">
          <button
            type="button"
            className="s8-mobile-nav-toggle"
            aria-label="打开主导航"
            aria-expanded={navOpen}
            onClick={() => setNavOpen(true)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <path d="M2 4h12M2 8h12M2 12h12" />
            </svg>
          </button>
          <Link to="/" className="s8-brand" aria-label="System8 工作入口">
            <span className="s8-brand-mark">S8</span>
            <span className="s8-brand-word">System8</span>
          </Link>
          <span className="s8-topbar-sep" aria-hidden="true">/</span>
          <span className="s8-topbar-section">{activeSection.label}</span>
          <span className="s8-topbar-sep" aria-hidden="true">/</span>
          <span className="s8-topbar-page" title={typeof title === 'string' ? title : ''}>{title}</span>
        </div>

        <div className="s8-topbar-center">
          <button type="button" className="s8-search" onClick={() => setPaletteOpen(true)}>
            <span className="s8-search-icon" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><circle cx="7" cy="7" r="4.3" /><path d="M10.3 10.3l3.2 3.2" /></svg>
            </span>
            <span>搜索工作、能力、知识、消息与交付</span>
            <span className="s8-kbd">⌘K</span>
          </button>
        </div>

        <div className="s8-topbar-right">
          <div className="s8-agent-chip" title={agentTitle}>
            <span className={`s8-dot ${agentConfigured ? 'is-configured' : 'is-unset'}`} />
            <span>{agentLabel}</span>
          </div>

          <div className="s8-popover-wrap">
            <button
              type="button"
              className="s8-icon-btn"
              aria-label="通知"
              aria-expanded={noticeOpen}
              onClick={() => { setNoticeOpen((open) => !open); setUserOpen(false); }}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.2 6.8a4.8 4.8 0 019.6 0c0 3 1.2 4.2 1.2 4.2H2s1.2-1.2 1.2-4.2z" /><path d="M6.6 13.2a1.7 1.7 0 002.8 0" /></svg>
              {badgeCount > 0 && <span className="s8-icon-badge">{badgeCount}</span>}
            </button>
            {noticeOpen && (
              <div className="s8-popover s8-notice-pop" role="dialog" aria-label="收件箱">
                <div className="s8-popover-head">收件箱</div>
                <Link to="/inbox" className="s8-popover-item">需要你处理{actionCount > 0 ? `（${actionCount}）` : ''}</Link>
                <Link to="/inbox?tab=agents" className="s8-popover-item">Agent 动态</Link>
                <Link to="/inbox?tab=notices" className="s8-popover-item">通知{hubUnread > 0 ? `（${hubUnread} 未读）` : ''}</Link>
                {recentNotices.length === 0 && <div className="s8-popover-empty">还没有任务。从任务页开始。</div>}
                {recentNotices.map((item) => (
                  <Link key={item.id} to={`/tasks/${item.id}`} className="s8-notice-row">
                    <span className="s8-notice-title">{item.title}</span>
                    <span className="s8-notice-meta">{item.last_message?.content ?? item.goal ?? '未填写目标'}</span>
                    <span className="s8-notice-time">{relativeTime(item.updated_at)}</span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          <div className="s8-popover-wrap">
            <button
              type="button"
              className="s8-user"
              aria-label="当前身份"
              aria-expanded={userOpen}
              onClick={() => { setUserOpen((open) => !open); setNoticeOpen(false); }}
            >
              <span className="s8-avatar">{session.identity.name.slice(0, 1).toUpperCase()}</span>
              <span className="s8-user-text">
                <span className="s8-user-name">{session.identity.name}</span>
                <span className="s8-user-team">{session.identity.team}</span>
              </span>
            </button>
            {userOpen && (
              <div className="s8-popover s8-user-pop" role="dialog" aria-label="身份操作">
                <div className="s8-popover-head">{session.identity.name} · {session.identity.team}</div>
                <div className="s8-popover-note">会话到期：{relativeTime(session.session.expires_at)}</div>
                <Link to="/connect" className="s8-popover-item">这台电脑</Link>
                <Link to="/agent" className="s8-popover-item">Agent 连接</Link>
                <Link to="/identity" className="s8-popover-item">身份与权限</Link>
                <button type="button" className="s8-popover-item danger" onClick={doLogout} disabled={loggingOut}>
                  {loggingOut ? '退出中…' : '退出当前会话'}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <aside className="s8-nav" aria-label="主导航">
        <nav className="s8-nav-main">
          {NAV.map((section) => {
            const active = section.key === activeSection.key;
            const children = section.children.filter((child) => !child.publishOnly || canPublish);
            return (
              <div key={section.key} className="s8-nav-entry">
                <Link
                  to={section.to}
                  className={`s8-nav-item${active ? ' active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  aria-label={section.label}
                  title={isChatRail ? section.label : undefined}
                  data-nav-key={section.key}
                >
                  <span className="s8-nav-icon"><Icon name={section.icon} /></span>
                  <span className="s8-nav-label">{section.label}</span>
                  {active && <span className="s8-nav-active-mark" />}
                </Link>
                {children.length > 0 && (
                  <div className="s8-nav-flyout" role="group" aria-label={`${section.label}分区`}>
                    <div className="s8-nav-flyout-title">{section.label}</div>
                    {children.map((child) => {
                      const childActive = childMatches(child, location.pathname);
                      return (
                        <Link
                          key={child.to}
                          to={child.to}
                          className={`s8-nav-flyout-item${childActive ? ' active' : ''}`}
                          aria-current={childActive ? 'page' : undefined}
                        >
                          <span>{child.label}</span>
                          {child.to === '/messages' && hubUnread > 0 && <span className="s8-nav-flyout-count">{hubUnread}</span>}
                        </Link>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {activeSection.children.length > 0 && (
          <div className="s8-subnav" aria-label={`${activeSection.label}分区`}>
            {activeSection.children
              .filter((child) => !child.publishOnly || canPublish)
              .map((child) => {
                const active = childMatches(child, location.pathname);
                return (
                  <Link key={child.to} to={child.to} className={`s8-subnav-item${active ? ' active' : ''}`}>
                    {child.label}
                    {child.to === '/messages' && hubUnread > 0 && (
                      <span className="s8-subnav-count" data-testid="messages-unread-count">{hubUnread}</span>
                    )}
                  </Link>
                );
              })}
          </div>
        )}

      </aside>

      {navOpen && (
        <div className="s8-drawer-backdrop" onClick={() => setNavOpen(false)} aria-hidden="true" />
      )}
      <aside className={`s8-drawer${navOpen ? ' is-open' : ''}`} aria-label="移动端主导航" aria-hidden={!navOpen}>
        <div className="s8-drawer-head">
          <span className="s8-drawer-title">导航</span>
          <button type="button" className="s8-icon-btn" aria-label="关闭主导航" onClick={() => setNavOpen(false)}>×</button>
        </div>
        <nav className="s8-drawer-nav">
          {NAV.map((section) => {
            const active = section.key === activeSection.key;
            return (
              <Link
                key={section.key}
                to={section.to}
                className={`s8-drawer-item${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
              >
                <span className="s8-nav-icon"><Icon name={section.icon} /></span>
                <span>{section.label}</span>
              </Link>
            );
          })}
        </nav>
        {activeSection.children.length > 0 && (
          <div className="s8-drawer-subnav">
            {activeSection.children
              .filter((child) => !child.publishOnly || canPublish)
              .map((child) => (
                <Link key={child.to} to={child.to} className="s8-drawer-subitem">{child.label}</Link>
              ))}
          </div>
        )}
        <div className="s8-drawer-foot">
          <Link to="/connect" className="s8-nav-foot-link">这台电脑</Link>
        </div>
      </aside>

      <main className={`s8-main${fullBleed ? ' is-full' : ''}`}>
        {tabs.length > 0 && !location.pathname.startsWith('/tasks/') && !location.pathname.startsWith('/work/') && (
          <div className="s8-worktabs" role="tablist" aria-label="打开的工作">
            {tabs.map((tab) => {
              const active = isWorkPath(tab.id);
              return (
                <span key={tab.id} className={`s8-worktab${active ? ' is-active' : ''}`}>
                  <button type="button" className="s8-worktab-open" role="tab" aria-selected={active} onClick={() => openWorkTab(tab)}>
                    {tab.title}
                  </button>
                  <button type="button" className="s8-worktab-close" aria-label={`关闭 ${tab.title}`} onClick={() => closeWorkTab(tab.id)}>×</button>
                </span>
              );
            })}
          </div>
        )}
        {fullBleed ? children : <div className="page">{children}</div>}
      </main>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}

