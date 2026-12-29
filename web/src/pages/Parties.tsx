import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { PageHead, Loading, ErrorState } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { ObBlock, ObFacts, ObPill, ObTable } from '../components/objectpage';
import { useContracts, useCreateParty, useParties, useParty, useUpdateParty } from '../lib/queries';
import { relativeTime } from '../lib/format';
import '../styles/parties.css';

const LEGAL_TYPE: Record<string, string> = { company: '公司', individual: '个人', partnership: '合伙' };
const TYPE_LABEL: Record<string, string> = { customer: '客户', supplier: '供应商', both: '客户 + 供应商' };
const CONTRACT_STATUS: Record<string, { label: string; tone: 'ok' | 'warn' | 'muted' | 'danger' }> = {
  unsigned: { label: '未签', tone: 'warn' },
  active: { label: '生效中', tone: 'ok' },
  inactive: { label: '已失效', tone: 'muted' },
  cancelled: { label: '已取消', tone: 'danger' },
};
const FULFILMENT_LABEL: Record<string, string> = {
  'n/a': '不适用',
  unfulfilled: '未履约',
  partially: '部分履约',
  fulfilled: '已履约',
  lapsed: '已逾期',
};

function initial(name: string) {
  return (name || '?').slice(0, 1).toUpperCase();
}

function Avatar({ name }: { name: string }) {
  return <span className="pt-avatar" aria-hidden="true">{initial(name)}</span>;
}

function TypeIcon({ type }: { type: string }) {
  if (type === 'supplier') {
    return (
      <svg className="pt-type-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
        <path d="M2 5.5 8 2l6 3.5v5L8 14l-6-3.5z" />
        <path d="M2 5.5 8 9l6-3.5M8 9v5" />
      </svg>
    );
  }
  return (
    <svg className="pt-type-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <circle cx="8" cy="6" r="2.6" />
      <path d="M3.2 13.4c.7-2.2 2.5-3.4 4.8-3.4s4.1 1.2 4.8 3.4" />
    </svg>
  );
}

function contractCounts(contractItems: Array<{ party_id: string }>) {
  const map = new Map<string, number>();
  for (const item of contractItems) map.set(item.party_id, (map.get(item.party_id) ?? 0) + 1);
  return map;
}

function CreatePartyDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const create = useCreateParty();
  const toast = useToast();
  const [form, setForm] = useState({ name: '', party_type: 'customer', legal_type: 'company', group: '', territory: '', tax_id: '' });
  const [error, setError] = useState('');

  const submit = async () => {
    setError('');
    if (!form.name.trim()) {
      setError('请填写关系方名称');
      return;
    }
    try {
      const created = await create.mutateAsync({
        name: form.name.trim(),
        party_type: form.party_type,
        legal_type: form.legal_type,
        group: form.group.trim(),
        territory: form.territory.trim(),
        tax_id: form.tax_id.trim(),
      });
      toast.push(`已建立关系方「${created.name}」`, 'ok', '已新建关系方');
      onCreated(created.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '新建关系方失败');
    }
  };

  return (
    <Dialog
      open
      title="新建关系方"
      kicker="客户 · 关系方"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={create.isPending}>取消</button>
          <button type="button" className="btn" data-testid="party-submit" onClick={() => void submit()} disabled={create.isPending}>
            {create.isPending ? '保存中…' : '保存关系方'}
          </button>
        </>
      )}
    >
      <div className="stack tm-add-form">
        {error && <div className="tm-form-error" role="alert">{error}</div>}
        <label className="field">
          <span className="field-label">名称</span>
          <input
            className="input"
            data-testid="party-name"
            value={form.name}
            onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
            placeholder="客户或供应商名称"
            autoFocus
          />
        </label>
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">对象类型</span>
            <select
              className="select"
              data-testid="party-type"
              value={form.party_type}
              onChange={(event) => setForm((prev) => ({ ...prev, party_type: event.target.value }))}
            >
              <option value="customer">客户</option>
              <option value="supplier">供应商</option>
              <option value="both">客户 + 供应商</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">主体类型</span>
            <select
              className="select"
              value={form.legal_type}
              onChange={(event) => setForm((prev) => ({ ...prev, legal_type: event.target.value }))}
            >
              <option value="company">公司</option>
              <option value="individual">个人</option>
              <option value="partnership">合伙</option>
            </select>
          </label>
        </div>
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">分组</span>
            <input className="input" value={form.group} onChange={(event) => setForm((prev) => ({ ...prev, group: event.target.value }))} placeholder="如 华东 / 渠道" />
          </label>
          <label className="field">
            <span className="field-label">区域</span>
            <input className="input" value={form.territory} onChange={(event) => setForm((prev) => ({ ...prev, territory: event.target.value }))} placeholder="如 福建" />
          </label>
        </div>
        <label className="field">
          <span className="field-label">税号（可留空）</span>
          <input className="input" value={form.tax_id} onChange={(event) => setForm((prev) => ({ ...prev, tax_id: event.target.value }))} placeholder="统一社会信用代码或税号" />
        </label>
        <div className="ws-dialog-note">保存后就可以为它建合同；负责人默认是当前账号，之后可在关系方里改。</div>
      </div>
    </Dialog>
  );
}

/** 关系方列表 /collab/parties：客户 + 供应商同页，组头分开计数，点行开 360 peek。 */
export function PartiesPage() {
  const parties = useParties();
  const contracts = useContracts();
  const [peek, setPeek] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const items = parties.data?.items ?? [];
  const counts = useMemo(() => contractCounts(contracts.data?.items ?? []), [contracts.data]);
  const customers = items.filter((item) => item.party_type === 'customer' || item.party_type === 'both');
  const suppliers = items.filter((item) => item.party_type === 'supplier' || item.party_type === 'both');
  // 默认预览第一位，右栏一进来就有内容；点其他行再切过去。
  const activePeek = peek ?? items[0]?.id ?? '';
  const peekParty = useParty(activePeek);

  if (parties.isLoading || contracts.isLoading) return <Loading />;
  if (parties.isError) return <ErrorState error={parties.error} />;
  if (contracts.isError) return <ErrorState error={contracts.error} />;

  const row = (item: typeof items[number]) => (
    <tr key={item.id} className={`pt-row${activePeek === item.id ? ' is-on' : ''}`} onClick={() => setPeek(item.id)}>
      <td>
        <span className="pt-name"><TypeIcon type={item.party_type} />{item.name}</span>
      </td>
      <td>{item.group || '—'}</td>
      <td>{item.territory || '—'}</td>
      <td>
        <span className="pt-owner"><Avatar name={item.owner_name || item.owner_id} />{item.owner_name || item.owner_id}</span>
      </td>
      <td>
        <span className={`pt-dot ${item.disabled ? 'is-off' : 'is-on'}`} />
        {item.disabled ? '停用' : '启用'}
      </td>
      <td className="num">{counts.get(item.id) ?? 0}</td>
    </tr>
  );

  return (
    <div className="pt-page">
      <PageHead
        crumb={[{ label: '客户', to: '/collab/parties' }, { label: '关系方' }]}
        title="关系方"
        actions={(
          <button type="button" className="btn btn-sm" data-testid="party-add" onClick={() => setCreateOpen(true)}>
            新建关系方
          </button>
        )}
      />
      <div className="pt-grid" style={items.length === 0 ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined}>
        <div className="pt-list">
          {items.length === 0 ? (
            <div className="pt-empty pt-empty--next">
              <span>还没有关系方。先建第一个客户或供应商，之后才能给它建合同、把合同和工作关联起来。</span>
              <button type="button" className="btn btn-sm" data-testid="party-empty-add" onClick={() => setCreateOpen(true)}>新建第一个关系方</button>
            </div>
          ) : (
            <ObBlock title="全部" note={`${items.length} 个`}>
              <ObTable head={[
                <><TypeIcon type="customer" /> 名字</>,
                '分组',
                '区域',
                '负责人',
                '状态',
                <span className="num">合同数</span>,
              ]}>
                {customers.length > 0 && <tr className="pt-group"><td colSpan={6}>客户 · {customers.length}</td></tr>}
                {customers.map(row)}
                {suppliers.length > 0 && <tr className="pt-group"><td colSpan={6}>供应商 · {suppliers.length}</td></tr>}
                {suppliers.map(row)}
              </ObTable>
            </ObBlock>
          )}
        </div>

        {items.length > 0 && (
          <aside className="pt-peek">
          {peekParty.data ? (
            <>
              <div className="pt-peek-head">
                <h2>{peekParty.data.party.name}</h2>
                <Link className="evb-link" to={`/collab/parties/${encodeURIComponent(peekParty.data.party.id)}`}>打开全页</Link>
              </div>
              <ObFacts
                cols={2}
                rows={[
                  { label: '分组', value: peekParty.data.party.group || '—' },
                  { label: '区域', value: peekParty.data.party.territory || '—' },
                  { label: '主体', value: LEGAL_TYPE[peekParty.data.party.legal_type] ?? peekParty.data.party.legal_type },
                  { label: '合同', value: `${counts.get(peekParty.data.party.id) ?? 0} 份` },
                ]}
              />
              <div className="pt-changes">
                <h3>最近变更</h3>
                {peekParty.data.timeline.length === 0 ? (
                  <div className="pt-change-empty">无字段变更记录</div>
                ) : (
                  peekParty.data.timeline.slice(-3).reverse().map((change) => (
                    <div key={change.event_id} className="pt-change">
                      <span>{change.actor_name} · {change.label} {change.from}→{change.to}</span>
                      <span className="mono">{relativeTime(change.at)}</span>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            <div className="pt-empty">{peekParty.isLoading ? '读取中…' : '点左边一行，这里显示字段与最近变更。'}</div>
          )}
          </aside>
        )}
      </div>
      {createOpen && (
        <CreatePartyDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(id) => setPeek(id)}
        />
      )}
    </div>
  );
}

/** 关系方记录页 /collab/parties/:id：左字段 + 三个关联块，右栏 tab。 */
export function PartyRecordPage() {
  const { id = '' } = useParams();
  const detail = useParty(id);
  const contracts = useContracts();
  const [tab, setTab] = useState<'timeline' | 'contracts' | 'work'>('timeline');
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: '', party_type: 'customer', legal_type: 'company', group: '', territory: '', tax_id: '', disabled: false });
  const [error, setError] = useState('');
  const updateParty = useUpdateParty(id);
  const toast = useToast();
  const navigate = useNavigate();

  if (detail.isLoading) return <Loading />;
  if (detail.isError) return <ErrorState error={detail.error} />;
  if (!detail.data) return <ErrorState error={new Error('关系方不存在')} />;

  const party = detail.data.party;
  const partyContracts = (contracts.data?.items ?? []).filter((item) => item.party_id === party.id);
  const timeline = detail.data.timeline;

  const startEdit = () => {
    setForm({
      name: party.name,
      party_type: party.party_type,
      legal_type: party.legal_type,
      group: party.group ?? '',
      territory: party.territory ?? '',
      tax_id: party.tax_id ?? '',
      disabled: Boolean(party.disabled),
    });
    setError('');
    setEditing(true);
  };

  const saveEdit = async () => {
    setError('');
    if (!form.name.trim()) {
      setError('请填写关系方名称');
      return;
    }
    try {
      await updateParty.mutateAsync({
        name: form.name.trim(),
        party_type: form.party_type,
        legal_type: form.legal_type,
        group: form.group.trim(),
        territory: form.territory.trim(),
        tax_id: form.tax_id.trim(),
        disabled: form.disabled,
      });
      setEditing(false);
      toast.push('字段变更已写入这条关系方的时间线。', 'ok', '关系方已更新');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败');
    }
  };

  const openNewContract = () => navigate(`/collab/contracts?new=1&party=${encodeURIComponent(party.id)}`);

  return (
    <div className="pt-page">
      <div className="pt-record-head">
        <div>
          <h1>{party.name}</h1>
          <p className="pt-joined">加入于 {relativeTime(party.created_at)} · {TYPE_LABEL[party.party_type] ?? party.party_type}</p>
        </div>
        <div className="pt-tabs">
          {([['timeline', '时间线'], ['contracts', '合同'], ['work', '工作']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`pt-tab${tab === key ? ' is-on' : ''}`} onClick={() => setTab(key)}>{label}</button>
          ))}
        </div>
      </div>

      <div className="pt-grid">
        <div className="pt-list">
          {!editing && (
            <ObBlock
              title="字段"
              action={(
                <button type="button" className="btn btn-sm" data-testid="party-edit" onClick={startEdit}>
                  编辑资料
                </button>
              )}
            >
              <dl className="pt-fields">
                {[
                  ['名称', party.name],
                  ['对象类型', TYPE_LABEL[party.party_type] ?? party.party_type],
                  ['主体类型', LEGAL_TYPE[party.legal_type] ?? party.legal_type],
                  ['分组', party.group],
                  ['区域', party.territory],
                  ['税号', party.tax_id],
                  ['负责人', party.owner_name || party.owner_id],
                  ['停用', party.disabled ? '是' : '否'],
                ].map(([label, value]) => (
                  <div className="pt-field" key={label}>
                    <dt>{label}</dt>
                    <dd>{value ? value : '空'}</dd>
                  </div>
                ))}
              </dl>
            </ObBlock>
          )}
          {editing && (
            <ObBlock title="编辑关系方" note="保存后逐字段记入时间线">
              <div className="pt-edit-form" data-testid="party-edit-form">
                {error && <div className="tm-form-error" role="alert">{error}</div>}
                <label className="field">
                  <span className="field-label">名称</span>
                  <input className="input" data-testid="party-edit-name" value={form.name} onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))} autoFocus />
                </label>
                <div className="pt-edit-row">
                  <label className="field">
                    <span className="field-label">对象类型</span>
                    <select className="select" data-testid="party-edit-type" value={form.party_type} onChange={(event) => setForm((prev) => ({ ...prev, party_type: event.target.value }))}>
                      <option value="customer">客户</option>
                      <option value="supplier">供应商</option>
                      <option value="both">客户 + 供应商</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">主体类型</span>
                    <select className="select" data-testid="party-edit-legal" value={form.legal_type} onChange={(event) => setForm((prev) => ({ ...prev, legal_type: event.target.value }))}>
                      <option value="company">公司</option>
                      <option value="individual">个人</option>
                      <option value="partnership">合伙</option>
                    </select>
                  </label>
                </div>
                <div className="pt-edit-row">
                  <label className="field">
                    <span className="field-label">分组</span>
                    <input className="input" data-testid="party-edit-group" value={form.group} onChange={(event) => setForm((prev) => ({ ...prev, group: event.target.value }))} placeholder="如 华东 / 渠道" />
                  </label>
                  <label className="field">
                    <span className="field-label">区域</span>
                    <input className="input" data-testid="party-edit-territory" value={form.territory} onChange={(event) => setForm((prev) => ({ ...prev, territory: event.target.value }))} placeholder="如 厦门" />
                  </label>
                </div>
                <label className="field">
                  <span className="field-label">税号</span>
                  <input className="input" data-testid="party-edit-tax" value={form.tax_id} onChange={(event) => setForm((prev) => ({ ...prev, tax_id: event.target.value }))} placeholder="统一社会信用代码或税号" />
                </label>
                <label className="pt-edit-check">
                  <input type="checkbox" data-testid="party-edit-disabled" checked={form.disabled} onChange={(event) => setForm((prev) => ({ ...prev, disabled: event.target.checked }))} />
                  <span>停用这个关系方（停用后不能再为它新建合同）</span>
                </label>
                <div className="pt-edit-actions">
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setEditing(false)} disabled={updateParty.isPending}>取消</button>
                  <button type="button" className="btn btn-sm" data-testid="party-save" onClick={() => void saveEdit()} disabled={updateParty.isPending}>
                    {updateParty.isPending ? '保存中…' : '保存资料'}
                  </button>
                </div>
              </div>
            </ObBlock>
          )}

          <div className="pt-relations">
            <div className="pt-rel">
              <b>{partyContracts.length}</b>
              <span>合同</span>
            </div>
            <div className="pt-rel">
              <b>{new Set([party.owner_id, party.created_by].filter(Boolean)).size}</b>
              <span>参与人</span>
            </div>
          </div>

          <div className="pt-tabpane">
            {tab === 'timeline' ? (
              timeline.length === 0 ? (
                <div className="pt-empty">还没有字段变更。编辑资料后，每次改动都会记在这里。</div>
              ) : (
                <ol className="pt-timeline" data-testid="party-timeline">
                  <li className="pt-tl-item">
                    <span className="pt-tl-actor">{detail.data.created.by_name || detail.data.created.by}</span>
                    <span>创建了这条记录</span>
                    <span className="pt-tl-time">{relativeTime(detail.data.created.at)}</span>
                  </li>
                  {timeline.slice().reverse().map((change) => (
                    <li className="pt-tl-item" key={change.event_id}>
                      <span className="pt-tl-actor">{change.actor_name}</span>
                      <span>把 {change.label} 从 <code>{change.from || '空'}</code> 改成 <code>{change.to || '空'}</code></span>
                      <span className="pt-tl-time">{relativeTime(change.at)}</span>
                    </li>
                  ))}
                </ol>
              )
            ) : null}
            {tab === 'contracts' ? (
              <div className="pt-tab-contracts">
                <div className="pt-tab-tools">
                  <span>共 {partyContracts.length} 份合同</span>
                  {partyContracts.length > 0 && (
                    <button type="button" className="btn btn-sm" data-testid="party-new-contract" onClick={openNewContract}>
                      为这个关系方新建合同
                    </button>
                  )}
                </div>
                {partyContracts.length === 0 ? (
                  <div className="pt-empty pt-empty--next">
                    <span>这个关系方还没有合同。直接在这里为它建第一份，相对方会自动选好。</span>
                    <button type="button" className="btn btn-sm" data-testid="party-empty-contract" onClick={openNewContract}>
                      为这个关系方新建合同
                    </button>
                  </div>
                ) : (
                  <ObTable head={['合同名', '状态', '履约', '起止']}>
                    {partyContracts.map((item) => (
                      <tr key={item.id} className="pt-row">
                        <td><Link className="pt-link" to={`/collab/contracts/${item.id}`}>{item.title}</Link></td>
                        <td><ObPill tone={CONTRACT_STATUS[item.status]?.tone ?? 'muted'}>{CONTRACT_STATUS[item.status]?.label ?? item.status}</ObPill></td>
                        <td>{FULFILMENT_LABEL[item.fulfilment_status] ?? item.fulfilment_status}</td>
                        <td className="mono">{item.start_date || '—'} → {item.end_date || '—'}</td>
                      </tr>
                    ))}
                  </ObTable>
                )}
              </div>
            ) : null}
            {tab === 'work' ? (
              <div className="pt-empty">还没有把关系方和工作关联起来。</div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}