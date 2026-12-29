import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { useCapability, useCapabilityUpdates, useConfirmUpdate } from '../lib/queries';
import { api, ApiError } from '../lib/api';
import {
  formatDate,
  shortHash,
  updateDecisionLabel,
} from '../lib/format';
import { useToast } from '../components/toast';
import { DiffRows } from '../components/DiffRows';
import type { DiffRow } from '../lib/diff';
import type { CapDiff } from '../lib/types';

function capDiffToRows(diff: CapDiff): DiffRow[] {
  const rows: DiffRow[] = [];
  let seq = 0;
  const push = (type: 'add' | 'remove', text: string) => {
    seq += 1;
    if (type === 'add') rows.push({ type, text, oldLine: null, newLine: seq });
    else rows.push({ type, text, oldLine: seq, newLine: null });
  };

  diff.skills_added.forEach((skill) => push('add', `技能 ${skill.name} · ${skill.title}`));
  diff.skills_removed.forEach((skill) => push('remove', `技能 ${skill.name} · ${skill.title}`));
  diff.permissions_added.forEach((permission) =>
    push('add', `权限 ${permission.target || permission.scope || '—'}:${permission.level}`));
  diff.permissions_removed.forEach((permission) =>
    push('remove', `权限 ${permission.target || permission.scope || '—'}:${permission.level}`));
  diff.dependencies_added.forEach((dep) => push('add', `依赖 ${dep.capability} ${dep.version_range}`));
  diff.dependencies_removed.forEach((dep) => push('remove', `依赖 ${dep.capability} ${dep.version_range}`));
  diff.dependencies_changed.forEach((change) => {
    push('remove', `依赖 ${change.capability} ${change.from}`);
    push('add', `依赖 ${change.capability} ${change.to}`);
  });
  diff.runtimes_added.forEach((runtime) => push('add', `运行时 ${runtime.runtime} ${runtime.version_range}`.trim()));
  diff.runtimes_removed.forEach((runtime) => push('remove', `运行时 ${runtime.runtime} ${runtime.version_range}`.trim()));
  return rows;
}

function DiffView({ diff, scope }: { diff: CapDiff; scope?: string }) {
  const rows = useMemo(() => capDiffToRows(diff), [diff]);
  const scopeKey = scope ?? `cap:${diff.from}->${diff.to}`;
  return (
    <div className="stack-lg">
      <div className="row wrap small">
        <span className="mono">v{diff.from}</span>
        <span className="muted">→</span>
        <span className="mono">v{diff.to}</span>
        <span className="muted">哈希 {shortHash(diff.content_hash_from, 10)} → {shortHash(diff.content_hash_to, 10)}</span>
      </div>
      {diff.release_notes && <div className="notice accent">{diff.release_notes}</div>}
      <DiffRows rows={rows} scope={scopeKey} workspaceId={null} />
    </div>
  );
}

function VersionCompare({ name }: { name: string }) {
  const detail = useCapability(name);
  const versions = (detail.data?.version_history ?? []).map((row) => row.version);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [diff, setDiff] = useState<CapDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fromValue = from || (versions.length >= 2 ? versions[versions.length - 1] : (versions[0] ?? ''));
  const toValue = to || (versions[0] ?? '');

  useEffect(() => {
    if (!fromValue || !toValue || fromValue === toValue) {
      setDiff(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.get<CapDiff>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/versions/${encodeURIComponent(toValue)}/diff?from=${encodeURIComponent(fromValue)}`,
    )
      .then((data) => { if (!cancelled) setDiff(data); })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDiff(null);
        setError(err instanceof ApiError ? `${err.status} / ${err.code}：${err.message}` : '对比失败');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [name, fromValue, toValue]);

  if (versions.length < 2) {
    return <div className="notice">仅一个版本，无法对比。</div>;
  }

  return (
    <div className="stack-lg">
      <div className="search-line" style={{ gridTemplateColumns: '1fr auto 1fr' }}>
        <div className="field">
          <label className="field-label" htmlFor="cmp-from">版本 A（旧）</label>
          <select id="cmp-from" className="select" value={fromValue} onChange={(event) => setFrom(event.target.value)}>
            {versions.map((version) => <option key={version} value={version}>v{version}</option>)}
          </select>
        </div>
        <div className="muted small" style={{ alignSelf: 'end', paddingBottom: 10 }}>→</div>
        <div className="field">
          <label className="field-label" htmlFor="cmp-to">版本 B（新）</label>
          <select id="cmp-to" className="select" value={toValue} onChange={(event) => setTo(event.target.value)}>
            {versions.map((version) => <option key={version} value={version}>v{version}</option>)}
          </select>
        </div>
      </div>
      {fromValue === toValue && <div className="notice">两个位置选了同一版本，换一个版本再看差异。</div>}
      {loading && <Loading />}
      {error && <div className="notice">{error}</div>}
      {!loading && !error && diff && (
        <DiffView diff={diff} scope={`cap:${name}:${fromValue}->${toValue}`} />
      )}
    </div>
  );
}

export function CapabilityUpdate() {
  const { name = '' } = useParams();
  const [searchParams] = useSearchParams();
  const toast = useToast();
  const updates = useCapabilityUpdates(name);
  const confirm = useConfirmUpdate();
  const [ack, setAck] = useState(false);
  const [note, setNote] = useState('');
  const [lastMessage, setLastMessage] = useState('');

  const toParam = searchParams.get('to') ?? '';

  if (updates.isLoading) return <div className="page"><Loading /></div>;
  if (updates.isError) return <div className="page"><ErrorState error={updates.error} retry={() => updates.refetch()} /></div>;
  if (!updates.data) {
    return (
      <div className="page">
        <Empty title="更新检查不可用" body="没有可比较的版本。" action={<Link className="btn" to="/capabilities">返回目录</Link>} />
      </div>
    );
  }

  const data = updates.data;
  const targetVersion = toParam || data.to_version;
  const diff = data.diff;
  const needsAck = Boolean(data.requires_reconfirmation);

  const doConfirm = async (decision: 'confirmed' | 'dismissed') => {
    try {
      const result = await confirm.mutateAsync({
        name,
        toVersion: targetVersion,
        decision,
        acceptPermissions: decision === 'confirmed' ? ack : undefined,
        note: note.trim() || undefined,
      });
      setLastMessage(result.message);
      toast.push(result.message, 'ok', decision === 'confirmed' ? '已确认更新' : '已记录暂不更新');
      setAck(false);
      setNote('');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error', decision === 'confirmed' ? '更新失败' : '操作失败');
    }
  };

  return (
    <>
      <PageHead
        crumb={[
          { label: 'System 8' },
          { label: '02 能力中台' },
          { label: '能力发现', to: '/capabilities' },
          { label: name },
          { label: '版本与更新' },
        ]}
        title={`${name} · 版本更新`}
        lede="技能、权限、依赖与 Runtime 的变化。"        actions={<Link className="btn" to={`/capabilities/${name}`}>返回详情</Link>}
      />

      {!data.acquisition && (
        <Section index="01" title="尚未获取">
          <div className="notice">
            {data.reason ?? '先在详情页获取一个版本，再回来检查更新。'}
          </div>
        </Section>
      )}

      {data.acquisition && (
        <>
          <Section index="01" title="版本差异" note={diff ? `${diff.from} → ${diff.to}` : '没有可比较的差异'}>
            {!diff && <div className="notice">当前版本与目标版本之间没有可比较的差异记录。</div>}
            {diff && <DiffView diff={diff} />}
          </Section>

          <Section index="02" title="对比两版">
            <VersionCompare name={name} />
          </Section>

          <Section index="03" title="更新决定">
            <div className="stack">
              {lastMessage && <div className="notice accent" role="status">{lastMessage}</div>}
              {!data.available && (
                <div className="notice">当前获取版本已经是最新发布版本，没有可执行的更新。</div>
              )}
              {data.available && (
                <>
                  {needsAck && (
                    <div className="warn-strip">
                      新版本增加了权限或依赖，必须重新确认后才能更新。
                    </div>
                  )}
                  {needsAck && (
                    <label className="check">
                      <input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} />
                      <span>我已查看上述权限与依赖变化，同意按新版本范围继续。</span>
                    </label>
                  )}
                  <div className="field">
                    <label className="field-label" htmlFor="update-note">备注（可选）</label>
                    <input id="update-note" className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="记录这次更新或暂缓的原因" />
                  </div>
                  {confirm.isError && (
                    <div className="error-box" role="alert">
                      <div className="error-title">
                        操作失败 · {confirm.error instanceof ApiError ? `${confirm.error.status} / ${confirm.error.code}` : 'REQUEST_FAILED'}
                      </div>
                      <div className="error-body">{confirm.error instanceof Error ? confirm.error.message : '请求失败'}</div>
                    </div>
                  )}
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => doConfirm('confirmed')}
                      disabled={confirm.isPending || (needsAck && !ack)}
                    >
                      {confirm.isPending ? '提交中…' : `确认更新到 v${targetVersion}`}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => doConfirm('dismissed')}
                      disabled={confirm.isPending}
                    >
                      暂不更新
                    </button>
                  </div>
                  <div className="notice">
                    确认更新后，云端获取版本会切换到目标版本；本地安装仍由你的 Agent 完成，完成后可回报安装与验证。
                    选择“暂不更新”只会记录你的决定，云端不会改动本地副本。
                  </div>
                </>
              )}
            </div>
          </Section>

          <Section index="04" title="历史更新决定" note={`${data.records.length} 条记录`}>
            {data.records.length === 0 && <div className="notice">还没有更新决定记录。</div>}
            {data.records.length > 0 && (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr><th>版本变化</th><th>决定</th><th>状态</th><th>权限变化</th><th>备注</th><th>时间</th></tr>
                  </thead>
                  <tbody>
                    {data.records.map((record) => (
                      <tr key={record.id}>
                        <td className="mono small">v{record.from_version} → v{record.to_version}</td>
                        <td><Pill status={record.decision === 'confirmed' ? 'pass' : 'not_run'} label={updateDecisionLabel[record.decision] ?? record.decision} /></td>
                        <td className="small">{record.status}</td>
                        <td className="num-col">{record.permission_changes.length}</td>
                        <td className="small soft">{record.note || '—'}</td>
                        <td className="mono tiny muted">{record.decided_at ? formatDate(record.decided_at) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </>
      )}
    </>
  );
}
