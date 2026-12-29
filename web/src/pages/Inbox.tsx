import { Link, useSearchParams } from 'react-router-dom';
import { PageHead } from '../components/ui';
import { TabsBar } from '../components/objectkit';
import { useHubMessages, useMarkHubMessageRead } from '../lib/queries';
import { relativeTime } from '../lib/format';
import { MessageHubPage } from './MessageHub';
import { AgentMessageHubPage } from './AgentMessageHub';
import '../styles/hubhome.css';

type InboxTab = 'action' | 'agents' | 'notices';
const TABS: Array<{ key: InboxTab; label: string }> = [
  { key: 'action', label: '需要你处理' },
  { key: 'agents', label: 'Agent 动态' },
  { key: 'notices', label: '通知' },
];

/** 收件箱：把原来散在中枢、消息中台、Agent 消息、铃铛里的东西收进一个入口。 */
export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: InboxTab = raw === 'agents' || raw === 'notices' ? raw : 'action';
  const actionQuery = useHubMessages({ bucket: 'action' });
  const markRead = useMarkHubMessageRead();
  const actionItems = actionQuery.data?.items ?? [];
  const actionTotal = actionQuery.data?.total ?? actionItems.length;

  return (
    <div className="page inbox-page" data-testid="inbox-page">
      <PageHead title="收件箱" />
      <TabsBar
        items={TABS}
        current={tab}
        onChange={(key) => setParams(key === 'action' ? {} : { tab: key }, { replace: true })}
      />

      {tab === 'action' && (
        <div className="inbox-action">
          <div className="hh-inbox" data-testid="inbox-decisions">
            <div className="hh-inbox-sec">
              <span>需要你处理</span>
              {actionTotal > 0 && <span className="hh-inbox-count" data-testid="inbox-action-count">{actionTotal}</span>}
            </div>
            {actionQuery.isLoading && <div className="hh-inbox-empty">正在读取…</div>}
            {!actionQuery.isLoading && actionItems.length === 0 && (
              <div className="hh-inbox-empty">现在没有等你处理的事，工作都在正常推进。</div>
            )}
            {actionItems.map((item) => (
              <Link
                key={item.id}
                to={item.link || (item.workspace_id ? `/tasks/${item.workspace_id}` : '/inbox?tab=notices')}
                className={`hh-inbox-row${item.read ? '' : ' is-unread'}`}
                data-testid="inbox-row"
                title={item.title}
                onClick={() => { if (!item.read) markRead.mutate({ id: item.id, read: true }); }}
              >
                <span className="hh-inbox-main">
                  <span className="hh-inbox-title"><span className="hh-inbox-name">{item.title}</span></span>
                  <span className="hh-inbox-action">{item.action_label || item.body || '去查看'}</span>
                </span>
                <span className="hh-inbox-time">{relativeTime(item.created_at)}</span>
              </Link>
            ))}
          </div>
        </div>
      )}

      {tab === 'agents' && <AgentMessageHubPage bare />}
      {tab === 'notices' && <MessageHubPage bare />}
    </div>
  );
}