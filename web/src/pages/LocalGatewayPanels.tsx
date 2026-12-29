import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { ApiError } from '../lib/api';
import {
  useAddGatewayAccount,
  useCreateGatewayBackup,
  useDeleteGatewayAsset,
  useDeleteGatewayBackup,
  useDeleteGatewayGroup,
  useGatewayAssets,
  useGatewayBackups,
  useRemoveGatewayAccount,
  useRestoreGatewayBackup,
  useSaveGatewayAsset,
  useSaveGatewayGroup,
  useSyncGatewayAsset,
  useUnsyncGatewayAsset,
  useUpdateGatewayAccount,
  type GatewayAsset,
  type GatewayAssetClient,
  type GatewayAssetConfig,
  type GatewayAssetKind,
  type GatewayAssetOutcome,
  type GatewayBackup,
  type GatewayGroup,
  type GatewayGroupMember,
  type GatewayGroupStrategy,
  type GatewayProvider,
} from '../lib/queries';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';

function errorText(error: unknown) {
  if (error instanceof ApiError) return `${error.message}（${error.code}）`;
  if (error instanceof Error) return error.message;
  return String(error ?? '请求失败');
}

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

const STRATEGY_OPTIONS: Array<{ value: GatewayGroupStrategy; label: string; hint: string }> = [
  { value: 'sequential', label: '依次', hint: '按成员顺序，前面的失败就换下一个' },
  { value: 'round_robin', label: '轮换', hint: '不同会话轮流使用主成员' },
  { value: 'weighted', label: '按权重', hint: '按成员权重比例分配' },
  { value: 'quota', label: '额度优先', hint: '优先用订阅账号剩余额度最多的成员' },
  { value: 'speed', label: '速度优先', hint: '按近期首字耗时优先选更快成员' },
  { value: 'manual', label: '手动', hint: '只走第一个成员，不自动切换' },
];

/* ==================== 模型组 ==================== */

type MemberDraft = { provider_id: string; model: string; weight: string; enabled: boolean };

function GroupModal({
  target,
  isNew,
  providers,
  onClose,
}: {
  target: GatewayGroup | null;
  isNew: boolean;
  providers: GatewayProvider[];
  onClose: () => void;
}) {
  const toast = useToast();
  const save = useSaveGatewayGroup();
  const remove = useDeleteGatewayGroup();
  const [name, setName] = useState(target?.name ?? '');
  const [strategy, setStrategy] = useState<GatewayGroupStrategy>(target?.strategy ?? 'sequential');
  const [sticky, setSticky] = useState<'session' | 'cache'>(target?.sticky ?? 'session');
  const [hidden, setHidden] = useState(target?.hidden ?? false);
  const [members, setMembers] = useState<MemberDraft[]>(
    (target?.members ?? []).map((item) => ({
      provider_id: item.provider_id, model: item.model, weight: String(item.weight || 1), enabled: item.enabled !== false,
    })),
  );
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const firstProvider = providers[0];
  const providerById = useMemo(() => new Map(providers.map((item) => [item.id, item])), [providers]);

  function addMember() {
    if (!firstProvider) return;
    setMembers((list) => [...list, {
      provider_id: firstProvider.id, model: firstProvider.models[0] ?? '', weight: '1', enabled: true,
    }]);
  }

  function patchMember(index: number, patch: Partial<MemberDraft>) {
    setMembers((list) => list.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  }

  async function handleSave() {
    setError('');
    const cleanMembers: GatewayGroupMember[] = members
      .map((item) => ({
        provider_id: item.provider_id, model: item.model.trim(), weight: Math.max(1, Number(item.weight) || 1), enabled: item.enabled,
      }))
      .filter((item) => item.provider_id && item.model);
    if (!name.trim()) { setError('填写模型组名称'); return; }
    if (cleanMembers.length === 0) { setError('至少添加一个带模型名的成员'); return; }
    try {
      await save.mutateAsync({
        id: isNew ? undefined : target?.id,
        group: { name: name.trim(), strategy, sticky, hidden, members: cleanMembers },
      });
      toast.push(isNew ? '模型组已创建，可在列表复制调用名' : `已保存模型组 ${name.trim()}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleDelete() {
    if (!target) return;
    setError('');
    try {
      await remove.mutateAsync(target.id);
      toast.push(`已删除模型组 ${target.name}`);
      onClose();
    } catch (err) {
      setConfirmDelete(false);
      setError(errorText(err));
    }
  }

  return (
    <>
      <Dialog
        open
        onClose={onClose}
        kicker="模型组"
        title={isNew ? '创建模型组' : target?.name ?? '模型组'}
        className="gw-modal-group"
        footer={(
          <div className="gw-modal-foot">
            {!isNew && <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)}>删除模型组</button>}
            <span style={{ flex: 1 }} />
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" disabled={save.isPending} onClick={handleSave}>{save.isPending ? '保存中…' : isNew ? '创建模型组' : '保存修改'}</button>
          </div>
        )}
      >
        <div className="gw-form">
          {!isNew && target && (
            <div className="gw-modal-note">
              <span className="tag">调用名</span>
              <span className="mono">{target.model_ref}</span>
              <span className="tiny muted">在客户端的 model 里填它，就会按这个组的策略分配成员</span>
            </div>
          )}
          {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
          {providers.length === 0 && <div className="gw-alert gw-alert-warn">还没有共享供应商，先回总览添加供应商并填好 Key / 订阅账号，再建模型组。</div>}
          <div className="gw-form-grid">
            <label className="field gw-span-2">
              <span className="field-label">名称</span>
              <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="主力聚合组 / 便宜优先 / 订阅额度池" autoFocus />
            </label>
            <label className="field">
              <span className="field-label">分配策略</span>
              <select className="select" value={strategy} onChange={(event) => setStrategy(event.target.value as GatewayGroupStrategy)}>
                {STRATEGY_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <span className="field-hint">{STRATEGY_OPTIONS.find((item) => item.value === strategy)?.hint}</span>
            </label>
            <label className="field">
              <span className="field-label">固定方式</span>
              <select className="select" value={sticky} onChange={(event) => setSticky(event.target.value as 'session' | 'cache')}>
                <option value="session">整个会话固定</option>
                <option value="cache">缓存期内固定（5 分钟）</option>
              </select>
              <span className="field-hint">轮换/权重/额度/速度策略下，同一会话固定走同一主成员</span>
            </label>
            <label className="field gw-span-2">
              <span className="field-label">成员显示</span>
              <span className="gw-check-line">
                <input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)} />
                <span>隐藏成员模型：组里的成员不再作为独立模型出现在 /v1/models 里，只能通过这个组调用</span>
              </span>
            </label>
          </div>

          <div className="gw-section-label">成员与权重（支持模型通配符，如 gpt-*）</div>
          <div className="gw-member-editor">
            {members.length === 0 && <div className="tiny muted">还没有成员，点下面按钮添加。</div>}
            {members.map((member, index) => {
              const provider = providerById.get(member.provider_id);
              const listId = `gw-models-${index}-${member.provider_id}`;
              return (
                <div className={`gw-member-row${member.enabled ? '' : ' is-off'}`} key={index}>
                  <select
                    className="select"
                    value={member.provider_id}
                    onChange={(event) => patchMember(index, { provider_id: event.target.value })}
                    aria-label="成员供应商"
                  >
                    {providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    {!provider && <option value={member.provider_id}>{member.provider_id}</option>}
                  </select>
                  <input
                    className="input mono"
                    list={listId}
                    value={member.model}
                    onChange={(event) => patchMember(index, { model: event.target.value })}
                    placeholder={provider?.models[0] ?? '模型名 / gpt-*'}
                    aria-label="成员模型"
                  />
                  <datalist id={listId}>
                    {(provider?.models ?? []).map((model) => <option key={model} value={model} />)}
                  </datalist>
                  <input
                    className="input mono gw-member-weight"
                    type="number"
                    min={1}
                    max={100}
                    value={member.weight}
                    onChange={(event) => patchMember(index, { weight: event.target.value })}
                    title="权重（按权重策略时生效）"
                    aria-label="成员权重"
                  />
                  <label className="gw-check-line gw-member-enabled" title="停用此成员">
                    <input type="checkbox" checked={member.enabled} onChange={(event) => patchMember(index, { enabled: event.target.checked })} />
                    <span className="tiny">启用</span>
                  </label>
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setMembers((list) => list.filter((_, idx) => idx !== index))}>移除</button>
                </div>
              );
            })}
          </div>
          <div>
            <button type="button" className="btn btn-sm" onClick={addMember} disabled={providers.length === 0}>＋ 添加成员</button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        kicker="不可撤销"
        title="删除模型组"
        footer={(
          <div className="row-between">
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={remove.isPending} onClick={handleDelete}>{remove.isPending ? '删除中…' : '确认删除'}</button>
          </div>
        )}
      >
        <p className="gw-dialog-text">删除后 <strong>{target?.name}</strong> 的策略和成员列表会移除；正在使用 <span className="mono">{target?.model_ref}</span> 的 Agent 需要换模型。</p>
      </Dialog>
    </>
  );
}

export function GatewayGroupsPanel({ groups, providers }: { groups: GatewayGroup[]; providers: GatewayProvider[] }) {
  const toast = useToast();
  const [editing, setEditing] = useState<GatewayGroup | 'new' | null>(null);
  const target = editing && editing !== 'new' ? groups.find((item) => item.id === editing.id) ?? editing : null;
  const providerById = useMemo(() => new Map(providers.map((item) => [item.id, item])), [providers]);

  async function copyRef(ref: string) {
    try {
      await navigator.clipboard.writeText(ref);
      toast.push(`已复制 ${ref}`);
    } catch {
      toast.push(ref);
    }
  }

  return (
    <div className="gw-tab-panel">
      <div className="gw-panel gw-panel-wide">
        <div className="gw-panel-head">
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span className="tag">模型组</span>
            <span className="tiny muted">同一个调用名按策略分配多个供应商 / 账号；请求失败按成员顺序切换</span>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>创建模型组</button>
        </div>
        {groups.length === 0 ? (
          <div className="gw-empty">
            <strong>还没有模型组</strong>
            <span>把多个供应商或订阅账号绑到一个 <span className="mono">group/&lt;id&gt;</span> 调用名上，按依次、轮换、权重、额度、速度或手动策略分配。</span>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>创建第一个模型组</button>
          </div>
        ) : (
          <div className="gw-group-list">
            {groups.map((group) => (
              <div className="gw-group-card" key={group.id}>
                <div className="gw-group-main">
                  <div className="gw-group-title">
                    <strong>{group.name}</strong>
                    <span className="tag gw-tag-blue">{group.strategy_label}</span>
                    <span className="tag">{group.sticky === 'session' ? '整个会话固定' : '缓存期内固定'}</span>
                    {group.hidden && <span className="tag gw-tag-warn">隐藏成员</span>}
                  </div>
                  <button type="button" className="gw-model-ref mono" title="点击复制调用名" onClick={() => copyRef(group.model_ref)}>
                    {group.model_ref}
                  </button>
                  <div className="gw-group-members">
                    {group.members.map((member, index) => (
                      <span className={`gw-group-chip${member.enabled === false ? ' is-off' : ''}`} key={`${member.provider_id}-${member.model}-${index}`}>
                        {providerById.get(member.provider_id)?.name ?? member.provider_id}
                        <span className="mono"> / {member.model}</span>
                        {group.strategy === 'weighted' && <span className="tiny muted"> ×{member.weight}</span>}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="gw-group-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setEditing(group)}>编辑</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {editing && (
        <GroupModal
          target={target}
          isNew={editing === 'new'}
          providers={providers}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/* ==================== 共享资产 MCP / Prompt / Skill ==================== */

const KIND_LABEL: Record<GatewayAssetKind, string> = { mcp: 'MCP', prompt: 'Prompt', skill: 'Skill' };

function parsePairLines(text: string, separator: ':' | '=') {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function pairsToLines(map: Record<string, string> | undefined, separator: ':' | '=') {
  return Object.entries(map ?? {}).map(([key, value]) => `${key}${separator === ':' ? ': ' : '='}${value}`).join('\n');
}

function AssetModal({
  target,
  isNew,
  onClose,
}: {
  target: GatewayAsset | null;
  isNew: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const save = useSaveGatewayAsset();
  const [kind, setKind] = useState<GatewayAssetKind>(target?.kind ?? 'mcp');
  const [name, setName] = useState(target?.name ?? '');
  const [description, setDescription] = useState(target?.description ?? '');
  const [enabled, setEnabled] = useState(target?.enabled ?? true);
  const [transport, setTransport] = useState<'http' | 'stdio'>(target?.config.transport === 'stdio' ? 'stdio' : 'http');
  const [url, setUrl] = useState(target?.config.url ?? '');
  const [headersText, setHeadersText] = useState(pairsToLines(target?.config.headers, ':'));
  const [command, setCommand] = useState(target?.config.command ?? '');
  const [argsText, setArgsText] = useState((target?.config.args ?? []).join('\n'));
  const [envText, setEnvText] = useState(pairsToLines(target?.config.env, '='));
  const [content, setContent] = useState(target?.content ?? '');
  const [error, setError] = useState('');

  async function handleSave() {
    setError('');
    if (!name.trim()) { setError('填写资产名称'); return; }
    let config: GatewayAssetConfig | undefined;
    if (kind === 'mcp') {
      if (transport === 'http') {
        if (!/^https?:\/\//i.test(url.trim())) { setError('HTTP MCP 需要一个 http:// 或 https:// 地址'); return; }
        config = { transport: 'http', url: url.trim(), headers: parsePairLines(headersText, ':') };
      } else {
        if (!command.trim()) { setError('本地 MCP 需要可执行命令'); return; }
        config = {
          transport: 'stdio', command: command.trim(),
          args: argsText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
          env: parsePairLines(envText, '='),
        };
      }
    } else if (!content.trim()) {
      setError(kind === 'prompt' ? '填写提示词内容' : '填写 Skill 内容');
      return;
    }
    try {
      await save.mutateAsync({
        id: isNew ? undefined : target?.id,
        asset: {
          kind, name: name.trim(), description: description.trim(), enabled,
          ...(kind === 'mcp' ? { config } : { content }),
        },
      });
      toast.push(isNew ? `已创建 ${KIND_LABEL[kind]} 资产 ${name.trim()}` : `已保存 ${name.trim()}`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      kicker="共享资产"
      title={isNew ? '新建共享资产' : target?.name ?? '共享资产'}
      className="gw-modal-asset"
      footer={(
        <div className="gw-modal-foot">
          <span style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" disabled={save.isPending} onClick={handleSave}>{save.isPending ? '保存中…' : isNew ? '创建资产' : '保存修改'}</button>
        </div>
      )}
    >
      <div className="gw-form">
        <div className="gw-modal-note">
          <span className="tag">一处维护</span>
          <span>资产保存在 System8；同步时写入各客户端配置的 System8 受管条目或受管块，不改用户其他配置。</span>
        </div>
        {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
        <div className="gw-form-grid">
          <label className="field">
            <span className="field-label">类型</span>
            <select className="select" value={kind} disabled={!isNew} onChange={(event) => setKind(event.target.value as GatewayAssetKind)}>
              <option value="mcp">MCP 服务</option>
              <option value="prompt">Prompt 指令</option>
              <option value="skill">Skill 技能</option>
            </select>
            <span className="field-hint">创建后类型不可更改</span>
          </label>
          <label className="field">
            <span className="field-label">名称</span>
            <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder={kind === 'mcp' ? 'shared-fs' : kind === 'prompt' ? '中文回答' : 'code-review'} autoFocus />
          </label>
          <label className="field gw-span-2">
            <span className="field-label">说明</span>
            <input className="input" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这个资产做什么，给谁用" />
          </label>
          {kind === 'mcp' ? (
            <>
              <label className="field">
                <span className="field-label">连接方式</span>
                <select className="select" value={transport} onChange={(event) => setTransport(event.target.value as 'http' | 'stdio')}>
                  <option value="http">HTTP / SSE 远程地址</option>
                  <option value="stdio">本地命令（stdio）</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">启用状态</span>
                <span className="gw-check-line">
                  <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
                  <span>{enabled ? '允许同步到客户端' : '停用，不同步'}</span>
                </span>
              </label>
              {transport === 'http' ? (
                <>
                  <label className="field gw-span-2">
                    <span className="field-label">服务地址</span>
                    <input className="input mono" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://mcp.example.com/mcp" />
                  </label>
                  <label className="field gw-span-2">
                    <span className="field-label">请求头（每行 Key: Value，已保存值显示为 ••••）</span>
                    <textarea className="textarea mono gw-code-input" rows={3} value={headersText} onChange={(event) => setHeadersText(event.target.value)} placeholder="Authorization: Bearer ..." />
                  </label>
                </>
              ) : (
                <>
                  <label className="field gw-span-2">
                    <span className="field-label">可执行命令</span>
                    <input className="input mono" value={command} onChange={(event) => setCommand(event.target.value)} placeholder="npx" />
                  </label>
                  <label className="field">
                    <span className="field-label">参数（每行一个）</span>
                    <textarea className="textarea mono gw-code-input" rows={3} value={argsText} onChange={(event) => setArgsText(event.target.value)} placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/path'} />
                  </label>
                  <label className="field">
                    <span className="field-label">环境变量（每行 KEY=VALUE）</span>
                    <textarea className="textarea mono gw-code-input" rows={3} value={envText} onChange={(event) => setEnvText(event.target.value)} placeholder="TOKEN=..." />
                  </label>
                </>
              )}
            </>
          ) : (
            <>
              <div className="field gw-span-2">
                <span className="field-label">状态</span>
                <span className="gw-check-line">
                  <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
                  <span>{enabled ? '允许同步到客户端' : '停用，不同步'}</span>
                </span>
              </div>
              <label className="field gw-span-2">
                <span className="field-label">{kind === 'prompt' ? '提示词内容' : 'Skill 内容（Markdown）'}</span>
                <textarea className="textarea mono gw-code-input" rows={9} value={content} onChange={(event) => setContent(event.target.value)} placeholder={kind === 'prompt' ? '编写一段所有接入项目通用的工作规则…' : '逐项检查边界条件与错误处理…'} />
                <span className="field-hint">{kind === 'prompt' ? '同步后写进客户端指令文件的 System8 受管块，取消同步只移除受管块。' : '同步后生成 <客户端 skills>/<slug>/SKILL.md；没有 frontmatter 时自动补 name 与 description。'}</span>
              </label>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function SyncModal({
  asset,
  clients,
  onClose,
}: {
  asset: GatewayAsset;
  clients: GatewayAssetClient[];
  onClose: () => void;
}) {
  const toast = useToast();
  const sync = useSyncGatewayAsset();
  const [selected, setSelected] = useState<string[]>(() => {
    const existing = asset.syncs.map((item) => item.client_key);
    if (existing.length > 0) return existing;
    return clients.filter((client) => client.supports[asset.kind]).map((client) => client.key);
  });
  const [outcomes, setOutcomes] = useState<GatewayAssetOutcome[] | null>(null);
  const [error, setError] = useState('');

  function toggle(key: string, checked: boolean) {
    setSelected((list) => (checked ? [...new Set([...list, key])] : list.filter((item) => item !== key)));
  }

  async function handleSync() {
    setError('');
    if (selected.length === 0) { setError('至少勾选一个客户端'); return; }
    try {
      const result = await sync.mutateAsync({ id: asset.id, clients: selected });
      setOutcomes(result.outcomes);
      const okCount = result.outcomes.filter((item) => item.ok).length;
      toast.push(`${asset.name}：${okCount}/${result.outcomes.length} 个客户端写入成功`);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      kicker={`同步 ${KIND_LABEL[asset.kind]}`}
      title={asset.name}
      className="gw-modal-sync"
      footer={(
        <div className="gw-modal-foot">
          <span className="tiny muted">写入前自动备份；外部改过就报冲突，不覆盖。</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={onClose}>{outcomes ? '完成' : '取消'}</button>
          <button type="button" className="btn btn-primary" disabled={sync.isPending} onClick={handleSync}>{sync.isPending ? '写入中…' : '同步到所选客户端'}</button>
        </div>
      )}
    >
      <div className="gw-form">
        <div className="gw-modal-note">
          <span className="tag">{KIND_LABEL[asset.kind]}</span>
          <span>只写 System8 受管的 MCP 条目、受管块或 Skill 文件。界面显示“已写入”只代表配置写进去了，客户端是否加载需要各自验证。</span>
        </div>
        {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
        <div className="gw-client-check-list">
          {clients.map((client) => {
            const supported = client.supports[asset.kind];
            const synced = asset.syncs.find((item) => item.client_key === client.key);
            return (
              <label key={client.key} className={`gw-client-check${supported ? '' : ' is-disabled'}`}>
                <input
                  type="checkbox"
                  disabled={!supported}
                  checked={supported && selected.includes(client.key)}
                  onChange={(event) => toggle(client.key, event.target.checked)}
                />
                <span className="gw-client-check-name">{client.name}</span>
                <span className="tiny muted">
                  {supported
                    ? (synced ? `已同步 · ${formatDateTime(synced.synced_at)}` : '未同步')
                    : '不支持此类资产'}
                </span>
              </label>
            );
          })}
        </div>
        {asset.kind === 'mcp' && (
          <div className="field-hint">MCP：Claude Code / Gemini CLI / OpenCode 写 JSON 条目；Codex 写 <span className="mono">[mcp_servers."名称"]</span> 受管块；Hermes 写 YAML 受管块。</div>
        )}
        {outcomes && (
          <div className="gw-outcomes">
            <div className="gw-section-label">本次同步结果</div>
            {outcomes.map((item) => (
              <div key={item.client_key} className={`gw-outcome${item.ok ? ' is-ok' : ' is-fail'}`}>
                <span className="gw-outcome-mark">{item.ok ? '成功' : '失败'}</span>
                <span className="gw-outcome-client">{clients.find((client) => client.key === item.client_key)?.name ?? item.client_key}</span>
                <span className="gw-outcome-detail">
                  {item.ok ? (item.detail ?? item.target ?? '已写入') : `${item.message ?? '写入失败'}${item.code ? `（${item.code}）` : ''}`}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function GatewayAssetsPanel() {
  const toast = useToast();
  const query = useGatewayAssets(true);
  const remove = useDeleteGatewayAsset();
  const unsync = useUnsyncGatewayAsset();
  const [filter, setFilter] = useState<'all' | GatewayAssetKind>('all');
  const [editing, setEditing] = useState<GatewayAsset | 'new' | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<GatewayAsset | null>(null);
  const [error, setError] = useState('');
  const assets = query.data?.items ?? [];
  const clients = query.data?.clients ?? [];
  const shown = assets.filter((item) => filter === 'all' || item.kind === filter);
  const target = editing && editing !== 'new' ? assets.find((item) => item.id === editing.id) ?? editing : null;
  const syncingAsset = syncingId ? assets.find((item) => item.id === syncingId) ?? null : null;
  const clientName = (key: string) => clients.find((item) => item.key === key)?.name ?? key;

  async function handleUnsync(asset: GatewayAsset, client: string) {
    setError('');
    try {
      const result = await unsync.mutateAsync({ id: asset.id, client });
      const outcome = result.outcomes[0];
      if (outcome?.ok === false) toast.push(outcome.message ?? '取消同步失败', 'error');
      else toast.push(`已从 ${clientName(client)} 移除 ${asset.name}`);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  }

  async function handleDelete() {
    if (!deleting) return;
    setError('');
    try {
      await remove.mutateAsync(deleting.id);
      toast.push(`已删除资产 ${deleting.name}`);
      setDeleting(null);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <div className="gw-tab-panel">
      <div className="gw-panel gw-panel-wide">
        <div className="gw-panel-head">
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span className="tag">共享资产</span>
            <span className="tiny muted">MCP 服务、Prompt 指令、Skill 技能在一处维护，按客户端勾选同步</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <div className="seg" role="tablist" aria-label="资产类型筛选">
              {(['all', 'mcp', 'prompt', 'skill'] as const).map((key) => (
                <button type="button" key={key} className={`seg-item${filter === key ? ' is-active' : ''}`} onClick={() => setFilter(key)}>
                  {key === 'all' ? '全部' : KIND_LABEL[key]}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>新建资产</button>
          </div>
        </div>
        {error && <div className="gw-alert gw-alert-danger">{error}</div>}
        {query.isLoading && <div className="gw-inline-loading">正在读取共享资产…</div>}
        {query.isError && <div className="gw-alert gw-alert-danger">{errorText(query.error)}</div>}
        {!query.isLoading && !query.isError && shown.length === 0 && (
          <div className="gw-empty">
            <strong>{assets.length === 0 ? '还没有共享资产' : '这个分类下还没有资产'}</strong>
            <span>把常用的 MCP 服务、提示词规则和 Skill 放进来，勾选客户端后写入各自配置，无需到处复粘。</span>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setEditing('new')}>新建共享资产</button>
          </div>
        )}
        {shown.length > 0 && (
          <div className="gw-asset-list">
            {shown.map((asset) => (
              <div className="gw-asset-card" key={asset.id}>
                <div className="gw-asset-main">
                  <div className="gw-asset-title">
                    <span className={`gw-kind gw-kind-${asset.kind}`}>{KIND_LABEL[asset.kind]}</span>
                    <strong>{asset.name}</strong>
                    {!asset.enabled && <span className="tag">已停用</span>}
                    {asset.kind === 'mcp' && (
                      <span className="tag">{asset.config.transport === 'stdio' ? `本地命令 · ${asset.config.command ?? ''}` : `HTTP · ${asset.config.url ?? ''}`}</span>
                    )}
                  </div>
                  {asset.description && <div className="tiny muted gw-asset-desc">{asset.description}</div>}
                  {asset.kind !== 'mcp' && <div className="gw-asset-preview mono">{asset.content.slice(0, 140)}{asset.content.length > 140 ? '…' : ''}</div>}
                  <div className="gw-sync-chips">
                    {asset.syncs.length === 0 && <span className="tiny muted">尚未同步到任何客户端</span>}
                    {asset.syncs.map((sync) => (
                      <span className="gw-sync-chip" key={sync.client_key} title={sync.detail}>
                        <span>{clientName(sync.client_key)}</span>
                        <span className="tiny muted"> · {formatDateTime(sync.synced_at)}</span>
                        <button type="button" className="gw-chip-x" disabled={unsync.isPending} onClick={() => handleUnsync(asset, sync.client_key)} aria-label={`从 ${clientName(sync.client_key)} 取消同步`}>×</button>
                      </span>
                    ))}
                  </div>
                </div>
                <div className="gw-asset-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setEditing(asset)}>编辑</button>
                  <button type="button" className="btn btn-sm btn-primary" disabled={!asset.enabled} title={asset.enabled ? '选择客户端并写入' : '资产已停用'} onClick={() => setSyncingId(asset.id)}>同步</button>
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => { setError(''); setDeleting(asset); }}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="gw-client-matrix tiny muted">
          {clients.map((client) => (
            <span key={client.key}>
              <strong>{client.name}</strong>：{['mcp', 'prompt', 'skill'].filter((kind) => client.supports[kind as GatewayAssetKind]).map((kind) => KIND_LABEL[kind as GatewayAssetKind]).join(' / ')}
            </span>
          ))}
        </div>
      </div>

      {editing && <AssetModal target={target} isNew={editing === 'new'} onClose={() => setEditing(null)} />}
      {syncingAsset && <SyncModal asset={syncingAsset} clients={clients} onClose={() => setSyncingId(null)} />}
      <Dialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        kicker="不可撤销"
        title="删除共享资产"
        footer={(
          <div className="row-between">
            <button type="button" className="btn" onClick={() => setDeleting(null)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={remove.isPending} onClick={handleDelete}>{remove.isPending ? '删除中…' : '确认删除'}</button>
          </div>
        )}
      >
        <p className="gw-dialog-text">删除 <strong>{deleting?.name}</strong> 会先尝试从已同步客户端移除受管条目或文件，再删除资产库记录；外部改过的内容会保留并提示。</p>
      </Dialog>
    </div>
  );
}

/* ==================== 加密备份与恢复 ==================== */

function RestoreModal({
  snapshot,
  blob,
  title,
  onClose,
}: {
  snapshot?: GatewayBackup;
  blob?: string;
  title?: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const restore = useRestoreGatewayBackup();
  const [passphrase, setPassphrase] = useState('');
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ providers: number; groups: number; assets: number; asset_syncs: number } | null>(null);

  async function handleRestore() {
    setError('');
    if (passphrase.length < 4) { setError('输入创建备份时的加密口令'); return; }
    try {
      const result = await restore.mutateAsync({
        ...(snapshot ? { snapshot_id: snapshot.id } : { blob }),
        passphrase, mode,
      });
      setDone(result.restored);
      toast.push(`恢复完成：${result.restored.providers} 个供应商、${result.restored.groups} 个模型组、${result.restored.assets} 个资产`);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      kicker="加密备份"
      title={title ?? (snapshot ? `恢复快照「${snapshot.label}」` : '恢复导入的备份')}
      footer={(
        <div className="gw-modal-foot">
          <span style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={onClose}>{done ? '关闭' : '取消'}</button>
          {!done && <button type="button" className="btn btn-primary" disabled={restore.isPending} onClick={handleRestore}>{restore.isPending ? '解密恢复中…' : '解密并恢复'}</button>}
        </div>
      )}
    >
      <div className="gw-form">
        <div className="gw-modal-note">
          <span className="tag">AES-256-GCM</span>
          <span>备份只恢复本机网关的供应商、模型组、共享资产与策略；不会改写已接入 Agent 的配置文件和当前全局网关令牌。</span>
        </div>
        {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
        {done ? (
          <div className="gw-alert gw-alert-ok">
            恢复成功：{done.providers} 个供应商 · {done.groups} 个模型组 · {done.assets} 个共享资产 · {done.asset_syncs} 条同步记录。
          </div>
        ) : (
          <>
            {snapshot && (
              <div className="gw-facts">
                <div><span>创建时间</span><span>{formatDateTime(snapshot.created_at)}</span></div>
                <div><span>快照内容</span><span>{snapshot.summary.providers} 供应商 · {snapshot.summary.groups} 模型组 · {snapshot.summary.assets} 资产</span></div>
                <div><span>SHA-256</span><span className="mono gw-break">{snapshot.sha256.slice(0, 24)}…</span></div>
              </div>
            )}
            <label className="field">
              <span className="field-label">备份口令</span>
              <input className="input mono" type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} placeholder="创建备份时设置的口令" autoFocus autoComplete="off" />
            </label>
            <div className="field">
              <span className="field-label">恢复方式</span>
              <div className="gw-radio-list">
                <label className="gw-radio">
                  <input type="radio" name="gw-restore-mode" checked={mode === 'merge'} onChange={() => setMode('merge')} />
                  <span><strong>合并恢复</strong><span className="tiny muted">只覆盖快照里同 id 的记录，保留快照之后新建的供应商、模型组和资产</span></span>
                </label>
                <label className="gw-radio gw-radio-danger">
                  <input type="radio" name="gw-restore-mode" checked={mode === 'replace'} onChange={() => setMode('replace')} />
                  <span><strong>替换恢复</strong><span className="tiny muted">先清空当前供应商、模型组、共享资产，再完整还原快照；清理前建议先另存一份当前快照</span></span>
                </label>
              </div>
            </div>
            {mode === 'replace' && <div className="gw-alert gw-alert-warn">替换模式会移除快照之后添加的供应商和模型组，已接入的 Agent 可能因此找不到模型。</div>}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function GatewayBackupsPanel() {
  const toast = useToast();
  const query = useGatewayBackups(true);
  const create = useCreateGatewayBackup();
  const remove = useDeleteGatewayBackup();
  const fileInput = useRef<HTMLInputElement>(null);
  const [label, setLabel] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [restoring, setRestoring] = useState<{ snapshot?: GatewayBackup; blob?: string; title?: string } | null>(null);
  const [deleting, setDeleting] = useState<GatewayBackup | null>(null);
  const items = query.data?.items ?? [];

  async function handleCreate() {
    setError('');
    if (passphrase.length < 4) { setError('加密口令至少 4 个字符'); return; }
    try {
      const snapshot = await create.mutateAsync({ label: label.trim() || '网关加密备份', passphrase });
      setLabel('');
      setPassphrase('');
      toast.push(`已生成加密快照 ${snapshot.label}（${formatBytes(snapshot.size)}），请自己保存好口令`);
    } catch (err) {
      setError(errorText(err));
    }
  }

  function download(snapshot: GatewayBackup) {
    if (!snapshot.blob) { toast.push('快照缺少密文内容', 'error'); return; }
    const blob = new Blob([snapshot.blob], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = snapshot.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast.push(`已下载加密备份 ${snapshot.filename}`);
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.push('备份文件过大（上限 5 MB）', 'error'); return; }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed?.format !== 'system8-gateway-backup-v1') { toast.push('这不是 System8 网关加密备份文件', 'error'); return; }
      setRestoring({ blob: text, title: `导入备份文件「${file.name}」` });
    } catch {
      toast.push('备份文件不是合法 JSON', 'error');
    }
  }

  async function handleDelete() {
    if (!deleting) return;
    try {
      await remove.mutateAsync(deleting.id);
      toast.push(`已删除快照 ${deleting.label}`);
      setDeleting(null);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  }

  return (
    <div className="gw-tab-panel">
      <div className="gw-backup-grid">
        <div className="gw-panel gw-backup-create">
          <div className="gw-panel-head">
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="tag">加密备份</span>
              <span className="tiny muted">离线快照 · 口令加密 · 可下载 / 导入</span>
            </div>
          </div>
          <div className="gw-form">
            <div className="gw-modal-note">
              <span className="tag">仅本机</span>
              <span>把供应商 Key、订阅令牌、模型组、共享资产和默认策略一起打包进 AES-256-GCM 加密信封；快照里没有明文 Key，口令不会保存。</span>
            </div>
            {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
            <div className="gw-form-grid">
              <label className="field gw-span-2">
                <span className="field-label">快照名称</span>
                <input className="input" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="网关加密备份" />
              </label>
              <label className="field gw-span-2">
                <span className="field-label">加密口令（至少 4 位，恢复时必须输入）</span>
                <input className="input mono" type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} placeholder="自己记住，丢失无法解密" autoComplete="off" />
              </label>
            </div>
            <div className="gw-field-row">
              <button type="button" className="btn btn-primary" disabled={create.isPending} onClick={handleCreate}>{create.isPending ? '加密中…' : '创建加密快照'}</button>
              <button type="button" className="btn" onClick={() => fileInput.current?.click()}>导入备份文件恢复</button>
              <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={handleFile} />
            </div>
          </div>
        </div>

        <div className="gw-panel gw-backup-list">
          <div className="gw-panel-head">
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="tag">本机快照</span>
              <span className="tiny muted">{items.length} 份</span>
            </div>
          </div>
          {query.isLoading && <div className="gw-inline-loading">正在读取本机快照…</div>}
          {query.isError && <div className="gw-alert gw-alert-danger">{errorText(query.error)}</div>}
          {!query.isLoading && items.length === 0 && (
            <div className="gw-empty gw-empty-small">
              <strong>还没有加密快照</strong>
              <span>在左边填个名字和口令，创建第一份本机加密备份。</span>
            </div>
          )}
          {items.length > 0 && (
            <div className="gw-backup-rows">
              {items.map((item) => (
                <div className="gw-backup-row" key={item.id}>
                  <div className="gw-backup-main">
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <strong>{item.label}</strong>
                      <span className="tag">{formatBytes(item.size)}</span>
                      <span className="tiny muted">{formatDateTime(item.created_at)}</span>
                    </div>
                    <div className="tiny muted gw-backup-summary">
                      {item.summary.providers} 个供应商 · {item.summary.groups} 个模型组 · {item.summary.assets} 个资产 · {item.summary.synced_outputs} 条同步记录
                    </div>
                    <div className="tiny muted mono gw-break">SHA-256 {item.sha256.slice(0, 20)}… · {item.filename}</div>
                  </div>
                  <div className="gw-backup-actions">
                    <button type="button" className="btn btn-sm" onClick={() => download(item)}>下载</button>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => setRestoring({ snapshot: item })}>恢复</button>
                    <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDeleting(item)}>删除</button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="field-hint">当前是本地加密快照 + 文件下载 / 导入；没有接任何第三方云盘凭据，不会自动上传到外部服务。</div>
        </div>
      </div>

      {restoring && <RestoreModal snapshot={restoring.snapshot} blob={restoring.blob} title={restoring.title} onClose={() => setRestoring(null)} />}
      <Dialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        kicker="不可撤销"
        title="删除备份快照"
        footer={(
          <div className="row-between">
            <button type="button" className="btn" onClick={() => setDeleting(null)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={remove.isPending} onClick={handleDelete}>{remove.isPending ? '删除中…' : '确认删除'}</button>
          </div>
        )}
      >
        <p className="gw-dialog-text">删除本机快照 <strong>{deleting?.label}</strong> 后无法再从这里恢复；如果已经下载了备份文件，不受影响。</p>
      </Dialog>
    </div>
  );
}

/* 局部占位：ProviderModal 里复用订阅账号区 */
export function ProviderAccountsEditor({ provider }: { provider: GatewayProvider }) {
  const toast = useToast();
  const add = useAddGatewayAccount();
  const update = useUpdateGatewayAccount();
  const remove = useRemoveGatewayAccount();
  const [label, setLabel] = useState('');
  const [plan, setPlan] = useState('');
  const [token, setToken] = useState('');
  const [quotaTotal, setQuotaTotal] = useState('0');
  const [quotaUsed, setQuotaUsed] = useState('0');
  const [expiresAt, setExpiresAt] = useState('');
  const [error, setError] = useState('');

  const statusLabel: Record<string, string> = { active: '可用', expired: '已过期', exhausted: '额度用完', disabled: '已停用' };

  async function handleAdd() {
    setError('');
    if (!token.trim()) { setError('填写订阅账号的 Access Token'); return; }
    try {
      await add.mutateAsync({
        id: provider.id,
        account: {
          label: label.trim() || '订阅账号',
          plan: plan.trim(),
          access_token: token.trim(),
          quota_total: Number(quotaTotal) || 0,
          quota_used: Number(quotaUsed) || 0,
          expires_at: expiresAt ? new Date(`${expiresAt}T23:59:59`).toISOString() : null,
        },
      });
      setLabel(''); setPlan(''); setToken(''); setQuotaTotal('0'); setQuotaUsed('0'); setExpiresAt('');
      toast.push('订阅账号已加入凭据池，只显示掩码');
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <div className="field gw-span-2">
      <span className="field-label">订阅 OAuth 账号池（与 API Key 共用；按状态与额度轮换/跳过）</span>
      {error && <div className="gw-alert gw-alert-danger" role="alert">{error}</div>}
      <div className="gw-account-list">
        {provider.accounts.length === 0 && <span className="tiny muted">还没有订阅账号。没有 API Key 时，也可以在这里放订阅登录令牌让网关转发。</span>}
        {provider.accounts.map((account) => {
          const pct = account.quota_total > 0 ? Math.min(100, Math.round((account.quota_used / account.quota_total) * 100)) : 0;
          return (
            <div className={`gw-account-row${account.enabled ? '' : ' is-off'}`} key={account.id}>
              <div className="gw-account-top">
                <span className="gw-account-name">{account.label}</span>
                {account.plan && <span className="tag">{account.plan}</span>}
                <span className={`tag ${account.status === 'active' ? 'gw-tag-blue' : 'gw-tag-warn'}`}>{statusLabel[account.status] ?? account.status}</span>
                <span className="mono tiny muted">令牌 •••• {account.id.slice(-4)}</span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  disabled={update.isPending}
                  onClick={async () => {
                    try {
                      await update.mutateAsync({ id: provider.id, accountId: account.id, patch: { enabled: !account.enabled } });
                      toast.push(account.enabled ? '已停用订阅账号' : '已启用订阅账号');
                    } catch (err) { toast.push(errorText(err), 'error'); }
                  }}
                >{account.enabled ? '停用' : '启用'}</button>
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  disabled={remove.isPending}
                  onClick={async () => {
                    try {
                      await remove.mutateAsync({ id: provider.id, accountId: account.id });
                      toast.push('已移除订阅账号');
                    } catch (err) { toast.push(errorText(err), 'error'); }
                  }}
                >移除</button>
              </div>
              <div className="gw-account-meta tiny muted">
                <span>额度 {account.quota_total > 0 ? `${account.quota_used} / ${account.quota_total}` : '不限'}</span>
                {account.quota_total > 0 && <span className="gw-quota-bar"><span style={{ width: `${pct}%` }} /></span>}
                <span>过期 {account.expires_at ? formatDateTime(account.expires_at) : '未设置'}</span>
                {account.last_used_at && <span>最近使用 {formatDateTime(account.last_used_at)}</span>}
              </div>
            </div>
          );
        })}
      </div>
      <div className="gw-account-add">
        <input className="input" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="账号名，如 主号" />
        <input className="input" value={plan} onChange={(event) => setPlan(event.target.value)} placeholder="套餐（可选）" />
        <input className="input mono" type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="Access Token（只显示掩码）" autoComplete="off" />
        <div className="gw-account-add-row">
          <label className="gw-mini-field"><span>总额度</span><input className="input mono" type="number" min={0} value={quotaTotal} onChange={(event) => setQuotaTotal(event.target.value)} /></label>
          <label className="gw-mini-field"><span>已用</span><input className="input mono" type="number" min={0} value={quotaUsed} onChange={(event) => setQuotaUsed(event.target.value)} /></label>
          <label className="gw-mini-field"><span>过期日期（可选）</span><input className="input" type="date" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></label>
          <button type="button" className="btn btn-sm" disabled={!token.trim() || add.isPending} onClick={handleAdd}>{add.isPending ? '添加中…' : '添加订阅账号'}</button>
        </div>
      </div>
    </div>
  );
}