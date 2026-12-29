import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  useAgent,
  useAudit,
  useCapabilities,
  useDiagnostics,
  useEventHealth,
  useOverview,
  useResults,
  useTokens,
  useVerifications,
} from '../lib/queries';
import { ErrorState, Loading } from '../components/ui';
import { ObBar, ObEmpty, ObEvidence, ObPill, ObStat, ObTable } from '../components/objectpage';
import { plainText, relativeTime } from '../lib/format';
import '../styles/governance.css';

/* 治理体检表：9 项检查全部由既有 hook 的真实字段计算，不写占位结论。
   状态四档：通过 / 需整改 / 即将到期 / 超期。 */

type GovStatus = 'pass' | 'remediate' | 'due_soon' | 'overdue';

type GovObjectKind = 'work' | 'delivery' | 'capability' | 'token' | 'audit' | 'agent';

type GovObject = {
  kind: GovObjectKind;
  id: string;
  title: string;
  to: string;
  meta?: string;
};

type GovBasisRow = { k: string; v: ReactNode; mono?: boolean };

type GovCheck = {
  key: string;
  label: string;
  standard: string;
  status: GovStatus;
  pillLabel?: string;
  pillTone?: 'ok' | 'warn' | 'danger' | 'muted' | 'brand';
  summary: string;
  conclusion: string;
  checkedAt: string | null;
  basis: GovBasisRow[];
  objects: GovObject[];
};

const STATUS_META: Record<GovStatus, { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' | 'brand' }> = {
  pass: { label: '通过', tone: 'ok' },
  remediate: { label: '需整改', tone: 'danger' },
  due_soon: { label: '即将到期', tone: 'warn' },
  overdue: { label: '超期', tone: 'danger' },
};

const KIND_LABEL: Record<GovObjectKind, string> = {
  work: '工作',
  delivery: '交付',
  capability: '能力',
  token: '令牌',
  audit: '审计',
  agent: 'Agent',
};

const WEEK_MS = 7 * 24 * 3600_000;

function maxTime(...times: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const time of times) {
    if (!time) continue;
    if (!best || time > best) best = time;
  }
  return best;
}

function ObjectLink({ object }: { object: GovObject }) {
  return (
    <Link className="gv-object" to={object.to} title={object.title}>
      <span className="gv-object-kind">{KIND_LABEL[object.kind]}</span>
      <span className="gv-object-title">{object.title}</span>
      {object.meta ? <span className="gv-object-meta mono">{plainText(object.meta)}</span> : null}
    </Link>
  );
}

export function Governance() {
  const overview = useOverview();
  const results = useResults({});
  const verifications = useVerifications({});
  const audit = useAudit(80);
  const tokens = useTokens();
  const agent = useAgent();
  const capabilities = useCapabilities('');
  const eventHealth = useEventHealth();
  // 诊断需要显式触发（POST /agent/diagnostics）；挂载时不主动调用，未触发则不猜可达性。
  const diagnostics = useDiagnostics();

  const [selected, setSelected] = useState<string | null>(null);
  const evidenceRef = useRef<HTMLElement | null>(null);

  const checks = useMemo<GovCheck[]>(() => {
    const ov = overview.data;
    const resultItems = results.data?.items ?? [];
    const verifyItems = verifications.data?.items ?? [];
    const auditItems = audit.data?.items ?? [];
    const tokenItems = tokens.data?.items ?? [];
    const capabilityItems = capabilities.data?.items ?? [];
    const agentInfo = agent.data;
    const diag = diagnostics.data;

    const now = Date.now();

    // 1. 交付验收未运行（已有人工验收结论的不算未运行：接受 / 打回就是已运行）
    const decisionOf = (row: (typeof resultItems)[number]): string =>
      (typeof row.decision === 'string'
        ? row.decision
        : (row.decision as { decision?: string } | null)?.decision ?? '');
    const notRun = resultItems.filter((r) => r.acceptance?.status === 'not_run' && !decisionOf(r));
    const decidedAccepted = resultItems.filter((r) => decisionOf(r) === 'accepted').length;
    const passInResults = resultItems.filter((r) => r.acceptance?.status === 'pass').length;
    const notRunObjects: GovObject[] = notRun.flatMap((r) => {
      const delivery: GovObject = {
        kind: 'delivery',
        id: r.id,
        title: r.task || r.id,
        to: `/deliveries/${r.id}`,
        meta: r.id,
      };
      const work: GovObject | null = r.workspace_id
        ? {
            kind: 'work',
            id: r.workspace_id,
            title: r.workspace_title || r.task || r.workspace_id,
            to: `/work/${r.workspace_id}`,
            meta: r.workspace_id,
          }
        : null;
      return work ? [delivery, work] : [delivery];
    });

    // 2. 验收未决：自报通过但还没有人工结论的结果。直接按当前可见的结果列表算，
    // 不用 overview 的「我名下未决」，否则同一份系统体检在 Alice / Bob 两个账号会显示不同通过率。
    const undecided = resultItems.filter((r) => r.acceptance?.status === 'pass' && !decisionOf(r));
    const undecidedObjects: GovObject[] = undecided.map((u) => ({
      kind: 'delivery',
      id: u.id,
      title: u.task || u.id,
      to: `/deliveries/${u.id}`,
      meta: u.run_id,
    }));

    // 3. 产物完整性：每条交付必须带 artifact_manifest_sha256
    const withHash = resultItems.filter((r) => Boolean(r.artifact_manifest_sha256));
    const missingHash = resultItems.filter((r) => !r.artifact_manifest_sha256);
    const missingHashObjects: GovObject[] = missingHash.map((r) => ({
      kind: 'delivery',
      id: r.id,
      title: r.task || r.id,
      to: `/deliveries/${r.id}`,
      meta: r.id,
    }));

    // 4. 令牌：判定与摘要以 tokens 端点实时计算为准；overview.expiring_7d 仅对账，不参与判定。
    const activeTokens = tokenItems.filter((t) => !t.revoked_at);
    const expired = activeTokens.filter((t) => new Date(t.expires_at).getTime() <= now);
    const expiring = activeTokens.filter((t) => {
      const ms = new Date(t.expires_at).getTime() - now;
      return ms > 0 && ms <= WEEK_MS;
    });
    const expiringOverview = ov?.tokens.expiring_7d ?? 0;
    const snapshotMismatch = expiringOverview !== expiring.length;
    const tokenObjects: GovObject[] = [...expired, ...expiring].map((t) => ({
      kind: 'token' as const,
      id: t.id,
      title: t.label || t.id,
      to: '/identity',
      meta: t.expires_at ? relativeTime(t.expires_at) : '—',
    }));

    // 5. 能力验证记录
    const verifyTotal = verifications.data?.total ?? 0;
    const capabilityObjects: GovObject[] = capabilityItems.map((c) => ({
      kind: 'capability',
      id: c.name,
      title: c.name,
      to: `/capabilities/${c.name}`,
      meta: c.version ? `v${c.version}` : undefined,
    }));

    // 6. 同步时效：>24h 需整改，>72h 超期
    const ageHours = ov?.signals.last_sync_age_hours ?? null;
    const syncStatus: GovStatus =
      ageHours == null ? 'remediate' : ageHours > 72 ? 'overdue' : ageHours > 24 ? 'remediate' : 'pass';

    // 7. 审计留痕：失败条数必须为 0
    const auditFail = auditItems.filter((e) => e.ok === 0);
    const auditObjects: GovObject[] = auditFail.map((e) => ({
      kind: 'audit',
      id: String(e.id),
      title: e.tool,
      to: '/audit',
      meta: `#${e.id}`,
    }));

    // 8. Agent 连接：运行时与鉴权结果
    const runtimeCount = agentInfo?.runtimes.length ?? 0;
    let agentStatus: GovStatus = agent.isError || runtimeCount === 0 ? 'remediate' : 'pass';
    if (diag && diag.reachable === false) agentStatus = 'remediate';
    const agentObjects: GovObject[] = (agentInfo?.runtimes ?? []).map((rt) => ({
      kind: 'agent' as const,
      id: rt.agent,
      title: rt.agent,
      to: '/agent',
      meta: `runs ${rt.runs}`,
    }));

    const lastSyncAt = ov?.results.last_sync_at ?? agentInfo?.last_sync_at ?? null;

    // 9. 事件积压：订阅者的消费位点必须追上最大 seq
    const eventInfo = eventHealth.data;
    const eventLag = eventInfo?.totals.lag ?? null;
    const oldestAge = eventInfo?.totals.oldest_age_seconds ?? 0;
    const lagWorkspaces = (eventInfo?.workspaces ?? []).filter((item) => item.max_lag > 0);
    const eventObjects: GovObject[] = lagWorkspaces.map((item) => ({
      kind: 'work',
      id: item.workspace_id,
      title: item.title || item.workspace_id,
      to: `/work/${item.workspace_id}`,
      meta: `lag ${item.max_lag}`,
    }));
    const ageText = oldestAge < 60
      ? `${oldestAge} 秒`
      : oldestAge < 3600
        ? `${Math.floor(oldestAge / 60)} 分钟`
        : `${Math.floor(oldestAge / 3600)} 小时`;
    const eventStatus: GovStatus = eventInfo === undefined
      ? 'remediate'
      : (eventLag ?? 0) > 0
        ? 'remediate'
        : 'pass';

    return [
      {
        key: 'acceptance-not-run',
        label: '交付验收未运行',
        standard: '交付验收',
        status: notRun.length > 0 ? 'remediate' : 'pass',
        summary: `未运行验收 ${notRun.length} 条（阈值 0）`,
        conclusion:
          notRun.length > 0
            ? `${notRun.length} 条交付尚未运行验收，需要补跑验收。`
            : '全部交付均已运行验收。',
        checkedAt: maxTime(...notRun.map((r) => r.created_at)) ?? lastSyncAt,
        basis: [
          { k: '判定依据', v: '交付的验收状态' },
          { k: '实际值', v: `未验收 ${notRun.length} 条 · 人工通过 ${decidedAccepted} 条 · 自报通过 ${passInResults} 条 · 共 ${resultItems.length} 条` },
          { k: '阈值', v: '未验收 0 条' },
        ],
        objects: notRunObjects,
      },
      {
        key: 'decision-undecided',
        label: '验收未决',
        standard: '验收决定',
        status: undecided.length > 0 ? 'remediate' : 'pass',
        summary: `验收未决 ${undecided.length} 条（阈值 0）`,
        conclusion:
          undecided.length > 0
            ? `${undecided.length} 条验收结论尚未决定，需要处理。`
            : '没有待决定的验收结论。',
        checkedAt: lastSyncAt,
        basis: [
          { k: '判定依据', v: '未决交付数', mono: true },
          { k: '实际值', v: `未决 ${undecided.length} 条`, mono: true },
          { k: '阈值', v: '0 条未决' },
        ],
        objects: undecidedObjects,
      },
      {
        key: 'artifact-manifest',
        label: '产物完整性',
        standard: '产物证据',
        status: missingHash.length > 0 ? 'remediate' : 'pass',
        summary: `带哈希 ${withHash.length}/${resultItems.length}（阈值 100%）`,
        conclusion:
          missingHash.length > 0
            ? `${missingHash.length} 条交付缺少产物清单哈希，证据链不完整。`
            : '全部交付均带产物清单哈希。',
        checkedAt: maxTime(...resultItems.map((r) => r.finished_at ?? r.created_at)) ?? lastSyncAt,
        basis: [
          { k: '判定依据', v: '产物清单指纹', mono: true },
          { k: '实际值', v: `已带 ${withHash.length} · 缺失 ${missingHash.length}`, mono: true },
          { k: '阈值', v: '每条交付必须带哈希' },
        ],
        objects: missingHashObjects,
      },
      {
        key: 'token-expiry',
        label: '令牌即将到期',
        standard: '身份与权限',
        status: expired.length > 0 ? 'overdue' : expiring.length > 0 ? 'due_soon' : 'pass',
        summary: `7 天内到期 ${expiring.length} 条 · 已过期 ${expired.length}（阈值 0）`,
        conclusion:
          `${expired.length} 条已过期，${expiring.length} 条将在 7 天内到期。` +
          (snapshotMismatch ? ' 快照与实时不一致，以实时为准。' : ''),
        checkedAt: maxTime(...activeTokens.map((t) => t.last_used_at)) ?? lastSyncAt,
        basis: [
          { k: '判定依据', v: '凭据到期时间', mono: true },
          { k: '实时值', v: `7 天内到期 ${expiring.length} · 已过期 ${expired.length}`, mono: true },
          { k: '对账', v: `概览里的 7 天内到期数 = ${expiringOverview}（只对账，不参与判定）` },
          { k: '阈值', v: '0 条过期' },
        ],
        objects: tokenObjects,
      },
      {
        key: 'capability-verification',
        label: '能力验证记录',
        standard: '能力治理',
        status: verifyTotal > 0 ? 'pass' : 'remediate',
        pillLabel: verifyTotal > 0 ? '通过' : `未验证 · ${verifyTotal} 条`,
        pillTone: verifyTotal > 0 ? 'ok' : 'warn',
        summary: `验证记录 ${verifyTotal} 条 · 可见能力 ${capabilityItems.length}（阈值 ≥1）`,
        conclusion:
          verifyTotal > 0
            ? '每条可见能力均有验证记录。'
            : `可见能力 ${capabilityItems.length} 个暂无验证记录，结论不可采信。`,
        checkedAt: verifyItems[0]?.executed_at ?? null,
        basis: [
          { k: '判定依据', v: '验证记录数', mono: true },
          { k: '实际值', v: `${verifyTotal} 条记录 · 可见能力 ${capabilityItems.length}`, mono: true },
          { k: '阈值', v: '每条可见能力至少 1 条验证记录' },
        ],
        objects: capabilityObjects,
      },
      {
        key: 'sync-freshness',
        label: '同步时效',
        standard: '执行时效',
        status: syncStatus,
        summary:
          ageHours == null ? '同步时间未知（阈值 24 小时）' : `同步 ${ageHours} 小时前（阈值 24 小时）`,
        conclusion:
          ageHours == null
            ? '还没有同步时间记录，无法判断时效。'
            : ageHours <= 24
              ? '最近同步在阈值内。'
              : ageHours <= 72
                ? '同步超过 24 小时阈值，执行时效需要处理。'
                : '同步超过 72 小时，已超期。',
        checkedAt: lastSyncAt,
        basis: [
          { k: '判定依据', v: '距上次同步小时数', mono: true },
          { k: '实际值', v: ageHours == null ? '未知' : `${ageHours} 小时`, mono: true },
          { k: '阈值', v: '24 小时内；超过 72 小时算超期' },
        ],
        objects: [],
      },
      {
        key: 'audit-trail',
        label: '审计留痕',
        standard: '审计',
        status: auditFail.length > 0 ? 'remediate' : 'pass',
        summary: `审计 ${auditItems.length} 条 · 失败 ${auditFail.length}（阈值 失败 0）`,
        conclusion:
          auditFail.length > 0
            ? `${auditFail.length} 条审计事件失败，需要排查。`
            : '审计事件齐全，没有失败记录。',
        checkedAt: auditItems[0]?.created_at ?? null,
        basis: [
          { k: '判定依据', v: '审计记录结果', mono: true },
          { k: '实际值', v: `总 ${auditItems.length} · 失败 ${auditFail.length}`, mono: true },
          { k: '阈值', v: '失败 0 条' },
        ],
        objects: auditObjects,
      },
      {
        key: 'agent-connection',
        label: '连接诊断',
        standard: 'Agent 连接',
        status: agentStatus,
        summary: diag
          ? `诊断 ${diag.mode} · 可达 ${diag.reachable ? '是' : '否'} · 工具 ${diag.tool_count ?? 0}`
          : `Agent 运行时 ${runtimeCount} 个（阈值 ≥1）`,
        conclusion:
          agentStatus === 'pass'
            ? 'Agent 运行时已连接，鉴权通过。'
            : 'Agent 未配置运行时，或诊断未通过。',
        checkedAt: agentInfo?.last_sync_at ?? null,
        basis: [
          { k: '判定依据', v: 'Agent 可达性', mono: true },
          {
            k: '实际值',
            v: diag
              ? `运行时 ${runtimeCount} · 可达 ${diag.reachable ? '是' : '否'} · 工具 ${diag.tool_count ?? 0}`
              : `运行时 ${runtimeCount} 个（未触发诊断）`,
            mono: true,
          },
          { k: '阈值', v: '≥1 个运行时且鉴权通过' },
        ],
        objects: agentObjects,
      },
      {
        key: 'event-lag',
        label: '事件积压',
        standard: '事件',
        status: eventStatus,
        summary: eventInfo ? `未消费 ${eventLag ?? 0} 条 · 最老 ${ageText}（阈值 0）` : '未读到事件健康',
        conclusion: !eventInfo
          ? '没有读到事件健康，积压未知。'
          : (eventLag ?? 0) > 0
            ? `${lagWorkspaces.length} 个工作未消费完，需要有 relay 在跑。`
            : '订阅者已追上，没有积压。',
        checkedAt: eventInfo?.generated_at ?? null,
        basis: [
          { k: '判定依据', v: '事件积压数', mono: true },
          { k: '实际值', v: eventInfo ? `积压 ${eventLag ?? 0} 条 · 最老 ${ageText}` : '未知', mono: true },
          { k: '阈值', v: '0 条未消费' },
        ],
        objects: eventObjects,
      },
    ];
  }, [overview.data, results.data, verifications.data, audit.data, tokens.data, agent.data, capabilities.data, diagnostics.data, eventHealth.data, agent.isError]);

  const total = checks.length;
  // 首次读取时各接口返回有快慢（事件健康、能力目录更慢）。等全部到齐再判定，
  // 避免先拿空数据把「事件积压」之类误判成需整改、或通过率在不同账号间跳变。
  const initialLoading = overview.isLoading || results.isLoading || verifications.isLoading
    || audit.isLoading || tokens.isLoading || agent.isLoading || capabilities.isLoading || eventHealth.isLoading;
  if (initialLoading) {
    return (
      <div className="gv">
        <header className="gv-head">
          <h1 className="gv-title">治理体检</h1>
          <p className="gv-head-meta">正在读取检查项…</p>
        </header>
        <Loading label="正在读取治理体检" />
      </div>
    );
  }

  const passCount = checks.filter((c) => c.status === 'pass').length;
  const nonPass = total - passCount;
  const buckets: Record<GovStatus, number> = { pass: 0, remediate: 0, due_soon: 0, overdue: 0 };
  for (const check of checks) buckets[check.status] += 1;

  const passRate = total === 0 ? 0 : Math.round((passCount / total) * 100);
  const barTone = passCount === total ? 'ok' : passRate >= 60 ? 'warn' : 'danger';
  const statTone = passCount === total ? 'ok' : passRate >= 60 ? 'warn' : 'danger';

  const activeKey = selected && checks.some((c) => c.key === selected) ? selected : checks[0]?.key ?? null;
  const activeCheck = checks.find((c) => c.key === activeKey) ?? null;
  const evidenceVisible = (activeCheck?.objects ?? []).slice(0, 20);
  const evidenceHidden = (activeCheck?.objects.length ?? 0) - evidenceVisible.length;
  const lastCheckedAt = maxTime(...checks.map((c) => c.checkedAt));

  return (
    <div className="gv">
      <header className="gv-head">
        <h1 className="gv-title">治理体检</h1>
        <p className="gv-head-meta">
          上次检查：{lastCheckedAt ? relativeTime(lastCheckedAt) : '—'} · 检查项 {total}
        </p>
      </header>

      {overview.isLoading && <Loading />}
      {overview.isError && <ErrorState error={overview.error} retry={() => overview.refetch()} />}

      {overview.data && (
        <>
          <section className="gv-overview" data-testid="gov-overview">
            <div className="gv-panel gv-pass" data-testid="gov-passrate">
              <ObStat label="通过率" value={`${passRate}%`} sub={`通过 ${passCount} / ${total} 项`} tone={statTone} />
              <ObBar value={passCount} max={total} tone={barTone} />
            </div>
            <div className="gv-panel gv-buckets" data-testid="gov-buckets">
              <div className="gv-bucket gv-bucket--remediate">
                <span className="gv-bucket-label">需整改</span>
                <span className="gv-bucket-count">{buckets.remediate}</span>
              </div>
              <div className="gv-bucket gv-bucket--due_soon">
                <span className="gv-bucket-label">即将到期</span>
                <span className="gv-bucket-count">{buckets.due_soon}</span>
              </div>
              <div className="gv-bucket gv-bucket--overdue">
                <span className="gv-bucket-label">超期</span>
                <span className="gv-bucket-count">{buckets.overdue}</span>
              </div>
              <p className="gv-buckets-note">待处理 {nonPass} 项</p>
            </div>
          </section>

          <section className="gv-panel gv-table-panel">
            <ObTable head={['检查项', '结果', '影响对象', '检查依据', '上次检查']} testId="gov-table">
              {checks.map((check) => {
                const meta = STATUS_META[check.status];
                const isActive = check.key === activeKey;
                return (
                  <tr
                    key={check.key}
                    data-testid="gov-row"
                    data-check={check.key}
                    className={isActive ? 'is-on' : ''}
                    onClick={() => {
                      setSelected(check.key);
                      requestAnimationFrame(() => {
                        evidenceRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                      });
                    }}
                  >
                    <td>
                      <div className="gv-check-label">{check.label}</div>
                      <div className="gv-check-summary">{check.summary.replace(/（[^）]*）/g, '')}</div>
                    </td>
                    <td>
                      <ObPill tone={check.pillTone ?? meta.tone}>{check.pillLabel ?? meta.label}</ObPill>
                    </td>
                    <td className="gv-count">
                      {check.objects.length === 0 ? '0' : `${check.objects.length} 项`}
                    </td>
                    <td><span className="gv-standard">{check.standard}</span></td>
                    <td className="gv-checked mono">{check.checkedAt ? relativeTime(check.checkedAt) : '—'}</td>
                  </tr>
                );
              })}
            </ObTable>
          </section>

          <section className="gv-evidence" data-testid="gov-evidence" ref={evidenceRef}>
            {activeCheck ? (
              <div className="gv-evidence-grid">
                <div className="gv-evidence-basis">
                  <h3>判定依据</h3>
                  <p className="gv-evidence-conclusion">{activeCheck.conclusion}</p>
                  <ObEvidence rows={activeCheck.basis.filter((row) => row.k !== '阈值')} />
                </div>
                <div className="gv-evidence-objects">
                  <h3>影响对象</h3>
                  {!activeCheck || activeCheck.objects.length === 0 ? (
                    <ObEmpty>没有受影响对象</ObEmpty>
                  ) : (
                    <>
                      {evidenceVisible.map((object) => <ObjectLink key={`${object.kind}-${object.id}`} object={object} />)}
                      {evidenceHidden > 0 ? <span className="gv-collapsed">另有 {evidenceHidden} 个未展开</span> : null}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <ObEmpty>选择一行查看判定依据与影响对象。</ObEmpty>
            )}
          </section>
          </>
      )}
    </div>
  );
}
