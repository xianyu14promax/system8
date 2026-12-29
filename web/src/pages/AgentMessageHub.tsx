import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ErrorState, PageHead } from '../components/ui';
import { useToast } from '../components/toast';
import { useAgentMessages, useResendAgentCommand } from '../lib/queries';
import { ApiError } from '../lib/api';
import { formatDate, relativeTime } from '../lib/format';
import type { AgentMessageItem, AgentMessageKind } from '../lib/types';
import '../styles/messages.css';
import '../styles/agent-messages.css';

/* Agent 消息：把指令、交接、事件当成三个人的往来读。
   左栏是对话方（哪个 Agent / 平台），中间是往来记录，右侧是这一条本身。
   不铺 ID、幂等键、Payload、订阅指标；要查实现细节去工作协作页与审计。 */

const KIND_LABEL: Record<AgentMessageKind, string> = {
  command: '指令',
  handoff: '交接',
  event: '事件',
};

const PLATFORM_KEY = 'platform';
const INBOX_ALL = 'all';
const INBOX_ATTENTION = 'attention';

type Channel = {
  key: string;
  label: string;
  items: AgentMessageItem[];
  attention: number;
};

function needsAttention(item: AgentMessageItem) {
  return item.status === 'pending' || item.status === 'failed';
}

function channelOf(item: AgentMessageItem) {
  if (item.recipient.type === 'agent') {
    const key = item.recipient.id || item.recipient.name;
    return { key: `agent:${key}`, label: item.recipient.name || 'Agent' };
  }
  if (item.sender.type === 'agent' && item.kind === 'event') {
    const key = item.sender.id || item.sender.name;
    return { key: `agent:${key}`, label: item.sender.name || 'Agent' };
  }
  return { key: PLATFORM_KEY, label: '平台' };
}

function partiesOf(item: AgentMessageItem) {
  if (item.recipient.type === 'workspace') return item.sender.name;
  return `${item.sender.name} → ${item.recipient.name}`;
}

function initialOf(name: string) {
  return (name || '?').trim().slice(0, 1).toUpperCase();
}

function failureReason(raw: string) {
  const text = raw.trim();
  if (!text) return '';
  if (/[\u4e00-\u9fa5]/.test(text)) return text;
  const known: Record<string, string> = {
    'agent offline': 'Agent 离线',
    'resent by user': '手动重新投递',
    timeout: '等待超时',
    expired: '已过期',
  };
  return known[text.toLowerCase()] ?? '投递未成功';
}

function bodyOf(item: AgentMessageItem) {
  const payload = item.payload ?? {};
  const note = typeof payload.note === 'string' ? payload.note.trim() : '';
  if (note && note !== item.summary) return note;
  return '';
}

function errorMessage(err: unknown, fallback: string) {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error ? err.message : fallback;
}

function sourceOf(item: AgentMessageItem) {
  if (item.workspace_id) return { to: `/tasks/${encodeURIComponent(item.workspace_id)}?tab=collab`, label: '打开工作' };
  return { to: '/audit', label: '查看审计' };
}

function ChannelList({
  channels,
  attention,
  view,
  onPick,
}: {
  channels: Channel[];
  attention: number;
  view: string;
  onPick: (next: string) => void;
}) {
  const agentChannels = channels.filter((channel) => channel.key !== PLATFORM_KEY);
  const platform = channels.find((channel) => channel.key === PLATFORM_KEY);
  const item = (key: string, label: string, badge = 0) => (
    <button
      key={key}
      type="button"
      className={`mh-nav-item${view === key ? ' is-on' : ''}`}
      aria-pressed={view === key}
      onClick={() => onPick(key)}
      data-testid={`agent-messages-channel-${key}`}
    >
      <span className="amh-nav-label">{label}</span>
      <span className="mh-nav-tail">
        {badge > 0 && <span className="mh-nav-badge">{badge}</span>}
      </span>
    </button>
  );

  return (
    <aside className="mh-nav" aria-label="对话">
      <div className="mh-nav-group">
        <div className="mh-nav-heading">收件箱</div>
        {item(INBOX_ALL, '全部消息')}
        {item(INBOX_ATTENTION, '待处理', attention)}
      </div>

      <div className="mh-nav-group">
        <div className="mh-nav-heading">对话</div>
        {agentChannels.length === 0 && <span className="amh-nav-empty">还没有 Agent 来信</span>}
        {agentChannels.map((channel) => item(channel.key, channel.label, channel.attention))}
      </div>

      {platform && (
        <div className="mh-nav-group">
          <div className="mh-nav-heading">系统</div>
          {item(platform.key, '平台', platform.attention)}
        </div>
      )}
    </aside>
  );
}

function MessageRow({ item, active, onOpen }: { item: AgentMessageItem; active: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      role="listitem"
      className={`mh-row${active ? ' is-active' : ''}`}
      onClick={onOpen}
      data-testid={`agent-message-row-${item.kind}`}
      data-message-id={item.id}
      aria-current={active ? 'true' : undefined}
    >
      <span className="mh-row-line">
        <span className="amh-kind">{KIND_LABEL[item.kind]}</span>
        {needsAttention(item) && (
          <span className={`amh-flag amh-flag--${item.status}`}>{item.status_label}</span>
        )}
        <time className="mh-row-time" dateTime={item.created_at}>{relativeTime(item.created_at)}</time>
      </span>
      <span className="mh-row-title">{item.summary || item.title}</span>
      <span className="mh-row-meta">{partiesOf(item)}</span>
    </button>
  );
}

function Detail({
  item,
  busy,
  onResend,
}: {
  item: AgentMessageItem | null;
  busy: boolean;
  onResend: (item: AgentMessageItem) => void;
}) {
  if (!item) {
    return (
      <section className="mh-detail" aria-label="消息内容">
        <div className="mh-detail-empty">从左侧选一条消息</div>
      </section>
    );
  }
  const source = sourceOf(item);
  const body = bodyOf(item);
  return (
    <section className="mh-detail" aria-label="消息内容" data-testid="agent-message-detail">
      <header className="mh-detail-head">
        <div className="mh-detail-tags">
          <span className="amh-kind">{KIND_LABEL[item.kind]}</span>
          <span className={`amh-flag amh-flag--${item.status}`}>{item.status_label}</span>
          <time className="mh-detail-time" dateTime={item.created_at}>{formatDate(item.created_at)}</time>
        </div>
        <h2 className="mh-detail-title">{item.summary || item.title}</h2>
        <div className="mh-detail-meta">
          <span className="mh-avatar" aria-hidden="true">{initialOf(item.sender.name)}</span>
          <span className="mh-from-to">
            <strong>{item.sender.name}</strong>
            <span className="mh-arrow" aria-hidden="true">→</span>
            <span>{item.recipient.type === 'workspace' ? item.workspace_title || '本工作' : item.recipient.name}</span>
          </span>
          {item.workspace_id && item.workspace_title && (
            <Link className="mh-work-link" to={source.to}>{item.workspace_title} ↗</Link>
          )}
        </div>
      </header>

      <div className="mh-detail-body">
        {body && <p className="amh-body">{body}</p>}
        {item.status === 'failed' && item.last_error && (
          <p className="amh-note amh-note--alert">最近一次失败：{failureReason(item.last_error)}</p>
        )}
        {item.status === 'pending' && item.expires_at && (
          <p className="amh-note">有效期至 {formatDate(item.expires_at)}，到期未确认会自动置为已过期。</p>
        )}
      </div>

      <footer className="mh-detail-foot">
        <div className="mh-detail-actions">
          {item.can_resend && (
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              disabled={busy}
              onClick={() => onResend(item)}
              data-testid="agent-message-resend"
            >
              {busy ? '重发中…' : '重新投递'}
            </button>
          )}
          <Link className="btn btn-quiet btn-sm" to={source.to} data-testid="agent-message-open-source">
            {source.label}
          </Link>
        </div>
      </footer>
    </section>
  );
}

export function AgentMessageHubPage({ embedded = false, bare = false }: { embedded?: boolean; bare?: boolean } = {}) {
  const [view, setView] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [keyword, setKeyword] = useState('');
  const query = useAgentMessages();
  const resend = useResendAgentCommand();
  const toast = useToast();

  const items = query.data?.items ?? [];

  const channels = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const item of items) {
      const { key, label } = channelOf(item);
      const channel = map.get(key) ?? { key, label, items: [], attention: 0 };
      channel.items.push(item);
      if (needsAttention(item)) channel.attention += 1;
      map.set(key, channel);
    }
    return [...map.values()].sort((a, b) => {
      if (a.key === PLATFORM_KEY) return 1;
      if (b.key === PLATFORM_KEY) return -1;
      return Date.parse(b.items[0]?.created_at ?? '') - Date.parse(a.items[0]?.created_at ?? '');
    });
  }, [items]);

  const attention = items.filter(needsAttention).length;
  const activeView = view || INBOX_ALL;
  const activeChannel = channels.find((channel) => channel.key === activeView);

  const inView = useMemo(() => {
    if (activeView === INBOX_ALL) return items;
    if (activeView === INBOX_ATTENTION) return items.filter(needsAttention);
    return activeChannel?.items ?? [];
  }, [activeView, activeChannel, items]);

  const keywordText = keyword.trim();
  const visible = useMemo(() => {
    if (!keywordText) return inView;
    const needle = keywordText.toLowerCase();
    return inView.filter((item) => {
      const hay = [item.summary, item.title, item.sender.name, item.recipient.name, item.workspace_title]
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [inView, keywordText]);

  const selected = visible.find((item) => item.id === selectedId) ?? visible[0] ?? null;

  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id);
  }, [selected, selectedId]);

  const pickChannel = (next: string) => {
    setView(next === INBOX_ALL ? '' : next);
    setSelectedId('');
    setKeyword('');
  };

  const handleResend = (item: AgentMessageItem) => {
    if (!item.workspace_id) return;
    resend.mutate(
      { workspaceId: item.workspace_id, commandId: item.id },
      {
        onSuccess: () => toast.push('已重新投递', 'ok', 'Agent 消息'),
        onError: (err) => toast.push(errorMessage(err, '重新投递失败'), 'error'),
      },
    );
  };

  const viewTitle = activeView === INBOX_ALL
    ? '全部消息'
    : activeView === INBOX_ATTENTION
      ? '待处理'
      : activeChannel?.label ?? '全部消息';

  if (bare) {
    return (
      <div data-testid="agents-bare">
        <div className="hh-inbox">
          {query.isLoading && <div className="mh-state">加载中…</div>}
          {!query.isLoading && query.isError && <div className="mh-state mh-state--error"><ErrorState error={query.error} retry={() => void query.refetch()} /></div>}
          {!query.isLoading && !query.isError && visible.length === 0 && (
            <div className="mh-state mh-empty"><span>这里还没有 Agent 消息</span></div>
          )}
          {!query.isLoading && !query.isError && visible.length > 0 && (
            <div className="mh-rows" role="list" aria-label="Agent 消息列表">
              {visible.map((item) => (
                <MessageRow
                  key={item.id}
                  item={item}
                  active={selected?.id === item.id}
                  onOpen={() => setSelectedId(item.id)}
                />
              ))}
            </div>
          )}
        </div>
        {selected && (
          <div className="hh-inbox" style={{ marginTop: 12 }}>
            <Detail item={selected} busy={resend.isPending} onResend={handleResend} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mh-page">
      {!embedded && (
        <PageHead
          title="Agent 消息"
        />
      )}

      <div className="mh-shell">
        <ChannelList
          channels={channels}
          attention={attention}
          view={activeView}
          onPick={pickChannel}
        />

        <section className="mh-list" aria-label="消息列表">
          <div className="mh-list-head">
            <div className="mh-list-title-row">
              <h2 className="mh-list-title">{viewTitle}</h2>
            </div>
            <div className="mh-search-wrap">
              <input
                className="input mh-search"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索消息、Agent、工作"
                aria-label="搜索 Agent 消息"
                data-testid="agent-messages-search"
              />
            </div>
          </div>

          {query.isLoading && <div className="mh-state">加载中…</div>}
          {!query.isLoading && query.isError && (
            <div className="mh-state mh-state--error"><ErrorState error={query.error} retry={() => void query.refetch()} /></div>
          )}
          {!query.isLoading && !query.isError && visible.length === 0 && (
            <div className="mh-state mh-empty">
              <span>{keywordText ? '没有匹配的消息' : activeView === INBOX_ATTENTION ? '没有待处理的消息' : '这里没有消息'}</span>
            </div>
          )}
          {!query.isLoading && !query.isError && visible.length > 0 && (
            <div className="mh-rows" role="list" aria-label={viewTitle}>
              {visible.map((item) => (
                <MessageRow
                  key={item.id}
                  item={item}
                  active={selected?.id === item.id}
                  onOpen={() => setSelectedId(item.id)}
                />
              ))}
            </div>
          )}
        </section>

        <Detail item={selected} busy={resend.isPending} onResend={handleResend} />
      </div>
    </div>
  );
}