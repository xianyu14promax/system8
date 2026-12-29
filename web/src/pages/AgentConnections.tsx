import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Pill, Loading, ErrorState, Empty, CopyButton } from '../components/ui';
import { Drawer, Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { api } from '../lib/api';
import {
  useAgentClients, useForceScanAgentClients, useAgentClient, useConnectAgent, useDisconnectAgent, useVerifyAgent, useAgentReadback, useAgentAuthorization, useAgentCapabilityProbe, useAgent,
  type AgentClientItem,
} from '../lib/queries';
import { relativeTime } from '../lib/format';
import { LocalAgentsPanel } from '../components/LocalAgents';
import { CrossEngineSyncCard } from '../components/CrossEngineSyncCard';

const STATUS_TEXT: Record<string, { label: string; tone: 'pass' | 'warn' | 'fail' | 'unknown' }> = {
  verified: { label: 'MCP 已验证', tone: 'pass' },
  configured: { label: '配置已写入', tone: 'warn' },
  config_written: { label: '待客户端重载', tone: 'warn' },
  config_only: { label: '仅有配置目录', tone: 'warn' },
  installed: { label: '已安装 · 未连接', tone: 'unknown' },
  disconnected: { label: '已断开', tone: 'fail' },
  conflict: { label: '配置冲突', tone: 'fail' },
  error: { label: '连接异常', tone: 'fail' },
  not_installed: { label: '未发现', tone: 'unknown' },
};

function toneOf(item: AgentClientItem): 'pass' | 'warn' | 'fail' | 'unknown' {
  return STATUS_TEXT[item.status]?.tone ?? 'unknown';
}

const CAP_STATUS: Record<string, { label: string; tone: 'pass' | 'warn' | 'fail' | 'unknown' }> = {
  supported: { label: '已支持', tone: 'pass' },
  partial: { label: '部分支持', tone: 'warn' },
  unsupported: { label: '不支持', tone: 'unknown' },
  unverified: { label: '待验证', tone: 'fail' },
};

const AUTH_STATE: Record<string, { label: string; tone: 'pass' | 'warn' | 'fail' }> = {
  active: { label: '已授权', tone: 'pass' },
  missing: { label: '未授权', tone: 'warn' },
  revoked: { label: '已撤销', tone: 'fail' },
  expired: { label: '已过期', tone: 'fail' },
};

const CLIENT_SCOPE_LABELS: Record<string, string> = {
  'agent:connect': '连接 / 断开',
  'agent:verify': 'MCP 握手验证',
  'agent:readback': '客户端回读',
  'agent:collaborate': '协作 / 委托',
};

function heartbeatOf(item: AgentClientItem, lastSync: string | null): string {
  const connection = item.connection;
  const time = connection?.last_verified_at ?? connection?.connected_at;
  if (time) return relativeTime(time);
  return lastSync ? `最近同步 ${relativeTime(lastSync)}` : '尚未连通';
}

export function AgentConnectionsPage() {
  const clients = useAgentClients();
  const agentInfo = useAgent();
  const rescan = useForceScanAgentClients();
  const [selected, setSelected] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [authTarget, setAuthTarget] = useState<{ clientKey: string; capabilityKey: string } | null>(null);
  const items = clients.data?.items ?? [];
  const current = useMemo(() => items.find((item) => item.key === selected) ?? items[0], [items, selected]);

  useEffect(() => {
    if (!selected && items[0]) setSelected(items[0].key);
  }, [items, selected]);

  const connectedCount = items.filter((item) => item.installed && item.system8.configured).length;
  const lastSync = agentInfo.data?.last_sync_at ?? null;

  return (
    <>
      <PageHead
        title="客户端连接"
        actions={<button type="button" className="btn btn-primary" onClick={() => setAddOpen(true)}>添加连接</button>}
      />

      {clients.isLoading && <div className="card" style={{ padding: 18 }}><Loading /></div>}
      {clients.isError && <div className="card" style={{ padding: 18 }}><ErrorState error={clients.error} retry={() => clients.refetch()} /></div>}

      {clients.data && connectedCount === 0 && (
        <Empty
          title="还没有已连接的客户端"
          body="添加一个已安装的 Agent 客户端，把能力、身份与协作接进来。"
          action={<button type="button" className="btn btn-primary" onClick={() => setAddOpen(true)}>添加连接</button>}
        />
      )}

      {clients.data && items.length > 0 && (
        <>
          <CapabilityMatrix items={items} onAuthorize={(clientKey, capabilityKey) => setAuthTarget({ clientKey, capabilityKey })} />
          <div className="agent-grid">
            <div className="agent-rail" role="tablist" aria-label="Agent 客户端">
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={current?.key === item.key}
                  className={`agent-rail-item${current?.key === item.key ? ' active' : ''}`}
                  onClick={() => setSelected(item.key)}
                >
                  <span className={`agent-dot tone-${toneOf(item)}`} />
                  <span className="agent-rail-main">
                    <span className="agent-rail-name">{item.name}</span>
                    <span className="agent-rail-sub">
                      {item.installed ? `${item.version || '版本未知'} · ${heartbeatOf(item, lastSync)}` : '未安装'}
                    </span>
                  </span>
                  <span className={`agent-rail-state tone-${toneOf(item)}`}>{STATUS_TEXT[item.status]?.label ?? item.status}</span>
                </button>
              ))}
            </div>

            {current && <ClientDetail key={current.key} item={current} onRefresh={() => rescan.mutate()} />}
          </div>
        </>
      )}

      <div style={{ display: 'grid', gap: 16, marginTop: 16 }}>
        <LocalAgentsPanel />
        <CrossEngineSyncCard />
      </div>

      <AddConnectionDrawer open={addOpen} onClose={() => setAddOpen(false)} items={items} mcpUrl={clients.data?.mcp_url} />

      {authTarget && (
        <AuthGrantDialog
          target={authTarget}
          items={items}
          onClose={() => setAuthTarget(null)}
          onSaved={() => clients.refetch()}
        />
      )}
    </>
  );
}

function CapabilityMatrix({ items, onAuthorize }: { items: AgentClientItem[]; onAuthorize: (clientKey: string, capabilityKey: string) => void }) {
  const capabilities = useMemo(() => {
    const map = new Map<string, string>();
    items.forEach((item) => item.capabilities.forEach((cap) => {
      if (!map.has(cap.key)) map.set(cap.key, cap.label);
    }));
    return Array.from(map, ([key, label]) => ({ key, label }));
  }, [items]);

  if (capabilities.length === 0) return null;

  return (
    <div className="agent-panel">
      <div className="agent-panel-head">
        <span className="tag">能力矩阵</span>
        <span className="tiny muted">行=能力，列=客户端；点格子发起授权</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>能力</th>
              {items.map((item) => <th key={item.key}>{item.name}</th>)}
            </tr>
          </thead>
          <tbody>
            {capabilities.map((cap) => (
              <tr key={cap.key}>
                <td><span className="agent-cap-name">{cap.label}</span></td>
                {items.map((item) => {
                  const found = item.capabilities.find((capability) => capability.key === cap.key);
                  return (
                    <MatrixCell
                      key={item.key}
                      client={item}
                      capability={found}
                      onAuthorize={() => onAuthorize(item.key, cap.key)}
                    />
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MatrixCell({
  client,
  capability,
  onAuthorize,
}: {
  client: AgentClientItem;
  capability: AgentClientItem['capabilities'][number] | undefined;
  onAuthorize: () => void;
}) {
  if (!capability) return <td><span className="tiny muted">—</span></td>;
  const cap = CAP_STATUS[capability.status] ?? CAP_STATUS.unverified;
  const reason = !client.installed
    ? '客户端未安装'
    : capability.status === 'unsupported'
      ? (capability.note || '该客户端不支持此能力')
      : null;

  if (reason) {
    return (
      <td title={reason}>
        <span className={`agent-cap-status tone-${cap.tone}`}>{cap.label}</span>
      </td>
    );
  }

  return (
    <td>
      <button type="button" className="btn btn-sm" title={`为 ${client.name} 授权「${capability.label}」`} onClick={onAuthorize}>
        {cap.label}
      </button>
    </td>
  );
}

function ClientDetail({ item, onRefresh }: { item: AgentClientItem; onRefresh: () => void }) {
  const toast = useToast();
  const detail = useAgentClient(item.key);
  const connect = useConnectAgent(item.key);
  const disconnect = useDisconnectAgent(item.key);
  const verify = useVerifyAgent(item.key);
  const readback = useAgentReadback(item.key);
  const authApi = useAgentAuthorization(item.key);
  const capabilityProbe = useAgentCapabilityProbe(item.key);
  const agentInfo = useAgent();
  const [lastCapabilities, setLastCapabilities] = useState<{ ok: boolean; count?: number; packs?: Array<{ name: string; version: string }>; install_state?: string; load_state?: string; error?: string } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [token, setToken] = useState('');
  const [authScopes, setAuthScopes] = useState<string[]>(item.authorization?.scopes?.length ? item.authorization.scopes : Object.keys(CLIENT_SCOPE_LABELS));
  const [authCapabilities, setAuthCapabilities] = useState((item.authorization?.capabilities ?? []).join(', '));
  const [authDays, setAuthDays] = useState(30);
  const [authDelegate, setAuthDelegate] = useState(Boolean(item.authorization?.can_delegate));

  useEffect(() => {
    setAuthScopes(item.authorization?.scopes?.length ? item.authorization.scopes : Object.keys(CLIENT_SCOPE_LABELS));
    setAuthCapabilities((item.authorization?.capabilities ?? []).join(', '));
    setAuthDelegate(Boolean(item.authorization?.can_delegate));
  }, [item.key, item.authorization?.updated_at, item.authorization?.state]);
  const [lastVerify, setLastVerify] = useState<{ ok: boolean; identity?: { id: string; team: string }; tool_count?: number; error?: string } | null>(null);
  const [lastReadback, setLastReadback] = useState<{ supported: boolean; ok: boolean; recognized?: boolean; connected?: boolean; detail: string } | null>(null);

  const status = STATUS_TEXT[item.status] ?? { label: item.status, tone: 'unknown' as const };
  const lastSync = agentInfo.data?.last_sync_at ?? null;
  const runtime = item.engine || item.version || '未识别运行时';
  const heartbeat = heartbeatOf(item, lastSync);

  async function doConnect() {
    try {
      const outcome = await connect.mutateAsync();
      toast.push(`已写入 ${outcome.file}，备份：${outcome.backup_path ?? '无（原文件不存在）'}`, 'ok', '连接已配置');
      setLastVerify(null);
      setLastReadback(null);
      setPreviewOpen(false);
      detail.refetch();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '写入失败', 'error');
    }
  }

  async function doVerify() {
    if (!token.trim()) return;
    try {
      const outcome = await verify.mutateAsync(token.trim());
      setLastVerify(outcome);
      toast.push(outcome.ok ? `MCP 握手成功：${outcome.identity?.id} / ${outcome.tool_count} 个工具` : `握手失败：${outcome.error}`, outcome.ok ? 'ok' : 'error');
    } catch (error) {
      setLastVerify({ ok: false, error: error instanceof Error ? error.message : '验证失败' });
    }
  }

  async function doReadback() {
    try {
      const outcome = await readback.mutateAsync(token.trim());
      setLastReadback(outcome);
    } catch (error) {
      setLastReadback({ supported: true, ok: false, detail: error instanceof Error ? error.message : '回读失败' });
    }
  }

  async function doCapabilityProbe() {
    if (!token.trim()) return;
    try {
      const outcome = await capabilityProbe.mutateAsync(token.trim());
      setLastCapabilities(outcome);
      toast.push(outcome.ok ? `MCP 取到 ${outcome.count ?? 0} 个能力包` : `获取失败：${outcome.error ?? ''}`, outcome.ok ? 'ok' : 'error');
    } catch (error) {
      setLastCapabilities({ ok: false, error: error instanceof Error ? error.message : '获取失败' });
    }
  }

  async function doDisconnect() {
    try {
      const outcome = await disconnect.mutateAsync();
      toast.push(`已移除 System8 条目。回滚备份：${(outcome as { backup_path?: string }).backup_path ?? '—'}`, 'ok', '已断开');
      setLastVerify(null);
      setLastReadback(null);
      detail.refetch();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '断开失败', 'error');
    }
  }

  const preview = detail.data?.preview;
  const connection = detail.data?.connection ?? item.connection;
  const verifiedCurrent = item.status === 'verified' && Boolean(connection?.verify_ok);
  const auth = item.authorization;
  const authInfo = AUTH_STATE[auth?.state ?? 'missing'] ?? AUTH_STATE.missing;
  const canVerify = auth?.state === 'active' && auth.scopes.includes('agent:verify');
  const canReadback = auth?.state === 'active' && auth.scopes.includes('agent:readback');

  return (
    <div className="agent-detail">
      <div className="agent-detail-head">
        <div>
          <div className="row" style={{ gap: 10, alignItems: 'center' }}>
            <span className="agent-detail-name">{item.name}</span>
            <span className="tiny muted">{item.vendor}</span>
            <Pill status={status.tone === 'unknown' ? 'idle' : status.tone} label={status.label} />
          </div>
          <div className="agent-detail-sub mono tiny">
            {item.cli_path ?? '未找到可执行文件'} · {item.version || '—'}
          </div>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-sm" onClick={() => { onRefresh(); detail.refetch(); }}>重新检测</button>
        </div>
      </div>

      <div className="agent-facts">
        <Fact label="运行时" value={runtime} tone={item.engine || item.version ? 'pass' : 'unknown'} />
        <Fact label="心跳" value={heartbeat} tone={connection ? 'pass' : 'unknown'} />
        <Fact label="安装" value={item.installed ? `已安装 · ${item.version || '版本未知'}` : '未发现客户端'} tone={item.installed ? 'pass' : 'unknown'}
          note={item.version_error || undefined} />
        <Fact label="配置" value={item.system8.configured ? 'System8 条目已写入' : item.system8.conflict ? '同名条目冲突' : '尚未写入'}
          tone={item.system8.configured ? 'pass' : item.system8.conflict ? 'fail' : 'unknown'} note={item.system8.error || undefined} />
        <Fact label="客户端回读" value={lastReadback ? (lastReadback.ok ? '客户端已连通 system8' : lastReadback.recognized ? '已识别配置，未连上' : '客户端未识别') : '未执行'}
          tone={lastReadback ? (lastReadback.ok ? 'pass' : 'fail') : 'unknown'} />
        <Fact label="MCP 验证" value={verifiedCurrent ? 'whoami 已通过' : connection?.last_verified_at ? '历史验证已失效（当前配置未验证）' : '未验证'}
          tone={verifiedCurrent ? 'pass' : connection?.last_verified_at ? 'warn' : 'unknown'}
          note={verifiedCurrent ? relativeTime(connection?.last_verified_at ?? '') : undefined} />
        <Fact label="授权" value={authInfo.label} tone={authInfo.tone}
          note={auth?.state === 'active' ? `${auth.scopes.length} 项操作权限；${auth.valid_until ? `有效期至 ${auth.valid_until.slice(0, 10)}` : '长期有效'}` : '未授权时无法验证'} />
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">能力支持</span>
          <span className="tiny muted">按客户端真实机制标注</span>
        </div>
        <div className="agent-cap-grid">
          {item.capabilities.map((capability) => {
            const cap = CAP_STATUS[capability.status] ?? CAP_STATUS.unverified;
            return (
              <div className="agent-cap-row" key={capability.key}>
                <span className="agent-cap-name">{capability.label}</span>
                <span className={`agent-cap-status tone-${cap.tone}`}>{cap.label}</span>
                <span className="tiny muted">{capability.note}</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">授权</span>
          <span className={`agent-cap-status tone-${authInfo.tone}`}>{authInfo.label}</span>
          <span className="tiny muted">按客户端、按操作记录；撤销后立即失效</span>
        </div>
        <div className="stack small" style={{ gap: 10 }}>
          <div className="agent-scope-row">
            {Object.entries(CLIENT_SCOPE_LABELS).map(([scope, label]) => (
              <label key={scope} className="agent-scope-check">
                <input
                  type="checkbox"
                  checked={authScopes.includes(scope)}
                  onChange={(event) => setAuthScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))}
                />
                <span>{label}</span>
                
              </label>
            ))}
          </div>
          <div className="agent-auth-fields">
            <label className="field">
              <span className="field-label">允许的能力包（逗号分隔，可留空）</span>
              <input className="input mono" value={authCapabilities} onChange={(event) => setAuthCapabilities(event.target.value)} placeholder="sales-brief, solo-to-team" />
            </label>
            <label className="field">
              <span className="field-label">有效期（天）</span>
              <input className="input mono" type="number" min={1} max={365} value={authDays} onChange={(event) => setAuthDays(Number(event.target.value))} />
            </label>
            <label className="agent-scope-check" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={authDelegate} onChange={(event) => setAuthDelegate(event.target.checked)} />
              <span>允许继续委托</span>
            </label>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={authApi.save.isPending || authScopes.length === 0}
              onClick={async () => {
                try {
                  const outcome = await authApi.save.mutateAsync({
                    scopes: authScopes,
                    data_scopes: ['knowledge:company'],
                    capabilities: authCapabilities.split(',').map((value) => value.trim()).filter(Boolean),
                    budget_cents: 0,
                    can_delegate: authDelegate,
                    valid_until: authDays > 0 ? new Date(Date.now() + authDays * 86400000).toISOString() : null,
                  });
                  detail.refetch();
                  toast.push(`已写入 ${outcome.scopes.length} 项操作权限`, 'ok', '授权已更新');
                } catch (error) {
                  toast.push(error instanceof Error ? error.message : '授权失败', 'error');
                }
              }}
            >
              {auth?.state === 'active' ? '更新授权' : '授予权限'}
            </button>
            {auth?.state === 'active' && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={authApi.revoke.isPending}
                onClick={async () => {
                  try {
                    await authApi.revoke.mutateAsync();
                    detail.refetch();
                    toast.push('授权已撤销，后续验证与回读立即失效', 'ok', '已撤销');
                  } catch (error) {
                    toast.push(error instanceof Error ? error.message : '撤销失败', 'error');
                  }
                }}
              >
                撤销授权
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">配置</span>
          <span className="mono tiny muted">{item.format.toUpperCase()} · {item.config_exists ? '文件存在' : '文件不存在，将新建'}</span>
        </div>
        <div className="stack small" style={{ gap: 8 }}>
          <div className="agent-kv"><span className="muted">配置目录</span><span className="mono tiny">{item.config_path}</span></div>
          <div className="agent-kv"><span className="muted">MCP</span><span className="tiny">{item.supports.mcp ? `支持 · 写入 mcp 条目 system8` : '不支持'}</span></div>
          <div className="agent-kv"><span className="muted">Skills</span><span className="tiny">{item.supports.skills ? '支持 · 通过 skill_get 拉取能力包' : '该客户端无 Skills 机制'}</span></div>
          <div className="agent-kv"><span className="muted">Hooks</span><span className="tiny">{item.supports.hooks ? '支持' : '不支持'}</span></div>
          <div className="agent-kv"><span className="muted">Token 环境变量</span><span className="mono tiny">SYSTEM8_TOKEN</span></div>
        </div>

        <div className="row" style={{ gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-sm" onClick={() => { setPreviewOpen(true); detail.refetch(); }} disabled={previewOpen}>预览写入差异</button>
          {item.system8.configured && <button type="button" className="btn btn-sm" onClick={doReadback} disabled={readback.isPending || !canReadback} title={!canReadback ? '先在授权面板授予 agent:readback' : undefined}>{readback.isPending ? '回读中…' : '让客户端回读'}</button>}
          {item.system8.configured && <button type="button" className="btn btn-sm" onClick={doCapabilityProbe} disabled={capabilityProbe.isPending || !canVerify || !token.trim()} title={!canVerify ? '先在授权面板授予 agent:verify' : undefined}>{capabilityProbe.isPending ? '获取中…' : '通过 MCP 获取能力包'}</button>}
          {item.system8.configured && <button type="button" className="btn btn-sm" onClick={doDisconnect} disabled={disconnect.isPending}>断开（移除条目）</button>}
          {connection?.backup_path && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={async () => {
                if (!window.confirm('用备份覆盖当前配置文件？这会撤销 System8 之外的改动。')) return;
                try {
                  const outcome = await api.post<{ restored_from: string }>(
                    `/api/v1/agent-clients/${encodeURIComponent(item.key)}/rollback`, { backup_path: connection.backup_path },
                  );
                  toast.push(`已从 ${outcome.restored_from} 恢复`, 'ok', '回滚完成');
                  setLastVerify(null);
                  setLastReadback(null);
                  detail.refetch();
                } catch (error) {
                  toast.push(error instanceof Error ? error.message : '回滚失败', 'error');
                }
              }}
            >
              从备份回滚
            </button>
          )}
        </div>

        {previewOpen && preview && (
          <div className="agent-diff-wrap">
            <div className="row-between">
              <span className="tiny muted">{preview.preserved_note}</span>
              <span className="mono tiny">{preview.exists ? '将先备份原文件' : '原文件不存在'}</span>
            </div>
            {preview.conflict && <div className="error-box"><div className="error-title">存在冲突，已阻止写入</div><div className="error-body">{preview.conflict_reason}</div></div>}
            <div className="agent-diff" aria-label="配置差异">
              {preview.diff.map((row, index) => (
                <div key={`${index}-${row.type}`} className={`agent-diff-line is-${row.type}`}>
                  <span className="agent-diff-sign">{row.type === 'add' ? '+' : row.type === 'remove' ? '−' : ' '}</span>
                  <span className="mono tiny">{row.text || ' '}</span>
                </div>
              ))}
            </div>
            <div className="notice">{preview.token_note}</div>
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={doConnect} disabled={connect.isPending || preview.conflict}>
                {connect.isPending ? '写入中…' : '确认写入并备份'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setPreviewOpen(false)}>取消</button>
            </div>
          </div>
        )}
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">能力接入</span>
        </div>
        <div className="stack small" style={{ gap: 8 }}>
          <div className="agent-kv"><span className="muted">MCP 能力入口</span><span className="tiny">{lastVerify?.ok ? `已握手 · ${lastVerify.tool_count} 个工具` : '未握手'}</span></div>
          <div className="agent-kv"><span className="muted">能力包（MCP）</span><span className="tiny">{lastCapabilities ? (lastCapabilities.ok ? `已获取 ${lastCapabilities.count ?? 0} 个` : `获取失败 · ${lastCapabilities.error ?? ''}`) : '未获取'}</span></div>
        </div>
        {lastCapabilities?.ok && (lastCapabilities.packs?.length ?? 0) > 0 && (
          <div className="stack small" style={{ gap: 4, marginTop: 10 }}>
            {lastCapabilities.packs?.map((pack) => (
              <div className="agent-kv" key={pack.name}>
                <span className="mono tiny">{pack.name}@{pack.version}</span>
                <span className="tiny muted">已获取</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">连接诊断</span>
          <span className="tiny muted">全部为真实调用；失败不会被显示成成功</span>
        </div>
        <div className="search-line">
          <div className="field">
            <label className="field-label" htmlFor={`verify-${item.key}`}>用于 MCP 握手的 Token（仅本次请求使用，不保存）</label>
            <input
              id={`verify-${item.key}`}
              className="input mono"
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="cc_…"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <button type="button" className="btn btn-sm" onClick={doVerify} disabled={verify.isPending || !token.trim() || !canVerify} title={!canVerify ? '先在授权面板授予 agent:verify' : undefined}>
            {verify.isPending ? '握手…' : 'MCP 真实握手'}
          </button>
        </div>
        {(lastVerify || lastReadback) && (
          <div className="stack small" style={{ gap: 6, marginTop: 10 }}>
            {lastVerify && (
              <div className="agent-diag-line">
                <span className={`agent-dot tone-${lastVerify.ok ? 'pass' : 'fail'}`} />
                <span className="tiny">MCP：{lastVerify.ok ? `whoami=${lastVerify.identity?.id} · ${lastVerify.tool_count} tools` : `失败 · ${lastVerify.error}`}</span>
              </div>
            )}
            {lastReadback && (
              <div className="agent-diag-line">
                <span className={`agent-dot tone-${lastReadback.ok ? 'pass' : 'fail'}`} />
                <span className="tiny">客户端回读：{lastReadback.supported ? (lastReadback.ok ? `${item.name} 已真实连通 system8` : lastReadback.recognized ? (/Failed to connect|ECONNREFUSED|Unauthorized|401/i.test(lastReadback.detail) ? `${item.name} 识别到配置但连接失败` : `${item.name} 已识别 system8 配置（不提供连通状态）`) : '未识别到配置') : lastReadback.detail}</span>
              </div>
            )}
            {lastReadback?.supported && lastReadback.detail && (
              <pre className="agent-diag-log mono tiny">{lastReadback.detail}</pre>
            )}
          </div>
        )}
        <div className="notice" style={{ marginTop: 10 }}>
          请重启客户端，并确保启动它的终端里存在 <span className="mono">SYSTEM8_TOKEN</span>；
          然后用「让客户端回读」确认配置已生效。
        </div>
      </div>

      <div className="agent-panel">
        <div className="agent-panel-head">
          <span className="tag">能力与协作</span>
        </div>
        <div className="agent-kv"><span className="muted">能力入口</span><span className="tiny">MCP 工具 whoami / knowledge_search / skill_list / skill_get / capability_get / result_sync</span></div>
        <div className="agent-kv"><span className="muted">协作</span><span className="tiny">委托、交接与产物引用在协作页</span></div>
        <div className="row" style={{ gap: 8, marginTop: 10 }}>
          <Link className="btn btn-sm" to="/capabilities">能力目录</Link>
          <Link className="btn btn-sm" to="/collab/parties">关系方</Link>
          <Link className="btn btn-sm" to="/agent">原连接诊断</Link>
          <Link className="btn btn-sm" to="/identity">签发 Token</Link>
        </div>
      </div>
    </div>
  );
}

function AuthGrantDialog({
  target,
  items,
  onClose,
  onSaved,
}: {
  target: { clientKey: string; capabilityKey: string };
  items: AgentClientItem[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const client = items.find((item) => item.key === target.clientKey);
  const authApi = useAgentAuthorization(target.clientKey);
  const [scopes, setScopes] = useState<string[]>(client?.authorization?.scopes?.length ? client.authorization.scopes : Object.keys(CLIENT_SCOPE_LABELS));
  const [capabilities, setCapabilities] = useState(target.capabilityKey);
  const [days, setDays] = useState(30);
  const [delegate, setDelegate] = useState(Boolean(client?.authorization?.can_delegate));

  const auth = client?.authorization;
  const authInfo = AUTH_STATE[auth?.state ?? 'missing'] ?? AUTH_STATE.missing;

  async function save() {
    try {
      await authApi.save.mutateAsync({
        scopes,
        data_scopes: ['knowledge:company'],
        capabilities: capabilities.split(',').map((value) => value.trim()).filter(Boolean),
        budget_cents: 0,
        can_delegate: delegate,
        valid_until: days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : null,
      });
      toast.push(`已写入 ${scopes.length} 项操作权限`, 'ok', '授权已更新');
      onSaved();
      onClose();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '授权失败', 'error');
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      kicker="AUTHORIZE"
      title={`授权 · ${client?.name ?? target.clientKey}`}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" onClick={save} disabled={authApi.save.isPending || scopes.length === 0}>
          {authApi.save.isPending ? '保存中…' : auth?.state === 'active' ? '更新授权' : '授予权限'}
        </button>
      </>}
    >
      <div className="stack small" style={{ gap: 10 }}>
        <div className="row-between">
          <span className="tiny muted">当前状态</span>
          <span className={`agent-cap-status tone-${authInfo.tone}`}>{authInfo.label}</span>
        </div>
        <div className="agent-scope-row">
          {Object.entries(CLIENT_SCOPE_LABELS).map(([scope, label]) => (
            <label key={scope} className="agent-scope-check">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))}
              />
              <span>{label}</span>
              
            </label>
          ))}
        </div>
        <div className="agent-auth-fields">
          <label className="field">
            <span className="field-label">允许的能力包（逗号分隔，可留空）</span>
            <input className="input mono" value={capabilities} onChange={(event) => setCapabilities(event.target.value)} placeholder="sales-brief, solo-to-team" />
          </label>
          <label className="field">
            <span className="field-label">有效期（天）</span>
            <input className="input mono" type="number" min={1} max={365} value={days} onChange={(event) => setDays(Number(event.target.value))} />
          </label>
          <label className="agent-scope-check" style={{ alignSelf: 'end' }}>
            <input type="checkbox" checked={delegate} onChange={(event) => setDelegate(event.target.checked)} />
            <span>允许继续委托</span>
          </label>
        </div>
      </div>
    </Dialog>
  );
}

function AddConnectionDrawer({
  open,
  onClose,
  items,
  mcpUrl,
}: {
  open: boolean;
  onClose: () => void;
  items: AgentClientItem[];
  mcpUrl?: string;
}) {
  const [step, setStep] = useState(0);
  const [clientKey, setClientKey] = useState('');
  const [scopes, setScopes] = useState<string[]>(Object.keys(CLIENT_SCOPE_LABELS));
  const client = items.find((item) => item.key === clientKey);

  useEffect(() => {
    if (open) {
      setStep(0);
      setClientKey('');
      setScopes(Object.keys(CLIENT_SCOPE_LABELS));
    }
  }, [open]);

  const snippet = [
    `# 客户端：${client?.name ?? '未选择'}`,
    `# 配置文件：${client?.config_path ?? '—'}`,
    'SYSTEM8_TOKEN=<在身份页签发后填入>',
    `MCP_URL=${mcpUrl ?? '—'}`,
  ].join('\n');

  return (
    <Drawer open={open} onClose={onClose} kicker="ADD CONNECTION" title="添加连接">
      {step === 0 && (
        <div className="stack small">
          <span className="field-label">客户端类型</span>
          {items.length === 0 && <div className="notice">没有可展示的客户端适配器。</div>}
          {items.map((item) => (
            <label key={item.key} className="agent-scope-check">
              <input
                type="radio"
                name="add-client"
                checked={clientKey === item.key}
                disabled={!item.installed}
                onChange={() => setClientKey(item.key)}
              />
              <span>{item.name}</span>
              <span className="mono tiny muted">{item.installed ? (item.version || '版本未知') : '未安装'}</span>
            </label>
          ))}
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" disabled={!clientKey} onClick={() => setStep(1)}>下一步</button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="stack small">
          <span className="field-label">Token 范围</span>
          <div className="agent-scope-row">
            {Object.entries(CLIENT_SCOPE_LABELS).map(([scope, label]) => (
              <label key={scope} className="agent-scope-check">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))}
                />
                <span>{label}</span>
                
              </label>
            ))}
          </div>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <button type="button" className="btn" onClick={() => setStep(0)}>上一步</button>
            <button type="button" className="btn btn-primary" disabled={scopes.length === 0} onClick={() => setStep(2)}>下一步</button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="stack small">
          <span className="field-label">配置片段</span>
          <pre className="agent-diag-log mono tiny">{snippet}</pre>
          <div className="row" style={{ gap: 8 }}>
            <CopyButton value={snippet} label="复制配置片段" />
            <Link className="btn btn-sm" to="/identity">去签发 Token</Link>
          </div>
          <div className="notice">Token 明文只在签发时显示一次；把它写进本机客户端配置，浏览器不保存明文。</div>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" onClick={() => setStep(1)}>上一步</button>
            <button type="button" className="btn btn-primary" onClick={onClose}>完成</button>
          </div>
        </div>
      )}
    </Drawer>
  );
}

function Fact({ label, value, tone, note }: { label: string; value: string; tone: 'pass' | 'warn' | 'fail' | 'unknown'; note?: string }) {
  return (
    <div className="agent-fact">
      <span className={`agent-dot tone-${tone}`} />
      <div>
        <div className="agent-fact-label">{label}</div>
        <div className="agent-fact-value">{value}</div>
        {note && <div className="tiny muted">{note}</div>}
      </div>
    </div>
  );
}
