import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Dialog } from '../components/overlays';
import { ErrorState, PageHead } from '../components/ui';
import { useToast } from '../components/toast';
import {
  useHubMessages,
  useHubSummary,
  useMarkAllHubMessagesRead,
  useMarkHubMessageRead,
  useSendHubMessage,
  useSession,
  useTeamMembers,
} from '../lib/queries';
import { ApiError } from '../lib/api';
import { formatDate, relativeTime, teamName } from '../lib/format';
import type { HubMessage, HubMessageChannel } from '../lib/types';
import '../styles/messages.css';

/* 消息中台：先分「要你处理 / 只需知道」，再看渠道与阅读区。
   收件箱聚合通知 / 工作对话 / 交接 / 指令 / 质量告警 / 系统事件；
   已读状态按当前身份落在服务端，不依赖浏览器本地快照。 */

const CHANNEL_ORDER: HubMessageChannel[] = ['notice', 'conversation', 'handoff', 'command', 'alert', 'event'];
const MESSAGE_CHANNELS: HubMessageChannel[] = ['notice', 'conversation', 'handoff', 'command'];
const SIGNAL_CHANNELS: HubMessageChannel[] = ['alert', 'event'];

const CHANNEL_META: Record<HubMessageChannel, { label: string; tone: string }> = {
  notice: { label: '通知', tone: 'blue' },
  conversation: { label: '工作对话', tone: 'slate' },
  handoff: { label: '交接', tone: 'amber' },
  command: { label: '指令', tone: 'cyan' },
  alert: { label: '质量告警', tone: 'red' },
  event: { label: '系统事件', tone: 'gray' },
};

const VIEW_LABEL: Record<string, string> = {
  all: '全部消息',
  action: '要你处理',
  unread: '未读',
  sent: '已发送',
  notice: '通知',
  conversation: '工作对话',
  handoff: '交接',
  command: '指令',
  alert: '质量告警',
  event: '系统事件',
};

function isChannelView(view: string): view is HubMessageChannel {
  return (CHANNEL_ORDER as string[]).includes(view);
}

function initialOf(name: string) {
  return (name || '?').trim().slice(0, 1).toUpperCase();
}

function errorMessage(err: unknown, fallback: string) {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error ? err.message : fallback;
}

function linkLabelFor(item: HubMessage) {
  if (item.channel === 'alert') return '打开数据中台';
  if (item.channel === 'event') {
    if (item.link.startsWith('/identity')) return '查看身份与令牌';
    if (item.link.startsWith('/agents')) return '查看客户端连接';
    if (item.link.startsWith('/collab/contracts')) return '查看合同';
    if (item.link.startsWith('/collab/parties')) return '查看关系方';
    if (item.link.startsWith('/audit')) return '查看审计日志';
    return '打开工作';
  }
  if (item.channel === 'handoff' || item.channel === 'command') return '打开工作协作';
  return '打开工作';
}

function ChannelChip({ channel }: { channel: HubMessageChannel }) {
  const meta = CHANNEL_META[channel];
  return <span className={`mh-chip mh-chip--${meta.tone}`}>{meta.label}</span>;
}

function MessageRow({
  item,
  active,
  onOpen,
}: {
  item: HubMessage;
  active: boolean;
  onOpen: () => void;
}) {
  const unread = !item.read && !item.is_sent;
  return (
    <button
      type="button"
      role="listitem"
      className={`mh-row${active ? ' is-active' : ''}${unread ? ' is-unread' : ''}`}
      onClick={onOpen}
      data-testid={`message-row-${item.channel}`}
      data-message-id={item.id}
      aria-current={active ? 'true' : undefined}
    >
      <span className="mh-row-line">
        <ChannelChip channel={item.channel} />
        {item.bucket === 'action' && !item.is_sent && <span className="mh-tag mh-tag--high">待处理</span>}
        {item.priority === 'high' && item.bucket !== 'action' && <span className="mh-tag mh-tag--high">重要</span>}
        {unread && <span className="mh-unread-dot" aria-label="未读" />}
        <time className="mh-row-time" dateTime={item.created_at}>{relativeTime(item.created_at)}</time>
      </span>
      <span className="mh-row-title">{item.title}</span>
      <span className="mh-row-body">{item.body}</span>
      <span className="mh-row-meta">
        {item.is_sent
          ? `发给 ${item.recipient.name}${typeof item.read_count === 'number' && item.read_count > 0 ? ` · 已读 ${item.read_count}` : ''}`
          : `${item.sender.name} → ${item.recipient.name}`}
      </span>
    </button>
  );
}

function Detail({
  item,
  busy,
  onToggleRead,
}: {
  item: HubMessage | null;
  busy: boolean;
  onToggleRead: (item: HubMessage) => void;
}) {
  if (!item) {
    return (
      <section className="mh-detail" aria-label="消息内容">
        <div className="mh-detail-empty">从左侧选一条消息</div>
      </section>
    );
  }
  const hasFooter = !item.is_sent || Boolean(item.link);
  return (
    <section className="mh-detail" aria-label="消息内容" data-testid="message-detail">
      <header className="mh-detail-head">
        <div className="mh-detail-tags">
          <ChannelChip channel={item.channel} />
          {item.bucket === 'action' && !item.is_sent && <span className="mh-tag mh-tag--high">要你处理</span>}
          {item.priority === 'high' && item.bucket !== 'action' && <span className="mh-tag mh-tag--high">重要</span>}
          {item.state && <span className="mh-tag">{item.state}</span>}
          {item.is_sent && <span className="mh-tag">已发送</span>}
          <time className="mh-detail-time" dateTime={item.created_at}>{formatDate(item.created_at)}</time>
        </div>
        <h2 className="mh-detail-title">{item.title}</h2>
        <div className="mh-detail-meta">
          <span className="mh-avatar" aria-hidden="true">{initialOf(item.sender.name)}</span>
          <span className="mh-from-to">
            <strong>{item.sender.name}</strong>
            <span className="mh-arrow" aria-hidden="true">→</span>
            <span>{item.recipient.name}</span>
          </span>
          {item.workspace_id && item.workspace_title && (
            <Link className="mh-work-link" to={item.link || `/tasks/${item.workspace_id}`}>
              {item.workspace_title} ↗
            </Link>
          )}
          {item.is_sent && item.recipient.type === 'person' && (
            <span className="mh-read-stat">{item.read_count && item.read_count > 0 ? '对方已读' : '对方未读'}</span>
          )}
        </div>
      </header>
      <div className="mh-detail-body" data-testid="message-detail-body">{item.body}</div>
      {hasFooter && (
        <footer className="mh-detail-foot">
          <div className="mh-detail-actions">
            {!item.is_sent && (
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                disabled={busy}
                onClick={() => onToggleRead(item)}
                data-testid="message-toggle-read"
              >
                {item.read ? '标为未读' : '标为已读'}
              </button>
            )}
            {item.link && item.channel !== 'conversation' && (
              <Link
                className={`btn btn-sm${item.bucket === 'action' && !item.is_sent ? '' : ' btn-quiet'}`}
                to={item.link}
                data-testid="message-open-source"
              >
                {item.bucket === 'action' && item.action_label ? item.action_label : linkLabelFor(item)}
              </Link>
            )}
          </div>
          {item.is_sent && item.recipient.type !== 'person' && (
            <span className="mh-foot-note">
              {typeof item.read_count === 'number' && item.read_count > 0 ? `已读 ${item.read_count} 人` : '尚未有人读取'}
            </span>
          )}
        </footer>
      )}
    </section>
  );
}

function ComposeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const directory = useTeamMembers();
  const session = useSession();
  const toast = useToast();
  const send = useSendHubMessage();
  const canPublish = (session.data?.identity.scopes ?? []).includes('capability:publish');

  const members = directory.data?.items ?? [];
  const teams = directory.data?.teams ?? [];
  const current = directory.data?.current ?? null;
  const others = useMemo(() => members.filter((member) => !member.is_self), [members]);
  const allowedTeams = useMemo(
    () => (canPublish ? teams : teams.filter((team) => team.key === current?.team)),
    [canPublish, teams, current?.team],
  );
  const canCompany = canPublish;

  const [kind, setKind] = useState<'notice' | 'task'>('notice');
  const [recipientType, setRecipientType] = useState<'person' | 'team' | 'company'>('person');
  const [recipientId, setRecipientId] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<'normal' | 'high'>('normal');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setKind('notice');
    setRecipientType('person');
    setTitle('');
    setBody('');
    setPriority('normal');
    setError('');
    setRecipientId('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (recipientType === 'person' && !others.some((member) => member.id === recipientId)) {
      setRecipientId(others[0]?.id ?? '');
    }
    if (recipientType === 'team' && !allowedTeams.some((team) => team.key === recipientId)) {
      setRecipientId(allowedTeams[0]?.key ?? '');
    }
    if (recipientType === 'company') {
      setRecipientId('');
    }
  }, [open, recipientType, recipientId, others, allowedTeams]);

  const pickRecipientType = (next: 'person' | 'team' | 'company') => {
    setRecipientType(next);
    setRecipientId(next === 'person' ? (others[0]?.id ?? '') : next === 'team' ? (allowedTeams[0]?.key ?? '') : '');
    setError('');
  };

  const submit = async () => {
    const cleanTitle = title.trim();
    const cleanBody = body.trim();
    if (!cleanTitle) { setError('标题不能为空'); return; }
    if (!cleanBody) { setError('正文不能为空'); return; }
    if (recipientType !== 'company' && !recipientId) { setError('请选择接收对象'); return; }
    setError('');
    try {
      const result = await send.mutateAsync({
        kind,
        title: cleanTitle,
        body: cleanBody,
        recipient_type: recipientType,
        ...(recipientType === 'company' ? {} : { recipient_id: recipientId }),
        priority,
      });
      toast.push(`已发送给 ${result.recipient_name}`, 'ok', '消息中台');
      onClose();
    } catch (err) {
      setError(errorMessage(err, '发送失败'));
    }
  };

  return (
    <Dialog
      open={open}
      title="发送消息"
      kicker="消息中台"
      onClose={onClose}
      className="mh-compose-dialog"
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={send.isPending}>取消</button>
          <button type="button" className="btn" onClick={() => void submit()} disabled={send.isPending} data-testid="compose-submit">
            {send.isPending ? '发送中…' : '发送'}
          </button>
        </>
      )}
    >
      <div className="mh-compose-form">
        {error && <div className="mh-form-error" role="alert" data-testid="compose-error">{error}</div>}
        <div className="mh-compose-row">
          <div className="field">
            <span className="field-label">类型</span>
            <div className="mh-seg" role="group" aria-label="消息类型">
              <button type="button" className={kind === 'notice' ? 'is-on' : ''} aria-pressed={kind === 'notice'} onClick={() => setKind('notice')}>通知</button>
              <button type="button" className={kind === 'task' ? 'is-on' : ''} aria-pressed={kind === 'task'} onClick={() => setKind('task')}>任务</button>
            </div>
          </div>
          <div className="field">
            <span className="field-label">接收范围</span>
            <div className="mh-seg" role="group" aria-label="接收范围">
              <button type="button" className={recipientType === 'person' ? 'is-on' : ''} aria-pressed={recipientType === 'person'} onClick={() => pickRecipientType('person')} data-testid="compose-recipient-person">成员</button>
              <button type="button" className={recipientType === 'team' ? 'is-on' : ''} aria-pressed={recipientType === 'team'} onClick={() => pickRecipientType('team')} data-testid="compose-recipient-team">团队</button>
              {canCompany && (
                <button type="button" className={recipientType === 'company' ? 'is-on' : ''} aria-pressed={recipientType === 'company'} onClick={() => pickRecipientType('company')} data-testid="compose-recipient-company">全员</button>
              )}
            </div>
          </div>
        </div>

        <div className="field">
          <span className="field-label">发给</span>
          {recipientType === 'person' && (
            <select
              className="select"
              value={recipientId}
              onChange={(event) => setRecipientId(event.target.value)}
              data-testid="compose-recipient-select"
            >
              {others.length === 0 && <option value="">暂无可选成员</option>}
              {others.map((member) => (
                <option key={member.id} value={member.id}>{member.name} · {teamName(member.team)}</option>
              ))}
            </select>
          )}
          {recipientType === 'team' && (
            <select
              className="select"
              value={recipientId}
              onChange={(event) => setRecipientId(event.target.value)}
              data-testid="compose-recipient-select"
            >
              {allowedTeams.length === 0 && <option value="">暂无可用团队</option>}
              {allowedTeams.map((team) => (
                <option key={team.key} value={team.key}>{teamName(team.key)} · {team.member_count} 人</option>
              ))}
            </select>
          )}
          {recipientType === 'company' && (
            <div className="mh-company-target">全员 · {members.length} 人</div>
          )}
        </div>

        <label className="field">
          <span className="field-label">标题</span>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="一句话说清主题"
            maxLength={80}
            data-testid="compose-title"
          />
        </label>

        <label className="field">
          <span className="field-label">正文</span>
          <textarea
            className="input mh-compose-body"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder="写清楚要对方知道或处理的事"
            rows={5}
            maxLength={2000}
            data-testid="compose-body"
          />
        </label>

        <label className="mh-check">
          <input
            type="checkbox"
            checked={priority === 'high'}
            onChange={(event) => setPriority(event.target.checked ? 'high' : 'normal')}
          />
          <span>标为重要</span>
        </label>
      </div>
    </Dialog>
  );
}

export function MessageHubPage({ embedded = false, bare = false }: { embedded?: boolean; bare?: boolean } = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = searchParams.get('view') ?? 'all';
  const selectedParam = searchParams.get('msg') ?? '';
  const [keyword, setKeyword] = useState('');
  const [composeOpen, setComposeOpen] = useState(false);
  const toast = useToast();

  const query = useHubMessages(
    view === 'sent' && !bare
      ? { box: 'sent', q: keyword.trim() || undefined }
      : {
        channel: bare ? 'notice' : (isChannelView(view) ? view : undefined),
        bucket: bare ? 'fyi' : (view === 'action' ? 'action' : undefined),
        unread: !bare && view === 'unread' ? true : undefined,
        q: bare ? undefined : (keyword.trim() || undefined),
      },
  );
  const summary = useHubSummary();
  const markRead = useMarkHubMessageRead();
  const markAll = useMarkAllHubMessagesRead();

  const data = query.data;
  const items = data?.items ?? [];
  const channels = useMemo(() => {
    const byKey = new Map((data?.channels ?? []).map((channel) => [channel.key, channel]));
    return CHANNEL_ORDER.map((key) => byKey.get(key) ?? {
      key,
      label: CHANNEL_META[key].label,
      group: SIGNAL_CHANNELS.includes(key) ? 'signal' as const : 'message' as const,
      count: 0,
      unread: 0,
    });
  }, [data?.channels]);
  const channelByKey = useMemo(() => new Map(channels.map((channel) => [channel.key, channel])), [channels]);
  const counts = data?.counts ?? { total: 0, unread: 0, sent: 0 };
  const selected = items.find((item) => item.id === selectedParam) ?? items[0] ?? null;

  const setView = (next: string) => {
    const nextParams = new URLSearchParams();
    if (next !== 'all') nextParams.set('view', next);
    setSearchParams(nextParams);
    setKeyword('');
  };
  const selectMessage = (item: HubMessage) => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('msg', item.id);
    setSearchParams(nextParams, { replace: true });
    if (!item.read && !item.is_sent) {
      markRead.mutate({ id: item.id, read: true });
    }
  };
  const toggleRead = (item: HubMessage) => {
    markRead.mutate({ id: item.id, read: !item.read });
  };

  const activeChannel = isChannelView(view) ? channelByKey.get(view) : null;
  const viewUnread = view === 'all' || view === 'unread'
    ? counts.unread
    : view === 'action'
      ? (counts.action_unread ?? 0)
      : view === 'sent'
        ? 0
        : activeChannel?.unread ?? 0;
  const handleMarkAll = () => {
    const channel = isChannelView(view) ? view : '';
    const bucket = view === 'action' ? 'action' : '';
    markAll.mutate({ channel, bucket }, {
      onSuccess: (result) => {
        toast.push(result.updated > 0 ? `已标为已读 ${result.updated} 条` : '没有未读消息', 'ok', '消息中台');
      },
      onError: (err) => toast.push(errorMessage(err, '操作失败'), 'error'),
    });
  };
  const clearSearch = () => setKeyword('');
  const viewTitle = VIEW_LABEL[view] ?? '全部消息';

  if (bare) {
    return (
      <div data-testid="notices-bare">
        <div className="hh-inbox">
          {query.isLoading && <div className="mh-state">加载中…</div>}
          {!query.isLoading && query.isError && <div className="mh-state mh-state--error"><ErrorState error={query.error} retry={() => void query.refetch()} /></div>}
          {!query.isLoading && !query.isError && items.length === 0 && (
            <div className="mh-state mh-empty"><span>这里没有通知</span></div>
          )}
          {!query.isLoading && !query.isError && items.length > 0 && (
            <div className="mh-rows" role="list" aria-label="通知列表">
              {items.map((item) => (
                <MessageRow key={item.id} item={item} active={selected?.id === item.id} onOpen={() => selectMessage(item)} />
              ))}
            </div>
          )}
        </div>
        {selected && (
          <div className="hh-inbox" style={{ marginTop: 12 }}>
            <Detail item={selected} busy={markRead.isPending} onToggleRead={toggleRead} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mh-page">
      {!embedded ? (
        <PageHead
          title="消息中台"
          actions={(
            <>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={handleMarkAll}
                disabled={viewUnread === 0 || markAll.isPending}
                data-testid="messages-mark-all"
              >
                {markAll.isPending ? '处理中…' : '全部已读'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setComposeOpen(true)}
                data-testid="messages-compose"
              >
                发送消息
              </button>
            </>
          )}
        />
      ) : (
        <div className="inbox-embed-actions">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={handleMarkAll}
            disabled={viewUnread === 0 || markAll.isPending}
            data-testid="messages-mark-all"
          >
            {markAll.isPending ? '处理中…' : '全部已读'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setComposeOpen(true)}
            data-testid="messages-compose"
          >
            发送消息
          </button>
        </div>
      )}

            <div className="mh-shell">
        <aside className="mh-nav" aria-label="消息分类">
          <div className="mh-nav-group">
            <div className="mh-nav-heading">收件箱</div>
            <button
              type="button"
              className={`mh-nav-item mh-nav-item--action${view === 'action' ? ' is-on' : ''}`}
              aria-pressed={view === 'action'}
              onClick={() => setView('action')}
              data-testid="messages-view-action"
            >
              <span>要你处理</span>
              {(counts.action_unread ?? 0) > 0
                ? <span className="mh-nav-badge">{counts.action_unread}</span>
                : <span className="mh-nav-count">{counts.action ?? 0}</span>}
            </button>
            <button
              type="button"
              className={`mh-nav-item${view === 'all' ? ' is-on' : ''}`}
              aria-pressed={view === 'all'}
              onClick={() => setView('all')}
              data-testid="messages-view-all"
            >
              <span>全部消息</span>
              <span className="mh-nav-count">{counts.total}</span>
            </button>
            <button
              type="button"
              className={`mh-nav-item${view === 'unread' ? ' is-on' : ''}`}
              aria-pressed={view === 'unread'}
              onClick={() => setView('unread')}
              data-testid="messages-view-unread"
            >
              <span>未读</span>
              {counts.unread > 0
                ? <span className="mh-nav-badge">{counts.unread}</span>
                : <span className="mh-nav-count">0</span>}
            </button>
            <button
              type="button"
              className={`mh-nav-item${view === 'sent' ? ' is-on' : ''}`}
              aria-pressed={view === 'sent'}
              onClick={() => setView('sent')}
              data-testid="messages-view-sent"
            >
              <span>已发送</span>
              <span className="mh-nav-count">{counts.sent}</span>
            </button>
          </div>

          <div className="mh-nav-group">
            <div className="mh-nav-heading">消息渠道</div>
            {MESSAGE_CHANNELS.map((key) => {
              const channel = channelByKey.get(key);
              if (!channel) return null;
              return (
                <button
                  key={key}
                  type="button"
                  className={`mh-nav-item${view === key ? ' is-on' : ''}`}
                  aria-pressed={view === key}
                  onClick={() => setView(key)}
                  data-testid={`messages-view-${key}`}
                >
                  <span>{channel.label}</span>
                  <span className="mh-nav-tail">
                    {channel.unread > 0 && <span className="mh-nav-dot" aria-label={`${channel.unread} 条未读`} />}
                    <span className="mh-nav-count">{channel.count}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mh-nav-group">
            <div className="mh-nav-heading">平台信号</div>
            {SIGNAL_CHANNELS.map((key) => {
              const channel = channelByKey.get(key);
              if (!channel) return null;
              return (
                <button
                  key={key}
                  type="button"
                  className={`mh-nav-item${view === key ? ' is-on' : ''}${key === 'alert' && channel.unread > 0 ? ' is-alert' : ''}`}
                  aria-pressed={view === key}
                  onClick={() => setView(key)}
                  data-testid={`messages-view-${key}`}
                >
                  <span>{channel.label}</span>
                  <span className="mh-nav-tail">
                    {channel.unread > 0 && <span className="mh-nav-dot" aria-label={`${channel.unread} 条未读`} />}
                    <span className="mh-nav-count">{channel.count}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <section className="mh-list" aria-label="消息列表">
          <div className="mh-list-head">
            <div className="mh-list-title-row">
              <h2 className="mh-list-title">{viewTitle}</h2>
              <span className="mh-list-total" data-testid="messages-total">{data?.total ?? 0}</span>
              <span className="mh-list-unread-note">
                {summary.data && summary.data.unread > 0 ? `${summary.data.unread} 条未读` : ''}
              </span>
            </div>
            <div className="mh-search-wrap">
              <input
                className="input mh-search"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索标题、正文、发送人"
                aria-label="搜索消息"
                data-testid="messages-search"
              />
              {keyword && (
                <button type="button" className="mh-search-clear" onClick={clearSearch} aria-label="清空搜索">×</button>
              )}
            </div>
          </div>

          {query.isLoading && <div className="mh-state">加载中…</div>}
          {!query.isLoading && query.isError && <div className="mh-state mh-state--error"><ErrorState error={query.error} retry={() => void query.refetch()} /></div>}
          {!query.isLoading && !query.isError && items.length === 0 && (
            <div className="mh-state mh-empty">
              <span>{keyword.trim() ? '没有匹配的消息' : view === 'sent' ? '还没有发过消息' : '这里没有消息'}</span>
              {view === 'sent' && !keyword.trim() && (
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => setComposeOpen(true)}>发送消息</button>
              )}
            </div>
          )}
          {!query.isLoading && !query.isError && items.length > 0 && (
            <div className="mh-rows" role="list" aria-label={viewTitle}>
              {items.map((item) => (
                <MessageRow
                  key={item.id}
                  item={item}
                  active={selected?.id === item.id}
                  onOpen={() => selectMessage(item)}
                />
              ))}
            </div>
          )}
        </section>

        <Detail item={selected} busy={markRead.isPending} onToggleRead={toggleRead} />
      </div>

      <ComposeDialog open={composeOpen} onClose={() => setComposeOpen(false)} />
    </div>
  );
}