import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { WorkspaceSummary } from '../lib/types';
import { relativeTime } from '../lib/format';

function FolderIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.8 4.2a1 1 0 0 1 1-1h3.1l1.3 1.5h6a1 1 0 0 1 1 1v6.1a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg className="s8-side-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

const GROUP_STATE_KEY = 's8.chat.workGroups.expanded';

function loadExpandedGroups(): Record<string, boolean> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(GROUP_STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 侧栏里的日期：近 30 天说“几分钟前 / 几天前”，更早显示“12月6日”。 */
function sideDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const diff = Date.now() - date.getTime();
  if (diff < 30 * 86_400_000) return relativeTime(iso).replace(/\s+/g, '');
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 左栏工作目录：最近 + 按共享范围分组，只放标题和日期。 */
export function SideWorkspaces({
  items,
  loading,
  variant = 'sidebar',
}: {
  items: WorkspaceSummary[];
  loading?: boolean;
  variant?: 'sidebar' | 'chat';
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const isChatPanel = variant === 'chat';
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(loadExpandedGroups);
  const activeId = location.pathname.startsWith('/work/') || location.pathname.startsWith('/tasks/')
    ? decodeURIComponent(location.pathname.split('/')[2] ?? '')
    : '';
  const sorted = [...items].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const recent = sorted.slice(0, 4);
  const groups = [
    { key: 'team', label: '团队共享', rows: sorted.filter((item) => item.visibility !== 'private') },
    { key: 'mine', label: '仅自己', rows: sorted.filter((item) => item.visibility === 'private') },
  ].filter((group) => group.rows.length > 0);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(GROUP_STATE_KEY, JSON.stringify(next));
      } catch {
        /* 本地状态存不了时不影响展开 */
      }
      return next;
    });
  };

  const row = (item: WorkspaceSummary, nested = false) => {
    const active = item.id === activeId;
    return (
      <Link
        key={item.id}
        to={`/tasks/${encodeURIComponent(item.id)}`}
        className={`s8-side-row${nested ? ' is-nested' : ''}${active ? ' is-active' : ''}`}
        title={item.title}
        aria-current={active ? 'page' : undefined}
      >
        <span className="s8-side-title">{item.title}</span>
        {active
          ? <span className="s8-side-current" aria-label="当前打开" title="当前打开" />
          : <span className="s8-side-date">{sideDate(item.updated_at)}</span>}
      </Link>
    );
  };

  return (
    <section
      className={`s8-side${isChatPanel ? ' s8-side--chat' : ''}`}
      aria-label="工作列表"
      data-testid={isChatPanel ? 'chat-works' : undefined}
    >
      <div className="s8-side-head s8-side-head-row">
        <span>最近工作</span>
        {isChatPanel
          ? items.length > 0 && <Link className="s8-side-all" to="/tasks">全部工作（{items.length}）</Link>
          : (
            <button type="button" className="s8-side-new" onClick={() => navigate('/')} aria-label="新建任务">
              ＋ 新建任务
            </button>
          )}
      </div>
      {loading && items.length === 0 && <div className="s8-side-empty">读取中…</div>}
      {!loading && items.length === 0 && (
        <Link className="s8-side-empty" to="/">还没有工作，去新建</Link>
      )}
      {recent.map((item) => row(item))}
      {!isChatPanel && items.length > recent.length && (
        <Link className="s8-side-more" to="/tasks">查看更多（{items.length}）</Link>
      )}

      {groups.length > 0 && <div className="s8-side-head s8-side-head-gap">分组</div>}
      {groups.map((group) => {
        if (!isChatPanel) {
          return (
            <div className="s8-side-group" key={group.key}>
              <div className="s8-side-folder">
                <FolderIcon />
                <span>{group.label}</span>
              </div>
              {group.rows.slice(0, 2).map((item) => row(item, true))}
              {group.rows.length > 2 && (
                <Link className="s8-side-more is-nested" to="/tasks">查看更多（{group.rows.length}）</Link>
              )}
            </div>
          );
        }
        const open = Boolean(expandedGroups[group.key]);
        const rowsId = `s8-side-rows-${group.key}`;
        return (
          <div className={`s8-side-group${open ? ' is-open' : ''}`} key={group.key}>
            <button
              type="button"
              className="s8-side-folder is-collapsible"
              onClick={() => toggleGroup(group.key)}
              aria-expanded={open}
              aria-controls={open ? rowsId : undefined}
            >
              <FolderIcon />
              <span className="s8-side-folder-label">{group.label}</span>
              <span className="s8-side-folder-count">{group.rows.length}</span>
              <ChevronIcon />
            </button>
            {open && (
              <div className="s8-side-group-rows" id={rowsId}>
                {group.rows.slice(0, 2).map((item) => row(item, true))}
                {group.rows.length > 2 && (
                  <Link className="s8-side-more is-nested" to="/tasks">查看更多（{group.rows.length}）</Link>
                )}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}