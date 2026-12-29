import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { sha256 } from './auth.mjs';

/**
 * 独立验证域。
 *
 * 只做三件事：
 * 1. 把一次验证绑定到明确的产物版本清单（artifact_id + version + sha256）；
 * 2. 判定“当前产物是否仍被某次验证覆盖”，产物一旦变化就变 stale，不允许无痕覆盖；
 * 3. 记录验证者身份，供服务端判断“不是生产 Agent 自己验收自己”。
 *
 * 这里不判断业务质量，也不调用模型。验证结论来自外部（本地验证 Agent 回传），
 * 云端只做身份与版本绑定，不替用户宣布通过。
 */

const VERDICT = new Set(['pass', 'fail', 'inconclusive']);

function nowIso() {
  return new Date().toISOString();
}

function fail(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  if (detail !== undefined) error.body.error.detail = detail;
  return error;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspace_verifications (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      producer_run_id TEXT NOT NULL DEFAULT '',
      verifier_agent_id TEXT NOT NULL,
      verifier_agent_name TEXT NOT NULL DEFAULT '',
      verifier_runtime TEXT NOT NULL DEFAULT '',
      producer_agent_id TEXT NOT NULL DEFAULT '',
      verdict TEXT NOT NULL,
      checklist_json TEXT NOT NULL DEFAULT '[]',
      artifact_manifest_json TEXT NOT NULL DEFAULT '[]',
      manifest_sha256 TEXT NOT NULL,
      evidence_result_id TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_verifications_ws
      ON workspace_verifications(workspace_id, created_at);
  `);
  // 验收必须落到具体版本和具体人：补 subject_type / subject_id / verifier_id 三列，幂等。
  for (const [column, ddl] of [
    ['subject_type', "ALTER TABLE workspace_verifications ADD COLUMN subject_type TEXT NOT NULL DEFAULT ''"],
    ['subject_id', "ALTER TABLE workspace_verifications ADD COLUMN subject_id TEXT NOT NULL DEFAULT ''"],
    ['verifier_id', "ALTER TABLE workspace_verifications ADD COLUMN verifier_id TEXT NOT NULL DEFAULT ''"],
  ]) {
    try {
      getDb().exec(ddl);
    } catch {
      // duplicate column on an already migrated DB
    }
  }
}

/** 产物清单：只放版本和哈希，不放正文；正文留在产物表里。 */
export function manifestForArtifacts(artifacts) {
  return artifacts.map((artifact) => ({
    artifact_id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    version: artifact.version,
    sha256: artifact.sha256,
    size: artifact.size,
  }));
}

export function manifestDigest(manifest) {
  const normalized = manifest.map((item) => ({
    artifact_id: item.artifact_id,
    version: item.version,
    sha256: item.sha256,
  }));
  return sha256(JSON.stringify(normalized));
}

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function shapeVerification(row, currentArtifacts = []) {
  if (!row) return null;
  const manifest = jsonParse(row.artifact_manifest_json, []);
  const currentById = new Map(currentArtifacts.map((item) => [item.id, item]));
  const items = manifest.map((entry) => {
    const current = currentById.get(entry.artifact_id);
    return {
      ...entry,
      current_version: current?.version ?? null,
      current_sha256: current?.sha256 ?? null,
      up_to_date: Boolean(current && current.version === entry.version && current.sha256 === entry.sha256),
    };
  });
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    run_id: row.run_id,
    producer_run_id: row.producer_run_id,
    verifier_agent_id: row.verifier_agent_id,
    verifier_agent_name: row.verifier_agent_name,
    verifier_runtime: row.verifier_runtime,
    producer_agent_id: row.producer_agent_id,
    verdict: row.verdict,
    checklist: jsonParse(row.checklist_json, []),
    manifest,
    manifest_sha256: row.manifest_sha256,
    items,
    evidence_result_id: row.evidence_result_id,
    note: row.note,
    stale: items.some((item) => !item.up_to_date),
    created_at: row.created_at,
  };
}

function agentsOf(workspaceId) {
  // 同一个 Agent 可能同时出现在“工作上下文登记”和“真实 Actor 表”，按标识去重。
  const byKey = new Map();
  const push = (agent) => {
    const key = String(agent.id ?? agent.name ?? '');
    if (!key) return;
    const existing = byKey.get(key);
    if (existing && existing.role === 'verifier') return;
    byKey.set(key, agent);
  };
  try {
    const row = getDb().prepare('SELECT context_json FROM workspaces WHERE id = ?').get(workspaceId);
    const context = jsonParse(row?.context_json ?? '{}', {});
    for (const agent of Array.isArray(context.agents) ? context.agents : []) {
      push({ id: String(agent.id ?? ''), role: String(agent.role ?? ''), name: String(agent.name ?? ''), status: String(agent.status ?? '') });
    }
  } catch {
    // 旧库或未初始化时按“没有登记 Agent”处理。
  }
  // 真实 Actor 表（P4.2）优先：登记在 workspace_agents 里且未撤销的验证 Agent。
  try {
    const rows = getDb().prepare(
      "SELECT agent_key, role, name, status FROM workspace_agents WHERE workspace_id = ? AND role = 'verifier' AND status != 'revoked'",
    ).all(workspaceId);
    for (const row of rows) push({ id: row.agent_key, role: row.role, name: row.name, status: row.status });
  } catch {
    // workspace_agents 尚未创建时忽略。
  }
  return [...byKey.values()];
}

export function verificationRequirement(workspaceId) {
  const verifiers = agentsOf(workspaceId).filter((agent) => agent.role === 'verifier');
  // 只有“用户真的开启了验证协作”才成为提交门槛：已经有验证记录，或已经跑过验证实例。
  // 仅登记验证 Agent 只是表明协作意图，不静默改变已有单 Agent 工作的提交规则。
  let engaged = 0;
  try {
    engaged += Number(getDb().prepare(
      'SELECT COUNT(*) AS count FROM workspace_verifications WHERE workspace_id = ?',
    ).get(workspaceId)?.count ?? 0);
  } catch {
    // 表尚未创建时按 0 处理。
  }
  try {
    engaged += Number(getDb().prepare(
      "SELECT COUNT(*) AS count FROM workspace_runs WHERE workspace_id = ? AND actor_role = 'verifier' AND status != 'cancelled'",
    ).get(workspaceId)?.count ?? 0);
  } catch {
    // workspace_runs 尚未创建时按 0 处理。
  }
  let explicitRequired = false;
  try {
    const row = getDb().prepare('SELECT context_json FROM workspaces WHERE id = ?').get(workspaceId);
    explicitRequired = jsonParse(row?.context_json ?? '{}', {}).verification_required === true;
  } catch {
    // 读不到上下文时不额外强加门槛。
  }
  return {
    required: engaged > 0 || explicitRequired,
    explicit_required: explicitRequired,
    verifier_count: verifiers.length,
    verifiers,
    engaged_records: engaged,
  };
}

/**
 * 当前产物是否被一次通过验证覆盖。
 * - not_required：没有登记验证 Agent，用户自验流程不变；
 * - missing：登记了验证 Agent，但还没跑过独立验证；
 * - stale：验证过，但产物版本/哈希已变；
 * - passed / failed / inconclusive：最近一次覆盖这批产物的验证结论。
 */
export function verificationStateFor(workspaceId, artifactIds) {
  const ids = [...new Set((artifactIds ?? []).map((item) => String(item)))];
  const current = ids.length
    ? getDb().prepare(
      `SELECT id, name, kind, version, sha256, size FROM workspace_artifacts
       WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
    ).all(workspaceId, ...ids)
    : [];
  const requirement = verificationRequirement(workspaceId);
  const rows = getDb().prepare(
    'SELECT * FROM workspace_verifications WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20',
  ).all(workspaceId);

  const covering = rows.find((row) => {
    const manifest = jsonParse(row.artifact_manifest_json, []);
    return ids.every((id) => manifest.some((entry) => entry.artifact_id === id));
  });
  const latest = covering ? shapeVerification(covering, current) : (rows[0] ? shapeVerification(rows[0], current) : null);

  let status = 'not_required';
  if (requirement.required && !covering) status = 'missing';
  if (!requirement.required && !covering && rows.length > 0) status = latest?.stale ? 'stale' : (latest?.verdict ?? 'not_required');
  if (covering) status = latest.stale ? 'stale' : (latest.verdict ?? 'inconclusive');

  return {
    required: requirement.required,
    verifier_count: requirement.verifier_count,
    status,
    artifact_ids: ids,
    verification: latest,
    covering_verification_id: covering?.id ?? null,
    checked_at: nowIso(),
  };
}

/**
 * 写入一次验证。调用方（collaboration.mjs）负责身份、角色、run 归属校验；
 * 这里只校验 verdict 合法与清单非空，并落库。
 */
export function recordVerification(input) {
  const verdict = String(input.verdict ?? '');
  if (!VERDICT.has(verdict)) throw fail(400, 'VERIFICATION_VERDICT_INVALID', '验证结论必须是 pass / fail / inconclusive');
  const artifacts = input.artifacts ?? [];
  if (artifacts.length === 0) throw fail(400, 'VERIFICATION_ARTIFACTS_REQUIRED', '验证必须绑定至少一个产物版本');
  const manifest = manifestForArtifacts(artifacts);
  const checklist = Array.isArray(input.checklist)
    ? input.checklist.slice(0, 40).map((item) => ({
      item: String(item?.item ?? item ?? '').slice(0, 300),
      passed: item?.passed === undefined ? null : Boolean(item.passed),
      evidence: String(item?.evidence ?? '').slice(0, 1000),
    })).filter((item) => item.item)
    : [];
  const row = {
    id: newId('ver'),
    workspace_id: input.workspaceId,
    run_id: input.runId,
    producer_run_id: input.producerRunId ?? '',
    verifier_agent_id: input.verifierAgentId,
    verifier_agent_name: input.verifierAgentName ?? '',
    verifier_runtime: input.verifierRuntime ?? '',
    producer_agent_id: input.producerAgentId ?? '',
    verdict,
    checklist_json: JSON.stringify(checklist),
    artifact_manifest_json: JSON.stringify(manifest),
    manifest_sha256: manifestDigest(manifest),
    evidence_result_id: input.evidenceResultId ?? '',
    note: String(input.note ?? '').slice(0, 4000),
    // 主体：一次验收覆盖的是「这一组产物版本」，所以主键用清单摘要，能精确复算到版本；
    // 验收人：真正点下结论的人（Agent 是工具，责任在人）。
    subject_type: input.subjectType ?? 'artifact_manifest',
    subject_id: input.subjectId ?? '',
    verifier_id: input.verifierId ?? '',
    created_at: nowIso(),
  };
  getDb().prepare(`
    INSERT INTO workspace_verifications
      (id, workspace_id, run_id, producer_run_id, verifier_agent_id, verifier_agent_name, verifier_runtime,
       producer_agent_id, verdict, checklist_json, artifact_manifest_json, manifest_sha256, evidence_result_id, note,
       subject_type, subject_id, verifier_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.workspace_id, row.run_id, row.producer_run_id, row.verifier_agent_id, row.verifier_agent_name,
    row.verifier_runtime, row.producer_agent_id, row.verdict, row.checklist_json, row.artifact_manifest_json,
    row.manifest_sha256, row.evidence_result_id, row.note,
    row.subject_type, row.subject_id || row.manifest_sha256, row.verifier_id, row.created_at,
  );
  return shapeVerification(row, artifacts);
}

export function listVerifications(workspaceId, limit = 20) {
  const artifacts = getDb().prepare(
    'SELECT id, name, kind, version, sha256, size FROM workspace_artifacts WHERE workspace_id = ?',
  ).all(workspaceId);
  return getDb().prepare(
    'SELECT * FROM workspace_verifications WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
  ).all(workspaceId, limit).map((row) => shapeVerification(row, artifacts));
}
