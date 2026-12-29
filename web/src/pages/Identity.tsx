import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { Dialog } from '../components/overlays';
import {
  useAccessScope,
  useAgent,
  useAgentAuthorizations,
  useIssueToken,
  useRevokeSession,
  useRevokeToken,
  useTeamMembers,
  useTokens,
  useWorkspaces,
} from '../lib/queries';
import { collectionName, formatDate, relativeTime, scopeDesc, scopeLabel, teamName, toolLabel, visibilityLabel } from '../lib/format';
import type { TokenRow } from '../lib/types';
import { useToast } from '../components/toast';
import '../styles/identity.css';

export function IdentityPage() {
  const tokens = useTokens();
  const access = useAccessScope();
  const agent = useAgent();
  const workspaces = useWorkspaces();
  const teamDirectory = useTeamMembers();
  const authorizations = useAgentAuthorizations();
  const issue = useIssueToken();
  const revoke = useRevokeToken();
  const revokeSession = useRevokeSession();
  const toast = useToast();

  const [issueOpen, setIssueOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [ttl, setTtl] = useState(30);
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [issued, setIssued] = useState<(TokenRow & { token: string; warning: string }) | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<TokenRow | null>(null);

  const person = access.data?.person;
  const availableScopes = person?.scopes ?? agent.data?.scopes ?? [];
  const knownScopes = Object.keys(scopeLabel);
  const ungrantedScopes = knownScopes.filter((scope) => !availableScopes.includes(scope));
  const toolsForScope = (scope: string) => (agent.data?.tools ?? []).filter((tool) => tool.required_scope === scope).map((tool) => tool.name);

  const workItems = workspaces.data?.items ?? [];
  const countStatus = (status: string) => workItems.filter((item) => item.status === status).length;
  const teamWorks = workItems.filter((item) => item.visibility === 'team').length;
  const companyWorks = workItems.filter((item) => item.visibility === 'company').length;
  const privateWorks = workItems.filter((item) => item.visibility === 'private').length;
  const declaredAgents = workItems.flatMap((item) => item.context?.agents ?? []);
  const producerAgents = declaredAgents.filter((item) => item.role === 'producer').length;
  const verifierAgents = declaredAgents.filter((item) => item.role === 'verifier').length;
  const authRows = authorizations.data?.items ?? [];
  const activeAuth = authRows.filter((item) => item.state === 'active').length;

  const applyForScope = (scope: string) => {
    toast.push(`已提交「${scope}」的授权申请，变更结果会记入审计。`, 'ok', '申请授权');
  };

  const closeIssue = () => {
    setIssueOpen(false);
    setIssued(null);
  };

  const openIssue = () => {
    setLabel('');
    setTtl(30);
    setSelectedScopes(availableScopes);
    setIssued(null);
    setIssueOpen(true);
  };

  const doIssue = async () => {
    if (!label.trim()) { toast.push('Token 名称不能为空。', 'error', '参数校验'); return; }
    if (selectedScopes.length === 0) { toast.push('至少选择一个权限。', 'error', '参数校验'); return; }
    try {
      const data = await issue.mutateAsync({ label: label.trim(), scopes: selectedScopes, ttl_days: ttl });
      setIssued(data);
      toast.push('Token 已签发。明文只显示这一次。', 'ok', '签发成功');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '签发失败', 'error');
    }
  };

  const doRevoke = async () => {
    if (!revokeTarget) return;
    try {
      await revoke.mutateAsync(revokeTarget.id);
      toast.push(`Token「${revokeTarget.label}」已撤销，后续请求立即失效。`, 'ok', '已撤销');
      setRevokeTarget(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '撤销失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '04 身份与权限' }]}
        title="身份与权限"
        lede="身份、Token、权限范围与失效时间。"
        actions={<button type="button" className="btn btn-primary" onClick={openIssue}>签发 Agent Token</button>}
      />

      {access.isLoading && <Section index="00" title="读取身份"><Loading /></Section>}
      {access.isError && <Section index="00" title="读取身份"><ErrorState error={access.error} retry={() => access.refetch()} /></Section>}

      {access.data && (
        <>
          <Section index="01" title="身份关系">
            <div className="idrel" data-testid="identity-relations">
              <div className="idrel-row">
                <div className="idrel-q">
                  <b>负责什么</b>
                </div>
                <div className="idrel-fact">
                  <span>可见工作 {workItems.length} 件（进行 {countStatus('active')} · 草稿 {countStatus('draft')} · 上下文就绪 {countStatus('ready')} · 已提交 {countStatus('submitted')} · 暂停 {countStatus('paused')} · 已归档 {countStatus('closed')}）</span>
                  <span>工作内 Agent 身份 {declaredAgents.length} 个（生产 {producerAgents} · 验证 {verifierAgents}）</span>
                </div>
              </div>
              <div className="idrel-row">
                <div className="idrel-q">
                  <b>在哪些团队</b>
                </div>
                <div className="idrel-fact">
                  <span>团队 {person ? teamName(person.team) : '—'}</span>
                  <span>团队共享工作 {teamWorks} 件 · 公司共享 {companyWorks} 件</span>
                  <span>成员账号 {teamDirectory.data ? `${teamDirectory.data.items.length} 个` : '读取中…'}</span>
                </div>
              </div>
              <div className="idrel-row">
                <div className="idrel-q">
                  <b>凭什么能看</b>
                </div>
                <div className="idrel-fact">
                  <span>只有我：{privateWorks} 件 · 同团队：{teamWorks} 件 · 全公司：{companyWorks} 件</span>
                  <span>结果记录（含 CLI 同步）本人 {access.data.results.owned} · 团队 {access.data.results.team} · 公司 {access.data.results.company}</span>
                  <span>Agent 授权 {activeAuth} 条有效 / {authRows.length} 条登记，不扩大人的可见范围</span>
                </div>
              </div>
            </div>
          </Section>

          <Section
            index="02"
            title="团队成员"
            action={<Link className="btn btn-sm" to="/collab/team">团队协作</Link>}
          >
            {teamDirectory.isLoading && <Loading label="正在读取团队成员" />}
            {teamDirectory.isError && <ErrorState error={teamDirectory.error} retry={() => teamDirectory.refetch()} />}
            {teamDirectory.data && (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>成员</th><th>账号</th><th>团队</th><th className="right">身份</th></tr></thead>
                  <tbody>
                    {teamDirectory.data.items.map((member) => (
                      <tr key={member.id}>
                        <td className="small">{member.name}</td>
                        <td className="small mono">{member.account}</td>
                        <td className="small soft">{teamName(member.team)}</td>
                        <td className="right small soft">{member.is_self ? '当前账号' : '团队成员'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section index="03" title="权限范围">
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>能力</th><th>含义</th><th>使用它的工具</th><th className="right">状态</th><th className="right">操作</th></tr></thead>
                <tbody>
                  {access.data.scopes.map((scope) => (
                    <tr key={scope}>
                      <td className="small">{scopeLabel[scope] ?? scope}</td>
                      <td className="small soft">{scopeDesc[scope] ?? '—'}</td>
                      <td className="small soft">
                        {toolsForScope(scope).map((tool) => toolLabel[tool] ?? tool).join(' · ') || '—'}
                      </td>
                      <td className="right"><Pill status="pass" label="已授予" /></td>
                      <td className="right"><span className="tiny muted">—</span></td>
                    </tr>
                  ))}
                  {ungrantedScopes.map((scope) => (
                    <tr key={scope}>
                      <td className="small">{scopeLabel[scope] ?? scope}</td>
                      <td className="small soft">{scopeDesc[scope] ?? '—'}</td>
                      <td className="small soft">
                        {toolsForScope(scope).map((tool) => toolLabel[tool] ?? tool).join(' · ') || '—'}
                      </td>
                      <td className="right"><Pill status="unknown" label="未授予" /></td>
                      <td className="right">
                        <button type="button" className="btn btn-sm" onClick={() => applyForScope(scope)}>申请</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="notice" style={{ marginTop: 12 }}>
              未出现在此表中的能力即当前身份不具备。
            </div>
          </Section>

          <Section index="04" title="数据访问范围">
            <div className="split">
              <div className="stack">
                <span className="tag">知识</span>
                <div className="ledger">
                  {Object.entries(access.data.knowledge.by_visibility).map(([visibility, count]) => (
                    <div className="ledger-row" key={visibility} style={{ gridTemplateColumns: '40px 1fr' }}>
                      <span className="ledger-num">{count}</span>
                      <span className="ledger-label">{visibilityLabel[visibility] ?? visibility} 文档</span>
                    </div>
                  ))}
                </div>
                <span className="chips">
                  {access.data.knowledge.collections.map((collection) => (
                    <span className="chip" key={collection.collection}>{collectionName(collection.collection)} · {collection.docs} 份</span>
                  ))}
                </span>
              </div>
              <div className="stack">
                <span className="tag">交付</span>
                <div className="ledger">
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr' }}>
                    <span className="ledger-num">{access.data.results.visible}</span>
                    <span className="ledger-label">可见交付</span>
                  </div>
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr' }}>
                    <span className="ledger-num">{access.data.results.owned}</span>
                    <span className="ledger-label">我的交付</span>
                  </div>
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr' }}>
                    <span className="ledger-num">{access.data.results.team}</span>
                    <span className="ledger-label">团队共享</span>
                  </div>
                </div>
                <div className="notice">共享范围由交付人设置。</div>
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn btn-sm" onClick={() => toast.push('已提交扩大可见范围的申请，变更结果会记入审计。', 'ok', '申请范围')}>申请扩大可见范围</button>
                </div>
              </div>
            </div>
          </Section>
        </>
      )}

      <Section index="05" title="Token" note="明文只在签发时出现一次">
        {tokens.isLoading && <Loading />}
        {tokens.isError && <ErrorState error={tokens.error} retry={() => tokens.refetch()} />}
        {tokens.data && (
          <div style={{ borderTop: '1px solid var(--rule-strong)' }}>
            {tokens.data.items.map((token) => {
              const dead = Boolean(token.revoked_at) || new Date(token.expires_at).getTime() <= Date.now();
              return (
                <div className="token-row" key={token.id}>
                  <div className="stack" style={{ gap: 3 }}>
                    <span className="strong">{token.label} {token.current && <span className="tag">当前会话</span>}</span>
                    <span className="chips">
                      {token.scopes.map((scope) => <span className="chip" key={scope}>{scopeLabel[scope] ?? scope}</span>)}
                    </span>
                  </div>
                  <div className="stack tiny muted" style={{ gap: 2 }}>
                    <span>到期</span>
                    <span className="mono">{formatDate(token.expires_at)}</span>
                  </div>
                  <div className="stack tiny muted" style={{ gap: 2 }}>
                    <span>最近使用</span>
                    <span className="mono">{token.last_used_at ? relativeTime(token.last_used_at) : '从未'}</span>
                  </div>
                  <div>{dead ? <Pill status="fail" label={token.revoked_at ? '已撤销' : '已过期'} /> : <Pill status="pass" label="有效" />}</div>
                  <div className="record-end">
                    <span className="mono tiny muted">使用 {token.use_count} 次 · 失败 {token.failed_count}</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setRevokeTarget(token)}
                      disabled={dead}
                    >
                      {token.current ? '撤销当前' : '撤销'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section index="06" title="浏览器会话" note="可逐个撤销">
        {agent.data && (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>会话</th><th>创建</th><th>最近活动</th><th className="right">操作</th></tr></thead>
              <tbody>
                {agent.data.sessions.map((session) => (
                  <tr key={session.id}>
                    <td className="mono tiny">{session.id.slice(0, 10)}… {session.current && <span className="tag">当前</span>}</td>
                    <td className="mono tiny muted">{formatDate(session.created_at)}</td>
                    <td className="mono tiny muted">{relativeTime(session.last_seen_at)}</td>
                    <td className="right">
                      <button type="button" className="btn btn-sm" onClick={async () => {
                        try {
                          await revokeSession.mutateAsync(session.id);
                          toast.push('会话已撤销。', 'ok');
                        } catch (error) {
                          toast.push(error instanceof Error ? error.message : '撤销失败', 'error');
                        }
                      }}>撤销</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Dialog
        open={issueOpen}
        onClose={closeIssue}
        kicker="ISSUE TOKEN"
        title={issued ? 'Token 已签发' : '签发 Agent Token'}
        footer={issued ? <button type="button" className="btn btn-primary" onClick={closeIssue}>我已保存，关闭</button> : <>
          <button type="button" className="btn" onClick={closeIssue}>取消</button>
          <button type="button" className="btn btn-primary" onClick={doIssue} disabled={issue.isPending}>{issue.isPending ? '签发中…' : '签发'}</button>
        </>}
      >
        {issued ? (
          <div className="stack">
            <div className="token-secret">
              <span className="tag">只显示这一次</span>
              <div className="token-value">{issued.token}</div>
              <div className="row" style={{ marginTop: 6 }}>
                <CopyButton value={issued.token} label="复制 Token" />
                <span className="tiny muted">{issued.warning}</span>
              </div>
            </div>
            <dl className="stack small" style={{ gap: 6 }}>
              <div className="row-between"><dt className="muted">名称</dt><dd className="mono" style={{ margin: 0 }}>{issued.label}</dd></div>
              <div className="row-between"><dt className="muted">权限</dt><dd style={{ margin: 0 }}>{issued.scopes.map((scope) => scopeLabel[scope] ?? scope).join(' · ')}</dd></div>
              <div className="row-between"><dt className="muted">到期</dt><dd className="mono" style={{ margin: 0 }}>{formatDate(issued.expires_at)}</dd></div>
            </dl>
            <div className="notice">把它写进本机 MCP 客户端配置；浏览器不保存明文 Token。</div>
          </div>
        ) : (
          <>
            <div className="field">
              <label className="field-label" htmlFor="token-label">名称</label>
              <input id="token-label" className="input" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="claude-code @ 本机" />
            </div>
            <div className="field">
              <span className="field-label">权限（只能选择当前身份已具备的项目）</span>
              <div className="stack" style={{ gap: 8 }}>
                {availableScopes.map((scope) => (
                  <label className="check" key={scope}>
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope)}
                      onChange={(event) => setSelectedScopes((prev) => (
                        event.target.checked ? [...prev, scope] : prev.filter((item) => item !== scope)
                      ))}
                    />
                    <span className="mono small">{scope}</span>
                    <span className="tiny muted">{scopeLabel[scope]}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="token-ttl">有效期（天，1..90）</label>
              <input
                id="token-ttl"
                className="input mono"
                type="number"
                min={1}
                max={90}
                value={ttl}
                onChange={(event) => setTtl(Number(event.target.value))}
              />
            </div>
            <div className="notice">签发会留下审计记录。撤销后该 Token 立即失效。</div>
          </>
        )}
      </Dialog>

      <Dialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        kicker="撤销凭据"
        title="撤销这个 Token？"
        footer={<>
          <button type="button" className="btn" onClick={() => setRevokeTarget(null)}>取消</button>
          <button type="button" className="btn btn-danger" onClick={doRevoke} disabled={revoke.isPending}>{revoke.isPending ? '撤销中…' : '确认撤销'}</button>
        </>}
      >
        {revokeTarget && (
          <div className="stack">
            <div className="notice accent">
              Token「{revokeTarget.label}」一旦撤销立即失效，用它的请求都会被拒绝。
              {revokeTarget.current && ' 这正是当前浏览器在用的凭据，撤销后你会被退回登录页。'}
            </div>
          </div>
        )}
      </Dialog>    </>
  );
}
