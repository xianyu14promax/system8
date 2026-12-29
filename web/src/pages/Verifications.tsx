import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { useDiscoverCapabilities, useVerifications } from '../lib/queries';
import { ApiError, api } from '../lib/api';
import { useToast } from '../components/toast';
import { formatDate, verificationTypeLabel, verificationStatusLabel } from '../lib/format';
import type { CapVerificationRecord } from '../lib/types';

/** 验证类型 → 反馈类型的就近映射；无法对应的归到使用反馈。 */
function feedbackKindFor(row: CapVerificationRecord): string {
  if (row.verification_type === 'runtime') return 'runtime';
  if (row.verification_type === 'installation') return 'installation';
  return 'usage';
}

function RerunButton({ row, onDone }: { row: CapVerificationRecord; onDone: () => void }) {
  const toast = useToast();
  const [pending, setPending] = useState(false);

  const rerun = async () => {
    setPending(true);
    try {
      await api.post<CapVerificationRecord>(
        `/api/v1/capabilities/${encodeURIComponent(row.capability_key)}/verifications`,
        {
          version: row.version,
          agent_id: row.agent_id,
          runtime: row.runtime,
          runtime_version: row.runtime_version,
          verification_type: row.verification_type,
          status: row.status,
          failure_reason: row.failure_reason,
          evidence_source: row.evidence_source,
          evidence: row.evidence,
          reported_by_agent: false,
        },
      );
      toast.push('已按原上下文重新提交验证记录，结果以回报为准。', 'ok', '重跑已提交');
      onDone();
    } catch (error) {
      toast.push(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '重跑提交失败', 'error', '重跑失败');
    } finally {
      setPending(false);
    }
  };

  return (
    <button type="button" className="btn btn-sm" disabled={pending} onClick={() => void rerun()}>
      {pending ? '提交中…' : '重跑'}
    </button>
  );
}

export function Verifications() {
  const navigate = useNavigate();
  const [capability, setCapability] = useState('');
  const records = useVerifications({ capability });
  const catalog = useDiscoverCapabilities({});

  const capabilityOptions = useMemo(() => {
    const fromCatalog = (catalog.data?.items ?? []).map((item) => item.capability_key);
    const fromRecords = (records.data?.items ?? []).map((item) => item.capability_key);
    return [...new Set([...fromCatalog, ...fromRecords])].sort();
  }, [catalog.data, records.data]);

  const items = records.data?.items ?? [];

  const goFeedback = (row: CapVerificationRecord) => {
    const params = new URLSearchParams({
      feedback: '1',
      kind: feedbackKindFor(row),
      reason: row.failure_reason ?? '',
      version: row.version,
    });
    navigate(`/capabilities/${row.capability_key}?${params.toString()}`);
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '验证记录' }]}
        title="验证记录"
        lede="当前身份回报过的验证记录：能力、版本、Agent、Runtime、类型、状态、失败原因与证据来源。"      />

      <Section index="01" title="筛选" note="按能力过滤">
        <div className="search-line" style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
          <div className="field">
            <label className="field-label" htmlFor="ver-capability">能力</label>
            <select id="ver-capability" className="select" value={capability} onChange={(event) => setCapability(event.target.value)}>
              <option value="">全部能力</option>
              {capabilityOptions.map((key) => <option key={key} value={key}>{key}</option>)}
            </select>
          </div>
        </div>
      </Section>

      <Section index="02" title="验证记录" note={records.data ? `${records.data.total} 条` : undefined}>
        {records.isLoading && <Loading />}
        {records.isError && <ErrorState error={records.error} retry={() => records.refetch()} />}
        {records.data && items.length === 0 && (
          <Empty
            title={capability ? '该能力下没有验证记录' : '还没有验证记录'}
          />
        )}
        {records.data && items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>能力 @ 版本</th><th>Agent</th><th>Runtime</th><th>类型</th><th>状态</th><th>强验证主张</th><th>失败原因</th><th>证据来源</th><th>时间</th><th>操作</th></tr>
              </thead>
              <tbody className="records">
                {items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link to={`/capabilities/${row.capability_key}`} className="mono small">
                        {row.capability_key}@{row.version}
                      </Link>
                    </td>
                    <td className="mono small">{row.agent_id}</td>
                    <td className="mono small">{row.runtime}{row.runtime_version ? ` ${row.runtime_version}` : ''}</td>
                    <td className="small">{verificationTypeLabel[row.verification_type] ?? row.verification_type}</td>
                    <td><Pill status={row.status} label={verificationStatusLabel[row.status] ?? row.status} /></td>
                    <td>
                      {row.verified_claim === null && <span className="muted small">非强验证类型</span>}
                      {row.verified_claim === true && <Pill status="pass" label="可计入已验证" />}
                      {row.verified_claim === false && <Pill status="fail" label="强验证未通过" />}
                    </td>
                    <td className="small soft">{row.status === 'fail' ? row.failure_reason : '—'}</td>
                    <td className="mono tiny muted">{row.evidence_source}</td>
                    <td className="mono tiny muted">{row.executed_at ? formatDate(row.executed_at) : formatDate(row.reported_at)}</td>
                    <td>
                      <div className="record-end" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                        {row.status === 'fail' && <RerunButton row={row} onDone={() => records.refetch()} />}
                        <button type="button" className="btn btn-sm btn-quiet" onClick={() => goFeedback(row)}>转反馈</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section index="03" title="验证规则">
        <div className="notice">
          只有真实运行或业务效果通过，才计为已验证。
        </div>
      </Section>    </>
  );
}
