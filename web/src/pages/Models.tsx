import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ErrorState, Loading, PageHead } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import {
  useAddGatewayKey,
  useDeleteGatewayProvider,
  useDiscoverGatewayModels,
  useGatewayProviders,
  useRemoveGatewayKey,
  useSaveGatewayProvider,
  useTestGatewayProvider,
  useToggleGatewayProvider,
  type GatewayProtocol,
  type GatewayProvider,
} from '../lib/queries';
import '../styles/models.css';

const PROTOCOLS: Array<{ value: GatewayProtocol; label: string; hint: string }> = [
  { value: 'chat', label: 'OpenAI Chat Completions', hint: '兼容 OpenAI / DeepSeek / 通义 / Moonshot / OpenRouter 等' },
  { value: 'responses', label: 'OpenAI Responses', hint: 'OpenAI Responses 接口' },
  { value: 'anthropic', label: 'Anthropic Messages', hint: 'Claude 官方接口' },
  { value: 'gemini', label: 'Gemini Native', hint: 'Google Gemini 原生接口' },
];

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export function ModelsPage() {
  const providers = useGatewayProviders();
  const toggle = useToggleGatewayProvider();
  const remove = useDeleteGatewayProvider();
  const testConnection = useTestGatewayProvider();
  const toast = useToast();
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [deleting, setDeleting] = useState<GatewayProvider | null>(null);
  const [testingId, setTestingId] = useState('');

  if (providers.isLoading) return <Loading />;
  if (providers.isError) return <ErrorState error={providers.error} retry={() => void providers.refetch()} />;
  const items = providers.data?.items ?? [];

  const doToggle = async (provider: GatewayProvider) => {
    try {
      await toggle.mutateAsync({ id: provider.id, enabled: !provider.enabled });
      toast.push(provider.enabled ? `已停用「${provider.name}」，它的模型不再出现在新建对话里。` : `已启用「${provider.name}」。`, 'ok', provider.enabled ? '已停用' : '已启用');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error', '操作失败');
    }
  };

  const doTest = async (provider: GatewayProvider) => {
    setTestingId(provider.id);
    try {
      const result = await testConnection.mutateAsync({ id: provider.id, model: provider.models[0] ?? '' });
      if (result.ok) toast.push(`${provider.name} 连接成功，耗时 ${result.duration_ms} ms。`, 'ok', '连接正常');
      else toast.push(result.error_excerpt || `上游返回 ${result.http_status || result.status_code}`, 'error', '连接失败');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '测试失败', 'error', '测试失败');
    } finally {
      setTestingId('');
    }
  };

  const doDelete = async () => {
    if (!deleting) return;
    const target = deleting;
    try {
      await remove.mutateAsync(target.id);
      setDeleting(null);
      toast.push(`已删除「${target.name}」。`, 'ok', '已删除供应商');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '删除失败', 'error', '删除失败');
    }
  };

  const editingProvider = editing && editing !== 'new' ? items.find((item) => item.id === editing) ?? null : null;

  return (
    <>
      <PageHead
        title="模型"
        actions={items.length > 0
          ? <button type="button" className="btn btn-primary btn-sm" data-testid="model-add" onClick={() => setEditing('new')}>添加供应商</button>
          : undefined}
      />

      {items.length === 0 ? (
        <div className="models-empty" data-testid="models-empty">
          <h2>还没有配置模型</h2>
          <p>添加一个模型供应商：填好接口地址、API Key 和模型名，就能在会话里直接选它回答问题；需要多个 Agent 分工时，再在会话里把本机 Agent 或其他模型成员拉进来协作。</p>
          <button type="button" className="btn btn-primary" data-testid="model-empty-add" onClick={() => setEditing('new')}>添加供应商</button>
        </div>
      ) : (
        <div className="models-list" data-testid="models-list">
          {items.map((provider) => {
            const ready = provider.enabled && provider.has_key && provider.models.length > 0;
            return (
              <section className="model-provider" key={provider.id} data-testid={`model-provider-${provider.id}`}>
                <div className="model-provider-head">
                  <div className="model-provider-title">
                    <h2>{provider.name}</h2>
                    <span className={`model-status ${ready ? 'is-ok' : 'is-warn'}`}>
                      {!provider.enabled ? '已停用' : !provider.has_key ? '缺少 Key' : provider.models.length === 0 ? '还没有模型' : '可用'}
                    </span>
                  </div>
                  <div className="model-provider-actions">
                    <button type="button" className="btn btn-quiet btn-sm" data-testid={`model-test-${provider.id}`} disabled={testingId === provider.id} onClick={() => void doTest(provider)}>
                      {testingId === provider.id ? '测试中…' : '测试'}
                    </button>
                    <button type="button" className="btn btn-quiet btn-sm" data-testid={`model-toggle-${provider.id}`} disabled={toggle.isPending} onClick={() => void doToggle(provider)}>
                      {provider.enabled ? '停用' : '启用'}
                    </button>
                    <button type="button" className="btn btn-sm" data-testid={`model-edit-${provider.id}`} onClick={() => setEditing(provider.id)}>编辑</button>
                    <button type="button" className="btn btn-quiet btn-sm model-danger" data-testid={`model-delete-${provider.id}`} onClick={() => setDeleting(provider)}>删除</button>
                  </div>
                </div>
                <div className="model-provider-meta">
                  <span>{provider.protocol_label}</span>
                  <span title={provider.base_url}>{hostOf(provider.base_url)}</span>
                  <span>{provider.has_key ? (provider.key_count > 0 ? `${provider.key_count} 个 Key` : '订阅账号') : '还没有 Key'}</span>
                </div>
                <div className="model-chips">
                  {provider.models.map((model) => <span className="model-chip" key={model}>{model}</span>)}
                  {provider.models.length === 0 && <span className="model-chip is-empty">点「编辑」里的「从接口获取模型」</span>}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {items.length > 0 && (
        <div className="models-foot">
          <span>模型调用统一走本机网关，Key 只保存在这台电脑。</span>
          <Link to="/gateway" className="models-advanced">高级：本地服务</Link>
        </div>
      )}

      {editing && (editing === 'new' || editingProvider) && (
        <ProviderDialog
          provider={editing === 'new' ? null : editingProvider}
          onClose={() => setEditing(null)}
        />
      )}

      {deleting && (
        <Dialog
          open
          title={`删除「${deleting.name}」？`}
          onClose={() => setDeleting(null)}
          footer={(
            <div className="chat-dialog-foot">
              <button type="button" className="btn btn-quiet" onClick={() => setDeleting(null)}>取消</button>
              <button type="button" className="btn btn-danger" data-testid="model-delete-confirm" onClick={() => void doDelete()} disabled={remove.isPending}>
                {remove.isPending ? '删除中…' : '删除供应商'}
              </button>
            </div>
          )}
        >
          <p className="models-delete-note">删除后，使用它模型的对话将不能再调用；历史消息仍保留。</p>
        </Dialog>
      )}
    </>
  );
}

function ProviderDialog({ provider, onClose }: { provider: GatewayProvider | null; onClose: () => void }) {
  const save = useSaveGatewayProvider();
  const discover = useDiscoverGatewayModels();
  const addKey = useAddGatewayKey();
  const removeKey = useRemoveGatewayKey();
  const toast = useToast();
  const [name, setName] = useState(provider?.name ?? '');
  const [protocol, setProtocol] = useState<GatewayProtocol>(provider?.protocol ?? 'chat');
  const [baseUrl, setBaseUrl] = useState(provider?.base_url ?? '');
  const [modelsText, setModelsText] = useState(provider?.models?.join('\n') ?? '');
  const [apiKey, setApiKey] = useState('');
  const [newKey, setNewKey] = useState('');
  const [error, setError] = useState('');
  const [discovering, setDiscovering] = useState(false);

  useEffect(() => {
    setError('');
  }, [provider?.id]);

  const submit = async () => {
    setError('');
    const models = modelsText.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean);
    const uniqueModels = [...new Set(models)];
    if (!name.trim()) { setError('填写供应商名称'); return; }
    if (!baseUrl.trim()) { setError('填写接口地址 Base URL'); return; }
    if (!/^https?:\/\//i.test(baseUrl.trim())) { setError('接口地址要以 http:// 或 https:// 开头'); return; }
    if (uniqueModels.length === 0) { setError('至少填一个模型名，一行一个'); return; }
    if (!provider && !apiKey.trim()) { setError('填写 API Key'); return; }
    try {
      const saved = await save.mutateAsync({
        id: provider?.id,
        provider: {
          name: name.trim(),
          protocol,
          base_url: baseUrl.trim(),
          models: uniqueModels,
          ...(provider ? {} : { api_key: apiKey.trim() }),
        },
      });
      toast.push(provider ? `已保存「${saved.name}」。` : `已添加「${saved.name}」，现在可以在新建对话里选它的模型。`, 'ok', provider ? '已保存' : '供应商已添加');
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败');
    }
  };

  const doDiscover = async () => {
    if (!provider) return;
    setDiscovering(true);
    try {
      const result = await discover.mutateAsync(provider.id);
      setModelsText(result.provider.models.join('\n'));
      toast.push(`从接口读到 ${result.count} 个模型${result.added.length > 0 ? `，新增 ${result.added.length} 个` : ''}。`, 'ok', '模型列表已更新');
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '获取模型失败', 'error', '获取失败');
    } finally {
      setDiscovering(false);
    }
  };

  const doAddKey = async () => {
    if (!provider || !newKey.trim()) return;
    try {
      await addKey.mutateAsync({ id: provider.id, api_key: newKey.trim() });
      setNewKey('');
      toast.push('已添加一把新 Key。', 'ok', 'Key 已添加');
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '添加 Key 失败', 'error', '添加失败');
    }
  };

  const doRemoveKey = async (keyId: string) => {
    if (!provider) return;
    try {
      await removeKey.mutateAsync({ id: provider.id, keyId });
      toast.push('已移除这把 Key。', 'ok', '已移除');
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '移除 Key 失败', 'error', '移除失败');
    }
  };

  const protocolHint = PROTOCOLS.find((item) => item.value === protocol)?.hint ?? '';

  return (
    <Dialog
      open
      title={provider ? '编辑供应商' : '添加供应商'}
      kicker="模型"
      onClose={onClose}
      footer={(
        <div className="chat-dialog-foot">
          <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" data-testid="model-save" onClick={() => void submit()} disabled={save.isPending}>
            {save.isPending ? '保存中…' : provider ? '保存' : '添加供应商'}
          </button>
        </div>
      )}
    >
      <div className="model-form" data-testid="model-form">
        {error && <div className="tm-form-error" role="alert">{error}</div>}
        <label className="field">
          <span className="field-label">名称</span>
          <input className="input" data-testid="model-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="如 DeepSeek / 公司 OpenAI / 本地 Ollama" autoFocus />
        </label>
        <label className="field">
          <span className="field-label">协议</span>
          <select className="select" data-testid="model-protocol" value={protocol} onChange={(event) => setProtocol(event.target.value as GatewayProtocol)}>
            {PROTOCOLS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <span className="field-hint">{protocolHint}</span>
        </label>
        <label className="field">
          <span className="field-label">接口地址 Base URL</span>
          <input className="input" data-testid="model-base-url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="如 https://api.deepseek.com/v1" />
        </label>
        {!provider && (
          <label className="field">
            <span className="field-label">API Key</span>
            <input className="input" type="password" data-testid="model-key" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-..." autoComplete="off" />
            <span className="field-hint">只保存在这台电脑的数据库里，页面只显示掩码。</span>
          </label>
        )}
        {provider && (
          <div className="field">
            <span className="field-label">API Key</span>
            <div className="model-keys" data-testid="model-keys">
              {provider.keys.length === 0 && provider.accounts.length === 0 && <span className="field-hint">还没有 Key，下面添加一把。</span>}
              {provider.keys.map((key) => (
                <span className="model-key-chip" key={key.id}>
                  <code>{key.hint}</code>
                  <button type="button" aria-label="移除这把 Key" onClick={() => void doRemoveKey(key.id)} disabled={removeKey.isPending}>×</button>
                </span>
              ))}
              {provider.accounts.map((account) => (
                <span className="model-key-chip" key={account.id}><code>{account.label} · 订阅账号</code></span>
              ))}
            </div>
            <div className="model-key-add">
              <input className="input" type="password" data-testid="model-new-key" value={newKey} onChange={(event) => setNewKey(event.target.value)} placeholder="再加一把 Key（用于轮换或备用）" autoComplete="off" />
              <button type="button" className="btn btn-sm" data-testid="model-add-key" onClick={() => void doAddKey()} disabled={!newKey.trim() || addKey.isPending}>添加 Key</button>
            </div>
          </div>
        )}
        <label className="field">
          <span className="field-label">模型</span>
          <textarea
            className="textarea model-models"
            rows={4}
            data-testid="model-models"
            value={modelsText}
            onChange={(event) => setModelsText(event.target.value)}
            placeholder={'一行一个模型名，例如：\ndeepseek-chat\ndeepseek-reasoner'}
          />
          <span className="field-hint">模型名要和接口里的调用名一致；新建对话时会按「供应商 · 模型」列出来。</span>
        </label>
        {provider && (
          <div className="model-discover-row">
            <button type="button" className="btn btn-sm" data-testid="model-discover" onClick={() => void doDiscover()} disabled={discovering}>
              {discovering ? '读取中…' : '从接口获取模型'}
            </button>
            <span className="field-hint">用接口的 /models 自动更新上面的列表</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}