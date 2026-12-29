import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Loading, ErrorState } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { useCreateTeamMember, useMyAssignments, useSession, useTeamMembers, useUpdateAssignment, useWorkspaces, type AssignmentRow } from '../lib/queries';
import { formatDate, relativeTime, scopeLabel, teamName, visibilityLabel } from '../lib/format';
import type { TeamDirectory, TeamMember } from '../lib/types';
import '../styles/team.css';

/* 团队协作：成员目录 + 可搜索排序的账号名册 + 各自共享的工作。
   账号只显示 people.json 的公开身份字段，凭据永不出现在页面上。 */

type SortKey = 'default' | 'name' | 'works' | 'active';

const ASSIGNMENT_LABEL: Record<string, string> = {
  open: '待开始',
  working: '在做',
  submitted: '已提交',
};

const DEFAULT_MEMBER_SCOPES = ['memory:read', 'memory:write', 'knowledge:read', 'skill:read', 'result:sync', 'result:read'];

function initial(name: string) {
  return (name || '?').trim().slice(0, 1).toUpperCase();
}

function csvCell(value: string) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function downloadMembersCsv(list: TeamMember[]) {
  const rows: string[][] = [['姓名', '账号', '团队', '权限', '共享工作数', '最近活跃']];
  for (const member of list) {
    rows.push([
      member.name,
      member.account,
      teamName(member.team),
      member.scopes.map((scope) => scopeLabel[scope] ?? scope).join(' / '),
      String(member.shared_work_count),
      member.last_active_at ?? '',
    ]);
  }
  const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'team-members.csv';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SortHead({
  label,
  active,
  dir,
  onClick,
  className,
}: {
  label: string;
  active: boolean;
  dir: 'asc' | 'desc';
  onClick: () => void;
  className?: string;
}) {
  return (
    <th
      className={className}
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button type="button" className={`tm-sort${active ? ' is-on' : ''}`} onClick={onClick}>
        {label}
        <span className="tm-sort-arrow" aria-hidden="true">{active ? (dir === 'asc' ? '↑' : '↓') : '↕'}</span>
      </button>
    </th>
  );
}

function MemberRow({
  member,
  open,
  onToggle,
  onCopy,
}: {
  member: TeamMember;
  open: boolean;
  onToggle: () => void;
  onCopy: (account: string) => void;
}) {
  return (
    <>
      <tr
        className={`tm-row${open ? ' is-open' : ''}`}
        tabIndex={0}
        aria-expanded={open}
        data-testid={`team-member-${member.account}`}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <td>
          <span className="tm-member">
            <span className="tm-avatar" aria-hidden="true">{initial(member.name)}</span>
            <span className="tm-name">{member.name}</span>
            {member.is_self && <span className="tm-self">我</span>}
          </span>
        </td>
        <td>
          <span className="tm-account-wrap">
            <span className="tm-account">{member.account}</span>
            <button
              type="button"
              className="tm-copy"
              aria-label={`复制账号 ${member.account}`}
              title="复制账号"
              onClick={(event) => {
                event.stopPropagation();
                onCopy(member.account);
              }}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="4" y="4" width="6" height="6" rx="1" />
                <path d="M2.2 8V3.2A1 1 0 0 1 3.2 2.2H8" />
              </svg>
            </button>
          </span>
        </td>
        <td>{teamName(member.team)}</td>
        <td className="tm-num">{member.shared_work_count} 件</td>
        <td className="tm-muted" title={member.last_active_at ? formatDate(member.last_active_at) : undefined}>
          {member.last_active_at ? relativeTime(member.last_active_at) : '暂无会话'}
        </td>
        <td className="tm-arrow-cell">
          <svg className={`tm-chevron${open ? ' is-open' : ''}`} viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
            <path d="M3 4.5 6 7.5l3-3" />
          </svg>
        </td>
      </tr>
      {open && (
        <tr className="tm-detail-row">
          <td colSpan={6}>
            <div className="tm-detail">
              <div>
                <h4>账号权限 · {member.scopes.length}</h4>
                <div className="tm-scopes">
                  {member.scopes.length === 0
                    ? <span className="tm-empty-inline">未配置权限</span>
                    : member.scopes.map((scope) => (
                      <span className="tm-scope" key={scope}>{scopeLabel[scope] ?? scope}</span>
                    ))}
                </div>
              </div>
              <div>
                <h4>共享工作 · {member.shared_work_count}</h4>
                {member.shared_works.length === 0 ? (
                  <div className="tm-empty-inline">暂无共享工作</div>
                ) : (
                  <div className="tm-works">
                    {member.shared_works.map((work) => (
                      <div className="tm-work" key={work.id}>
                        <Link
                          className="tm-work-title"
                          to={`/work/${encodeURIComponent(work.id)}`}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {work.title}
                        </Link>
                        <span className="tm-work-meta">
                          {visibilityLabel[work.visibility] ?? work.visibility} · {relativeTime(work.updated_at)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function AddMemberDialog({
  teams,
  defaultTeam,
  allScopes,
  onClose,
  onCreated,
}: {
  teams: TeamDirectory['teams'];
  defaultTeam: string;
  allScopes: string[];
  onClose: () => void;
  onCreated: (account: string) => void;
}) {
  const createMember = useCreateTeamMember();
  const toast = useToast();
  const [name, setName] = useState('');
  const [account, setAccount] = useState('');
  const [team, setTeam] = useState(defaultTeam || teams[0]?.key || '');
  const [password, setPassword] = useState('');
  const [scopes, setScopes] = useState<string[]>(DEFAULT_MEMBER_SCOPES);
  const [error, setError] = useState('');

  const scopeOptions = useMemo(
    () => Array.from(new Set([...DEFAULT_MEMBER_SCOPES, ...allScopes])),
    [allScopes],
  );

  const submit = async () => {
    setError('');
    const cleanName = name.trim();
    const cleanAccount = account.trim().toLowerCase();
    if (!cleanName) {
      setError('请填写姓名');
      return;
    }
    if (!/^[a-z][a-z0-9_-]{2,23}$/.test(cleanAccount)) {
      setError('账号需为 3-24 位小写字母、数字、下划线或连字符，且以字母开头');
      return;
    }
    if (!team) {
      setError('请选择团队');
      return;
    }
    if (password.length < 8) {
      setError('初始密码至少 8 位');
      return;
    }
    if (!scopes.includes('result:read')) {
      setError('成员必须保留“查看交付”权限');
      return;
    }
    try {
      const created = await createMember.mutateAsync({
        name: cleanName,
        account: cleanAccount,
        team,
        password,
        scopes,
      });
      toast.push(`已创建账号 ${created.member.account}`, 'ok', '添加成员');
      onCreated(created.member.account);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加成员失败');
    }
  };

  return (
    <Dialog
      open
      title="添加成员"
      kicker="团队协作 · 新账号"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={createMember.isPending}>取消</button>
          <button type="button" className="btn" onClick={() => void submit()} disabled={createMember.isPending}>
            {createMember.isPending ? '创建中…' : '创建账号'}
          </button>
        </>
      )}
    >
      <div className="stack tm-add-form">
        {error && <div className="tm-form-error" role="alert">{error}</div>}
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">姓名</span>
            <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="如 David" />
          </label>
          <label className="field">
            <span className="field-label">账号</span>
            <input
              className="input mono"
              value={account}
              onChange={(event) => setAccount(event.target.value)}
              placeholder="如 david"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
        </div>
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">团队</span>
            <select className="select" value={team} onChange={(event) => setTeam(event.target.value)}>
              {teams.map((item) => <option key={item.key} value={item.key}>{teamName(item.key)}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">初始密码</span>
            <input
              className="input"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="至少 8 位"
              autoComplete="new-password"
            />
          </label>
        </div>
        <div className="field">
          <span className="field-label">账号权限</span>
          <div className="tm-scope-picker">
            {scopeOptions.map((scope) => (
              <label key={scope} className={`tm-scope-option${scope === 'result:read' ? ' is-locked' : ''}`}>
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  disabled={scope === 'result:read'}
                  onChange={(event) => setScopes((current) => (
                    event.target.checked ? [...new Set([...current, scope])] : current.filter((item) => item !== scope)
                  ))}
                />
                <span>{scopeLabel[scope] ?? scope}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="ws-dialog-note">新账号用这里的账号和初始密码登录；创建后会立即出现在所有成员的成员目录里。</div>
      </div>
    </Dialog>
  );
}

function MyAssignmentRow({ item }: { item: AssignmentRow }) {
  const update = useUpdateAssignment(item.workspace_id);
  const toast = useToast();
  const workBase = `/work/${encodeURIComponent(item.workspace_id)}`;
  const handoffLink = `${workBase}?tab=handoffs&assignment=${encodeURIComponent(item.id)}`;

  const start = async () => {
    try {
      await update.mutateAsync({ assignmentId: item.id, status: 'working' });
      toast.push(`「${item.title}」已开始，做完后在这里交结果`, 'ok', '已开始');
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '更新分工失败', 'error', '更新分工失败');
    }
  };

  return (
    <tr data-testid={`my-assignment-${item.id}`} data-assignment-title={item.title}>
      <td>
        {item.status === 'open' ? (
          <Link className="tm-assign-title tm-assign-link" to={`${workBase}?tab=assignments`}>{item.title}</Link>
        ) : (
          <Link className="tm-assign-title tm-assign-link" to={item.status === 'working' ? handoffLink : `${workBase}?tab=handoffs`}>{item.title}</Link>
        )}
        {item.requirement && <span className="tm-assign-sub">{item.requirement}</span>}
      </td>
      <td>
        <Link className="tm-link" to={`${workBase}?tab=overview`}>
          {item.workspace_title || item.workspace_id}
        </Link>
      </td>
      <td><span className={`tm-pill tm-pill--${item.status}`}>{ASSIGNMENT_LABEL[item.status] ?? item.status}</span></td>
      <td className="tm-muted">{item.due_at || '—'}</td>
      <td className="tm-assign-next">
        {item.status === 'open' && (
          <button type="button" className="tm-add tm-assign-btn" disabled={update.isPending} onClick={() => void start()} data-testid={`my-assignment-start-${item.id}`}>
            {update.isPending ? '更新中…' : '开始做'}
          </button>
        )}
        {item.status === 'working' && (
          <Link className="tm-add tm-assign-btn" to={handoffLink} data-testid={`my-assignment-handoff-${item.id}`}>交结果</Link>
        )}
        {item.status === 'submitted' && (
          <Link className="tm-link" to={`${workBase}?tab=handoffs`}>查看交接</Link>
        )}
      </td>
    </tr>
  );
}

export function TeamPage() {
  const directory = useTeamMembers();
  const workspaces = useWorkspaces();
  const myAssignments = useMyAssignments();
  const session = useSession();
  const toast = useToast();
  const [team, setTeam] = useState('');
  const [keyword, setKeyword] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [addOpen, setAddOpen] = useState(false);

  const members = directory.data?.items ?? [];
  const assignmentItems = myAssignments.data?.items ?? [];
  const teams = directory.data?.teams ?? [];
  const current = directory.data?.current;

  const teamMembers = useMemo(
    () => (team ? members.filter((member) => member.team === team) : members),
    [members, team],
  );
  const teamMemberIds = useMemo(() => new Set(teamMembers.map((member) => member.id)), [teamMembers]);

  const visibleMembers = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const matched = q
      ? teamMembers.filter((member) => {
        const haystack = [
          member.name,
          member.account,
          member.team,
          teamName(member.team),
          ...member.scopes,
          ...member.scopes.map((scope) => scopeLabel[scope] ?? ''),
        ].join(' ').toLowerCase();
        return haystack.includes(q);
      })
      : teamMembers;
    if (sortKey === 'default') return matched;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...matched].sort((left, right) => {
      if (sortKey === 'name') return left.name.localeCompare(right.name, 'zh-Hans-CN') * dir;
      if (sortKey === 'works') return (left.shared_work_count - right.shared_work_count) * dir;
      const leftAt = left.last_active_at ? Date.parse(left.last_active_at) : 0;
      const rightAt = right.last_active_at ? Date.parse(right.last_active_at) : 0;
      return (leftAt - rightAt) * dir;
    });
  }, [teamMembers, keyword, sortKey, sortDir]);

  const sharedWorks = useMemo(() => {
    const items = workspaces.data?.items ?? [];
    return items.filter((work) => {
      if (work.visibility === 'private' && work.is_mine) return false;
      if (team && !teamMemberIds.has(work.owner_id ?? '')) return false;
      return true;
    });
  }, [workspaces.data, team, teamMemberIds]);

  const pickTeam = (next: string) => {
    setTeam(next);
    setOpenId(null);
  };

  const changeSort = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'active' ? 'desc' : 'asc');
    }
  };

  const copyAccount = (account: string) => {
    if (!navigator.clipboard?.writeText) {
      toast.push(`账号：${account}`, 'ok', '复制账号');
      return;
    }
    navigator.clipboard.writeText(account)
      .then(() => toast.push(`已复制账号 ${account}`, 'ok', '复制账号'))
      .catch(() => toast.push(`账号：${account}`, 'ok', '复制账号'));
  };

  const hasFilter = Boolean(team || keyword.trim());
  const canAddMember = (session.data?.identity.scopes ?? []).includes('capability:publish');
  const allScopes = useMemo(() => members.flatMap((member) => member.scopes), [members]);

  return (
    <div className="tm-page">
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '协作' }, { label: '团队协作' }]}
        title="团队协作"
      />

      <div className="tm-layout">
        <nav className="tm-directory" aria-label="成员目录">
          <div className="tm-dir-heading">成员目录</div>
          <button
            type="button"
            className={`tm-dir-node${team === '' ? ' is-on' : ''}`}
            aria-pressed={team === ''}
            onClick={() => pickTeam('')}
          >
            <span>全部成员</span>
            <span className="tm-dir-count">{members.length}</span>
          </button>
          {teams.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`tm-dir-node${team === item.key ? ' is-on' : ''}`}
              aria-pressed={team === item.key}
              onClick={() => pickTeam(item.key)}
            >
              <span>{teamName(item.key)}</span>
              <span className="tm-dir-count">{item.member_count}</span>
            </button>
          ))}
          <div className="tm-dir-foot">共 {members.length} 个账号</div>
        </nav>

        <div className="tm-main">
          <section className="tm-shared tm-mine" data-testid="team-my-assignments">
            <div className="tm-shared-head">
              <strong>派给我的</strong>
              <span>{assignmentItems.length} 项</span>
            </div>
            {myAssignments.isLoading && <Loading label="正在读取分工" />}
            {myAssignments.isError && <ErrorState error={myAssignments.error} retry={() => myAssignments.refetch()} />}
            {myAssignments.data && assignmentItems.length === 0 && (
              <div className="tm-card">
                <div className="tm-empty">还没有派给你的分工。负责人在工作的「分工」里派活后会出现在这里。</div>
              </div>
            )}
            {myAssignments.data && assignmentItems.length > 0 && (
              <div className="tm-card">
                <table className="tm-table" data-testid="team-my-assignments-table">
                  <thead>
                    <tr>
                      <th>做什么</th>
                      <th>工作</th>
                      <th>状态</th>
                      <th>截止</th>
                      <th>下一步</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assignmentItems.map((item) => (
                      <MyAssignmentRow key={item.id} item={item} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="tm-main-head">
            <strong>成员账号</strong>
            <span>显示 {visibleMembers.length}/{members.length}</span>
            {current && <span className="tm-main-current">当前账号 {current.account}</span>}
          </div>

          <div className="tm-toolbar">
            <input
              type="search"
              className="input tm-search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索姓名、账号、团队或权限"
              aria-label="搜索成员"
            />
            <div className="tm-toolbar-actions">
              <button
                type="button"
                className="tm-export"
                disabled={visibleMembers.length === 0}
                onClick={() => downloadMembersCsv(visibleMembers)}
              >
                导出 CSV
              </button>
              {canAddMember && (
                <button type="button" className="tm-add" onClick={() => setAddOpen(true)}>
                  添加成员
                </button>
              )}
            </div>
          </div>

          {directory.isLoading && <Loading label="正在读取团队成员" />}
          {directory.isError && <ErrorState error={directory.error} retry={() => directory.refetch()} />}

          {directory.data && (
            <div className="tm-card">
              {visibleMembers.length === 0 ? (
                <div className="tm-empty">
                  {hasFilter ? (
                    <>
                      没有匹配的成员。
                      <button
                        type="button"
                        className="tm-link-btn"
                        onClick={() => { setKeyword(''); pickTeam(''); }}
                      >
                        清除筛选
                      </button>
                    </>
                  ) : '这个团队还没有账号。'}
                </div>
              ) : (
                <table className="tm-table" data-testid="team-members">
                  <thead>
                    <tr>
                      <SortHead
                        label="成员"
                        active={sortKey === 'name'}
                        dir={sortDir}
                        onClick={() => changeSort('name')}
                      />
                      <th>账号</th>
                      <th>团队</th>
                      <SortHead
                        label="共享工作"
                        className="tm-num"
                        active={sortKey === 'works'}
                        dir={sortDir}
                        onClick={() => changeSort('works')}
                      />
                      <SortHead
                        label="最近活跃"
                        active={sortKey === 'active'}
                        dir={sortDir}
                        onClick={() => changeSort('active')}
                      />
                      <th aria-label="展开" />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleMembers.map((member) => (
                      <MemberRow
                        key={member.id}
                        member={member}
                        open={openId === member.id}
                        onToggle={() => setOpenId((prev) => (prev === member.id ? null : member.id))}
                        onCopy={copyAccount}
                      />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          <section className="tm-shared">
            <div className="tm-shared-head">
              <strong>团队共享工作</strong>
              <span>{sharedWorks.length} 件</span>
            </div>
            {workspaces.isLoading && <Loading label="正在读取共享工作" />}
            {workspaces.isError && <ErrorState error={workspaces.error} retry={() => workspaces.refetch()} />}
            {workspaces.data && sharedWorks.length === 0 && (
              <div className="tm-card"><div className="tm-empty">还没有团队共享工作。</div></div>
            )}
            {workspaces.data && sharedWorks.length > 0 && (
              <div className="tm-card">
                <table className="tm-table">
                  <thead>
                    <tr>
                      <th>工作</th>
                      <th>负责人</th>
                      <th>可见范围</th>
                      <th>更新</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sharedWorks.map((work) => (
                      <tr key={work.id}>
                        <td>
                          <Link className="tm-link" to={`/work/${encodeURIComponent(work.id)}`}>{work.title}</Link>
                        </td>
                        <td>{work.owner_name || work.owner_id}</td>
                        <td>{visibilityLabel[work.visibility] ?? work.visibility}</td>
                        <td className="tm-muted" title={formatDate(work.updated_at)}>{relativeTime(work.updated_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>

      {addOpen && (
        <AddMemberDialog
          teams={teams}
          defaultTeam={team || teams[0]?.key || ''}
          allScopes={allScopes}
          onClose={() => setAddOpen(false)}
          onCreated={() => {
            setTeam('');
            setKeyword('');
            setOpenId(null);
          }}
        />
      )}
    </div>
  );
}