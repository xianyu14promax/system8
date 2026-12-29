import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { api } from '../lib/api';
import {
  useAgentAuthorization,
  useAgentCapabilityProbe,
  useAgentClients,
  useConnectAgent,
  useDiscoverCapabilities,
  useForceScanAgentClients,
  useIssueToken,
  useMyCapabilities,
  useSession,
  useTokens,
  useVerifyAgent,
} from '../lib/queries';
import type { AgentClientItem } from '../lib/queries';
import { capName, relativeTime } from '../lib/format';
import '../styles/connect.css';

const STATUS_LABEL: Record<string, string> = {
  verified: '已验证',
  configured: '已接入',
  config_written: '已写入·待握手',
  installed: '已安装·未接入',
  config_only: '只有配置文件',
  not_installed: '未安装',
  conflict: '配置冲突',
  error: '握手失败',
  disconnected: '已断开',
};

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'idle'> = {
  verified: 'ok',
  configured: 'ok',
  config_written: 'warn',
  installed: 'idle',
  config_only: 'idle',
  not_installed: 'idle',
  conflict: 'bad',
  error: 'bad',
  disconnected: 'warn',
};

const SCOPE_LABEL: Record<string, string> = {
  'result:read': '读交付',
  'result:sync': '交结果',
  'skill:read': '读能力',
  'knowledge:read': '读知识',
  'memory:read': '读记忆',
  'memory:write': '写记忆',
  'capability:publish': '发布能力',
};

const DEVICE_SCOPES = ['result:read', 'result:sync', 'skill:read', 'knowledge:read'];

function statusOf(item: AgentClientItem) {
  return STATUS_LABEL[item.status] ?? item.status;
}

function toneOf(item: AgentClientItem) {
  return STATUS_TONE[item.status] ?? 'idle';
}

export function Connect() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const session = useSession();
  const clients = useAgentClients();
  const rescan = useForceScanAgentClients();
  const tokens = useTokens();
  const issue = useIssueToken();
  const capsMine = useMyCapabilities();
  const capsAll = useDiscoverCapabilities({});

  const [target, setTarget] = useState<AgentClientItem | null>(null);
  const [plain, setPlain] = useState('');
  const [envSaved, setEnvSaved] = useState(false);
  const [handToken, setHandToken] = useState('');
  const [handKey, setHandKey] = useState('');
  const [scopes, setScopes] = useState<string[]>(DEVICE_SCOPES);
  const [ttl, setTtl] = useState(90);

  const connect = useConnectAgent(target?.key ?? '');
  const authorize = useAgentAuthorization(target?.key ?? '');
  const verify = useVerifyAgent(handKey || (target?.key ?? ''));
  const probe = useAgentCapabilityProbe(handKey || (target?.key ?? ''));

  const identity = session.data?.identity;
  const owned = useMemo(() => identity?.scopes ?? [], [identity]);
  const items = clients.data?.items ?? [];
  const linked = items.filter((item) => item.system8.configured);
  const verified = items.filter((item) => item.connection?.verify_ok);
  const lastHand = verified
    .map((item) => item.connection?.last_verified_at ?? '')
    .sort()
    .pop() || '';

  const deviceTokens = (tokens.data?.items ?? []).filter((row) => !row.revoked_at && row.label.startsWith('本机'));
  const acquired = capsMine.data?.items ?? [];
  const visible = capsAll.data?.items ?? [];

  const toggleScope = (scope: string) => {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((row) => row !== scope) : [...prev, scope]));
  };

  const doConnect = async () => {
    if (!target) return;
    try {
      await authorize.save.mutateAsync({
        scopes: ['agent:connect', 'agent:verify', 'agent:readback', 'agent:collaborate'],
        data_scopes: ['knowledge:company'],
        capabilities: [],
        budget_cents: 0,
        can_delegate: false,
        valid_until: null,
      });
      await connect.mutateAsync();
      toast.push(`${target.name} 已接入，原配置已备份。`, 'ok');
      setHandKey(target.key);
      setTarget(null);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '接入失败', 'error');
    }
  };

  const doDisconnect = async (item: AgentClientItem) => {
    try {
      await api.post(`/api/v1/agent-clients/${encodeURIComponent(item.key)}/disconnect`, {});
      toast.push(`${item.name} 已断开，配置回滚到接入前。`, 'ok');
      await queryClient.invalidateQueries({ queryKey: ['agent-clients'] });
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '断开失败', 'error');
    }
  };

  const persistEnv = async (token: string) => {
    try {
      await api.post<{ persisted: boolean; env_var: string; scope: string; simulated?: boolean }>('/api/v1/agent-clients/token-env', { token });
      setEnvSaved(true);
      return true;
    } catch (err) {
      setEnvSaved(false);
      toast.push(err instanceof Error ? err.message : '写入本机环境变量失败', 'error');
      return false;
    }
  };

  const doIssue = async () => {
    if (scopes.length === 0) {
      toast.push('至少选一项权限。', 'error');
      return;
    }
    try {
      const next = await issue.mutateAsync({
        label: `本机 · ${linked[0]?.name ?? '浏览器'}`,
        scopes,
        ttl_days: ttl,
      });
      setPlain(next.token);
      setEnvSaved(false);
      setHandToken(next.token);
      setHandKey(linked[0]?.key ?? '');
      const saved = await persistEnv(next.token);
      toast.push(saved
        ? `钥匙已生成并写入用户环境变量 SYSTEM8_TOKEN；重启客户端后长期有效（${ttl} 天有效期）。`
        : '钥匙已生成，只显示这一次；请手动复制到 SYSTEM8_TOKEN。', saved ? 'ok' : 'error');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '生成失败', 'error');
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.push('已复制。', 'ok');
    } catch {
      toast.push('复制失败，请手动选中。', 'error');
    }
  };

  const handshake = async () => {
    if (!handToken.trim()) {
      toast.push('先粘一把钥匙。', 'error');
      return;
    }
    if (!handKey) {
      toast.push('先在上面选一台已接入的客户端，握手要落到它的配置上。', 'error');
      return;
    }
    try {
      const result = await verify.mutateAsync(handToken.trim());
      if (result.ok) toast.push(`对上了：${result.identity?.id} · ${result.tool_count} 个工具`, 'ok');
      else toast.push(result.error ?? '握手失败', 'error');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '握手失败', 'error');
    }
  };

  const runProbe = async () => {
    if (!handToken.trim() || !handKey) {
      toast.push('先用钥匙握手，再问本机拿到了什么。', 'error');
      return;
    }
    try {
      const result = await probe.mutateAsync(handToken.trim());
      if (!result.ok) toast.push(result.error ?? '没问到本机', 'error');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '没问到本机', 'error');
    }
  };

  const verifyData = verify.data;

  return (
    <div className="cx">
      <header className="cx-head">
        <div>
          <h1>这台电脑</h1>
          <div className="cx-sub">
            {identity?.name ?? '—'} · {identity?.team ?? '—'} · {owned.length} 项授权
            {session.data?.session.expires_at ? `　·　会话 ${relativeTime(session.data.session.expires_at)}到期` : ''}
          </div>
        </div>
        <div className={`cx-link${linked.length > 0 ? ' is-on' : ''}`}>
          <b>{linked.length > 0 ? '已连接' : '未连接'}</b>
          <span>
            {linked.length > 0
              ? `${linked.length} 台客户端${lastHand ? ` · 上次握手 ${relativeTime(lastHand)}` : ' · 还没握手'}`
              : '接入这台电脑，企业下发的能力才到得了本机'}
          </span>
        </div>
      </header>

      <section className="cx-card">
        <div className="cx-card-head">
          <span className="cx-step">1</span>
          <h2>接入这台电脑上的客户端</h2>
          <span className="cx-hint">写入 MCP 配置，原文件先备份</span>
          <button type="button" className="btn btn-sm" onClick={() => void rescan.mutateAsync()} disabled={rescan.isPending}>
            {rescan.isPending ? '重扫中…' : '重扫'}
          </button>
        </div>
        <div className="cx-table">
          {items.length === 0 && <div className="cx-empty">没扫到本机客户端。</div>}
          {items.map((item) => (
            <div className="cx-row" key={item.key}>
              <span className={`cx-dot is-${toneOf(item)}`} aria-hidden="true" />
              <span className="cx-name">
                {item.name}
                <span className="cx-ver" title={item.version}>{item.version ? item.version.slice(0, 20) : '—'}</span>
              </span>
              <span className={`cx-status is-${toneOf(item)}`}>{statusOf(item)}</span>
              <span className="cx-file mono" title={item.config_path}>{item.config_path}</span>
              <span className="cx-actions">
                {item.system8.configured ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => { setHandKey(item.key); setTarget(item); }}
                    >
                      用它握手
                    </button>
                    <button type="button" className="btn btn-sm btn-quiet" onClick={() => void doDisconnect(item)}>
                      断开
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!item.installed && !item.config_exists}
                    onClick={() => setTarget(item)}
                  >
                    {item.installed ? '接入' : '未安装'}
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="cx-card">
        <div className="cx-card-head">
          <span className="cx-step">2</span>
          <h2>取一把钥匙</h2>
          <span className="cx-hint">自动写入本机用户环境变量，客户端重开不用再连</span>
        </div>
        {plain && (
          <div className="cx-plain">
            <code className="mono">{plain}</code>
            <button type="button" className="btn btn-sm" onClick={() => void copy(plain)}>复制</button>
            <button type="button" className="btn btn-sm" onClick={() => void persistEnv(plain)} disabled={envSaved}>
              {envSaved ? '已写入本机环境' : '写入本机环境变量'}
            </button>
            <span className="cx-hint">{envSaved ? '重启客户端后生效，重新登录不用再生成钥匙。' : '关掉就看不到了，服务端只留哈希。'}</span>
          </div>
        )}
        <div className="cx-scopes">
          {owned.map((scope) => (
            <button
              key={scope}
              type="button"
              className={`cx-scope${scopes.includes(scope) ? ' is-on' : ''}`}
              aria-pressed={scopes.includes(scope)}
              onClick={() => toggleScope(scope)}
            >
              {SCOPE_LABEL[scope] ?? scope}
            </button>
          ))}
          <label className="cx-ttl">
            有效
            <select className="select" value={ttl} onChange={(event) => setTtl(Number(event.target.value))}>
              <option value={7}>7 天</option>
              <option value={30}>30 天</option>
              <option value={90}>90 天</option>
            </select>
          </label>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void doIssue()} disabled={issue.isPending}>
            {issue.isPending ? '生成中…' : '生成钥匙'}
          </button>
        </div>
        {deviceTokens.length > 0 && (
          <>
            <div className="cx-keys-head">已发的钥匙 · {deviceTokens.length} 把，最新在上</div>
            <dl className="kv-grid cx-keys">
              {deviceTokens.slice(0, 3).map((row) => (
                <div className="kv-row" key={row.id}>
                  <dt>{row.label}</dt>
                  <dd>
                    {row.scopes.map((scope) => SCOPE_LABEL[scope] ?? scope).join('、')}
                    {'　'}
                    <span className="cx-muted">
                      {row.expires_at ? `${relativeTime(row.expires_at)}到期` : '长期'}
                      {row.last_used_at ? ` · 用过 ${row.use_count} 次` : ' · 还没用过'}
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
          </>
        )}
      </section>

      <section className="cx-card">
        <div className="cx-card-head">
          <span className="cx-step">3</span>
          <h2>握手</h2>
          <span className="cx-hint">用钥匙问一次 whoami，确认是本人在用</span>
        </div>
        <div className="cx-hand">
          <input
            className="input mono"
            value={handToken}
            onChange={(event) => setHandToken(event.target.value)}
            placeholder="粘贴一把 Agent Token"
            aria-label="Agent Token"
            spellCheck={false}
          />
          <select className="select" value={handKey} onChange={(event) => setHandKey(event.target.value)} aria-label="落到哪个客户端">
            <option value="">选客户端</option>
            {linked.map((item) => (
              <option key={item.key} value={item.key}>{item.name}</option>
            ))}
          </select>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void handshake()} disabled={verify.isPending}>
            {verify.isPending ? '握手中…' : '握手'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void runProbe()} disabled={probe.isPending}>
            {probe.isPending ? '询问中…' : '问本机拿到什么'}
          </button>
        </div>
        {verifyData && (
          <div className={`cx-result${verifyData.ok ? ' is-ok' : ' is-bad'}`}>
            {verifyData.ok
              ? `对上了：${verifyData.identity?.id} · ${verifyData.identity?.team} · ${verifyData.tool_count} 个工具可用`
              : `没对上：${verifyData.error ?? '未知错误'}`}
          </div>
        )}
        {probe.data && (
          <div className={`cx-result${probe.data.ok ? ' is-ok' : ' is-bad'}`}>
            {probe.data.ok
              ? `本机看到 ${probe.data.count ?? 0} 个能力包：${(probe.data.packs ?? []).map((pack) => `${pack.name}@${pack.version}`).join('、') || '—'}`
              : `本机没拿到能力：${probe.data.error ?? '未知原因'}`}
          </div>
        )}
      </section>

      <section className="cx-card">
        <div className="cx-card-head">
          <span className="cx-step">4</span>
          <h2>企业下发的能力</h2>
          <span className="cx-hint">目录里对我可见 {visible.length} 个，我已获取 {acquired.length} 个</span>
          <Link to="/capabilities/mine" className="cx-hint-link">全部 →</Link>
        </div>
        {acquired.length === 0 && (
          <div className="cx-empty">
            还没领能力。企业发布后在这里领，领到的版本才会随客户端一起生效。<Link to="/capabilities">去能力目录 →</Link>
          </div>
        )}
        <div className="cx-caps">
          {acquired.slice(0, 6).map((cap) => (
            <Link key={cap.capability_key} to={`/capabilities/${encodeURIComponent(cap.capability_key)}`} className="cx-cap">
              <span className="cx-cap-name">{capName(cap.capability_key, cap.name)}</span>
              <span className="cx-cap-ver mono">v{cap.version}</span>
              <span className="cx-cap-meta">{cap.verified ? '已验证' : cap.installed ? '已装·未验证' : '未装'}</span>
            </Link>
          ))}
        </div>
      </section>

      <footer className="cx-foot">
        <div className="cx-foot-line">
          企业往下发能力，你往上交结果。交结果走登记，不是发附件。
        </div>
        <div className="cx-foot-actions">
          <Link to="/deliveries/new" className="btn btn-sm">交一份结果</Link>
          <Link to="/" className="btn btn-sm btn-primary">进中枢</Link>
        </div>
      </footer>
      <Dialog
        open={Boolean(target) && !target?.system8.configured}
        onClose={() => setTarget(null)}
        kicker="接入这台电脑"
        title={`写入 ${target?.name ?? ''} 的配置`}
        footer={<>
          <button type="button" className="btn" onClick={() => setTarget(null)}>取消</button>
          <button type="button" className="btn btn-primary" onClick={() => void doConnect()} disabled={connect.isPending}>
            {connect.isPending ? '写入中…' : '接入并备份原文件'}
          </button>
        </>}
      >
        <div className="stack">
          <dl className="kv-grid cx-kv">
            <div className="kv-row"><dt>配置文件</dt><dd className="mono">{target?.config_path ?? '—'}</dd></div>
            <div className="kv-row"><dt>原文件</dt><dd>{target?.config_exists ? '存在，先备份再改' : '不存在，新建'}</dd></div>
            <div className="kv-row"><dt>写入内容</dt><dd className="mono">mcpServers.system8 → {clients.data?.mcp_url ?? '—'}</dd></div>
            <div className="kv-row"><dt>钥匙变量</dt><dd className="mono">{clients.data?.token_env ?? '—'}</dd></div>
            <div className="kv-row"><dt>授权给这台电脑</dt><dd>确认接入、验证身份、读回状态、参与协作</dd></div>
          </dl>
          <p className="cx-note">
            只加一条 MCP 服务，不动你现有的其它配置；断开时按备份回滚。
          </p>
        </div>
      </Dialog>
    </div>
  );
}