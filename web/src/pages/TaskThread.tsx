import { useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ErrorState } from '../components/ui';
import { SessionRail } from '../components/SessionRail';
import { useCreateChatConversation, useThreadMeta, useThreads, type TaskThreadItem } from '../lib/queries';
import { useToast } from '../components/toast';
import { WorkSurface } from './WorkSurface';
import { ChatThread } from './Chat';

/**
 * 会话入口 /tasks/:id：
 * - 传 chat_ id：绑定在某个 Work 下就规范化到 /tasks/<wsId>?chat=<chatId>（保留其它 search 参数）；
 *   没有 Workspace 归属的纯会话直接用 SessionOnlySurface 渲染同一个 ChatThread，并复用工作面的左栏（同一套导航、会话列表）。
 * - 传 ws_ id：进入 WorkSurface（内部再按 ?chat= 选会话）。
 */
function SessionOnlySurface({ chatId }: { chatId: string }) {
  const navigate = useNavigate();
  const toast = useToast();
  const threadsQuery = useThreads();
  const createChat = useCreateChatConversation();
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => typeof window === 'undefined' || window.innerWidth >= 1100);
  useEffect(() => {
    document.body.classList.add('s8-session-view');
    return () => document.body.classList.remove('s8-session-view');
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(max-width: 1099px)');
    const onChange = () => setSidebarOpen(!media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const openThread = (item: TaskThreadItem) => {
    const target = item.chat_id || item.conversation_id || item.id;
    if (item.workspace_id) {
      navigate(`/tasks/${encodeURIComponent(item.workspace_id)}?chat=${encodeURIComponent(target)}`);
    } else {
      navigate(`/tasks/${encodeURIComponent(target)}`, { replace: true });
    }
    if (typeof window !== 'undefined' && window.innerWidth < 1100) setSidebarOpen(false);
  };
  const handleNewChat = async () => {
    if (createChat.isPending) return;
    try {
      const created = await createChat.mutateAsync({ mode: 'single', title: '新会话', chat_mode: 'craft' });
      navigate(`/tasks/${encodeURIComponent(created.id)}`);
      window.setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
      }, 300);
    } catch (error) {
      toast.push((error as { message?: string })?.message || '新建会话失败', 'error', '新建失败');
    }
  };
  const sidebarOpenBtn = (
    <button
      type="button"
      className="wsx-session-open"
      data-testid="sessions-toggle-open"
      aria-label="展开会话列表"
      title="展开会话列表"
      onClick={() => setSidebarOpen(true)}
    >
      ☰
    </button>
  );
  return (
    <div
      className={`wsx wsx--wb${sidebarOpen ? ' wsx--sessions-open' : ' is-sessions-collapsed'}`}
      data-testid="session-only-surface"
    >
      <SessionRail
        open={sidebarOpen}
        onToggle={() => setSidebarOpen((prev) => !prev)}
        activeChatId={chatId}
        onNewChat={() => void handleNewChat()}
        creating={createChat.isPending}
        threads={threadsQuery.data?.items ?? []}
        onOpenChat={(nextChatId) => {
          navigate(`/tasks/${encodeURIComponent(nextChatId)}`, { replace: true });
          if (typeof window !== 'undefined' && window.innerWidth < 1100) setSidebarOpen(false);
        }}
        onOpenThread={openThread}
      />
      <section className="wsx-main" aria-label="会话">
        <div className="wsx-chat-stage">
          <div className="chat-page is-task-thread" data-testid="session-only-chat" style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <section className="chat-main" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <ChatThread id={chatId} headerLead={sidebarOpen ? undefined : sidebarOpenBtn} />
            </section>
          </div>
        </div>
      </section>
    </div>
  );
}

export function TaskThread() {
  const { id = '' } = useParams();
  const location = useLocation();
  const meta = useThreadMeta(id);

  if (meta.isLoading) return <div className="page"><div className="wsx-state">正在打开会话…</div></div>;
  if (meta.isError || !meta.data) return <div className="page"><ErrorState error={meta.error} retry={() => void meta.refetch()} /></div>;

  const wsId = meta.data.workspace_id || '';
  if (wsId && wsId !== id) {
    const params = new URLSearchParams(location.search);
    if (meta.data.chat_id) params.set('chat', meta.data.chat_id);
    const qs = params.toString();
    return <Navigate to={`/tasks/${encodeURIComponent(wsId)}${qs ? `?${qs}` : ''}`} replace />;
  }
  if (!wsId) {
    // 纯会话：绝不再把 chat_ id 交给 useWorkspace 当工作查询
    return <SessionOnlySurface chatId={meta.data.chat_id || meta.data.conversation_id || id} />;
  }
  return <WorkSurface />;
}