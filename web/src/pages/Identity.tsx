import { useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Pill, CopyButton } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useAccessScope, useAgent, useIssueToken, useRevokeSession, useRevokeToken, useTokens } from '../lib/queries';
import { formatDate, relativeTime, scopeLabel, visibilityLabel } from '../lib/format';
import type { TokenRow } from '../lib/types';
import { useToast } from '../components/toast';

export function IdentityPage() {
  const tokens = useTokens();
  const access = useAccessScope();
  const agent = useAgent();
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
        lede="哪个身份、哪个 Token、能访问什么、能调用什么、何时失效。所有授权变更写入服务端并留审计；前端展示不替代后端校验。"
        meta={[
          { label: '身份', value: person ? `${person.name} / ${person.id}` : '—' },
          { label: '团队', value: person?.team ?? '—' },
          { label: '权限', value: person ? `${person.scopes.length} 项` : '—' },
        ]}
        actions={<button type="button" className="btn btn-primary" onClick={openIssue}>签发 Agent Token</button>}
      />

      {access.isLoading && <Section index="00" title="读取身份"><Loading /></Section>}
      {access.isError && <Section index="00" title="读取身份"><ErrorState error={access.error} retry={() => access.refetch()} /></Section>}

      {access.data && (
        <>
          <Section index="01" title="权限范围" note="scope 由后端校验">
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Scope</th><th>含义</th><th>使用它的工具</th><th className="right">状态</th></tr></thead>
                <tbody>
                  {access.data.scopes.map((scope) => (
                    <tr key={scope}>
                      <td className="mono small">{scope}</td>
                      <td className="small soft">{scopeLabel[scope] ?? '未登记说明'}</td>
                      <td className="mono tiny muted">
                        {(agent.data?.tools ?? []).filter((tool) => tool.required_scope === scope).map((tool) => tool.name).join(' · ') || '—'}
                      </td>
                      <td className="right"><Pill status="pass" label="已授予" /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="notice" style={{ marginTop: 12 }}>
              未出现在此表中的能力即当前身份不具备。任何接口都会在服务端再次检查 scope，修改 URL 或隐藏按钮都不能绕过。
            </div>
          </Section>

          <Section index="02" title="数据访问范围" note="ACL 结果，不是组织关系推导">
            <div className="split">
              <div className="stack">
                <span className="tag">知识</span>
                <div className="ledger">
                  {Object.entries(access.data.knowledge.by_visibility).map(([visibility, count]) => (
                    <div className="ledger-row" key={visibility} style={{ gridTemplateColumns: '40px 1fr auto' }}>
                      <span className="ledger-num">{count}</span>
                      <span className="ledger-label">{visibilityLabel[visibility] ?? visibility} 文档</span>
                      <span className="tag">{visibility}</span>
                    </div>
                  ))}
                </div>
                <span className="chips">
                  {access.data.knowledge.collections.map((collection) => (
                    <span className="chip" key={collection.collection}>{collection.collection} · {collection.docs}</span>
                  ))}
                </span>
              </div>
              <div className="stack">
                <span className="tag">交付</span>
                <div className="ledger">
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr auto' }}>
                    <span className="ledger-num">{access.data.results.visible}</span>
                    <span className="ledger-label">可见交付</span>
                    <span className="tag">VISIBLE</span>
                  </div>
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr auto' }}>
                    <span className="ledger-num">{access.data.results.owned}</span>
                    <span className="ledger-label">我的交付</span>
                    <span className="tag">OWNED</span>
                  </div>
                  <div className="ledger-row" style={{ gridTemplateColumns: '40px 1fr auto' }}>
                    <span className="ledger-num">{access.data.results.team}</span>
                    <span className="ledger-label">团队共享</span>
                    <span className="tag">TEAM</span>
                  </div>
                </div>
                <div className="notice">群组成员关系不会自动变成数据权限；共享范围由交付人设置。</div>
              </div>
            </div>
          </Section>
        </>
      )}

      <Section index="03" title="Token" note="明文只在签发时出现一次">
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
                    <span className="mono tiny muted">{token.id}</span>
                    <span className="chips">
                      {token.scopes.map((scope) => <span className="chip" key={scope}>{scope}</span>)}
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

      <Section index="04" title="浏览器会话" note="可逐个撤销">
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
              <div className="row-between"><dt className="muted">权限</dt><dd className="mono" style={{ margin: 0 }}>{issued.scopes.join(' · ')}</dd></div>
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
              <span className="field-label">权限（只能选择当前身份已具备的 scope）</span>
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
            <div className="notice">签发会写入 tokens 表并留下 token.issue 审计。撤销后该 Token 立即失效。</div>
          </>
        )}
      </Dialog>

      <Dialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        kicker="REVOKE TOKEN"
        title="撤销这个 Token？"
        footer={<>
          <button type="button" className="btn" onClick={() => setRevokeTarget(null)}>取消</button>
          <button type="button" className="btn btn-danger" onClick={doRevoke} disabled={revoke.isPending}>{revoke.isPending ? '撤销中…' : '确认撤销'}</button>
        </>}
      >
        {revokeTarget && (
          <div className="stack">
            <div className="notice accent">
              Token「{revokeTarget.label}」会被标记 revoked_at，使用它的所有请求立即返回 401。
              {revokeTarget.current && ' 这正是当前浏览器会话使用的 Token。撤销后，下一次请求会返回 401 并回到登录页。'}
            </div>
            <span className="mono tiny muted">{revokeTarget.id}</span>
          </div>
        )}
      </Dialog>
    </>
  );
}
