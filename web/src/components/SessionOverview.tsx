import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useChatConversation, type TaskThreadItem, type ChatMessage } from '../lib/queries';
import { useToast } from './toast';
import { relativeTime, formatDate } from '../lib/format';

/** 统一会话总览：按会话状态分组（等你回 / 在干 / 最近），支持 Peek 内联偷看一眼直接回。 */

function hrefOf(item: TaskThreadItem): string {
  const chatId = item.chat_id || item.conversation_id || item.id;
  if (item.workspace_id) return `/tasks/${encodeURIComponent(item.workspace_id)}?chat=${encodeURIComponent(chatId)}`;
  return `/tasks/${encodeURIComponent(chatId)}`;
}

function sortAt(item: TaskThreadItem): string {
  return String(item.last_message_at || item.updated_at || item.created_at || '');
}

function previewOf(item: TaskThreadItem): string {
  return item.activity_summary || item.last_message_preview || '还没有消息';
}

async function sendToConversation(chatId: string, content: string): Promise<void> {
  const res = await fetch(`/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) {
    let message = `发送失败（${res.status}）`;
    try {
      const payload = await res.json() as { error?: { message?: string } };
      message = payload?.error?.message || message;
    } catch { /* ignore */ }
    throw new Error(message);
  }
  // 不等后台跑完：读掉首个事件后释放连接，执行在服务端继续
  try {
    const reader = res.body?.getReader();
    if (reader) {
      await reader.read();
      await reader.cancel();
    }
  } catch { /* 连接释放不影响服务端执行 */ }
}

function keyMessage(messages: ChatMessage[]): { label: string; text: string } | null {
  const pendingApproval = [...messages].reverse().find((m) => m.role === 'notice' && m.meta?.kind === 'approval' && m.meta?.status === 'pending');
  if (pendingApproval) {
    return { label: `${String(pendingApproval.meta?.agent_name || 'Agent')} 等你确认`, text: String(pendingApproval.meta?.summary || pendingApproval.content || '') };
  }
  const assistant = [...messages].reverse().find((m) => (m.role === 'assistant' || m.role === 'notice' || m.role === 'user') && String(m.content || '').trim());
  if (!assistant) return null;
  const who = assistant.role === 'user' ? '你' : (assistant.author_name || (assistant.role === 'assistant' ? 'Agent' : ''));
  return { label: who, text: String(assistant.content).replace(/\s+/g, ' ').trim() };
}

function PeekPanel({ item, onClose }: { item: TaskThreadItem; onClose: () => void }) {
  const chatId = item.chat_id || item.conversation_id || item.id;
  const detail = useChatConversation(chatId, { refetchInterval: 2000 });
  const toast = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const messages = detail.data?.messages ?? [];
  const key = keyMessage(messages);
  const lastTwo = messages.slice(-2);

  const submit = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await sendToConversation(chatId, text);
      setDraft('');
      toast.push('已发到这条会话，后台会继续处理。', 'ok', '已回复');
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      window.setTimeout(() => { void detail.refetch(); }, 500);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '发送失败', 'error', '发送失败');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="so-peek" data-testid={`session-peek-panel-${chatId}`}>
      <div className="so-peek-head">
        <span>偷看一眼</span>
        <button type="button" className="so-peek-link" onClick={onClose}>收起</button>
      </div>
      {detail.isLoading && <div className="so-peek-empty">正在读取…</div>}
      {!detail.isLoading && !key && <div className="so-peek-empty">这条会话还没有可看的消息。</div>}
      {key && (
        <div className={`so-peek-key${expanded ? ' is-open' : ''}`} data-testid="session-peek-key">
          <b>{key.label}：</b>
          <span>{key.text}</span>
          {key.text.length > 80 && (
            <button type="button" className="so-peek-link" onClick={() => setExpanded((prev) => !prev)}>{expanded ? '收起' : '展开'}</button>
          )}
        </div>
      )}
      {lastTwo.length > 0 && (
        <ul className="so-peek-msgs" data-testid="session-peek-msgs">
          {lastTwo.map((m) => (
            <li key={m.id} className={`so-peek-msg so-peek-msg--${m.role}`}>
              <span className="so-peek-who">{m.role === 'user' ? (m.author_name || '你') : (m.author_name || '系统')}</span>
              <span className="so-peek-text">{String(m.content || '').replace(/\s+/g, ' ').slice(0, 160)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="so-peek-reply">
        <input
          className="so-peek-input"
          data-testid={`session-peek-input-${chatId}`}
          value={draft}
          placeholder={(detail.data?.members?.length ?? 0) > 1 ? '回一句，@名字 可指定成员…' : '回一句直接发到这条会话…'}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <button type="button" className="btn btn-sm btn-primary" data-testid={`session-peek-send-${chatId}`} disabled={sending || !draft.trim()} onClick={() => void submit()}>
          {sending ? '发送中…' : '发送'}
        </button>
      </div>
      <div className="so-peek-foot">
        <Link className="so-peek-link" to={hrefOf(item)} data-testid="session-peek-enter">进入会话 →</Link>
      </div>
    </div>
  );
}

function SessionRow({ item, peekChatId, setPeekChatId }: { item: TaskThreadItem; peekChatId: string; setPeekChatId: (id: string) => void }) {
  const chatId = item.chat_id || item.conversation_id || item.id;
  const at = item.last_message_at || item.updated_at || item.created_at;
  const state = item.session_state || 'idle';
  const peekOpen = peekChatId === chatId;
  return (
    <div className={`so-row-wrap${peekOpen ? ' is-peek-open' : ''}`} data-testid="session-row" data-chat-id={chatId} data-state={state}>
      <div className="so-row">
        <Link className="so-row-link" to={hrefOf(item)} data-testid={`session-open-${chatId}`} title={item.title}>
          <span className={`so-state-dot so-state-dot--${state}`} aria-hidden="true" />
          <span className="so-main">
            <span className="so-title-line">
              <span className="so-title">{item.title}</span>
              <span className="so-state-text" data-testid="session-state-label">{item.session_state_label || '闲着'}</span>
            </span>
            <span className="so-sub">{previewOf(item)}</span>
          </span>
          <span className="so-time" title={formatDate(at)}>{relativeTime(at)}</span>
        </Link>
        <button
          type="button"
          className={`so-peek-btn${peekOpen ? ' is-on' : ''}`}
          data-testid={`session-peek-btn-${chatId}`}
          aria-label="快速查看并回复"
          title="快速查看并回复"
          onClick={() => setPeekChatId(peekOpen ? '' : chatId)}
        >
          ⋯
        </button>
      </div>
      {peekOpen && <PeekPanel item={item} onClose={() => setPeekChatId('')} />}
    </div>
  );
}

export function SessionGroupedList({ items, emptyText = '还没有会话。' }: { items: TaskThreadItem[]; emptyText?: string }) {
  const [peekChatId, setPeekChatId] = useState('');
  const groups = useMemo(() => {
    const needs = items.filter((item) => item.session_state === 'needs_input');
    const working = items.filter((item) => item.session_state === 'working');
    const rest = items
      .filter((item) => item.session_state !== 'needs_input' && item.session_state !== 'working')
      .sort((a, b) => sortAt(b).localeCompare(sortAt(a)));
    return [
      { key: 'needs_input', title: '等你回', items: needs },
      { key: 'working', title: '在干', items: working },
      { key: 'recent', title: '最近', items: rest },
    ].filter((group) => group.items.length > 0);
  }, [items]);

  if (items.length === 0) return <div className="so-empty">{emptyText}</div>;

  return (
    <div className="so-list" data-testid="session-overview-list">
      {groups.map((group) => (
        <section key={group.key} className="so-group" data-testid={`session-group-${group.key}`}>
          <div className="so-group-head">
            <span>{group.title}</span>
            <span className="so-group-count">{group.items.length}</span>
          </div>
          {group.items.map((item) => (
            <SessionRow key={item.chat_id || item.id} item={item} peekChatId={peekChatId} setPeekChatId={setPeekChatId} />
          ))}
        </section>
      ))}
    </div>
  );
}
