import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../lib/api';
import {
  useAddGatewayKey,
  useConnectGatewayAgent,
  useDeleteGatewayProvider,
  useDiscoverGatewayModels,
  useDisconnectGatewayAgent,
  useGatewayAgentPreview,
  useGatewayDisconnectPreview,
  useGatewayOverview,
  useGatewayRequests,
  useRemoveGatewayKey,
  useRotateGatewayToken,
  useSaveGatewayProvider,
  useTestGatewayProvider,
  type GatewayDiffRow,
  type GatewayOverview,
  type GatewayProtocol,
  type GatewayProvider,
  type GatewayProviderInput,
  type GatewayProviderTestResult,
  type GatewayRequestRow,
} from '../lib/queries';
import { ErrorState, Loading, PageHead } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import {
  GatewayAssetsPanel,
  GatewayBackupsPanel,
  GatewayGroupsPanel,
  ProviderAccountsEditor,
} from './LocalGatewayPanels';
import '../styles/gateway.css';

function errorText(error: unknown) {
  if (error instanceof ApiError) return `${error.message}（${error.code}）`;
  if (error instanceof Error) return error.message;
  return String(error ?? '请求失败');
}

function hostLabel(url: string) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

function formatInt(value: number | null | undefined) {
  if (value == null) return '—';
  return new Intl.NumberFormat('zh-CN').format(value);
}

function formatCost(value: number | null | undefined) {
  if (value == null) return '—';
  if (value > 0 && value < 0.01) return `¥${value.toFixed(6)}`;
  return `¥${value.toFixed(4)}`;
}

function formatTime(iso: string | null | undefined) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function providerTone(provider: GatewayProvider) {
  if (!provider.enabled) return 'idle';
  if (!provider.has_key) return 'hold';
  return 'done';
}

function StatusMark({ tone }: { tone: 'running' | 'hold' | 'idle' | 'done' | 'fail' }) {
  return <span className={`gw-mark gw-mark-${tone}`} aria-hidden="true" />;
}

function DiffBlock({ rows }: { rows: GatewayDiffRow[] }) {
  return (
    <pre className="gw-diff" aria-label="配置差异">
      {rows.map((row, index) => (
        <div key={`${index}-${row.type}`} className={`gw-diff-line gw-diff-${row.type}`}>
          {row.type === 'add' ? '+ ' : row.type === 'remove' ? '- ' : '  '}
          {row.text || ' '}
        </div>
      ))}
    </pre>
  );
}

function ProviderModal({
  target,
  isNew,
  protocols,
  onClose,
}: {
  target: GatewayProvider | null;
  isNew: boolean;
  protocols: Array<{ key: string; label: string }>;
  onClose: () => void;
}) {
  const toast = useToast();
  const save = useSaveGatewayProvider();
  const addKey = useAddGatewayKey();
  const removeKey = useRemoveGatewayKey();
  const discover = useDiscoverGatewayModels();
  const testProvider = useTestGatewayProvider();
  const [testModel, setTestModel] = useState('');
  const [testResult, setTestResult] = useState<GatewayProviderTestResult | null>(null);
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<GatewayProtocol>('chat');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [newKey, setNewKey] = useState('');
  const [modelsText, setModelsText] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [keyPolicy, setKeyPolicy] = useState<'sticky' | 'rotate'>('sticky');
  const [rpm, setRpm] = useState('0');
  const [inputPrice, setInputPrice] = useState('0');
  const [outputPrice, setOutputPrice] = useState('0');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteProvider = useDeleteGatewayProvider();

  useEffect(() => {
    setError('');
    setNewKey('');
    setApiKey('');
    setConfirmDelete(false);
    setTestResult(null);
    setTestModel(target?.models[0] ?? '');
    if (target) {
      setName(target.name);
      setProtocol(target.protocol);
      setBaseUrl(target.base_url);
      setModelsText(target.models.join('\n'));
      setEnabled(target.enabled);
      setKeyPolicy(target.key_policy);
      setRpm(String(target.rpm_limit));
      setInputPrice(String(target.input_price || 0));
      setOutputPrice(String(target.output_price || 0));
    } else {
      setName('');
      setProtocol('chat');
      setBaseUrl('');
      setModelsText('');
      setEnabled(true);
      setKeyPolicy('sticky');
      setRpm('0');
      setInputPrice('0');
      setOutputPrice('0');
    }
  }, [target?.id, isNew]); // 只在切换供应商时重置表单，保存 Key 等操作不覆盖正在编辑的内容

  if (!target && !isNew) return null;

  async function handleSave() {
    setError('');
    const payload: GatewayProviderInput = {
      name: name.trim(),
      protocol,
      base_url: baseUrl.trim(),
      models: modelsText,
      enabled,
      key_policy: keyPolicy,
      rpm_limit: Number(rpm) || 0,
      input_price: Number(inputPrice) || 0,
      output_price: Number(outputPrice) || 0,
      ...(isNew && apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    };
    try {
      await save.mutateAsync({ id: isNew ? undefined : target?.id, provider: payload });
      toast.push(isNew ? '共享供应商已添加，可在网关里路由请求' : `已保存 ${payload.name}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleAddKey() {
    if (!target) return;
    setError('');
    try {
      await addKey.mutateAsync({ id: target.id, api_key: newKey.trim() });
      setNewKey('');
      toast.push('API Key 已添加，只保存掩码');
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleDiscover() {
    if (!target) return;
    setError('');
    try {
      const result = await discover.mutateAsync(target.id);
      setModelsText(result.provider.models.join('\n'));
      toast.push(`从上游读取 ${result.count} 个模型，新增 ${result.added.length} 个，下架 ${result.removed.length} 个`);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleDelete() {
    if (!target) return;
    setError('');
    try {
      await deleteProvider.mutateAsync(target.id);
      setConfirmDelete(false);
      toast.push(`已删除共享供应商 ${target.name}`);
      onClose();
    } catch (err) {
      setConfirmDelete(false);
      setError(errorText(err));
    }
  }

  async function handleTest() {
    if (!target) return;
    setError('');
    setTestResult(null);
    try {
      const result = await testProvider.mutateAsync({ id: target.id, model: testModel.trim() });
      setTestResult(result);
      if (!result.ok) toast.push(`测试失败：HTTP ${result.http_status}`, 'error');
    } catch (err) {
      setError(errorText(err));
    }
  }

  const busy = save.isPending;
  return (
    <>
      <Dialog
        open={Boolean(target || isNew)}
        onClose={onClose}
        kicker="共享供应商"
        title={isNew ? '添加供应商' : target?.name ?? '供应商'}
        className="gw-modal-provider"
        footer={(
          <div className="gw-modal-foot">
            {!isNew && (
              <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)}>删除供应商</button>
            )}
            <span style={{ flex: 1 }} />
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={handleSave}>{busy ? '保存中…' : isNew ? '添加供应商' : '保存修改'}</button>
          </div>
        )}
      >
        <div className="gw-form">
          <div className="gw-modal-note">
            <StatusMark tone={target ? providerTone(target) : 'idle'} />
            <span>
              {isNew
                ? '添加后所有已接入的 Agent 共用这份上游地址和 Key；请求按模型名路由。'
                : `${target?.enabled ? '已启用' : '已停用'} · ${target?.protocol_label ?? ''} · 今日调用 ${target?.today_calls ?? 0} 次`}
            </span>
          </div>

          {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}

          <div className="gw-test-bar">
            <div className="gw-test-copy">
              <span className="field-label">供应商一键测试</span>
              <span className="tiny muted">发一条最短请求，返回 HTTP 状态码、首字耗时与脱敏后的上游错误原文；不会写入请求日志。</span>
            </div>
            <input
              className="input mono gw-test-model"
              value={testModel}
              onChange={(event) => setTestModel(event.target.value)}
              placeholder={target?.models[0] ?? '模型名'}
              aria-label="测试模型"
            />
            <button type="button" className="btn btn-sm" disabled={!target || testProvider.isPending} title={target ? '立即测一下连通性' : '先保存供应商再测试'} onClick={handleTest}>
              {testProvider.isPending ? '测试中…' : '测试供应商'}
            </button>
            {testResult && (
              <div className={`gw-test-result${testResult.ok ? ' is-ok' : ' is-fail'}`}>
                <span className={`tag ${testResult.ok ? 'gw-tag-blue' : 'gw-tag-warn'}`}>{testResult.ok ? '连通正常' : '调用失败'}</span>
                <span className="mono">HTTP {testResult.http_status || '网络错误'}</span>
                <span className="mono">{testResult.ttft_ms != null ? `首字 ${testResult.ttft_ms} ms` : '首字 —'}</span>
                <span className="mono">{testResult.duration_ms} ms</span>
                <span>{testResult.credential_kind === 'oauth' ? '订阅账号' : 'API Key'} · {testResult.model}</span>
                {testResult.error_excerpt && <span className="gw-test-error mono gw-break">{testResult.error_excerpt}</span>}
              </div>
            )}
          </div>

          <div className="gw-form-grid">
            <label className="field gw-span-2">
              <span className="field-label">名称</span>
              <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="DeepSeek / Kimi / 内部中转" autoFocus />
            </label>
            <label className="field">
              <span className="field-label">上游协议</span>
              <select className="select" value={protocol} onChange={(event) => setProtocol(event.target.value as GatewayProtocol)}>
                {(protocols.length > 0 ? protocols : [
                  { key: 'chat', label: 'Chat Completions' },
                  { key: 'responses', label: 'Responses' },
                  { key: 'anthropic', label: 'Anthropic Messages' },
                  { key: 'gemini', label: 'Gemini Native' },
                ]).map((item) => (
                  <option key={item.key} value={item.key}>{item.label}</option>
                ))}
              </select>
              <span className="field-hint">Codex 发 Responses，网关按上游协议直通或四协议互转</span>
            </label>
            <label className="field">
              <span className="field-label">Key 策略</span>
              <select className="select" value={keyPolicy} onChange={(event) => setKeyPolicy(event.target.value as 'sticky' | 'rotate')}>
                <option value="sticky">会话粘性</option>
                <option value="rotate">轮换</option>
              </select>
              <span className="field-hint">多把 Key 时固定或轮流使用</span>
            </label>
            <label className="field gw-span-2">
              <span className="field-label">上游地址</span>
              <input className="input mono" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.deepseek.com" />
              <span className="field-hint">按协议自动补 /v1/chat/completions、/v1/messages、/v1beta；保留已有路径前缀</span>
            </label>

            {isNew ? (
              <label className="field gw-span-2">
                <span className="field-label">API Key（可留空，保存后补充）</span>
                <input className="input mono" type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-..." autoComplete="off" />
                <span className="field-hint">只保存在本机 SQLite，之后只显示尾号掩码</span>
              </label>
            ) : (
              <div className="field gw-span-2">
                <span className="field-label">API Key</span>
                <div className="gw-key-list">
                  {target?.keys.length ? target.keys.map((key) => (
                    <span className="gw-key-chip mono" key={key.id}>
                      {key.hint}
                      <button
                        type="button"
                        className="gw-chip-x"
                        aria-label={`移除 Key ${key.hint}`}
                        disabled={removeKey.isPending}
                        onClick={async () => {
                          setError('');
                          try {
                            await removeKey.mutateAsync({ id: target.id, keyId: key.id });
                            toast.push('已移除 Key');
                          } catch (err) {
                            setError(errorText(err));
                          }
                        }}
                      >×</button>
                    </span>
                  )) : <span className="gw-hint-warn">未设置 API Key；可在下面添加订阅 OAuth 账号，或保存后补 Key</span>}
                </div>
                <div className="gw-inline-add">
                  <input className="input mono" type="password" value={newKey} onChange={(event) => setNewKey(event.target.value)} placeholder="添加另一把 Key" autoComplete="off" />
                  <button type="button" className="btn btn-sm" disabled={!newKey.trim() || addKey.isPending} onClick={handleAddKey}>{addKey.isPending ? '添加中…' : '添加 Key'}</button>
                </div>
              </div>
            )}

            {!isNew && target && <ProviderAccountsEditor provider={target} />}

            <label className="field gw-span-2">
              <span className="field-label">模型列表（每行一个）</span>
              <textarea className="textarea mono gw-models-input" value={modelsText} onChange={(event) => setModelsText(event.target.value)} placeholder={'deepseek-v4-pro\ndeepseek-v4-flash'} />
              <div className="gw-field-row">
                <span className="field-hint">共 {modelsText.split(/[\n,，]+/).map((item) => item.trim()).filter(Boolean).length} 个模型；请求的 model 会按这个目录匹配供应商</span>
                <button type="button" className="btn btn-sm" disabled={!target || discover.isPending} onClick={handleDiscover} title={target ? '从上游 /models 拉取并覆盖' : '先保存供应商'}>
                  {discover.isPending ? '读取中…' : '从上游获取模型'}
                </button>
              </div>
            </label>

            <label className="field">
              <span className="field-label">本地 RPM 限制（0 不限）</span>
              <input className="input mono" type="number" min={0} value={rpm} onChange={(event) => setRpm(event.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">启用状态</span>
              <span className="gw-check-line">
                <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
                <span>{enabled ? '参与网关路由' : '停用，不参与路由'}</span>
              </span>
            </label>
            <label className="field">
              <span className="field-label">输入单价（元 / 百万 Token）</span>
              <input className="input mono" type="number" min={0} step="0.01" value={inputPrice} onChange={(event) => setInputPrice(event.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">输出单价（元 / 百万 Token）</span>
              <input className="input mono" type="number" min={0} step="0.01" value={outputPrice} onChange={(event) => setOutputPrice(event.target.value)} />
            </label>
            <div className="field-hint gw-span-2">不填单价时只统计 Token，不估算费用；估算费用仅用于本地用量参考。</div>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={confirmDelete}
        title="删除共享供应商"
        kicker="不可撤销"
        onClose={() => setConfirmDelete(false)}
        footer={(
          <div className="row-between">
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={deleteProvider.isPending} onClick={handleDelete}>
              {deleteProvider.isPending ? '删除中…' : '确认删除'}
            </button>
          </div>
        )}
      >
        <p className="gw-dialog-text">
          删除后 <strong>{target?.name}</strong> 的地址、Key 与模型目录都会从本机网关移除。已经接入的 Agent 下次请求将无法匹配到这个供应商；如果正在被只属于它的模型使用，请先断开或切换接入。
        </p>
      </Dialog>
    </>
  );
}

function AgentModal({ open, data, onClose }: { open: boolean; data: GatewayOverview; onClose: () => void }) {
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [error, setError] = useState('');
  const connect = useConnectGatewayAgent('codex');
  const disconnect = useDisconnectGatewayAgent('codex');
  const codexAgent = data.agents.find((item) => item.key === 'codex') ?? null;
  const connected = Boolean(codexAgent?.binding);
  const availableModels = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];
    for (const group of data.groups ?? []) {
      const hasUsableMember = group.members.some((member) => {
        if (member.enabled === false) return false;
        const provider = data.providers.find((item) => item.id === member.provider_id);
        return Boolean(provider?.enabled && provider.has_key);
      });
      if (!hasUsableMember) continue;
      const value = group.model_ref;
      if (seen.has(value)) continue;
      seen.add(value);
      list.push({ value, label: `模型组 / ${group.name} · ${group.strategy_label}` });
    }
    const hiddenPairs = new Set<string>();
    for (const group of data.groups ?? []) {
      if (!group.hidden) continue;
      for (const member of group.members) {
        if (member.enabled !== false) hiddenPairs.add(`${member.provider_id}|${member.model}`);
      }
    }
    for (const provider of data.providers) {
      if (!provider.enabled || !provider.has_key) continue;
      for (const name of provider.models) {
        if (hiddenPairs.has(`${provider.id}|${name}`)) continue;
        const value = `${provider.id}/${name}`;
        if (seen.has(value)) continue;
        seen.add(value);
        list.push({ value, label: `${provider.name} / ${name}` });
      }
    }
    return list;
  }, [data.providers, data.groups]);
  const preview = useGatewayAgentPreview('codex', selected === 'codex' && !connected ? model : '');
  const disconnectPreview = useGatewayDisconnectPreview('codex', open && selected === 'codex' && connected);

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setError('');
      setModel('');
    }
  }, [open]);

  useEffect(() => {
    if (selected === 'codex' && !connected && !model && availableModels.length > 0) setModel(availableModels[0].value);
  }, [selected, connected, model, availableModels]);

  if (!open) return null;
  const agent = data.agents.find((item) => item.key === selected) ?? null;

  async function handleConnect() {
    setError('');
    if (!model) { setError('先选择一个共享供应商里的模型'); return; }
    try {
      await connect.mutateAsync(model);
      toast.push('Codex 已接入 System8 本地服务，下一条请求会经过网关');
      setSelected(null);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleDisconnect() {
    setError('');
    try {
      await disconnect.mutateAsync();
      toast.push('Codex 已还原为直连，接入前的配置已恢复');
      setSelected(null);
    } catch (err) {
      setError(errorText(err));
    }
  }

  const footer = !selected || !agent ? undefined : connected && agent.binding ? (
    <div className="gw-modal-foot">
      <button type="button" className="btn" onClick={() => setSelected(null)}>返回</button>
      <span style={{ flex: 1 }} />
      <button type="button" className="btn btn-danger" disabled={disconnect.isPending || disconnectPreview.isLoading} onClick={handleDisconnect}>
        {disconnect.isPending ? '还原中…' : '断开并还原直连配置'}
      </button>
    </div>
  ) : (
    <div className="gw-modal-foot">
      <button type="button" className="btn" onClick={() => setSelected(null)}>取消</button>
      <span style={{ flex: 1 }} />
      <button type="button" className="btn btn-primary" disabled={!model || preview.isLoading || preview.isError || connect.isPending} onClick={handleConnect}>
        {connect.isPending ? '写入中…' : '确认接入 Codex'}
      </button>
    </div>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      kicker="本地服务"
      title={selected ? (agent?.name ?? '接入 Agent') : '接入 Agent'}
      className="gw-modal-agent"
      footer={footer}
    >
      {!selected ? (
        <div className="gw-form">
          <div className="gw-modal-note">
            <StatusMark tone="idle" />
            <span>接入后客户端请求先到 <span className="mono">127.0.0.1</span> 的 System8 本地服务，再由共享供应商池按模型名路由、转协议与换上游；每个接入的 Agent 分配独立令牌。</span>
          </div>
          <div className="gw-agent-list">
            {data.agents.map((item) => (
              <div className="gw-agent-pick" key={item.key}>
                <span className={`gw-mark gw-mark-${item.binding ? 'done' : item.mode === 'direct' ? 'running' : 'idle'}`} aria-hidden="true" />
                <div className="gw-agent-pick-main">
                  <div className="gw-agent-pick-name">{item.name}</div>
                  <div className="tiny muted">{item.label}{item.version ? ` · ${item.version}` : ''}</div>
                </div>
                {item.binding ? (
                  <button type="button" className="btn btn-sm" onClick={() => { setSelected(item.key); setError(''); }}>管理</button>
                ) : item.supported ? (
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => { setSelected(item.key); setModel(''); setError(''); }}>接入</button>
                ) : (
                  <span className="tag">暂不支持一键接入</span>
                )}
              </div>
            ))}
          </div>
          <div className="field-hint">
            当前版本只对 Codex 做一键接入与还原；其他客户端保留为只读状态，避免误改它们各自的配置格式。
          </div>
        </div>
      ) : (
        <div className="gw-form">
          <button type="button" className="btn btn-quiet btn-sm gw-back" onClick={() => { setSelected(null); setError(''); }}>← 返回 Agent 列表</button>
          {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}

          {connected && agent?.binding ? (
            <>
              <div className="gw-modal-note">
                <StatusMark tone="done" />
                <span>Codex 已接入本地服务，下一条请求会按 <span className="mono">{agent.binding.model}</span> 走共享供应商池。</span>
              </div>
              <div className="gw-facts">
                <div><span>绑定模型</span><span className="mono">{agent.binding.model}</span></div>
                <div><span>匹配供应商</span><span>{agent.binding.provider_name ?? '按模型目录动态匹配'}</span></div>
                <div><span>Agent 令牌</span><span className="mono">{agent.binding.token_hint ?? '—'}</span></div>
                <div><span>配置文件</span><span className="mono gw-break">{agent.binding.config_path}</span></div>
                <div><span>接入时间</span><span>{formatDateTime(agent.binding.connected_at)}</span></div>
              </div>
              {agent.binding.config_changed && (
                <div className="gw-alert gw-alert-warn">接入之后 Codex 配置文件被外部改动过。还原只撤销 System8 写入的 model_provider、model 与 system8 块，保留其他改动；下面先展示将发生的差异。</div>
              )}
              <div className="gw-section-label">断开后将还原的配置</div>
              {disconnectPreview.isLoading && <div className="gw-inline-loading">正在读取配置差异…</div>}
              {disconnectPreview.isError && <div className="gw-alert gw-alert-danger">{errorText(disconnectPreview.error)}</div>}
              {disconnectPreview.data && <DiffBlock rows={disconnectPreview.data.diff} />}
            </>
          ) : (
            <>
              <div className="gw-modal-note">
                <StatusMark tone="running" />
                <span>接入只改 Codex 的 <span className="mono">model_provider</span>、<span className="mono">model</span> 和受管 <span className="mono">[model_providers.system8]</span> 块；其余配置原样保留。</span>
              </div>
              {availableModels.length === 0 ? (
                <div className="gw-alert gw-alert-warn">还没有可用的共享供应商模型。先在本地服务页添加供应商、填写 Key 并启用，再回来接入 Codex。</div>
              ) : (
                <label className="field">
                  <span className="field-label">用哪个模型接入 Codex</span>
                  <select className="select" value={model} onChange={(event) => setModel(event.target.value)}>
                    {availableModels.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                  <span className="field-hint">写入 Codex config.toml 的 model 字段；网关照模型名匹配供应商，也可以手动改成目录外模型。</span>
                </label>
              )}
              {model && preview.isLoading && <div className="gw-inline-loading">正在生成配置预览…</div>}
              {model && preview.isError && <div className="gw-alert gw-alert-danger">{errorText(preview.error)}</div>}
              {preview.data && (
                <>
                  <div className="gw-facts">
                    <div><span>配置文件</span><span className="mono gw-break">{preview.data.file}</span></div>
                    <div><span>文件状态</span><span>{preview.data.exists ? '已存在，写入前自动备份' : '不存在，将新建'}</span></div>
                    <div><span>本地网关</span><span className="mono">{preview.data.gateway_url}</span></div>
                  </div>
                  <div className="gw-section-label">配置差异（令牌已遮挡）</div>
                  <DiffBlock rows={preview.data.diff} />
                  <div className="field-hint">{preview.data.preserved_note}。{preview.data.token_note}。</div>
                </>
              )}
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}

function RequestsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const requests = useGatewayRequests(open);
  return (
    <Dialog open={open} onClose={onClose} kicker="本地服务" title="请求日志" className="gw-modal-logs">
      <div className="stack" style={{ gap: 10 }}>
        <div className="tiny muted">只记录模型、供应商、用量、耗时、状态和脱敏错误；不保存请求体、响应正文或任何 Key。</div>
        {requests.isLoading && <Loading label="正在读取请求日志" />}
        {requests.isError && <ErrorState error={requests.error} retry={() => requests.refetch()} />}
        {requests.data && requests.data.items.length === 0 && (
          <div className="gw-empty gw-empty-small"><strong>还没有请求经过本地服务</strong><span>把 Codex 接入本地服务后，在 Codex 里发一条消息试试。</span></div>
        )}
        {requests.data && requests.data.items.length > 0 && (
          <div className="gw-log-list">
            {requests.data.items.map((row) => (
              <div className="gw-log-row" key={row.id}>
                <div className="gw-log-main">
                  <span className={`gw-status gw-status-${row.status}`}>{row.status === 'ok' ? '成功' : '失败'}</span>
                  <span className="mono">{row.request_model || '—'}</span>
                  <span className="muted">via {row.provider_name ?? '—'}</span>
                  <span className="gw-log-tags">
                    {row.protocol_in && row.protocol_upstream && row.protocol_in !== row.protocol_upstream
                      ? <span className="tag">{row.protocol_in} → {row.protocol_upstream}</span>
                      : <span className="tag">{row.protocol_upstream ?? row.protocol_in ?? '—'}</span>}
                    {row.failovers > 0 && <span className="tag gw-tag-warn">换上游 {row.failovers}</span>}
                  </span>
                </div>
                <div className="gw-log-meta tiny muted">
                  <span>{formatDateTime(row.created_at)}</span>
                  <span>{row.agent}{row.session_key && !row.session_key.endsWith(':default') ? ` · ${row.session_key}` : ''}</span>
                  <span>{row.http_status ?? '—'}</span>
                  <span>{row.total_tokens != null ? `${formatInt(row.total_tokens)} Tokens` : 'Tokens —'}</span>
                  {(row.cache_read_tokens ?? 0) > 0 && <span>缓存读 {formatInt(row.cache_read_tokens)}</span>}
                  {(row.cache_write_tokens ?? 0) > 0 && <span>缓存写 {formatInt(row.cache_write_tokens)}</span>}
                  <span>{row.cost_cny != null ? formatCost(row.cost_cny) : '费用 —'}</span>
                  <span>{row.ttft_ms != null ? `首字 ${row.ttft_ms} ms` : '首字 —'}</span>
                  <span>{row.duration_ms != null ? `${row.duration_ms} ms` : '耗时 —'}</span>
                </div>
                {row.attempts && row.attempts.length > 1 && (
                  <div className="gw-log-meta tiny muted">
                    {row.attempts.map((attempt, index) => (
                      <span key={index}>
                        尝试 {index + 1}：{attempt.provider_name ?? attempt.provider_id ?? '—'} · {attempt.status === 'ok' ? '成功' : (attempt.code ?? attempt.http_status ?? '失败')}
                      </span>
                    ))}
                  </div>
                )}
                {row.error && <div className="gw-log-error mono">{row.error}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function RecentRequestsTable({ rows }: { rows: GatewayRequestRow[] }) {
  return (
    <div className="gw-mini-table" role="table" aria-label="最近请求">
      <div className="gw-mini-head" role="row">
        <span>时间</span>
        <span>模型 / 供应商</span>
        <span>协议</span>
        <span>状态</span>
        <span>Tokens</span>
        <span>耗时</span>
      </div>
      {rows.slice(0, 7).map((row) => (
        <div className="gw-mini-row" role="row" key={row.id}>
          <span className="mono tiny">{formatTime(row.created_at)}</span>
          <span className="gw-mini-model">
            <span className="mono">{row.request_model || '—'}</span>
            <span className="tiny muted">{row.provider_name ?? '—'}{row.failovers > 0 ? ` · 换上游 ${row.failovers}` : ''}</span>
          </span>
          <span className="tiny">
            {row.protocol_in && row.protocol_upstream && row.protocol_in !== row.protocol_upstream
              ? `${row.protocol_in}→${row.protocol_upstream}`
              : (row.protocol_upstream ?? '—')}
          </span>
          <span><span className={`gw-status gw-status-${row.status}`}>{row.status === 'ok' ? '成功' : '失败'}</span></span>
          <span className="mono tiny">{row.total_tokens != null ? formatInt(row.total_tokens) : '—'}</span>
          <span className="mono tiny">{row.duration_ms != null ? `${row.duration_ms} ms` : '—'}</span>
        </div>
      ))}
    </div>
  );
}

export function LocalGatewayPage() {
  const toast = useToast();
  const overview = useGatewayOverview();
  const rotate = useRotateGatewayToken();
  const [providerDrawer, setProviderDrawer] = useState<string | 'new' | null>(null);
  const [agentDrawer, setAgentDrawer] = useState(false);
  const [logsDrawer, setLogsDrawer] = useState(false);
  const [tab, setTab] = useState<'overview' | 'groups' | 'assets' | 'backups'>('overview');
  const data = overview.data;
  const providers = data?.providers ?? [];
  const enabledProviders = providers.filter((item) => item.enabled).length;
  const connectedAgents = (data?.agents ?? []).filter((item) => item.binding).length;
  const editingProvider = providerDrawer && providerDrawer !== 'new'
    ? providers.find((item) => item.id === providerDrawer) ?? null
    : null;

  async function handleRotate() {
    try {
      const result = await rotate.mutateAsync();
      toast.push(`全局网关令牌已更换，尾号 ${result.token_hint.slice(-4)}；已接入 Agent 使用各自独立令牌，不受影响`);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  }

  return (
    <>
      <PageHead
        crumb={[{ label: 'Agent 连接', to: '/agents' }, { label: '本地服务' }]}
        title="本地服务"
        actions={(
          <>
            <button type="button" className="btn" onClick={() => { void overview.refetch(); }}>刷新</button>
            <button type="button" className="btn btn-primary" onClick={() => setProviderDrawer('new')}>添加供应商</button>
          </>
        )}
      />

      <div className="gw-page-tabs">
        <div className="seg" role="tablist" aria-label="本地服务分区">
          <button type="button" role="tab" aria-selected={tab === 'overview'} className={`seg-item${tab === 'overview' ? ' is-active' : ''}`} onClick={() => setTab('overview')}>总览</button>
          <button type="button" role="tab" aria-selected={tab === 'groups'} className={`seg-item${tab === 'groups' ? ' is-active' : ''}`} onClick={() => setTab('groups')}>
            模型组{data ? ` ${data.groups?.length ?? 0}` : ''}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'assets'} className={`seg-item${tab === 'assets' ? ' is-active' : ''}`} onClick={() => setTab('assets')}>共享资产</button>
          <button type="button" role="tab" aria-selected={tab === 'backups'} className={`seg-item${tab === 'backups' ? ' is-active' : ''}`} onClick={() => setTab('backups')}>备份与恢复</button>
        </div>
        <span className="tiny muted">供应商 · 模型组 · MCP / Prompt / Skill · 加密快照统一收在本地服务里</span>
      </div>

      {overview.isLoading && tab === 'overview' && <div className="card" style={{ padding: 18 }}><Loading label="正在读取本地服务状态" /></div>}
      {overview.isError && tab === 'overview' && <div className="card" style={{ padding: 18 }}><ErrorState error={overview.error} retry={() => overview.refetch()} /></div>}

      {tab === 'groups' && data && <GatewayGroupsPanel groups={data.groups ?? []} providers={providers} />}
      {tab === 'assets' && <GatewayAssetsPanel />}
      {tab === 'backups' && <GatewayBackupsPanel />}

      {tab === 'overview' && data && (
        <>
          <div className="gw-stats" aria-label="今日网关用量">
            <div className="gw-stat">
              <span className="gw-stat-label">今日调用</span>
              <span className="gw-stat-value num">{formatInt(data.today.calls)}</span>
              <span className="gw-stat-hint">{data.today.calls > 0 ? '经过本地服务的请求' : '今天还没有经过本地服务的请求。'}</span>
            </div>
            <div className="gw-stat">
              <span className="gw-stat-label">成功率</span>
              <span className="gw-stat-value num">{data.today.success_rate == null ? '—' : `${data.today.success_rate}%`}</span>
              <span className="gw-stat-hint">成功请求占今日调用比例</span>
            </div>
            <div className="gw-stat">
              <span className="gw-stat-label">Tokens</span>
              <span className="gw-stat-value num">{formatInt(data.today.tokens)}</span>
              <span className="gw-stat-hint">上游返回的输入 + 输出 Token</span>
            </div>
            <div className="gw-stat">
              <span className="gw-stat-label">估算费用</span>
              <span className="gw-stat-value num">{formatCost(data.today.cost_cny)}</span>
              <span className="gw-stat-hint">{data.today.cost_cny == null ? '在供应商里填上模型单价后估算' : '按供应商单价估算，仅供本地参考'}</span>
            </div>
          </div>

          <div className="gw-topology">
            <div className="gw-topology-head">
              <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                <span className="tag">服务拓扑</span>
                <span className="tiny muted">按模型名或模型组路由 · 四协议互转 · 失败切换</span>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setLogsDrawer(true)}>请求日志</button>
            </div>
            <div className="gw-graph">
              <div className="gw-col">
                <div className="gw-col-head"><span>Agent</span><span>当前路径</span></div>
                <div className="gw-agent-rows">
                  {data.agents.map((agent) => (
                    <button
                      type="button"
                      className={`gw-agent-row${agent.binding ? ' is-gateway' : ''}`}
                      key={agent.key}
                      onClick={() => setAgentDrawer(true)}
                      title={agent.binding ? '管理接入' : agent.supported ? '接入本地服务' : '暂不支持一键接入'}
                    >
                      <StatusMark tone={agent.binding ? 'done' : agent.mode === 'direct' ? 'running' : 'idle'} />
                      <span className="gw-agent-name">{agent.name}</span>
                      <span className="gw-agent-label">{agent.label}</span>
                      {agent.binding && agent.binding.config_changed && <span className="tag gw-tag-warn">配置已变</span>}
                    </button>
                  ))}
                </div>
                <button type="button" className="gw-add-row" onClick={() => setAgentDrawer(true)}>＋ 接入 Agent</button>
                <div className="tiny muted gw-col-foot">当前已接入 {connectedAgents} 个；Codex 可一键接入并预览还原。</div>
              </div>

              <div className="gw-center">
                <div className="gw-node">
                  <div className="gw-node-top">
                    <span className="gw-logo" aria-hidden="true">S8</span>
                    <div className="gw-node-title">
                      <strong>System8 本地服务</strong>
                      <span className="mono tiny muted">{hostLabel(data.gateway.base_url)}</span>
                    </div>
                    <span className="gw-live"><StatusMark tone="done" />运行中</span>
                  </div>
                  <div className="gw-node-rule"><span>按模型名路由 · 四协议互转 · 每个 Agent 独立令牌</span></div>
                  <div className="gw-node-metrics">
                    <div><strong className="num">{data.gateway.recent_calls}</strong><span>近期请求</span></div>
                    <div><strong className="num">{data.gateway.recent_failovers}</strong><span>换上游</span></div>
                    <div><strong className="num">{data.gateway.cooldown_keys}</strong><span>冷却 Key</span></div>
                    <div><strong className="num">{data.gateway.breaker_open}</strong><span>熔断</span></div>
                  </div>
                </div>
                <div className="gw-center-note tiny muted">共用同一份供应商池；每个请求重新读取配置，已打开的对话下一条请求就生效。</div>
              </div>

              <div className="gw-col">
                <div className="gw-col-head"><span>共享供应商</span><span>今日调用</span></div>
                <div className="gw-provider-rows">
                  {providers.length === 0 && (
                    <div className="gw-empty-inline">
                      还没有共享供应商。添加一个上游地址和 Key，网关才开始转发。
                    </div>
                  )}
                  {providers.map((provider) => (
                    <button type="button" className="gw-provider-row" key={provider.id} onClick={() => setProviderDrawer(provider.id)}>
                      <div className="gw-provider-top">
                        <StatusMark tone={providerTone(provider)} />
                        <span className="gw-provider-name">{provider.name}</span>
                        {!provider.enabled && <span className="tag">已停用</span>}
                        {provider.enabled && !provider.has_key && <span className="tag gw-tag-warn">未设置凭据</span>}
                        <span className="gw-provider-count num">{provider.today_calls ?? 0}</span>
                      </div>
                      <div className="gw-provider-meta tiny muted">
                        <span>{provider.protocol_label}</span>
                        <span className="mono">{hostLabel(provider.base_url)}</span>
                        <span>{provider.models.length} 个模型</span>
                        <span>{provider.key_count} 把 Key</span>
                        {provider.account_count > 0 && <span>{provider.active_account_count}/{provider.account_count} 订阅</span>}
                      </div>
                    </button>
                  ))}
                </div>
                <button type="button" className="gw-add-row" onClick={() => setProviderDrawer('new')}>＋ 添加供应商</button>
                <div className="tiny muted gw-col-foot">启用 {enabledProviders} / 共 {providers.length} 个供应商；Key 只显示尾号。</div>
              </div>
            </div>
          </div>

          <div className="gw-lower">
            <div className="gw-panel gw-recent">
              <div className="gw-panel-head">
                <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <span className="tag">最近请求</span>
                  <span className="tiny muted">经过本地服务的真实调用</span>
                </div>
                {data.requests.length > 0 && <button type="button" className="btn btn-sm" onClick={() => setLogsDrawer(true)}>全部请求</button>}
              </div>
              {data.requests.length === 0 ? (
                <div className="gw-empty">
                  <strong>还没有请求经过本地服务</strong>
                  <span>把 Codex 接入本地服务后，在 Codex 里发一条消息试试。</span>
                </div>
              ) : (
                <RecentRequestsTable rows={data.requests} />
              )}
            </div>

            <div className="gw-panel gw-config">
              <div className="gw-panel-head">
                <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <span className="tag">网关配置</span>
                  <span className="tiny muted">仅本机可访问</span>
                </div>
              </div>
              <div className="gw-facts">
                <div><span>网关地址</span><span className="mono gw-break">{data.gateway.base_url}</span></div>
                <div><span>全局令牌</span><span className="mono">{data.gateway.token_hint}</span></div>
                <div><span>默认 Key 策略</span><span>{data.gateway.key_policy === 'sticky' ? '会话粘性' : '轮换'}</span></div>
                <div><span>鉴权失败</span><span>{data.gateway.disable_on_auth_error ? '自动停用坏 Key' : '仅冷却 60 秒'}</span></div>
                <div><span>协议互转</span><span>Chat · Responses · Anthropic · Gemini</span></div>
                <div><span>模型组</span><span>{data.groups?.length ?? 0} 个 · {providers.reduce((sum, item) => sum + item.account_count, 0)} 个订阅账号</span></div>
              </div>
              <div className="gw-config-actions">
                <button type="button" className="btn btn-sm" disabled={rotate.isPending} onClick={handleRotate}>
                  {rotate.isPending ? '更换中…' : '更换全局令牌'}
                </button>
                <span className="tiny muted">仅用于手工接入；已接入 Agent 各用独立令牌。</span>
              </div>
            </div>
          </div>
        </>
      )}

      <ProviderModal
        target={editingProvider}
        isNew={providerDrawer === 'new'}
        protocols={data?.protocols ?? []}
        onClose={() => setProviderDrawer(null)}
      />
      {data && <AgentModal open={agentDrawer} data={data} onClose={() => setAgentDrawer(false)} />}
      <RequestsModal open={logsDrawer} onClose={() => setLogsDrawer(false)} />
    </>
  );
}