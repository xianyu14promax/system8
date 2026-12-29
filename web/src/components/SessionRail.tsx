import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { TaskThreadItem } from '../lib/queries';
import { dedupeThreadsById, threadRelationLabel } from '../lib/workbuddy-closure';

export type SessionRailChat = {
  chat_id: string;
  title: string;
  relation?: string;
  relation_label?: string;
  parent_chat_id?: string;
  main_chat_id?: string;
  workspace_id?: string;
  session_state?: string;
  session_state_label?: string;
};

type SessionRailProps = {
  open: boolean;
  onToggle: () => void;
  activeChatId?: string;
  onNewChat: () => void;
  creating?: boolean;
  /** 当前工作里的会话（主会话 / 分支 / 单独聊） */
  workspaceChats?: SessionRailChat[];
  workspaceTitle?: string;
  /** 全部线程（任务 + 会话），按 id 去重；不再按标题去重 */
  threads: TaskThreadItem[];
  onOpenChat: (chatId: string) => void;
  onOpenThread: (item: TaskThreadItem) => void;
};

function threadChatIdOf(item: TaskThreadItem): string {
  return String(item.chat_id || item.conversation_id || item.id || '');
}

const MODULE_LINKS = [
  {
    to: '/',
    testid: 'wsx-module-link-tasks',
    label: '任务',
    icon: <><rect x="3" y="3" width="14" height="14" rx="3" /><path d="M7 8h6M7 12h4" /></>,
  },
  {
    to: '/data/knowledge',
    testid: 'wsx-module-link-knowledge',
    label: '资料',
    icon: <><path d="M4 3.5h8l4 4v9H4z" /><path d="M12 3.5v4h4M7 11h6M7 14h4" /></>,
  },
  {
    to: '/automation',
    testid: 'wsx-module-link-automation',
    label: '自动化',
    icon: <path d="M11 2.5L4 11h5l-1 6.5L15 9h-5z" />,
  },
  {
    to: '/models',
    testid: 'wsx-module-link-models',
    label: '连接',
    icon: <path d="M8.5 11.5l3-3M6.8 8.2l-2 2a2.8 2.8 0 004 4l2-2M13.2 11.8l2-2a2.8 2.8 0 00-4-4l-2 2" />,
  },
  {
    to: '/governance',
    testid: 'wsx-module-link-governance',
    label: '治理',
    icon: <><path d="M10 2.5l5.5 2.2v4.6c0 3.6-2.2 6.5-5.5 7.7-3.3-1.2-5.5-4.1-5.5-7.7V4.7z" /><path d="M7.5 10l1.8 1.8 3.4-3.6" /></>,
  },
];

export function SessionRail({
  open,
  onToggle,
  activeChatId = '',
  onNewChat,
  creating = false,
  workspaceChats = [],
  workspaceTitle = '',
  threads,
  onOpenChat,
  onOpenThread,
}: SessionRailProps) {
  // 全部会话：只按 id 去重（绝不按标题去重，两个都叫「新会话」也各是一条），不再截断条数
  const otherThreads = useMemo<TaskThreadItem[]>(() => {
    const others = dedupeThreadsById(threads, workspaceChats.map((item) => item.chat_id));
    return others.filter((item) => {
      const chatId = threadChatIdOf(item);
      return Boolean(chatId) && Boolean(String(item.title || '').trim());
    });
  }, [threads, workspaceChats]);

  const workspaceMainChatId = workspaceChats.find((item) => item.relation === 'main')?.chat_id || '';
  const relOfThread = (item: TaskThreadItem) => threadRelationLabel({
    kind: item.kind,
    thread_kind: item.thread_kind,
    workspace_id: item.workspace_id,
    relation: item.relation,
    chat_id: String(item.chat_id || item.conversation_id || item.id || ''),
    parent_chat_id: item.parent_chat_id,
    relation_label: item.relation_label,
    main_chat_id: workspaceMainChatId,
  });
  const relOfWorkspaceChat = (item: SessionRailChat) => threadRelationLabel({
    kind: 'work',
    relation: item.relation,
    relation_label: item.relation_label,
    workspace_id: item.workspace_id || 'current',
    chat_id: item.chat_id,
    parent_chat_id: item.parent_chat_id,
    main_chat_id: item.main_chat_id || workspaceMainChatId,
  });
  return (
    <aside className={`wsx-sessions${open ? '' : ' is-collapsed'}`} aria-label="会话列表" data-testid="session-rail">
      <div className="wsx-sessions-head">
        {open && <span className="wsx-sessions-title">System8</span>}
        <button
          type="button"
          className="wsx-sessions-toggle"
          data-testid="sessions-toggle"
          aria-label={open ? '收起会话列表' : '展开会话列表'}
          title={open ? '收起会话列表' : '展开会话列表'}
          onClick={onToggle}
        >
          {open ? '«' : '»'}
        </button>
      </div>
      {open && (
        <>
          <button
            type="button"
            className="wsx-btn wsx-new-chat-btn"
            data-testid="wsx-new-chat-btn"
            disabled={creating}
            onClick={onNewChat}
          >
            ＋ 新建会话
          </button>
          <nav className="wsx-module-links" aria-label="模块入口">
            {MODULE_LINKS.map((item) => (
              <Link key={item.testid} className="wsx-module-link" to={item.to} data-testid={item.testid} title={item.label}>
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{item.icon}</svg>
                <span>{item.label}</span>
              </Link>
            ))}
          </nav>
          <div className="wsx-sessions-list" data-testid="work-chat-switcher">
            {workspaceChats.length > 0 && (
              <>
                <div className="wsx-sessions-group">当前工作</div>
                {workspaceChats.map((item) => {
              const rel = relOfWorkspaceChat(item);
              const ownerHint = workspaceTitle ? ` · 所属工作：${workspaceTitle}` : '';
              return (
                <button
                  key={item.chat_id}
                  type="button"
                  className={`wsx-session-item${item.chat_id === activeChatId ? ' is-on' : ''}`}
                  data-testid={`wsx-session-item-${item.chat_id}`}
                  title={`${item.title} · ${rel}${ownerHint}${item.session_state_label ? ` · ${item.session_state_label}` : ''}`}
                  onClick={() => onOpenChat(item.chat_id)}
                >
                  {item.session_state === 'working' && <span className="wsx-session-dot" aria-hidden="true" />}
                  <span className="wsx-session-name">{item.title}</span>
                  <span className="wsx-session-rel" data-testid={`wsx-session-rel-${item.chat_id}`}>{rel}</span>
                </button>
              );
                })}
              </>
            )}
            <div className="wsx-sessions-group">全部会话{otherThreads.length > 0 ? `（${otherThreads.length}）` : ''}</div>
            {otherThreads.length === 0 && <div className="wsx-sessions-empty">没有别的会话</div>}
            {otherThreads.map((item) => {
              const chatId = threadChatIdOf(item);
              const rel = relOfThread(item);
              const ownerHint = item.workspace_title ? ` · 所属工作：${item.workspace_title}` : '';
              return (
                <button
                  key={`${item.kind}-${item.id}-${chatId}`}
                  type="button"
                  className={`wsx-session-item${chatId === activeChatId ? ' is-on' : ''}`}
                  data-testid={`wsx-recent-thread-${chatId}`}
                  title={`${item.title} · ${rel}${ownerHint}`}
                  onClick={() => onOpenThread(item)}
                >
                  {item.session_state === 'working' && <span className="wsx-session-dot" aria-hidden="true" />}
                  <span className="wsx-session-name">{item.title}</span>
                  <span className="wsx-session-rel" data-testid={`wsx-thread-rel-${chatId}`}>{rel}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </aside>
  );
}