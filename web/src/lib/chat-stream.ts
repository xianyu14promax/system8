import { ApiError } from './api';
import type { ChatConversationSummary, ChatMessage } from './queries';

export type ChatPart =
  | { type: 'thinking'; id: string; text: string; at?: string }
  | { type: 'text'; id: string; text: string; at?: string }
  | { type: 'tool'; id: string; tool?: string; label: string; detail?: string; status?: string; at?: string };

export type ChatStreamHandlers = {
  onUserMessage?: (message: ChatMessage, title: string) => void;
  onMessageStart?: (message: ChatMessage) => void;
  onDelta?: (messageId: string, delta: string) => void;
  onActivity?: (messageId: string, activity: NonNullable<ChatMessage['activities']>[number]) => void;
  onPart?: (messageId: string, part: ChatPart) => void;
  onMemberStatus?: (memberId: string, running: boolean, activity: string) => void;
  onMessageDone?: (message: ChatMessage) => void;
  onTurnDone?: (conversation: ChatConversationSummary) => void;
  /** 服务端排队队列变化（入队 / 开始执行 / 取消 / 清空），字段与 pendingQueueItems() 一致 */
  onQueueUpdated?: (queue: Array<{ message_id: string; content: string; author_name?: string; created_at?: string }>) => void;
  /** 会话属性变化（目前是工作模式 chat_mode 被别的客户端切了） */
  onConversationUpdated?: (patch: { conversation_id?: string; chat_mode?: 'craft' | 'plan' | 'ask'; chat_mode_label?: string; title?: string }) => void;
};

/**
 * 发送一条消息并读取服务端 SSE 流。
 * 事件：user_message / message_start / delta / message_done / turn_done
 */
export async function streamChatTurn(
  conversationId: string,
  body: { content: string; mentions?: string[]; input_refs?: string[]; skill_refs?: string[]; quotes?: Array<{ text: string; note?: string; label?: string }> },
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'x-system8-request': '1',
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let payload: { error?: { code?: string; message?: string } } | null = null;
    try { payload = await response.json(); } catch { payload = null; }
    const error = payload?.error;
    if (response.status === 401 && error?.code === 'SESSION_INVALID') window.dispatchEvent(new Event('s8:unauth'));
    throw new ApiError(response.status, error?.code ?? `HTTP_${response.status}`, error?.message ?? `发送失败（${response.status}）`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('浏览器不支持读取流式回复');
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (block: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(dataLines.join('\n')); } catch { return; }
    if (eventName === 'user_message') {
      handlers.onUserMessage?.(payload.message as ChatMessage, String(payload.title ?? ''));
    } else if (eventName === 'message_start') {
      handlers.onMessageStart?.(payload.message as ChatMessage);
    } else if (eventName === 'delta') {
      handlers.onDelta?.(String(payload.message_id ?? ''), String(payload.delta ?? ''));
    } else if (eventName === 'activity') {
      handlers.onActivity?.(String(payload.message_id ?? ''), payload.activity as NonNullable<ChatMessage['activities']>[number]);
    } else if (eventName === 'part') {
      handlers.onPart?.(String(payload.message_id ?? ''), payload.part as ChatPart);
    } else if (eventName === 'member_status') {
      handlers.onMemberStatus?.(String(payload.member_id ?? ''), Boolean(payload.running), String(payload.activity ?? ''));
    } else if (eventName === 'message_done') {
      handlers.onMessageDone?.(payload.message as ChatMessage);
    } else if (eventName === 'turn_done') {
      handlers.onTurnDone?.(payload.conversation as ChatConversationSummary);
    } else if (eventName === 'queue_updated') {
      handlers.onQueueUpdated?.(Array.isArray(payload.queue) ? (payload.queue as Array<{ message_id: string; content: string; author_name?: string; created_at?: string }>) : []);
    } else if (eventName === 'conversation_updated') {
      handlers.onConversationUpdated?.(payload as { conversation_id?: string; chat_mode?: 'craft' | 'plan' | 'ask'; chat_mode_label?: string; title?: string });
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (block.trim()) dispatch(block);
        boundary = buffer.indexOf('\n\n');
      }
      // 兼容 \r\n\r\n
      if (buffer.includes('\r\n\r\n')) {
        const parts = buffer.split('\r\n\r\n');
        buffer = parts.pop() ?? '';
        for (const block of parts) if (block.trim()) dispatch(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatch(buffer);
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') {
      throw Object.assign(new Error('已停止生成'), { name: 'AbortError' });
    }
    throw error;
  }
}