import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Dialog, Drawer } from '../components/overlays';
import { Markdown } from '../components/markdown';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import {
  useAcquireCapabilityV2,
  useCapabilityDetail,
  useCapabilityFeedback,
  useCapabilityVerifications,
  useCreateWorkspace,
  useReleaseCapabilityV2,
  useReportInstallation,
  useSkillContent,
  useSubmitFeedback,
  useWorkspaces,
} from '../lib/queries';
import { ApiError, api } from '../lib/api';
import {
  capName,
  formatDate,
  relativeTime,
  shortHash,
  verificationTypeLabel,
  verificationStatusLabel,
  installStatusLabel,
  permissionKindLabel,
  feedbackKindLabel,
  feedbackStatusLabel,
  ratingLabel,
} from '../lib/format';
import '../styles/capdetail.css';
import { useToast } from '../components/toast';
import { CapabilityUpdate } from './CapabilityUpdate';
import type {
  CapDependency,
  CapDiff,
  CapInstallation,
  CapPermission,
  CapRuntimeCompatibility,
  CapVerificationRecord,
  CapVersionSummary,
} from '../lib/types';

const UNDECLARED_TOOL = '未声明工具';

const LEVEL_LABEL: Record<string, string> = {
  read: '只读',
  write: '可写',
  execute: '可执行',
  call: '可调用',
  admin: '管理',
};

function levelLabel(level: string): string {
  return LEVEL_LABEL[level] ?? level;
}

interface PermissionGroup {
  tool: string;
  items: CapPermission[];
}

function groupPermissionsByTool(permissions: CapPermission[]): PermissionGroup[] {
  const map = new Map<string, CapPermission[]>();
  for (const permission of permissions ?? []) {
    const tool = permission.target?.trim() ? permission.target.trim() : UNDECLARED_TOOL;
    const list = map.get(tool) ?? [];
    list.push(permission);
    map.set(tool, list);
  }
  return Array.from(map, ([tool, items]) => ({ tool, items }));
}

function PermissionGroupRows({ items }: { items: CapPermission[] }) {
  return (
    <div className="capd-rows">
      {items.map((permission, index) => (
        <div className="capd-row" key={`${permission.kind}-${permission.level}-${permission.target}-${index}`}>
          <div className="capd-row-main">
            <span className="capd-level">{levelLabel(permission.level)}</span>
            <span className="capd-kind">{permissionKindLabel[permission.kind] ?? permission.kind}</span>
            <span className="capd-scope mono">{permission.scope ?? '—'}</span>
          </div>
          <div className="capd-reason small soft">{permission.reason}</div>
        </div>
      ))}
    </div>
  );
}

function PermissionGroupedList({ permissions, granted }: { permissions: CapPermission[]; granted?: boolean }) {
  if (!permissions || permissions.length === 0) {
    return <div className="notice">该版本没有声明额外档位。</div>;
  }
  const groups = groupPermissionsByTool(permissions);
  return (
    <div className="capd-groups">
      {groups.map((group) => (
        <div className="capd-group" key={group.tool}>
          <div className="capd-group-head">
            <span className="capd-tool">{group.tool}</span>
            <span className="capd-group-meta">
              <span className="capd-group-count">
                {group.items.length > 1 ? `${group.items.length} 条档位` : '1 条档位'}
              </span>
              {granted && <Pill status="pass" label="已授予" />}
            </span>
          </div>
          <PermissionGroupRows items={group.items} />
        </div>
      ))}
    </div>
  );
}

function DependencyList({ deps }: { deps: CapDependency[] }) {
  if (!deps || deps.length === 0) return <div className="notice">无声明依赖。</div>;
  return (
    <div className="records">
      {deps.map((dep) => (
        <div
          className="record"
          key={dep.capability}
          style={{ gridTemplateColumns: 'minmax(0, 1.2fr) 120px 130px minmax(0, 1.3fr)' }}
        >
          <div className="record-main">
            <span className="record-title" style={{ fontSize: 14 }}>{dep.capability}</span>
            <span className="record-sub mono">{dep.version_range}{dep.required ? '' : ' · 可选'}</span>
          </div>
          <div><Pill status={dep.satisfied ? 'pass' : 'fail'} label={dep.satisfied ? '已满足' : '未满足'} /></div>
          <div className="mono small">{dep.resolved_version ? `v${dep.resolved_version}` : '未解析'}</div>
          <div className="small soft">{dep.reason}{dep.acquired ? ' · 已获取' : ''}</div>
        </div>
      ))}
    </div>
  );
}

function RuntimeList({ runtimes }: { runtimes: CapRuntimeCompatibility[] }) {
  if (!runtimes || runtimes.length === 0) return <div className="notice">未声明支持哪些运行环境。</div>;
  return (
    <div className="records">
      {runtimes.map((row) => (
        <div
          className="record"
          key={row.runtime}
          style={{ gridTemplateColumns: 'minmax(0, 1fr) 130px minmax(0, 1.3fr) 110px' }}
        >
          <div className="record-main">
            <span className="record-title" style={{ fontSize: 14 }}>{row.runtime}</span>
            <span className="record-sub mono">{row.version_range} · {row.os.join(' / ') || '未限定系统'}</span>
          </div>
          <div><Pill status={row.verified ? 'pass' : 'unknown'} label={row.verified ? '已实测' : '未实测'} /></div>
          <div className="small soft">
            {row.required_components.length > 0 && <div>组件：{row.required_components.join('、')}</div>}
            {row.install_method && <div>安装：{row.install_method}</div>}
            {row.known_limits && <div className="muted">限制：{row.known_limits}</div>}
          </div>
          <div className="mono tiny muted">{row.install_method ? '见安装方式' : '—'}</div>
        </div>
      ))}
    </div>
  );
}

function Installations({ items }: { items: CapInstallation[] }) {
  if (!items || items.length === 0) {
    return (
      <div className="notice">
        还没有安装回报。本地 Agent 安装后回报，记录会出现在这里。
      </div>
    );
  }
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr><th>Agent</th><th>运行环境</th><th>版本</th><th>状态</th><th>来源</th><th>安装时间</th><th>最近回报</th></tr>
        </thead>
        <tbody>
          {items.map((row) => (
            <tr key={row.id}>
              <td className="mono small">{row.agent_id}</td>
              <td className="mono small">{row.runtime}{row.runtime_version ? ` ${row.runtime_version}` : ''}</td>
              <td className="mono small">v{row.version}</td>
              <td><Pill status={row.installation_status === 'installed' ? 'pass' : row.installation_status === 'failed' ? 'fail' : 'unknown'} label={installStatusLabel[row.installation_status] ?? row.installation_status} /></td>
              <td className="small">{row.reported_by_agent ? 'Agent 回报' : '用户手动登记'}</td>
              <td className="mono tiny muted">{row.installed_at ? formatDate(row.installed_at) : '—'}</td>
              <td className="mono tiny muted">{row.last_reported_at ? formatDate(row.last_reported_at) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function VerificationTable({ records }: { records: CapVerificationRecord[] }) {
  if (!records || records.length === 0) return <div className="notice">还没有验证记录。</div>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr><th>类型</th><th>状态</th><th>Agent</th><th>运行环境</th><th>失败原因</th><th>证据来源</th><th>时间</th></tr>
        </thead>
        <tbody>
          {records.map((row) => (
            <tr key={row.id}>
              <td className="small">{verificationTypeLabel[row.verification_type] ?? row.verification_type}</td>
              <td><Pill status={row.status} label={verificationStatusLabel[row.status] ?? row.status} /></td>
              <td className="mono small">{row.agent_id}</td>
              <td className="mono small">{row.runtime}</td>
              <td className="small soft">{row.status === 'fail' ? row.failure_reason : '—'}</td>
              <td className="mono tiny muted">{row.evidence_source}</td>
              <td className="mono tiny muted">{row.executed_at ? formatDate(row.executed_at) : formatDate(row.reported_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function errorTitle(error: unknown): string {
  return error instanceof ApiError ? `${error.status} / ${error.code}` : 'REQUEST_FAILED';
}

const FEEDBACK_KINDS = [
  ['usage', '使用反馈'],
  ['installation', '安装问题'],
  ['runtime', '运行环境问题'],
  ['documentation', '文档问题'],
  ['quality', '质量问题'],
  ['suggestion', '改进建议'],
  ['other', '其他'],
] as const;

function CapabilityFeedback({ name, acquiredVersion, initialKind = 'usage', initialMessage = '' }: {
  name: string;
  acquiredVersion: string | null;
  initialKind?: string;
  initialMessage?: string;
}) {
  const toast = useToast();
  const feedback = useCapabilityFeedback(name);
  const submit = useSubmitFeedback(name);
  const [kind, setKind] = useState<string>(initialKind);
  const [rating, setRating] = useState('');
  const [message, setMessage] = useState(initialMessage);
  const [formError, setFormError] = useState<string | null>(null);

  const doSubmit = async () => {
    setFormError(null);
    if (!message.trim()) {
      setFormError('反馈内容必填。');
      return;
    }
    try {
      await submit.mutateAsync({
        version: acquiredVersion ?? undefined,
        kind,
        rating: rating ? Number(rating) : null,
        message: message.trim(),
      });
      toast.push('反馈已提交，绑定当前获取版本。', 'ok', '反馈成功');
      setMessage('');
      setRating('');
    } catch (error) {
      setFormError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '提交反馈失败');
    }
  };

  if (!acquiredVersion) {
    return (
      <div className="notice">
        先获取该能力并实际使用，再回来提交反馈。
      </div>
    );
  }

  const items = feedback.data?.items ?? [];

  return (
    <div className="stack-lg">
      <div className="card">
        <div className="card-head">
          <span className="card-title">提交反馈</span>
          <span className="mono tiny muted">绑定已获取版本 v{acquiredVersion}</span>
        </div>
        <div className="stack">
          <div className="search-line" style={{ gridTemplateColumns: '180px 160px 1fr' }}>
            <div className="field">
              <label className="field-label" htmlFor="fb-kind">类型</label>
              <select id="fb-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value)}>
                {FEEDBACK_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="fb-rating">评分（可选）</label>
              <select id="fb-rating" className="select" value={rating} onChange={(e) => setRating(e.target.value)}>
                <option value="">未评分</option>
                {[1, 2, 3, 4, 5].map((value) => <option key={value} value={String(value)}>{value} 分</option>)}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="fb-message">反馈内容 *</label>
              <textarea id="fb-message" className="textarea" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="描述遇到的问题、使用感受或改进建议" />
            </div>
          </div>
          {formError && (
            <div className="error-box" role="alert">
              <div className="error-title">提交失败</div>
              <div className="error-body">{formError}</div>
            </div>
          )}
          <div>
            <button type="button" className="btn btn-primary" onClick={doSubmit} disabled={submit.isPending}>
              {submit.isPending ? '提交中…' : '提交反馈'}
            </button>
          </div>
        </div>
      </div>

      <div className="stack">
        <span className="tag">我提交过的反馈</span>
        {feedback.isLoading && <Loading label="读取我的反馈" />}
        {feedback.isError && <ErrorState error={feedback.error} retry={() => feedback.refetch()} />}
        {!feedback.isLoading && items.length === 0 && <div className="notice">你还没有针对该能力提交反馈。</div>}
        {items.map((row) => (
          <div className="record" key={row.id} style={{ gridTemplateColumns: 'minmax(0, 1.5fr) 130px 120px 160px' }}>
            <div className="record-main">
              <span className="record-title" style={{ fontSize: 14 }}>
                {feedbackKindLabel[row.kind] ?? row.kind}
                <span className="mono tiny muted" style={{ marginLeft: 8 }}>v{row.version} · {ratingLabel(row.rating)}</span>
              </span>
              <span className="record-sub">{row.message}</span>
              {row.response_note && <span className="small soft">发布者回复：{row.response_note}</span>}
            </div>
            <div><Pill status={row.status === 'resolved' ? 'pass' : row.status === 'reviewed' ? 'warn' : 'unknown'} label={feedbackStatusLabel[row.status]} /></div>
            <div className="tiny muted">{formatDate(row.created_at)}</div>
            <div className="record-end" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 任选两版对比：技能增删名单、档位数/依赖数变化、哈希与发布时间。不含行级文件内容对比。 */
function VersionDiff({ name, versions }: { name: string; versions: CapVersionSummary[] }) {
  const [from, setFrom] = useState(versions.find((v) => !v.is_current)?.version ?? versions[0]?.version ?? '');
  const [to, setTo] = useState(versions.find((v) => v.is_current)?.version ?? versions[0]?.version ?? '');
  const [diff, setDiff] = useState<CapDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!from || !to) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.get<CapDiff>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/versions/${encodeURIComponent(to)}/diff?from=${encodeURIComponent(from)}`,
    )
      .then((data) => { if (!cancelled) setDiff(data); })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDiff(null);
        setError(err instanceof ApiError ? `${err.status} / ${err.code}：${err.message}` : '对比失败');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [name, from, to]);

  const rowFrom = versions.find((v) => v.version === from);
  const rowTo = versions.find((v) => v.version === to);

  if (versions.length < 2) {
    return <div className="notice">仅一个版本，无法对比。</div>;
  }

  return (
    <div className="stack-lg">
      <div className="search-line" style={{ gridTemplateColumns: '1fr auto 1fr auto' }}>
        <div className="field">
          <label className="field-label" htmlFor="diff-from">版本 A（旧）</label>
          <select id="diff-from" className="select" value={from} onChange={(event) => setFrom(event.target.value)}>
            {versions.map((row) => <option key={row.version} value={row.version}>v{row.version}{row.is_current ? ' · 当前' : ''}</option>)}
          </select>
        </div>
        <span className="muted" style={{ alignSelf: 'end', paddingBottom: 10 }}>→</span>
        <div className="field">
          <label className="field-label" htmlFor="diff-to">版本 B（新）</label>
          <select id="diff-to" className="select" value={to} onChange={(event) => setTo(event.target.value)}>
            {versions.map((row) => <option key={row.version} value={row.version}>v{row.version}{row.is_current ? ' · 当前' : ''}</option>)}
          </select>
        </div>
        <span className="tiny muted" style={{ alignSelf: 'end', paddingBottom: 10 }}>
          {loading ? '对比中…' : error ? '对比不可用' : '已取两版差异'}
        </span>
      </div>

      {from === to && <div className="notice">请选择两个不同版本进行对比。</div>}
      {error && <div className="error-box" role="alert"><div className="error-title">对比失败</div><div className="error-body">{error}</div></div>}

      {diff && from !== to && (
        <div className="stack">
          <div className="row wrap small">
            <span className="mono">v{diff.from}</span>
            <span className="muted">→</span>
            <span className="mono">v{diff.to}</span>
            <span className="muted">哈希 {shortHash(diff.content_hash_from, 10)} → {shortHash(diff.content_hash_to, 10)}</span>
            <span className="tiny muted">
              发布时间：{rowFrom?.published_at ? formatDate(rowFrom.published_at) : '未记录'} → {rowTo?.published_at ? formatDate(rowTo.published_at) : '未记录'}
            </span>
          </div>

          <div className="split">
            <div className="stack">
              <span className="tag">技能 · 新增 {diff.skills_added.length}</span>
              {diff.skills_added.length === 0 && <span className="small muted">无新增技能。</span>}
              {diff.skills_added.map((skill) => (
                <div className="small" key={skill.name}><span className="strong">{skill.title}</span> <span className="mono muted">{skill.name}</span></div>
              ))}
              <span className="tag">技能 · 移除 {diff.skills_removed.length}</span>
              {diff.skills_removed.length === 0 && <span className="small muted">无移除技能。</span>}
              {diff.skills_removed.map((skill) => (
                <div className="small" key={skill.name}><span className="soft">{skill.title}</span> <span className="mono muted">{skill.name}</span></div>
              ))}
            </div>
            <div className="stack">
              <div className="field">
                <span className="field-label">档位变化</span>
                <div className="small mono">
                  {rowFrom?.permission_count ?? 0} → {rowTo?.permission_count ?? 0}
                  <span className="muted">（新增 {diff.permissions_added.length} · 移除 {diff.permissions_removed.length}）</span>
                </div>
              </div>
              <div className="field">
                <span className="field-label">依赖数变化</span>
                <div className="small mono">
                  {rowFrom?.dependency_count ?? 0} → {rowTo?.dependency_count ?? 0}
                  <span className="muted">（新增 {diff.dependencies_added.length} · 移除 {diff.dependencies_removed.length} · 变更 {diff.dependencies_changed.length}）</span>
                </div>
              </div>
              {diff.requires_reconfirmation && (
                <div className="warn-strip">该版本新增了档位或依赖，更新前需要重新确认。</div>
              )}
              <div className="notice">版本记录只保存清单与哈希。</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type PaneKey = 'overview' | 'permissions' | 'verify' | 'versions' | 'skills' | 'feedback';

const PANES: Array<[PaneKey, string]> = [
  ['overview', '概览'],
  ['permissions', '工具与权限档位'],
  ['verify', '安装验证'],
  ['versions', '版本'],
  ['skills', '技能'],
  ['feedback', '反馈'],
];

export function CapabilityDetail() {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const createWorkspace = useCreateWorkspace();

  const feedbackPreset = searchParams.get('feedback') === '1';
  const presetKind = FEEDBACK_KINDS.some(([value]) => value === searchParams.get('kind'))
    ? (searchParams.get('kind') as string)
    : 'usage';
  const presetReason = searchParams.get('reason') ?? '';

  const [skill, setSkill] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const [note, setNote] = useState('');
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [checkRuntime, setCheckRuntime] = useState('');
  const [checkRuntimeVersion, setCheckRuntimeVersion] = useState('');
  const [checkOs, setCheckOs] = useState('');
  const [installAgent, setInstallAgent] = useState('');
  const [installRuntime, setInstallRuntime] = useState('');
  const [installState, setInstallState] = useState<'installed' | 'failed' | 'removed'>('installed');
  const [pane, setPane] = useState<PaneKey>(feedbackPreset ? 'feedback' : 'overview');

  const detail = useCapabilityDetail(name, {
    runtime: checkRuntime || undefined,
    runtimeVersion: checkRuntimeVersion || undefined,
    os: checkOs || undefined,
  });
  const acquire = useAcquireCapabilityV2();
  const release = useReleaseCapabilityV2();
  const verifications = useCapabilityVerifications(name);
  const reportInstallation = useReportInstallation(name);
  const skillContent = useSkillContent(name, skill ?? '', Boolean(skill));
  const workspaces = useWorkspaces();

  if (detail.isLoading) return <div className="page"><Loading /></div>;
  if (detail.isError) return <div className="page"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!detail.data) {
    return (
      <div className="page">
        <Empty
          title="能力包不存在"
          body="能力不存在、版本不存在或无权读取。"
          action={<Link className="btn" to="/capabilities">返回能力目录</Link>}
        />
      </div>
    );
  }

  const pack = detail.data;
  const status = pack.status;
  const permissions = pack.contract.required_permissions;
  const acquisition = pack.acquisition;
  const packTitle = capName(pack.capability_key, pack.name);

  const doReportInstall = async () => {
    const agent = installAgent.trim();
    const runtime = installRuntime.trim();
    if (!agent || !runtime) {
      toast.push('先填 Agent 标识与 Runtime', 'error', '无法登记安装');
      return;
    }
    try {
      await reportInstallation.mutateAsync({
        version: pack.version,
        agent_id: agent,
        runtime,
        installation_status: installState,
      });
      toast.push(`已登记 ${agent} · ${runtime} · ${packTitle}@${pack.version}`, 'ok', '安装已登记');
      setInstallAgent('');
      setInstallRuntime('');
      setInstallState('installed');
      void detail.refetch();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '登记失败', 'error', '无法登记安装');
    }
  };

  const doAcquire = async () => {
    try {
      const result = await acquire.mutateAsync({
        name: pack.capability_key,
        version: pack.version,
        acceptPermissions: ack,
        note: note.trim() || '从能力详情页获取',
      });
      toast.push(`已获取 ${result.pack_name}@${result.version}。${result.message}`, 'ok', '能力已获取');
      setAck(false);
      setNote('');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '获取失败', 'error', '获取失败');
    }
  };

  const doRelease = async () => {
    try {
      const result = await release.mutateAsync(pack.capability_key);
      toast.push(result.message || '获取已撤销；本地副本不会被云端删除。', 'ok', '已撤销获取');
      setReleaseOpen(false);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error', '撤销失败');
    }
  };

  const startWork = async () => {
    try {
      const workspace = await createWorkspace.mutateAsync({
        title: `${packTitle} · 工作`,
        goal: `使用能力 ${packTitle}@${pack.version} 完成一项工作。进入工作空间后，把目标改写成具体交付。`,
        capability_key: pack.capability_key,
        capability_version: pack.version,
        visibility: 'private',
      });
      navigate(`/work/${workspace.id}`);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '创建工作失败', 'error', '无法开始工作');
    }
  };

  const compatibility = pack.compatibility;
  const usedWorkspaces = (workspaces.data?.items ?? [])
    .filter((item) => item.context.capability?.key === pack.capability_key)
    .slice(0, 4);

  return (
    <>
      <PageHead
        crumb={[
          { label: 'System 8' },
          { label: '能力' },
          { label: '能力发现', to: '/capabilities' },
          { label: packTitle },
        ]}
        title={packTitle}
        actions={<>
          <button type="button" className="btn btn-primary" onClick={() => void startWork()} disabled={createWorkspace.isPending}>
            {createWorkspace.isPending ? '正在建立工作…' : '在工作中使用'}
          </button>
          {pack.update?.available && (
            <button
              type="button"
              className="btn"
              onClick={() => setSearchParams((prev) => { const next = new URLSearchParams(prev); next.set('update', '1'); return next; })}
            >
              有新版本 {pack.update.to_version}
            </button>
          )}
        </>}
      />

      <Drawer
        open={searchParams.get('update') === '1'}
        onClose={() => setSearchParams((prev) => { const next = new URLSearchParams(prev); next.delete('update'); return next; }, { replace: true })}
        title={`升级到新版 · ${packTitle}`}
        kicker="动作走抽屉，不做整页"
      >
        <div className="sheet-body">
          <CapabilityUpdate />
        </div>
      </Drawer>

      {pack.description ? <p className="cap-desc">{pack.description}</p> : null}

      <div style={{ marginTop: 14 }}>
        <div style={{ minWidth: 0 }}>
          <nav className="cap-pane-tabs" aria-label="能力详情分区">
            {PANES.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`cap-pane-tab${pane === key ? ' is-active' : ''}`}
                aria-pressed={pane === key}
                onClick={() => setPane(key)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className={pane === 'overview' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="01" title="能力状态">
              <div className="status-strip">
                <div className="status-item">
                  <span className="status-name">已发布</span>
                  <span className="state-code">已发布 · v{pack.version}</span>
                  <span className="state-detail">
                    {pack.registry_status === 'deprecated' ? '该版本已停止推荐。' : '目录中存在可用版本。'}
                    {pack.published_at ? ` 发布于 ${formatDate(pack.published_at)}` : ''}
                  </span>
                </div>
                <div className="status-item">
                  <span className="status-name">已获取</span>
                  <span className="state-code">{acquisition ? `已获取 · v${acquisition.version}` : '未获取'}</span>
                  <span className="state-detail">
                    {acquisition ? `获取于 ${formatDate(acquisition.acquired_at)}，来源 ${acquisition.source}。` : '尚未获取。'}
                  </span>
                </div>
                <div className="status-item">
                  <span className="status-name">已安装</span>
                  <span className="state-code">{status.installed ? `已安装 · ${status.installed.count} 条回报` : '无安装回报'}</span>
                  <span className="state-detail">来自本地 Agent 回报或手动登记。</span>
                </div>
                <div className="status-item">
                  <span className="status-name">已验证</span>
                  <span className="state-code">{status.verification.verified ? '已验证' : '未验证'}</span>
                  <span className="state-detail">
                    {status.verification.records > 0
                      ? `共 ${status.verification.records} 条验证记录，最近状态 ${verificationStatusLabel[status.verification.last_status] ?? status.verification.last_status}。`
                      : '需要真实运行或业务效果类型且通过的记录。'}
                  </span>
                </div>
              </div>
            </Section>

            <Section index="02" title="输入与输出">
              <div className="stack-lg">
                <div className="stack">
                  <div className="field">
                    <span className="field-label">输入</span>
                    {pack.contract.inputs.length === 0 && <span className="small muted">未声明输入。</span>}
                    {pack.contract.inputs.map((item) => (
                      <div className="row-between small" key={item.name}>
                        <span className="mono">{item.name}</span>
                        <span className="muted">{item.type}{item.required ? ' · 必填' : ''}</span>
                        <span className="soft">{item.description}</span>
                      </div>
                    ))}
                  </div>
                  <div className="field">
                    <span className="field-label">输出</span>
                    {pack.contract.outputs.length === 0 && <span className="small muted">未声明输出。</span>}
                    {pack.contract.outputs.map((item) => (
                      <div className="row-between small" key={item.name}>
                        <span className="mono">{item.name}</span>
                        <span className="muted">{item.type}{item.required ? ' · 必填' : ''}</span>
                        <span className="soft">{item.description}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="stack">
                  <div className="field">
                    <span className="field-label">不适用场景</span>
                    {pack.contract.not_applicable.length === 0 && <span className="small muted">未声明。</span>}
                    <ul className="stack" style={{ gap: 6 }}>
                      {pack.contract.not_applicable.map((item) => <li className="small soft" key={item}>{item}</li>)}
                    </ul>
                  </div>
                  <div className="field">
                    <span className="field-label">限制条件</span>
                    {pack.contract.boundaries.length === 0 && <span className="small muted">未声明。</span>}
                    <ul className="stack" style={{ gap: 6 }}>
                      {pack.contract.boundaries.map((item) => <li className="small soft" key={item}>{item}</li>)}
                    </ul>
                  </div>
                </div>
              </div>
            </Section>

            <Section index="03" title="依赖与运行环境">
              <div className="stack-lg">
                <div className="stack">
                  <span className="tag">依赖能力</span>
                  <DependencyList deps={pack.contract.dependencies} />
                </div>
                <div className="stack">
                  <span className="tag">声明支持的运行环境</span>
                  <RuntimeList runtimes={pack.contract.runtime_compatibility} />
                </div>
                <div className="card">
                  <div className="card-head"><span className="card-title">运行环境检查</span></div>
                  <div className="search-line" style={{ gridTemplateColumns: '160px 160px 160px auto' }}>
                    <div className="field">
                      <label className="field-label" htmlFor="check-runtime">Runtime</label>
                      <select id="check-runtime" className="select" value={checkRuntime} onChange={(event) => setCheckRuntime(event.target.value)}>
                        <option value="">选择 Runtime</option>
                        {pack.contract.runtime_compatibility.map((row) => <option key={row.runtime} value={row.runtime}>{row.runtime}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="check-rv">Runtime 版本</label>
                      <input id="check-rv" className="input mono" placeholder="如 1.2.0" value={checkRuntimeVersion} onChange={(event) => setCheckRuntimeVersion(event.target.value)} />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="check-os">操作系统</label>
                      <select id="check-os" className="select" value={checkOs} onChange={(event) => setCheckOs(event.target.value)}>
                        <option value="">未指定</option>
                        <option value="windows">windows</option>
                        <option value="macos">macos</option>
                        <option value="linux">linux</option>
                      </select>
                    </div>
                    <div className="field">
                      <span className="field-label">检查结果</span>
                      {!checkRuntime && <span className="small muted">选择 Runtime 后可核对。</span>}
                      {checkRuntime && compatibility && (
                        <Pill status={compatibility.supported ? 'pass' : 'fail'} label={compatibility.supported ? '兼容' : '不兼容'} />
                      )}
                    </div>
                  </div>
                  {checkRuntime && compatibility && (
                    <div className="notice" style={{ marginTop: 10 }}>{compatibility.reason}</div>
                  )}
                </div>
              </div>
            </Section>
            {usedWorkspaces.length > 0 && (
              <Section index="04" title="用这个能力的工作" note={`${usedWorkspaces.length} 个`}>
                <div className="stack" style={{ gap: 6 }}>
                  {usedWorkspaces.map((item) => (
                    <Link key={item.id} to={`/work/${item.id}`} className="row-between small">
                      <span className="strong">{item.title}</span>
                      <span className="mono tiny muted">{item.artifact_count} 个产物 · {relativeTime(item.updated_at)}</span>
                    </Link>
                  ))}
                </div>
              </Section>
            )}
          </div>

          <div className={pane === 'permissions' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="04" title="工具与权限档位">
              <div className="capd-note">档位跟着工具走；授权在派单和身份里发生，不在这里逐条勾选。</div>
              <PermissionGroupedList permissions={permissions} />

              <div className="field" style={{ marginTop: 18 }}>
                <span className="field-label">
                  我的授权{acquisition ? ` · v${acquisition.version} 已授予 ${acquisition.granted_permissions.length} 项` : ''}
                </span>
                {acquisition ? (
                  acquisition.granted_permissions.length === 0 ? (
                    <span className="small muted">该版本未授予额外档位。</span>
                  ) : (
                    <PermissionGroupedList permissions={acquisition.granted_permissions} granted />
                  )
                ) : (
                  <span className="small muted">尚未获取；该版本要求 {permissions.length} 项工具档位。</span>
                )}
              </div>

              <div className="capd-where">
                <div className="capd-where-card">
                  <div className="capd-where-title">工作</div>
                  <div className="small soft">派单门禁按工具档位逐项确认；在工作里发起或承接任务时完成授权。</div>
                  <Link className="btn btn-sm" to="/work">前往工作</Link>
                </div>
                <div className="capd-where-card">
                  <div className="capd-where-title">人</div>
                  <div className="small soft">在身份与权限里给这个人授权；能力包本身不逐条勾选档位。</div>
                  <Link className="btn btn-sm" to="/identity">前往身份与权限</Link>
                </div>
              </div>
            </Section>

            <Section index="05" title="获取操作">
              {acquisition ? (
                <div className="card">
                  <div className="card-head">
                    <span className="card-title">已获取 v{acquisition.version}</span>
                    <Pill status="pass" label={acquisition.status === 'active' ? '生效中' : acquisition.status} />
                  </div>
                  <div className="stack">
                    <div className="row wrap small">
                      <span className="muted">获取于 {formatDate(acquisition.acquired_at)}</span>
                      <span className="muted">来源 {acquisition.source}</span>
                      <span className="muted">已授予 {acquisition.granted_permissions.length} 项档位</span>
                    </div>
                    {acquisition.note && <div className="small soft">{acquisition.note}</div>}
                    <div className="row wrap">
                      <button type="button" className="btn btn-danger" onClick={() => setReleaseOpen(true)} disabled={release.isPending}>
                        {release.isPending ? '撤销中…' : '撤销获取'}
                      </button>
                      <Link className="btn" to={`/capabilities/${pack.capability_key}/update`}>查看更新</Link>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="stack">
                  <div className="notice accent" id="cap-acquire">
                    {permissions.length > 0
                      ? '获取前核对上述工具档位；具体授权在派单和身份里确认。'
                      : '该版本没有声明额外档位，可直接获取。'}
                  </div>
                  {permissions.length > 0 && (
                    <label className="check">
                      <input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} />
                      <span>我已核对上述工具档位；具体授权在派单和身份里确认。</span>
                    </label>
                  )}
                  <div className="field">
                    <label className="field-label" htmlFor="acquire-note">备注（可选）</label>
                    <input id="acquire-note" className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="记录本次获取的用途" />
                  </div>
                  {acquire.isError && (
                    <div className="error-box" role="alert">
                      <div className="error-title">获取失败 · {errorTitle(acquire.error)}</div>
                      <div className="error-body">{acquire.error instanceof Error ? acquire.error.message : '请求失败'}</div>
                    </div>
                  )}
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={doAcquire}
                      disabled={(permissions.length > 0 && !ack) || acquire.isPending}
                    >
                      {acquire.isPending ? '获取中…' : '确认获取该能力'}
                    </button>
                  </div>
                </div>
              )}
            </Section>
          </div>

          <div className={pane === 'verify' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="06" title="安装与验证状态">
              <div className="stack-lg">
                <div className="stack">
                  <span className="tag">安装记录（按 Agent / Runtime）</span>
                  {acquisition ? (
                    <div className="cap-install-form">
                      <input
                        className="input"
                        value={installAgent}
                        onChange={(event) => setInstallAgent(event.target.value)}
                        placeholder="Agent 标识，如 local-claude"
                        aria-label="Agent 标识"
                      />
                      <input
                        className="input"
                        value={installRuntime}
                        onChange={(event) => setInstallRuntime(event.target.value)}
                        placeholder="Runtime，如 claude-code"
                        aria-label="Runtime"
                      />
                      <select
                        className="select"
                        value={installState}
                        aria-label="安装状态"
                        onChange={(event) => setInstallState(event.target.value as 'installed' | 'failed' | 'removed')}
                      >
                        <option value="installed">已安装</option>
                        <option value="failed">安装失败</option>
                        <option value="removed">已卸载</option>
                      </select>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void doReportInstall()}
                        disabled={reportInstallation.isPending || !installAgent.trim() || !installRuntime.trim()}
                      >
                        {reportInstallation.isPending ? '登记中…' : '登记安装'}
                      </button>
                    </div>
                  ) : (
                    <div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => document.getElementById('cap-acquire')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                      >
                        先获取 v{pack.version}
                      </button>
                    </div>
                  )}
                  <Installations items={status.installations} />
                </div>
                <div className="stack">
                  <span className="tag">验证记录</span>
                  {verifications.isLoading && <Loading />}
                  {verifications.isError && <ErrorState error={verifications.error} retry={() => verifications.refetch()} />}
                  {verifications.data && <VerificationTable records={verifications.data.items} />}
                </div>
              </div>
            </Section>
          </div>

          <div className={pane === 'versions' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="07" title="版本" note={`当前 v${pack.current_version} · 共 ${pack.versions.length} 个已登记版本`}>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: '10%' }}>版本</th>
                      <th style={{ width: '10%' }}>状态</th>
                      <th style={{ width: '15%' }}>发布时间</th>
                      <th style={{ width: '15%' }}>内容哈希</th>
                      <th style={{ width: '6%' }}>技能</th>
                      <th style={{ width: '6%' }}>档位</th>
                      <th style={{ width: '6%' }}>依赖</th>
                      <th style={{ width: '32%' }}>备注</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pack.versions.map((row) => (
                      <tr key={row.version}>
                        <td className="mono small">v{row.version}{row.is_current && <span className="tag" style={{ marginLeft: 6 }}>当前</span>}</td>
                        <td><Pill status={row.status === 'deprecated' ? 'warn' : 'pass'} label={row.status} /></td>
                        <td className="mono tiny muted">{row.published_at ? formatDate(row.published_at) : '未记录'}</td>
                        <td className="mono tiny" title={row.content_hash}>{shortHash(row.content_hash, 10)}</td>
                        <td className="num-col">{row.skills.length}</td>
                        <td className="num-col">{row.permission_count}</td>
                        <td className="num-col">{row.dependency_count}</td>
                        <td className="small soft release-notes">{row.release_notes || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {pack.diff_from_previous && (
                <div className="notice accent" style={{ marginTop: 14 }}>
                  与上一版 {pack.diff_from_previous.from} 的差异：
                  新增技能 {pack.diff_from_previous.skills_added.length}、移除技能 {pack.diff_from_previous.skills_removed.length}；
                  新增档位 {pack.diff_from_previous.permissions_added.length}、移除档位 {pack.diff_from_previous.permissions_removed.length}；
                  依赖新增 {pack.diff_from_previous.dependencies_added.length}、移除 {pack.diff_from_previous.dependencies_removed.length}、变更 {pack.diff_from_previous.dependencies_changed.length}；
                  Runtime 新增 {pack.diff_from_previous.runtimes_added.length}、移除 {pack.diff_from_previous.runtimes_removed.length}。
                  {pack.diff_from_previous.requires_reconfirmation && ' 该版本变化需要重新确认档位。'}
                </div>
              )}
            </Section>

            <Section index="08" title="对比两版" note="任选两版查看变化">
              <VersionDiff name={pack.capability_key} versions={pack.versions} />
            </Section>
          </div>

          <div className={pane === 'skills' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="09" title="技能目录" note={`${pack.skills.length} 项 · 打开可读全文`}>
              {pack.skills.length === 0 && <div className="notice">没有技能条目。</div>}
              <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
                {pack.skills.map((item, index) => (
                  <div className="record" key={item.name} style={{ gridTemplateColumns: '40px minmax(0, 1fr) auto' }}>
                    <span className="mono tiny muted">{String(index + 1).padStart(2, '0')}</span>
                    <div className="record-main">
                      <span className="record-title">{item.title}</span>
                      <span className="record-sub mono">{item.name}{item.exists_on_disk ? '' : ' · 文件缺失'}</span>
                      <span className="record-sub">{item.description}</span>
                    </div>
                    <div className="record-end">
                      <button type="button" className="btn btn-sm" onClick={() => setSkill(item.name)}>读取 SKILL.md</button>
                    </div>
                  </div>
                ))}
              </div>
            </Section>

            <Section index="10" title="使用说明与验收清单">
              <div className="stack">
                {pack.instructions ? <Markdown text={pack.instructions} /> : <div className="notice">该版本没有 instructions.md。</div>}
                {pack.checklist ? <Markdown text={pack.checklist} /> : <div className="notice">该版本没有发布验收清单。</div>}
              </div>
            </Section>
          </div>

          <div className={pane === 'feedback' ? 'cap-pane' : 'cap-pane is-hidden'}>
            <Section index="11" title="我的反馈">
              <CapabilityFeedback
                name={pack.capability_key}
                acquiredVersion={acquisition?.version ?? null}
                initialKind={presetKind}
                initialMessage={presetReason}
              />
            </Section>
          </div>
        </div>

      </div>
      <Dialog
        open={releaseOpen}
        title="撤销获取该能力？"
        kicker="ACQUIRE RELEASE"
        onClose={() => setReleaseOpen(false)}
        footer={<>
          <button type="button" className="btn" onClick={() => setReleaseOpen(false)} disabled={release.isPending}>取消</button>
          <button type="button" className="btn btn-danger" onClick={doRelease} disabled={release.isPending}>
            {release.isPending ? '撤销中…' : '确认撤销'}
          </button>
        </>}
      >
        <div className="stack">
          <div className="notice">
            撤销后云端获取记录会被移除；本地已安装的副本不会被云端删除，需要你在自己的设备上处理。
          </div>
          {release.isError && (
            <div className="error-box" role="alert">
              <div className="error-title">撤销失败 · {errorTitle(release.error)}</div>
              <div className="error-body">{release.error instanceof Error ? release.error.message : '请求失败'}</div>
            </div>
          )}
        </div>
      </Dialog>

      <Drawer open={Boolean(skill)} onClose={() => setSkill(null)} kicker={`技能 · ${packTitle}`} title={skillContent.data?.title ?? skill ?? ''}>
        {skillContent.isLoading && <Loading label="读取 SKILL.md" />}
        {skillContent.isError && <ErrorState error={skillContent.error} retry={() => skillContent.refetch()} />}
        {skillContent.data && (
          <div className="stack">
            <div className="mono tiny muted">{skillContent.data.path}</div>
            <Markdown text={skillContent.data.content} />
          </div>
        )}
      </Drawer>
    </>
  );
}
