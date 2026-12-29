import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PageHead, Loading, ErrorState } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { ObBlock, ObFacts, ObPill, ObTable } from '../components/objectpage';
import { useContract, useContracts, useCreateContract, useParties, useUpdateContract } from '../lib/queries';
import { relativeTime, shortHash } from '../lib/format';
import '../styles/parties.css';

const STATUS: Record<string, { label: string; tone: 'ok' | 'warn' | 'muted' | 'danger' }> = {
  unsigned: { label: '未签', tone: 'warn' },
  active: { label: '生效中', tone: 'ok' },
  inactive: { label: '已失效', tone: 'muted' },
  cancelled: { label: '已取消', tone: 'danger' },
};

const FULFILMENT: Record<string, string> = {
  'n/a': '不适用',
  unfulfilled: '未履约',
  partially: '部分履约',
  fulfilled: '已履约',
  lapsed: '已逾期',
};

const TYPE_LABEL: Record<string, string> = { customer: '客户', supplier: '供应商', both: '客户 + 供应商' };

function CreateContractDialog({ onClose, onCreated, defaultPartyId = '' }: { onClose: () => void; onCreated: (id: string) => void; defaultPartyId?: string }) {
  const parties = useParties();
  const create = useCreateContract();
  const toast = useToast();
  const partyItems = (parties.data?.items ?? []).filter((item) => !item.disabled);
  const [form, setForm] = useState({ title: '', party_id: defaultPartyId, status: 'active', start_date: '', end_date: '' });
  const [error, setError] = useState('');

  const submit = async () => {
    setError('');
    if (!form.title.trim()) {
      setError('请填写合同名称');
      return;
    }
    if (!form.party_id) {
      setError('请选择相对方');
      return;
    }
    try {
      const detail = await create.mutateAsync({
        title: form.title.trim(),
        party_id: form.party_id,
        status: form.status,
        start_date: form.start_date,
        end_date: form.end_date,
      });
      toast.push(`已登记合同「${detail.contract.title}」`, 'ok', '已新建合同');
      onClose();
      onCreated(detail.contract.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '新建合同失败');
    }
  };

  return (
    <Dialog
      open
      title="新建合同"
      kicker="客户 · 合同"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={create.isPending}>取消</button>
          <button type="button" className="btn" data-testid="contract-submit" onClick={() => void submit()} disabled={create.isPending || partyItems.length === 0}>
            {create.isPending ? '保存中…' : '保存合同'}
          </button>
        </>
      )}
    >
      <div className="stack tm-add-form">
        {error && <div className="tm-form-error" role="alert">{error}</div>}
        {partyItems.length === 0 ? (
          <div className="pt-empty pt-empty--next">
            <span>还没有关系方，合同必须挂在客户或供应商下面。先去建一个关系方。</span>
            <Link className="btn btn-sm" to="/collab/parties" onClick={onClose}>去新建关系方</Link>
          </div>
        ) : (
          <>
            <label className="field">
              <span className="field-label">合同名称</span>
              <input
                className="input"
                data-testid="contract-title"
                value={form.title}
                onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
                placeholder="如 年度供货框架合同"
                autoFocus
              />
            </label>
            <div className="tm-form-grid">
              <label className="field">
                <span className="field-label">相对方</span>
                <select
                  className="select"
                  data-testid="contract-party"
                  value={form.party_id}
                  onChange={(event) => setForm((prev) => ({ ...prev, party_id: event.target.value }))}
                >
                  <option value="">选择客户或供应商</option>
                  {partyItems.map((party) => (
                    <option key={party.id} value={party.id}>
                      {party.name}（{TYPE_LABEL[party.party_type] ?? party.party_type}）
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">状态</span>
                <select
                  className="select"
                  value={form.status}
                  onChange={(event) => setForm((prev) => ({ ...prev, status: event.target.value }))}
                >
                  <option value="active">生效中</option>
                  <option value="unsigned">未签</option>
                </select>
              </label>
            </div>
            <div className="tm-form-grid">
              <label className="field">
                <span className="field-label">开始日期（可留空）</span>
                <input className="input" type="date" value={form.start_date} onChange={(event) => setForm((prev) => ({ ...prev, start_date: event.target.value }))} />
              </label>
              <label className="field">
                <span className="field-label">结束日期（可留空）</span>
                <input className="input" type="date" value={form.end_date} onChange={(event) => setForm((prev) => ({ ...prev, end_date: event.target.value }))} />
              </label>
            </div>
            <div className="ws-dialog-note">保存后可以继续补签署信息；每次字段变更都会留在合同的活动流里。</div>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function ContractsPage() {
  const contracts = useContracts();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const defaultPartyId = searchParams.get('party') ?? '';
  const [createOpen, setCreateOpen] = useState(searchParams.get('new') === '1');
  const closeCreate = () => {
    setCreateOpen(false);
    if (searchParams.has('new') || searchParams.has('party')) setSearchParams({}, { replace: true });
  };
  if (contracts.isLoading) return <Loading />;
  if (contracts.isError) return <ErrorState error={contracts.error} />;
  const items = contracts.data?.items ?? [];

  return (
    <div className="pt-page">
      <PageHead
        crumb={[{ label: '客户', to: '/collab/parties' }, { label: '合同' }]}
        title="合同"
        actions={(
          <button type="button" className="btn btn-sm" data-testid="contract-add" onClick={() => setCreateOpen(true)}>
            新建合同
          </button>
        )} />
      {items.length === 0 ? (
        <div className="pt-empty pt-empty--next">
          <span>还没有合同。先选一个客户或供应商，登记第一份合同。</span>
          <button type="button" className="btn btn-sm" data-testid="contract-empty-add" onClick={() => setCreateOpen(true)}>新建第一份合同</button>
        </div>
      ) : (
        <ObBlock title="全部" note={`${items.length} 份`}>
          <ObTable head={['合同名', '相对方', '状态', '履约', '起止']}>
            {items.map((item) => (
              <tr key={item.id} className="pt-row">
                <td><Link className="pt-link" to={`/collab/contracts/${item.id}`}>{item.title}</Link></td>
                <td>{item.party_name || '—'}</td>
                <td><ObPill tone={STATUS[item.status]?.tone ?? 'muted'}>{STATUS[item.status]?.label ?? item.status}</ObPill></td>
                <td>{FULFILMENT[item.fulfilment_status] ?? item.fulfilment_status}</td>
                <td className="mono">{item.start_date || '—'} → {item.end_date || '—'}</td>
              </tr>
            ))}
          </ObTable>
        </ObBlock>
      )}
      {createOpen && (
        <CreateContractDialog
          defaultPartyId={defaultPartyId}
          onClose={closeCreate}
          onCreated={(id) => navigate(`/collab/contracts/${encodeURIComponent(id)}`)}
        />
      )}
    </div>
  );
}

export function ContractRecordPage() {
  const { id = '' } = useParams();
  const detail = useContract(id);
  const updateContract = useUpdateContract(id);
  const toast = useToast();
  const [tab, setTab] = useState<'activity' | 'terms'>('activity');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    title: '',
    status: 'unsigned',
    fulfilment_status: 'n/a',
    start_date: '',
    end_date: '',
    signee: '',
    signed_on: '',
  });

  if (detail.isLoading) return <Loading />;
  if (detail.isError) return <ErrorState error={detail.error} />;
  if (!detail.data) return <ErrorState error={new Error('合同不存在')} />;

  const contract = detail.data.contract;
  const timeline = detail.data.timeline;

  const startEdit = () => {
    setForm({
      title: contract.title,
      status: contract.status,
      fulfilment_status: contract.fulfilment_status,
      start_date: contract.start_date || '',
      end_date: contract.end_date || '',
      signee: contract.signee || '',
      signed_on: (contract.signed_on || '').slice(0, 10),
    });
    setError('');
    setEditing(true);
  };

  const saveEdit = async () => {
    setError('');
    if (!form.title.trim()) {
      setError('请填写合同名称');
      return;
    }
    if (form.start_date && form.end_date && form.start_date > form.end_date) {
      setError('结束日期不能早于开始日期');
      return;
    }
    try {
      await updateContract.mutateAsync({
        title: form.title.trim(),
        status: form.status,
        fulfilment_status: form.fulfilment_status,
        start_date: form.start_date,
        end_date: form.end_date,
        signee: form.signee.trim(),
        signed_on: form.signed_on,
      });
      setEditing(false);
      toast.push('每个字段的改动都写进了下面的活动流。', 'ok', '合同已更新');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败');
    }
  };

  const CHANGE_VALUE: Record<string, Record<string, string>> = {
    status: { unsigned: '未签', active: '生效中', inactive: '已失效', cancelled: '已取消' },
    fulfilment_status: { 'n/a': '不适用', unfulfilled: '未履约', partially: '部分履约', fulfilled: '已履约', lapsed: '已逾期' },
  };
  const showValue = (field: string, value: string) => {
    if (!value) return '空';
    return CHANGE_VALUE[field]?.[value] ?? value;
  };

  return (
    <div className="pt-page">
      <div className="pt-record-head">
        <div>
          <h1>{contract.title}</h1>
          <p className="pt-joined">
            <ObPill tone={STATUS[contract.status]?.tone ?? 'muted'}>{STATUS[contract.status]?.label ?? contract.status}</ObPill>
            <span className="pt-joined-sep" />
            {FULFILMENT[contract.fulfilment_status] ?? contract.fulfilment_status}
          </p>
        </div>
        <div className="pt-tabs">
          {([['activity', '活动流'], ['terms', '条款']] as const).map(([key, label]) => (
            <button key={key} type="button" className={`pt-tab${tab === key ? ' is-on' : ''}`} onClick={() => setTab(key)}>{label}</button>
          ))}
        </div>
      </div>

      <div className="pt-grid">
        <div className="pt-list">
          {!editing && (
            <ObBlock
              title="合同信息"
              action={(
                <button type="button" className="btn btn-sm" data-testid="contract-edit" onClick={startEdit}>
                  编辑资料
                </button>
              )}
            >
              <ObFacts
                cols={2}
                rows={[
                  { label: '相对方', value: contract.party_name || '—' },
                  { label: '状态', value: STATUS[contract.status]?.label ?? contract.status },
                  { label: '履约状态', value: FULFILMENT[contract.fulfilment_status] ?? contract.fulfilment_status },
                  { label: '起止', value: `${contract.start_date || '—'} → ${contract.end_date || '—'}` },
                  { label: '签署人', value: contract.signee || '—' },
                  { label: '签署日期', value: contract.signed_on ? contract.signed_on.slice(0, 10) : '—' },
                  { label: '条款指纹', value: contract.terms_hash ? shortHash(contract.terms_hash) : '—', mono: true },
                ]}
              />
            </ObBlock>
          )}
          {editing && (
            <ObBlock title="编辑合同" note="保存后逐字段写入活动流">
              <div className="pt-edit-form" data-testid="contract-edit-form">
                {error && <div className="tm-form-error" role="alert">{error}</div>}
                <label className="field">
                  <span className="field-label">合同名称</span>
                  <input className="input" data-testid="contract-edit-title" value={form.title} onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))} autoFocus />
                </label>
                <div className="pt-edit-row">
                  <label className="field">
                    <span className="field-label">状态</span>
                    <select className="select" data-testid="contract-edit-status" value={form.status} onChange={(event) => setForm((prev) => ({ ...prev, status: event.target.value }))}>
                      <option value="unsigned">未签</option>
                      <option value="active">生效中</option>
                      <option value="inactive">已失效</option>
                      <option value="cancelled">已取消</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">履约状态</span>
                    <select className="select" data-testid="contract-edit-fulfilment" value={form.fulfilment_status} onChange={(event) => setForm((prev) => ({ ...prev, fulfilment_status: event.target.value }))}>
                      <option value="n/a">不适用</option>
                      <option value="unfulfilled">未履约</option>
                      <option value="partially">部分履约</option>
                      <option value="fulfilled">已履约</option>
                      <option value="lapsed">已逾期</option>
                    </select>
                  </label>
                </div>
                <div className="pt-edit-row">
                  <label className="field">
                    <span className="field-label">开始日期</span>
                    <input className="input" type="date" data-testid="contract-edit-start" value={form.start_date} onChange={(event) => setForm((prev) => ({ ...prev, start_date: event.target.value }))} />
                  </label>
                  <label className="field">
                    <span className="field-label">结束日期</span>
                    <input className="input" type="date" data-testid="contract-edit-end" value={form.end_date} onChange={(event) => setForm((prev) => ({ ...prev, end_date: event.target.value }))} />
                  </label>
                </div>
                <div className="pt-edit-row">
                  <label className="field">
                    <span className="field-label">签署人（可留空）</span>
                    <input className="input" data-testid="contract-edit-signee" value={form.signee} onChange={(event) => setForm((prev) => ({ ...prev, signee: event.target.value }))} placeholder="如 林晓岚" />
                  </label>
                  <label className="field">
                    <span className="field-label">签署日期（可留空）</span>
                    <input className="input" type="date" data-testid="contract-edit-signed-on" value={form.signed_on} onChange={(event) => setForm((prev) => ({ ...prev, signed_on: event.target.value }))} />
                  </label>
                </div>
                <div className="pt-edit-actions">
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setEditing(false)} disabled={updateContract.isPending}>取消</button>
                  <button type="button" className="btn btn-sm" data-testid="contract-save" onClick={() => void saveEdit()} disabled={updateContract.isPending}>
                    {updateContract.isPending ? '保存中…' : '保存合同'}
                  </button>
                </div>
              </div>
            </ObBlock>
          )}

          <ObBlock title={tab === 'activity' ? '活动流' : '条款'} note={tab === 'terms' ? '只保存指纹' : undefined}>
            {tab === 'terms' ? (
              <div className="pt-empty">
                合同条款原文没有入库，只保存了指纹。
              </div>
            ) : (
              <ol className="pt-timeline" data-testid="contract-timeline">
                <li className="pt-tl-item">
                  <span className="pt-tl-actor">{contract.created_by_name || contract.created_by}</span>
                  <span>创建了合同</span>
                  <span className="pt-tl-time">{relativeTime(contract.created_at)}</span>
                </li>
                {timeline.slice().reverse().map((change) => (
                  <li className="pt-tl-item" key={change.event_id}>
                    <span className="pt-tl-actor">{change.actor_name}</span>
                    <span>把 {change.label} 从 <code>{showValue(change.field, change.from)}</code> 改成 <code>{showValue(change.field, change.to)}</code></span>
                    <span className="pt-tl-time">{relativeTime(change.at)}</span>
                  </li>
                ))}
              </ol>
            )}
          </ObBlock>
        </div>

        <aside className="pt-peek">
          <ObBlock title="参与方">
            <div className="pt-party-card">
              <b>{detail.data.party?.name ?? contract.party_name ?? '—'}</b>
              <span>{detail.data.party?.owner_name || '—'}</span>
              {detail.data.party ? <Link className="evb-link" to={`/collab/parties/${detail.data.party.id}`}>打开关系方</Link> : null}
            </div>
          </ObBlock>
          <ObBlock title="记录">
            <ObFacts
              cols={1}
              rows={[
                { label: '创建人', value: contract.created_by_name || contract.created_by || '—' },
                { label: '创建时间', value: relativeTime(contract.created_at) },
              ]}
            />
          </ObBlock>
        </aside>
      </div>
    </div>
  );
}