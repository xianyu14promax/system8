import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import {
  useHermesSessions,
  useSetWorkspaceHermesAutoSync,
  useSyncWorkspaceHermes,
  useWorkspaceHermes,
  type HermesSessionItem,
  type HermesSyncResult,
} from '../lib/queries';
import { useToast } from './toast';
import { relativeTime } from '../lib/format';

const CLIENT_TABS: { key: HermesSessionItem['client']; label: string }[] = [
  { key: 'workbuddy', label: 'WorkBuddy' },
  { key: 'claude-code', label: 'Claude Code' },
  { key: 'codex', label: 'Codex' },
  { key: 'opencode', label: 'OpenCode' },
  { key: 'hermes', label: 'Hermes Agent' },
  { key: 'openclaw', label: 'OpenClaw' },
];

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 6.2 4.8 8.8 9.8 3.4" />
    </svg>
  );
}

export function HermesSyncDialog({
  workspaceId,
  onClose,
}: {
  workspaceId: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const sessions = useHermesSessions(true);
  const linked = useWorkspaceHermes(workspaceId);
  const sync = useSyncWorkspaceHermes(workspaceId);
  const setAutoSync = useSetWorkspaceHermesAutoSync(workspaceId);
  const [filter, setFilter] = useState<string>('all');
  const [selectedKey, setSelectedKey] = useState('');
  const [keepSync, setKeepSync] = useState(true);
  const [result, setResult] = useState<HermesSyncResult | null>(null);
  const [doneItem, setDoneItem] = useState<HermesSessionItem | null>(null);
  const [viewMode, setViewMode] = useState<'connect' | 'sync'>('connect');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const currentLink = linked.data;
  useEffect(() => {
    if (!currentLink?.linked) return;
    setKeepSync(currentLink.auto_sync !== false);
  }, [currentLink?.linked, currentLink?.auto_sync, currentLink?.client, currentLink?.session_id]);

  const keyOf = (item: HermesSessionItem) => `${item.client}:${item.session_id}`;
  const items = sessions.data?.items ?? [];
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.client, (counts.get(item.client) ?? 0) + 1);
  const tabs = [
    { key: 'all', label: '全部', count: items.length },
    ...CLIENT_TABS
      .filter((tab) => (counts.get(tab.key) ?? 0) > 0)
      .map((tab) => ({ ...tab, count: counts.get(tab.key) ?? 0 })),
  ];
  const visible = filter === 'all' ? items : items.filter((item) => item.client === filter);
  const picked = items.find((item) => keyOf(item) === selectedKey) ?? null;
  const isPickedCurrent = Boolean(
    picked && currentLink?.linked && currentLink.client === picked.client && currentLink.session_id === picked.session_id,
  );

  const toggleKeepSync = async () => {
    const next = !keepSync;
    setKeepSync(next);
    if (!currentLink?.linked) return;
    try {
      await setAutoSync.mutateAsync(next);
    } catch (err) {
      setKeepSync(!next);
      toast.push(err instanceof Error ? err.message : '设置失败', 'error', '保持同步');
    }
  };

  const runSync = async () => {
    if (!picked) return;
    try {
      const res = await sync.mutateAsync({
        client: picked.client,
        session_id: picked.session_id,
        auto_sync: keepSync,
      });
      setDoneItem(picked);
      setResult(res);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '同步失败', 'error', '同步失败');
    }
  };

  const total = result?.added.total ?? 0;

  return (
    <div
      className="wsx-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="本地 AI 领活与同步"
      data-testid="local-ai-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="wsx-dialog wsx-hermes-dialog">
        <div className="wsx-hermes-tabs" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 16px 0', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`wsx-btn wsx-btn--sm${viewMode === 'connect' ? ' wsx-btn--primary' : ''}`}
            data-testid="local-ai-tab-connect"
            onClick={() => setViewMode('connect')}
          >
            领活与交活（MCP 接入）
          </button>
          <button
            type="button"
            className={`wsx-btn wsx-btn--sm${viewMode === 'sync' ? ' wsx-btn--primary' : ''}`}
            data-testid="local-ai-tab-sync"
            onClick={() => setViewMode('sync')}
          >
            同步本地干活记录
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="wsx-hermes-x" onClick={onClose} aria-label="关闭">×</button>
        </div>
        {viewMode === 'connect' ? (
          <LocalAiConnectPanel onSwitchToSync={() => setViewMode('sync')} />
        ) : result && doneItem ? (
          <>
            <div className="wsx-hermes-head">
              <div>
                <strong>已同步到当前对话</strong>
                <p>会话已经接进这件工作，后面的内容按普通对话流显示。</p>
              </div>
            </div>
            <div className="wsx-hermes-done">
              <span className="wsx-hermes-done-check" aria-hidden="true"><CheckIcon /></span>
              <div className="wsx-hermes-main">
                <div className="wsx-hermes-item-top">
                  <span className={`wsx-hermes-tag is-${doneItem.client}`}>{doneItem.client_name}</span>
                  {doneItem.archived && <span className="wsx-hermes-archived">归档</span>}
                  <span className="wsx-hermes-time">{relativeTime(doneItem.updated_at)}</span>
                </div>
                <span className="wsx-hermes-title">{result.session_title || doneItem.title}</span>
                <span className="wsx-hermes-sub">{doneItem.cwd || '没记录目录'}</span>
              </div>
            </div>
            <div className="wsx-hermes-result">
              <span>
                {total > 0
                  ? `新增 ${total} 条：我 ${result.added.user} 条、${result.client_name} 回复 ${result.added.agent} 条、工具调用 ${result.added.tool} 条`
                  : '这个会话已经是最新内容，没有新增'}
              </span>
              <span className="wsx-hermes-sync-desc">
                {result.auto_sync ? '保持同步已开启：每 4 秒跟进新内容' : '保持同步已关闭：需要时再点“同步本地记录”'}
              </span>
            </div>
            <div className="wsx-hermes-foot">
              <span className="wsx-hermes-foot-note">改动已经写进当前对话</span>
              <div className="wsx-hermes-foot-actions">
                <button type="button" className="wsx-btn wsx-btn--primary" onClick={onClose}>完成</button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="wsx-hermes-head">
              <div>
                <strong>把本地 AI 的干活记录接进这件工作</strong>
                <p>读取这台电脑上 WorkBuddy、Claude Code、Codex、OpenCode、Hermes、OpenClaw 的会话记录；只读不改外部文件，同步后显示在当前对话流里。</p>
              </div>
            </div>

            <div className="wsx-hermes-autosync">
              <div>
                <span className="wsx-hermes-autosync-label">保持同步</span>
                <span className="wsx-hermes-sync-desc">
                  {keepSync ? '每 4 秒跟进外部会话的新内容' : '已暂停；已经同步的内容会保留'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={keepSync}
                aria-label="保持同步"
                className={`wsx-switch${keepSync ? ' is-on' : ''}`}
                disabled={setAutoSync.isPending}
                onClick={() => void toggleKeepSync()}
              >
                <span />
              </button>
            </div>

            <div className="wsx-hermes-tabs" role="tablist" aria-label="按客户端筛选">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.key}
                  className={`wsx-hermes-tab${filter === tab.key ? ' is-active' : ''}`}
                  onClick={() => setFilter(tab.key)}
                >
                  {tab.label}
                  <span>{tab.count}</span>
                </button>
              ))}
            </div>

            <div className="wsx-hermes-list">
              {sessions.isLoading && <p className="wsx-chat-note wsx-hermes-empty">正在找本机会话…</p>}
              {sessions.isError && (
                <p className="wsx-chat-note wsx-hermes-empty">
                  没读到本机会话：{sessions.error instanceof Error ? sessions.error.message : '未知错误'}
                </p>
              )}
              {!sessions.isLoading && !sessions.isError && visible.length === 0 && (
                <p className="wsx-chat-note wsx-hermes-empty">
                  {items.length === 0 ? '本机还没找到外部客户端的会话记录。' : '这个客户端本机还没有会话记录。'}
                </p>
              )}
              {visible.map((item) => {
                const key = keyOf(item);
                const selected = selectedKey === key;
                const isCurrent = Boolean(currentLink?.linked && currentLink.client === item.client && currentLink.session_id === item.session_id);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`wsx-hermes-item${selected ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`}
                    aria-pressed={selected}
                    disabled={sync.isPending}
                    onClick={() => setSelectedKey(key)}
                  >
                    <span className={`wsx-hermes-check${selected ? ' is-checked' : ''}`} aria-hidden="true">
                      {selected && <CheckIcon />}
                    </span>
                    <span className="wsx-hermes-main">
                      <span className="wsx-hermes-item-top">
                        <span className={`wsx-hermes-tag is-${item.client}`}>{item.client_name}</span>
                        {item.archived && <span className="wsx-hermes-archived">归档</span>}
                        {isCurrent && <span className="wsx-hermes-current">当前已同步</span>}
                        <span className="wsx-hermes-time">{relativeTime(item.updated_at)}</span>
                      </span>
                      <span className="wsx-hermes-title">{item.title}</span>
                      <span className="wsx-hermes-sub">{item.cwd || '没记录目录'}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="wsx-hermes-foot">
              <span className="wsx-hermes-foot-note">
                {picked ? `已选 1 个 · ${picked.client_name}` : '选一个会话再同步'}
              </span>
              <div className="wsx-hermes-foot-actions">
                <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
                <button
                  type="button"
                  className="wsx-btn wsx-btn--primary"
                  disabled={!picked || sync.isPending || setAutoSync.isPending}
                  onClick={() => void runSync()}
                >
                  {sync.isPending ? '同步中…' : isPickedCurrent ? '同步最新内容' : '同步到当前对话'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 本地 AI 通过 MCP 领活 / 交活的配置面板：只在本组件内存里临时拼装 Token，绝不写入浏览器存储。 */
function LocalAiConnectPanel({ onSwitchToSync }: { onSwitchToSync: () => void }) {
  const toast = useToast();
  const [clientKind, setClientKind] = useState<'workbuddy' | 'claude' | 'codex'>('workbuddy');
  const [token, setToken] = useState('');
  const clientsQuery = useQuery({
    queryKey: ['local-ai-mcp-url'],
    queryFn: async ({ signal }) => {
      const data = await api.get<{ mcp_url?: string }>('/api/v1/agent-clients', signal);
      return data?.mcp_url || `${window.location.origin}/mcp`;
    },
    staleTime: 60_000,
  });
  const mcpUrl = clientsQuery.data || `${window.location.origin}/mcp`;
  const tokenValue = token.trim() || '在这里粘贴你的Token';

  const workbuddyJson = JSON.stringify({
    mcpServers: {
      system8: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${tokenValue}` },
      },
    },
  }, null, 2);
  const claudeCmd = `claude mcp add --transport http system8 "${mcpUrl}" --header "Authorization: Bearer ${tokenValue}"`;
  const codexToml = [
    '[mcp_servers.system8]',
    `url = "${mcpUrl}"`,
    '# 运行前把环境变量 SYSTEM8_TOKEN 设成你签发的 Token',
    'bearer_token_env_var = "SYSTEM8_TOKEN"',
  ].join('\n');
  const previewText = clientKind === 'workbuddy' ? workbuddyJson : clientKind === 'claude' ? claudeCmd : codexToml;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(previewText);
      toast.push('已复制到剪贴板，去你的本地 AI 配置里粘贴即可', 'ok', '已复制');
    } catch {
      toast.push('浏览器未允许自动复制，请手动选中上方文本复制', 'error', '复制失败');
    }
  };

  return (
    <div style={{ padding: '12px 16px 16px', display: 'grid', gap: 12 }} data-testid="local-ai-connect-panel">
      <p className="wsx-sub" style={{ margin: 0 }}>
        你可以继续用自己电脑上的 <b>WorkBuddy、Claude Code、Codex</b> 干活，System8 负责给规矩、给资料、验成果。连上一次，以后不用手工搬上下文。
      </p>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label="选择客户端配置格式">
        <button type="button" className={`wsx-btn wsx-btn--sm${clientKind === 'workbuddy' ? ' wsx-btn--primary' : ''}`} data-testid="mcp-format-workbuddy" onClick={() => setClientKind('workbuddy')}>WorkBuddy / 通用 JSON</button>
        <button type="button" className={`wsx-btn wsx-btn--sm${clientKind === 'claude' ? ' wsx-btn--primary' : ''}`} data-testid="mcp-format-claude" onClick={() => setClientKind('claude')}>Claude Code 命令</button>
        <button type="button" className={`wsx-btn wsx-btn--sm${clientKind === 'codex' ? ' wsx-btn--primary' : ''}`} data-testid="mcp-format-codex" onClick={() => setClientKind('codex')}>Codex 配置</button>
      </div>

      <label className="wsx-field">
        <span className="wsx-prop-key">你的接入 Token（可选粘贴在这里实时生成配置，本页不保存）</span>
        <input
          type="password"
          className="wsx-input"
          autoComplete="off"
          placeholder="粘贴你签发的 Token（建议权限含 result:read 与 result:sync）"
          value={token}
          data-testid="mcp-token-input"
          onChange={(event) => setToken(event.target.value)}
        />
      </label>

      <div style={{ display: 'grid', gap: 6 }}>
        <pre className="wsx-event-payload" data-testid="mcp-config-preview" style={{ margin: 0, maxHeight: 170, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{previewText}</pre>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="wsx-btn wsx-btn--primary wsx-btn--sm" data-testid="copy-mcp-config" onClick={() => void copy()}>一键复制配置</button>
          <Link to="/identity" target="_blank" rel="noreferrer" className="wsx-btn wsx-btn--sm">去「治理 → 身份与权限」签发 Token ↗</Link>
        </div>
        <span className="wsx-sub">
          {clientKind === 'workbuddy'
            ? '用法：在 WorkBuddy → 连接器 → 自定义连接器（或 MCP 配置）里粘贴上面这段 JSON，保存启用。'
            : clientKind === 'claude'
              ? '用法：在你电脑终端里执行上面这一行命令，然后重启 Claude Code。'
              : '用法：把上面几行追加到 ~/.codex/config.toml，并在本机环境变量里设置 SYSTEM8_TOKEN。'}
        </span>
      </div>

      <div className="wsx-block" style={{ background: 'var(--bg-subtle, rgba(0,0,0,0.03))' }}>
        <b>连上之后，这件工作怎么转起来：</b>
        <ol style={{ margin: '6px 0 0', paddingLeft: 20, display: 'grid', gap: 4 }}>
          <li><b>领活</b>：在本地 AI 里说一句「看看 System8 上我有哪些活」，它会调 <code>work_list</code> 找到这件工作。</li>
          <li><b>领规矩与资料</b>：它会调 <code>work_context</code> 自动带走这件工作的目标、能力规范正文、资料和客户/合同最新字段，不用你手工复制。</li>
          <li><b>交活与验收</b>：做完让它「把成果交回 System8」，它调 <code>work_submit</code> 把文件写回这件工作——本页对话流会实时弹出交付卡，同事直接点「通过验收」或「打回」。</li>
        </ol>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <span className="wsx-sub">已经在本地聊了一段？可以把聊天记录也接进当前对话。</span>
        <button type="button" className="wsx-btn wsx-btn--sm" onClick={onSwitchToSync}>切到「同步本地干活记录」→</button>
      </div>
    </div>
  );
}