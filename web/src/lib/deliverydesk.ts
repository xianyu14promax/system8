import type {
  Decision,
  ResultSummary,
  Workspace,
  WorkspaceContext,
  WorkspaceDelivery,
  WorkspaceExecution,
  WorkspaceStatus,
  Visibility,
} from './types';

/**
 * 交付行的三件套（涉钱或对外的工作多一向合规）。
 * 这里只做「按真实记录判定」，缺记录就是 pending（待匹配），
 * 不允许把缺件说成未通过——缺的是证据，不是失败。
 */
export type DeliveryBadgeKey = 'execution' | 'quality' | 'business' | 'compliance';
export type DeliveryBadgeState = 'matched' | 'override' | 'rejected' | 'pending';

export interface DeliveryBadge {
  key: DeliveryBadgeKey;
  label: string;
  state: DeliveryBadgeState;
  text: string;
  detail: string;
}

/** 一条「企业承认的交付」在列表里需要的全部上下文。 */
export interface DeliveryDeskEntry {
  delivery: WorkspaceDelivery;
  workspaceId: string;
  workspaceTitle: string;
  workspaceStatus: WorkspaceStatus;
  workspaceVisibility: Visibility;
  context: WorkspaceContext | null;
  result: ResultSummary | null;
  execution: WorkspaceExecution | null;
  depth: 3 | 4;
  badges: DeliveryBadge[];
  revoked: boolean;
  /** 投影行直接带上的人和产物数，免得再回查结果。 */
  personName?: string;
  agent?: string;
  artifactCount?: number;
  /** 这份行是服务端投影（projection）还是客户端拼装（client）。 */
  source?: 'projection' | 'client';
}

/** /api/v1/projections/deliveries 的一行（服务端 delivery-match 投影）。 */
export interface DeliveryProjectionRow {
  delivery_id: string;
  workspace_id: string;
  workspace_title: string;
  workspace_status: WorkspaceStatus;
  workspace_visibility: Visibility;
  result_id: string;
  run_id: string;
  delivery_visibility: Visibility;
  person_id: string;
  person_name: string;
  agent: string;
  artifact_count: number;
  depth: number;
  badges: DeliveryBadge[];
  revoked: boolean;
  revoked_at: string | null;
  created_at: string;
  source_seq: number;
  projected_at: string;
}

export interface DeliveryProjectionWatermark {
  workspace_id: string;
  source_seq: number;
  rows: number;
  kind: string;
  projected_at: string;
}

export interface DeliveryProjectionPayload {
  ready: boolean;
  generated_at: string;
  items: DeliveryProjectionRow[];
  watermark: DeliveryProjectionWatermark[];
  workspace_states?: Record<string, { source_seq: number; rows: number; kind: string; projected_at: string }>;
}

/** 涉钱或对外的关键词。命中即按四向匹配（执行 / 质量 / 业务 / 合规）。 */
const HIGH_RISK_TITLE_TOKENS = ['报价', '合同', '付款', '回款', '对账', '发票', '招标', '投标', '对外', '发布', '法务', '合规'];
const HIGH_RISK_BUSINESS_TYPES = new Set([
  'money', 'payment', 'cash', 'contract', 'quote', 'quotation', 'invoice',
  'external', 'publish', 'public', 'legal', 'compliance', 'bid',
]);

/**
 * 匹配深度按工作类型可配：
 * - 一般工作三向：执行、质量、业务；
 * - 涉钱或对外四向：再加一向合规。
 * business.type 是结构化来源；标题关键词只是兜底，命中同样升到四向。
 */
export function deliveryDepth(context: WorkspaceContext | null | undefined, title: string): 3 | 4 {
  const type = String(context?.business?.type ?? '').trim().toLowerCase();
  if (type && HIGH_RISK_BUSINESS_TYPES.has(type)) return 4;
  if (HIGH_RISK_TITLE_TOKENS.some((token) => title.includes(token))) return 4;
  const name = String(context?.business?.name ?? '');
  if (HIGH_RISK_TITLE_TOKENS.some((token) => name.includes(token))) return 4;
  return 3;
}

function executionBadge(delivery: WorkspaceDelivery, execution: WorkspaceExecution | null): DeliveryBadge {
  const hasExecution = Boolean(delivery.run_id) && Boolean(execution);
  if (hasExecution) {
    return {
      key: 'execution',
      label: '执行',
      state: 'matched',
      text: '已执行',
      detail: `已找到真实执行记录（run_id=${delivery.run_id}）并关联交付结果。`,
    };
  }
  if (delivery.result_id) {
    return {
      key: 'execution',
      label: '执行',
      state: 'pending',
      text: '无运行记录',
      detail: '只有结果落库，没有找到对应的执行记录（如手工提交）；不能标记为已执行。',
    };
  }
  return {
    key: 'execution',
    label: '执行',
    state: 'pending',
    text: '未运行',
    detail: '没有找到对应的执行记录；先真实运行再提交。',
  };
}

function qualityBadge(delivery: WorkspaceDelivery): DeliveryBadge {
  const state = String(delivery.verification_state || (delivery.verification_id ? 'stale' : 'missing'));
  if (state === 'pass') {
    return {
      key: 'quality',
      label: '质量',
      state: 'matched',
      text: '已验证',
      detail: delivery.verification_override
        ? '提交时曾使用人工覆盖，但当前已有覆盖该产物版本的通过验证结论。'
        : '当前产物已被通过的独立验证结论覆盖。',
    };
  }
  if (delivery.verification_override) {
    const reason = state === 'fail' ? '当前最新验证结论为未通过' : state === 'stale' ? '当前验证结论已因产物变更而过期' : '提交时没有通过的独立验证结论';
    return {
      key: 'quality',
      label: '质量',
      state: 'override',
      text: '人工覆盖',
      detail: `${reason}，由提交人明确覆盖后提交；覆盖不等于验证通过。`,
    };
  }
  if (state === 'fail') {
    return {
      key: 'quality',
      label: '质量',
      state: 'rejected',
      text: '验证未通过',
      detail: '最新独立验证结论未通过，质量不能标记为已验证。',
    };
  }
  if (state === 'stale') {
    return {
      key: 'quality',
      label: '质量',
      state: 'pending',
      text: '验证已过期',
      detail: '产物在验证后发生变更，原验证结论不再覆盖当前版本，需重新验证。',
    };
  }
  return {
    key: 'quality',
    label: '质量',
    state: 'pending',
    text: '待验证',
    detail: '尚无覆盖当前产物的有效通过验证结论；质量这一向没有证据兜底。',
  };
}

function businessBadge(decision: Decision | null | undefined): DeliveryBadge {
  if (decision === 'accepted') {
    return { key: 'business', label: '业务', state: 'matched', text: '已接收', detail: '业务方已接收这份交付。' };
  }
  if (decision === 'rejected') {
    return { key: 'business', label: '业务', state: 'rejected', text: '已驳回', detail: '业务方驳回了这份交付。' };
  }
  return { key: 'business', label: '业务', state: 'pending', text: '待匹配', detail: '业务方还没有接收或驳回；这一向等业务确认。' };
}

function complianceBadge(): DeliveryBadge {
  return {
    key: 'compliance',
    label: '合规',
    state: 'pending',
    text: '待匹配',
    detail: '涉钱或对外的工作需要合规结论；当前没有合规记录。',
  };
}

/** 交付行的三件套：执行、质量、业务（涉钱或对外再加合规）。 */
export function deliveryBadges(
  delivery: WorkspaceDelivery,
  execution: WorkspaceExecution | null,
  decision: Decision | null | undefined,
  depth: 3 | 4,
): DeliveryBadge[] {
  const badges = [executionBadge(delivery, execution), qualityBadge(delivery), businessBadge(decision)];
  if (depth === 4) badges.push(complianceBadge());
  return badges;
}

/** 把一个工作与它的交付拍平成列表行；只看真实记录，不补造数据。 */
export function buildDeliveryDeskEntries(
  workspaces: Array<Pick<Workspace, 'id' | 'title' | 'status' | 'visibility' | 'context' | 'deliveries' | 'executions'>>,
  results: ResultSummary[],
): DeliveryDeskEntry[] {
  const resultsById = new Map(results.map((item) => [item.id, item]));
  const entries: DeliveryDeskEntry[] = [];
  for (const workspace of workspaces) {
    const executionsByRun = new Map((workspace.executions ?? []).map((item) => [item.run_id, item]));
    for (const delivery of workspace.deliveries ?? []) {
      const execution = executionsByRun.get(delivery.run_id) ?? null;
      const result = resultsById.get(delivery.result_id) ?? null;
      const depth = deliveryDepth(workspace.context, workspace.title);
      entries.push({
        delivery,
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        workspaceStatus: workspace.status,
        workspaceVisibility: workspace.visibility,
        context: workspace.context ?? null,
        result,
        execution,
        depth,
        badges: deliveryBadges(delivery, execution, result?.decision, depth),
        revoked: Boolean(delivery.revoked_at),
      });
    }
  }
  entries.sort((a, b) => b.delivery.created_at.localeCompare(a.delivery.created_at));
  return entries;
}

/**
 * 把服务端投影行还原成同一份列表结构。
 * 投影与客户端拼装共用同一套徽章语义，所以只换数据来源，不换口径；
 * 验收自报状态与判定结论从 /results 的最新结果回填，避免投影行永远显示「未运行验收」。
 */
export function buildEntriesFromProjection(rows: DeliveryProjectionRow[], results: ResultSummary[] = []): DeliveryDeskEntry[] {
  const resultsById = new Map(results.map((item) => [item.id, item]));
  return rows.map((row) => {
    const result = resultsById.get(row.result_id) ?? null;
    const business = row.badges.find((badge) => badge.key === 'business')?.state;
    const decision = (result?.decision as unknown as string | { decision?: string } | null) ?? null;
    const decisionValue = typeof decision === 'string' ? decision : decision?.decision ?? '';
    const acceptanceStatus = decisionValue === 'accepted'
      ? 'pass'
      : decisionValue === 'rejected'
        ? 'fail'
        : result?.acceptance?.status ?? (business === 'matched' ? 'pass' : business === 'rejected' ? 'fail' : 'not_run');
    return {
      delivery: {
        id: row.delivery_id,
        result_id: row.result_id,
        run_id: row.run_id,
        visibility: row.delivery_visibility,
        acceptance_status: acceptanceStatus,
        revoked_at: row.revoked_at ?? '',
        created_at: row.created_at,
      },
      workspaceId: row.workspace_id,
      workspaceTitle: row.workspace_title,
      workspaceStatus: row.workspace_status,
      workspaceVisibility: row.workspace_visibility,
      context: null,
      result,
      execution: null,
      depth: row.depth === 4 ? 4 : 3,
      badges: row.badges,
      revoked: row.revoked,
      personName: row.person_name,
      agent: row.agent,
      artifactCount: row.artifact_count,
      source: 'projection',
    };
  });
}