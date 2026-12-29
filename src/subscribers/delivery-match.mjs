import { getDb, resultVersion } from '../store.mjs';
import { workspaceRole } from '../team.mjs';
import { loadPeople } from '../auth.mjs';
import { verificationStateFor } from '../verification.mjs';

/**
 * 第一个真订阅者：delivery-match。
 *
 * 把交付三件套（执行 / 质量 / 业务，涉钱或对外再加合规）从“前端拼装”变成
 * 服务端投影：事件一到就按源表重算这一份工作的投影，读取方优先读投影。
 *
 * 幂等：每次都是整份工作重算（先删后写），同一段事件重放结果一致；
 * 判定口径与 web/src/lib/deliverydesk.ts 完全一致，不允许两套口径。
 */

const HIGH_RISK_TITLE_TOKENS = ['报价', '合同', '付款', '回款', '对账', '发票', '招标', '投标', '对外', '发布', '法务', '合规'];
const HIGH_RISK_BUSINESS_TYPES = new Set([
  'money', 'payment', 'cash', 'contract', 'quote', 'quotation', 'invoice',
  'external', 'publish', 'public', 'legal', 'compliance', 'bid',
]);

const SUBSCRIBED_EVENT_TYPES = [
  'delivery.submitted',
  'delivery.revoked',
  'delivery.accepted',
  'delivery.rejected',
  'delivery.pending',
  'verification.completed',
  'verification.failed',
  'result.decided',
  'artifact.registered',
  'workspace.closed',
  'workspace.reopened',
  'workspace.shared',
];

function nowIso() {
  return new Date().toISOString();
}

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS delivery_projection (
      delivery_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      result_id TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL DEFAULT '',
      workspace_title TEXT NOT NULL DEFAULT '',
      workspace_status TEXT NOT NULL DEFAULT '',
      workspace_visibility TEXT NOT NULL DEFAULT '',
      delivery_visibility TEXT NOT NULL DEFAULT '',
      person_id TEXT NOT NULL DEFAULT '',
      person_name TEXT NOT NULL DEFAULT '',
      agent TEXT NOT NULL DEFAULT '',
      artifact_count INTEGER NOT NULL DEFAULT 0,
      depth INTEGER NOT NULL DEFAULT 3,
      execution_state TEXT NOT NULL DEFAULT 'pending',
      execution_text TEXT NOT NULL DEFAULT '待匹配',
      quality_state TEXT NOT NULL DEFAULT 'pending',
      quality_text TEXT NOT NULL DEFAULT '待匹配',
      business_state TEXT NOT NULL DEFAULT 'pending',
      business_text TEXT NOT NULL DEFAULT '待匹配',
      compliance_state TEXT NOT NULL DEFAULT '',
      compliance_text TEXT NOT NULL DEFAULT '',
      badges_json TEXT NOT NULL DEFAULT '[]',
      revoked_at TEXT NOT NULL DEFAULT '',
      delivery_created_at TEXT NOT NULL DEFAULT '',
      source_seq INTEGER NOT NULL DEFAULT 0,
      projected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_projection_ws ON delivery_projection(workspace_id);
    CREATE TABLE IF NOT EXISTS delivery_projection_state (
      workspace_id TEXT PRIMARY KEY,
      consumer_id TEXT NOT NULL,
      source_seq INTEGER NOT NULL DEFAULT 0,
      rows INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'event',
      projected_at TEXT NOT NULL
    );
  `);
}

init();

export function deliveryDepth(context, title) {
  const type = String(context?.business?.type ?? '').trim().toLowerCase();
  if (type && HIGH_RISK_BUSINESS_TYPES.has(type)) return 4;
  if (HIGH_RISK_TITLE_TOKENS.some((token) => String(title).includes(token))) return 4;
  const name = String(context?.business?.name ?? '');
  if (HIGH_RISK_TITLE_TOKENS.some((token) => name.includes(token))) return 4;
  return 3;
}

function executionBadge(delivery, execution) {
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

function qualityBadge(delivery, verificationState) {
  const state = String(verificationState || delivery.verification_state || (delivery.verification_id ? 'stale' : 'missing'));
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

function businessBadge(decision) {
  if (decision === 'accepted') {
    return { key: 'business', label: '业务', state: 'matched', text: '已接收', detail: '业务方已接收这份交付。' };
  }
  if (decision === 'rejected') {
    return { key: 'business', label: '业务', state: 'rejected', text: '已驳回', detail: '业务方驳回了这份交付。' };
  }
  return { key: 'business', label: '业务', state: 'pending', text: '待匹配', detail: '业务方还没有接收或驳回；这一向等业务确认。' };
}

function complianceBadge() {
  return {
    key: 'compliance', label: '合规',
    state: 'pending',
    text: '待匹配',
    detail: '涉钱或对外的工作需要合规结论；当前没有合规记录。',
  };
}

/** 业务决定只认「当前版本」的结论，与 /results 的判定口径一致。版本是结果内容的 sha256，不是 payload.version。 */
function latestDecisionFor(resultId, version) {
  if (!resultId || !version) return null;
  const row = getDb().prepare(`
    SELECT decision
      FROM result_decision_history
     WHERE result_id = ? AND result_version = ?
     ORDER BY decided_at DESC
     LIMIT 1
  `).get(String(resultId), String(version));
  return row?.decision ?? null;
}

/** 整份工作重算：先删后写，同一段事件重放结果一致。 */
export function projectWorkspace(workspaceId, { sourceSeq = 0, kind = 'event' } = {}) {
  const db = getDb();
  const workspace = db.prepare(
    'SELECT id, person_id, title, status, visibility, context_json FROM workspaces WHERE id = ?',
  ).get(String(workspaceId));
  if (!workspace) return { rows: 0, skipped: 'workspace_not_found' };

  const context = jsonParse(workspace.context_json, {});
  const depth = deliveryDepth(context, workspace.title);
  const deliveries = db.prepare(
    'SELECT * FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at ASC',
  ).all(workspace.id);
  const executionsByRun = new Map(
    db.prepare('SELECT run_id FROM workspace_executions WHERE workspace_id = ?').all(workspace.id).map((row) => [row.run_id, row]),
  );
  const resultStmt = db.prepare('SELECT id, run_id, task, agent, visibility, payload, created_at FROM results WHERE id = ?');
  const ownerName = (() => {
    try {
      return loadPeople().find((person) => person.id === workspace.person_id)?.name ?? '';
    } catch {
      return '';
    }
  })();
  const projectedAt = nowIso();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM delivery_projection WHERE workspace_id = ?').run(workspace.id);
    const insert = db.prepare(`
      INSERT INTO delivery_projection
        (delivery_id, workspace_id, result_id, run_id, workspace_title, workspace_status, workspace_visibility,
         delivery_visibility, person_id, person_name, agent, artifact_count, depth,
         execution_state, execution_text, quality_state, quality_text,
         business_state, business_text, compliance_state, compliance_text,
         badges_json, revoked_at, delivery_created_at, source_seq, projected_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const delivery of deliveries) {
      const result = delivery.result_id ? resultStmt.get(delivery.result_id) : null;
      const payload = jsonParse(result?.payload ?? '{}', {});
      const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : jsonParse(delivery.artifact_manifest_json, []);
      const decision = latestDecisionFor(delivery.result_id, resultVersion(payload));
      const execution = delivery.run_id ? (executionsByRun.get(delivery.run_id) ?? null) : null;
      const manifestItems = jsonParse(delivery.artifact_manifest_json, []);
      const manifestIds = Array.isArray(manifestItems) ? manifestItems.map((m) => String(m?.artifact_id ?? '')).filter(Boolean) : [];
      let verificationStatus = delivery.verification_id ? 'stale' : 'missing';
      try {
        verificationStatus = verificationStateFor(workspace.id, manifestIds).status;
      } catch {
        // 验证状态读取失败时保守按未验证处理，绝不假阳性。
      }
      const badges = [
        executionBadge(delivery, execution),
        qualityBadge({ ...delivery, verification_state: verificationStatus }, verificationStatus),
        businessBadge(decision),
      ];
      if (depth === 4) badges.push(complianceBadge());
      const byKey = Object.fromEntries(badges.map((badge) => [badge.key, badge]));
      insert.run(
        delivery.id,
        workspace.id,
        delivery.result_id ?? '',
        delivery.run_id ?? '',
        workspace.title,
        workspace.status,
        workspace.visibility,
        delivery.visibility,
        workspace.person_id,
        String(payload.person_name ?? (ownerName || workspace.person_id || '')),
        String(result?.agent ?? payload.agent ?? ''),
        Array.isArray(artifacts) ? artifacts.length : 0,
        depth,
        byKey.execution.state,
        byKey.execution.text,
        byKey.quality.state,
        byKey.quality.text,
        byKey.business.state,
        byKey.business.text,
        byKey.compliance?.state ?? '',
        byKey.compliance?.text ?? '',
        JSON.stringify(badges),
        delivery.revoked_at ?? '',
        delivery.created_at,
        Number(sourceSeq) || 0,
        projectedAt,
      );
    }
    db.prepare(`
      INSERT INTO delivery_projection_state(workspace_id, consumer_id, source_seq, rows, kind, projected_at)
      VALUES (?, 'delivery-match', ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        source_seq = excluded.source_seq,
        rows = excluded.rows,
        kind = excluded.kind,
        projected_at = excluded.projected_at
    `).run(workspace.id, Number(sourceSeq) || 0, deliveries.length, kind, projectedAt);
    db.exec('COMMIT');
    return { rows: deliveries.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    throw error;
  }
}

export const deliveryMatch = {
  id: 'delivery-match',
      label: '交付三件套投影',
  eventTypes: SUBSCRIBED_EVENT_TYPES,
  handle({ event }) {
    projectWorkspace(event.workspace_id, { sourceSeq: Number(event.seq) || 0, kind: 'event' });
  },
  reconcile(workspaceId, sourceSeq) {
    return projectWorkspace(workspaceId, { sourceSeq: Number(sourceSeq) || 0, kind: 'reconcile' });
  },
};

/**
 * 投影读取：按工作可见范围返回——本人所有的工作，加上共享给当前身份的团队 / 公司工作。
 * 与 listWorkspaces / workspaceRole 用同一套权限口径，不另起一套。
 */
export function deliveryProjectionForPerson(personId, { workspaceId = '' } = {}) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM delivery_projection ORDER BY delivery_created_at DESC',
  ).all().filter((row) => workspaceRole(personId, row.workspace_id) !== null);
  const visible = rows
    .filter((row) => !workspaceId || row.workspace_id === String(workspaceId));
  const states = db.prepare('SELECT * FROM delivery_projection_state').all()
    .filter((state) => workspaceRole(personId, state.workspace_id) !== null)
    .filter((state) => !workspaceId || state.workspace_id === String(workspaceId));
  const stateByWorkspace = new Map(states.map((state) => [state.workspace_id, state]));
  return {
    ready: visible.length > 0,
    generated_at: nowIso(),
    items: visible.map((row) => ({
      delivery_id: row.delivery_id,
      workspace_id: row.workspace_id,
      workspace_title: row.workspace_title,
      workspace_status: row.workspace_status,
      workspace_visibility: row.workspace_visibility,
      result_id: row.result_id,
      run_id: row.run_id,
      delivery_visibility: row.delivery_visibility,
      person_id: row.person_id,
      person_name: row.person_name,
      agent: row.agent,
      artifact_count: row.artifact_count,
      depth: row.depth,
      badges: jsonParse(row.badges_json, []),
      revoked: Boolean(row.revoked_at),
      revoked_at: row.revoked_at || null,
      created_at: row.delivery_created_at,
      source_seq: row.source_seq,
      projected_at: row.projected_at,
    })),
    watermark: states.map((state) => ({
      workspace_id: state.workspace_id,
      source_seq: state.source_seq,
      rows: state.rows,
      kind: state.kind,
      projected_at: state.projected_at,
    })),
    workspace_states: Object.fromEntries([...stateByWorkspace.entries()].map(([key, value]) => [key, { source_seq: value.source_seq, rows: value.rows, kind: value.kind, projected_at: value.projected_at }])),
  };
}