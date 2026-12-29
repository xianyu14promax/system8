import crypto from 'node:crypto';

import { getDb } from './store.mjs';

const INSTALL_STATUSES = ['installed', 'failed', 'removed'];
const VERIFICATION_TYPES = ['structure', 'manifest', 'dependency', 'runtime', 'real_run', 'business'];
const VERIFICATION_STATUSES = ['pass', 'fail', 'not_run'];
const FEEDBACK_KINDS = [
  'usage',
  'installation',
  'runtime',
  'documentation',
  'quality',
  'suggestion',
  'other',
  // P3 旧值继续接受，避免历史数据无法读回。
  'issue',
  'improvement',
];
const FEEDBACK_STATUSES = ['submitted', 'reviewed', 'resolved'];
const UPDATE_DECISIONS = ['confirmed', 'dismissed'];

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function bad(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'INPUT_INVALID';
  return error;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function activeAcquisition(personId, capabilityKey) {
  return getDb().prepare(
    `SELECT pack_name, version, acquired_at, note, status, source, granted_permissions, revoked_at
     FROM acquisitions WHERE person_id = ? AND pack_name = ? AND status = 'active'`,
  ).get(personId, capabilityKey) ?? null;
}

function assertVersionGranted(personId, capabilityKey, version) {
  const acquisition = activeAcquisition(personId, capabilityKey);
  if (!acquisition) {
    throw Object.assign(new Error('尚未获取该能力，不能回报安装或验证'), { status: 403, code: 'CAPABILITY_NOT_ACQUIRED' });
  }
  if (version && acquisition.version !== version) {
    throw Object.assign(new Error(`回报版本 ${version} 与已获取版本 ${acquisition.version} 不一致`), { status: 409, code: 'VERSION_NOT_ACQUIRED' });
  }
  return acquisition;
}

export function reportInstallation(personId, input, { reportedByAgent = false } = {}) {
  const capabilityKey = String(input.capability_key ?? '').trim();
  const version = String(input.version ?? '').trim();
  const agentId = String(input.agent_id ?? '').trim();
  const runtime = String(input.runtime ?? '').trim();
  const status = String(input.installation_status ?? 'installed').trim();
  if (!capabilityKey || !version) throw bad('capability_key 与 version 必填');
  if (!agentId || agentId.length > 120) throw bad('agent_id 长度需在 1..120');
  if (!runtime || runtime.length > 80) throw bad('runtime 长度需在 1..80');
  if (!INSTALL_STATUSES.includes(status)) throw bad(`installation_status 只能是 ${INSTALL_STATUSES.join(' / ')}`);
  assertVersionGranted(personId, capabilityKey, version);

  const evidence = input.evidence && typeof input.evidence === 'object' ? input.evidence : {};
  const at = nowIso();
  const existing = getDb().prepare(
    'SELECT id FROM capability_installations WHERE person_id = ? AND capability_key = ? AND version = ? AND agent_id = ?',
  ).get(personId, capabilityKey, version, agentId);
  const id = existing?.id ?? newId('inst');
  const installedAt = status === 'installed' ? (input.installed_at ?? at) : (input.installed_at ?? '');
  getDb().prepare(`
    INSERT INTO capability_installations
      (id, person_id, capability_key, version, agent_id, runtime, runtime_version, environment_id,
       installation_status, reported_by_agent, evidence_json, installed_at, last_reported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(person_id, capability_key, version, agent_id) DO UPDATE SET
      runtime = excluded.runtime,
      runtime_version = excluded.runtime_version,
      environment_id = excluded.environment_id,
      installation_status = excluded.installation_status,
      reported_by_agent = excluded.reported_by_agent,
      evidence_json = excluded.evidence_json,
      installed_at = excluded.installed_at,
      last_reported_at = excluded.last_reported_at
  `).run(
    id,
    personId,
    capabilityKey,
    version,
    agentId,
    runtime,
    String(input.runtime_version ?? '').slice(0, 120),
    String(input.environment_id ?? '').slice(0, 200),
    status,
    reportedByAgent ? 1 : 0,
    JSON.stringify(evidence),
    installedAt,
    at,
  );
  return shapeInstallation(getDb().prepare('SELECT * FROM capability_installations WHERE id = ?').get(id));
}

function shapeInstallation(row) {
  return {
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    agent_id: row.agent_id,
    runtime: row.runtime,
    runtime_version: row.runtime_version,
    environment_id: row.environment_id,
    installation_status: row.installation_status,
    reported_by_agent: Boolean(row.reported_by_agent),
    evidence: parseJson(row.evidence_json, {}),
    installed_at: row.installed_at,
    last_reported_at: row.last_reported_at,
  };
}

export function listInstallations(personId, capabilityKey = null) {
  const rows = capabilityKey
    ? getDb().prepare('SELECT * FROM capability_installations WHERE person_id = ? AND capability_key = ? ORDER BY last_reported_at DESC').all(personId, capabilityKey)
    : getDb().prepare('SELECT * FROM capability_installations WHERE person_id = ? ORDER BY last_reported_at DESC').all(personId);
  return rows.map(shapeInstallation);
}

export function reportVerification(personId, input, { reportedByAgent = false } = {}) {
  const capabilityKey = String(input.capability_key ?? '').trim();
  const version = String(input.version ?? '').trim();
  const agentId = String(input.agent_id ?? '').trim();
  const runtime = String(input.runtime ?? '').trim();
  const type = String(input.verification_type ?? '').trim();
  const status = String(input.status ?? '').trim();
  const evidenceSource = String(input.evidence_source ?? '').trim();
  if (!capabilityKey || !version) throw bad('capability_key 与 version 必填');
  if (!agentId || agentId.length > 120) throw bad('agent_id 长度需在 1..120');
  if (!runtime || runtime.length > 80) throw bad('runtime 长度需在 1..80');
  if (!VERIFICATION_TYPES.includes(type)) throw bad(`verification_type 只能是 ${VERIFICATION_TYPES.join(' / ')}`);
  if (!VERIFICATION_STATUSES.includes(status)) throw bad(`status 只能是 ${VERIFICATION_STATUSES.join(' / ')}`);
  if (!evidenceSource) throw bad('evidence_source 必填：没有证据来源的验证记录不算验证');
  const evidence = input.evidence && typeof input.evidence === 'object' ? input.evidence : {};
  if (!Object.keys(evidence).length) throw bad('evidence 不能为空：至少给出可复核的证据字段');
  if (status === 'fail' && !String(input.failure_reason ?? '').trim()) throw bad('status=fail 时必须写 failure_reason');
  assertVersionGranted(personId, capabilityKey, version);

  const at = nowIso();
  const id = newId('ver');
  getDb().prepare(`
    INSERT INTO capability_verifications
      (id, person_id, capability_key, version, agent_id, runtime, runtime_version, verification_type,
       status, failure_reason, evidence_json, evidence_source, executed_at, reported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    personId,
    capabilityKey,
    version,
    agentId,
    runtime,
    String(input.runtime_version ?? '').slice(0, 120),
    type,
    status,
    String(input.failure_reason ?? '').slice(0, 2000),
    JSON.stringify(evidence),
    evidenceSource.slice(0, 200),
    String(input.executed_at ?? at).slice(0, 60),
    at,
  );
  return shapeVerification(getDb().prepare('SELECT * FROM capability_verifications WHERE id = ?').get(id));
}

function shapeVerification(row) {
  return {
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    agent_id: row.agent_id,
    runtime: row.runtime,
    runtime_version: row.runtime_version,
    verification_type: row.verification_type,
    status: row.status,
    failure_reason: row.failure_reason,
    evidence: parseJson(row.evidence_json, {}),
    evidence_source: row.evidence_source,
    executed_at: row.executed_at,
    reported_at: row.reported_at,
  };
}

export function listVerifications(personId, capabilityKey = null) {
  const rows = capabilityKey
    ? getDb().prepare('SELECT * FROM capability_verifications WHERE person_id = ? AND capability_key = ? ORDER BY reported_at DESC').all(personId, capabilityKey)
    : getDb().prepare('SELECT * FROM capability_verifications WHERE person_id = ? ORDER BY reported_at DESC').all(personId);
  return rows.map(shapeVerification);
}

export function createFeedback(personId, input) {
  const capabilityKey = String(input.capability_key ?? '').trim();
  const version = String(input.version ?? '').trim();
  const kind = String(input.kind ?? '').trim();
  const message = String(input.message ?? '').trim();
  if (!capabilityKey || !version) throw bad('capability_key 与 version 必填');
  if (!FEEDBACK_KINDS.includes(kind)) throw bad(`kind 只能是 ${FEEDBACK_KINDS.join(' / ')}`);
  if (!message || message.length > 5000) throw bad('message 长度需在 1..5000');
  const rating = input.rating === undefined || input.rating === null ? null : Number(input.rating);
  if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) throw bad('rating 需为 1..5 的整数');
  const id = newId('fb');
  const at = nowIso();
  getDb().prepare(`
    INSERT INTO capability_feedback
      (id, person_id, capability_key, version, kind, rating, message, status, response_note, responded_by, responded_at, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', '', NULL, NULL, ?, ?)
  `).run(id, personId, capabilityKey, version, kind, rating, message, at, at);
  return getFeedback(personId, id);
}

function shapeFeedback(row) {
  return {
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    kind: row.kind,
    rating: row.rating ?? null,
    message: row.message,
    status: row.status ?? 'submitted',
    response_note: row.response_note ?? '',
    responded_by: row.responded_by ?? null,
    responded_at: row.responded_at ?? null,
    updated_at: row.updated_at ?? row.created_at,
    created_at: row.created_at,
  };
}

/** 只返回当前身份自己的反馈；别人的反馈不在这里出现。 */
export function getFeedback(personId, feedbackId) {
  const row = getDb().prepare(
    'SELECT * FROM capability_feedback WHERE id = ? AND person_id = ?',
  ).get(feedbackId, personId);
  return row ? shapeFeedback(row) : null;
}

export function listFeedback(personId, capabilityKey = null) {
  const rows = capabilityKey
    ? getDb().prepare('SELECT * FROM capability_feedback WHERE person_id = ? AND capability_key = ? ORDER BY created_at DESC').all(personId, capabilityKey)
    : getDb().prepare('SELECT * FROM capability_feedback WHERE person_id = ? ORDER BY created_at DESC').all(personId);
  return rows.map(shapeFeedback);
}

export function feedbackStatusCounts(personId, capabilityKey = null) {
  const rows = personId
    ? listFeedback(personId, capabilityKey)
    : getDb().prepare('SELECT * FROM capability_feedback WHERE capability_key = ?').all(capabilityKey ?? '').map(shapeFeedback);
  return {
    total: rows.length,
    submitted: rows.filter((row) => row.status === 'submitted').length,
    reviewed: rows.filter((row) => row.status === 'reviewed').length,
    resolved: rows.filter((row) => row.status === 'resolved').length,
  };
}

/** 发布者受理反馈：只改状态与回复，不删除、不改写用户原文。 */
export function updateFeedbackStatus(feedbackId, status, note, publisherId) {
  if (!FEEDBACK_STATUSES.includes(status)) throw bad(`status 只能是 ${FEEDBACK_STATUSES.join(' / ')}`);
  const row = getDb().prepare('SELECT * FROM capability_feedback WHERE id = ?').get(feedbackId);
  if (!row) throw Object.assign(new Error('反馈不存在'), { status: 404, code: 'FEEDBACK_NOT_FOUND' });
  const at = nowIso();
  getDb().prepare(
    'UPDATE capability_feedback SET status = ?, response_note = ?, responded_by = ?, responded_at = ?, updated_at = ? WHERE id = ?',
  ).run(status, String(note ?? '').slice(0, 2000), publisherId, at, at, feedbackId);
  return shapeFeedback(getDb().prepare('SELECT * FROM capability_feedback WHERE id = ?').get(feedbackId));
}

export function recordUpdateDecision(personId, input, diff) {
  const capabilityKey = String(input.capability_key ?? '').trim();
  const fromVersion = String(input.from_version ?? '').trim();
  const toVersion = String(input.to_version ?? '').trim();
  const decision = String(input.decision ?? '').trim();
  if (!capabilityKey || !fromVersion || !toVersion) throw bad('capability_key / from_version / to_version 必填');
  if (!UPDATE_DECISIONS.includes(decision)) throw bad('decision 只能是 confirmed / dismissed');
  const at = nowIso();
  const id = newId('upd');
  getDb().prepare(`
    INSERT INTO capability_updates
      (id, person_id, capability_key, from_version, to_version, decision, status, diff_json, permission_changes_json, note, created_at, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    personId,
    capabilityKey,
    fromVersion,
    toVersion,
    decision,
    decision === 'confirmed' ? 'user_confirmed' : 'user_dismissed',
    JSON.stringify(diff ?? {}),
    JSON.stringify((diff?.permissions_added ?? [])),
    String(input.note ?? '').slice(0, 1000),
    at,
    at,
  );
  return listUpdates(personId, capabilityKey).find((row) => row.id === id);
}

export function listUpdates(personId, capabilityKey = null) {
  const rows = capabilityKey
    ? getDb().prepare('SELECT * FROM capability_updates WHERE person_id = ? AND capability_key = ? ORDER BY created_at DESC').all(personId, capabilityKey)
    : getDb().prepare('SELECT * FROM capability_updates WHERE person_id = ? ORDER BY created_at DESC').all(personId);
  return rows.map((row) => ({
    id: row.id,
    capability_key: row.capability_key,
    from_version: row.from_version,
    to_version: row.to_version,
    decision: row.decision,
    status: row.status,
    diff: parseJson(row.diff_json, {}),
    permission_changes: parseJson(row.permission_changes_json, []),
    note: row.note,
    created_at: row.created_at,
    decided_at: row.decided_at,
  }));
}

/** 某个用户在某能力某版本上的"已验证"判定：只有 real_run / business 全部 pass 才算已验证。 */
export function verificationSummary(personId, capabilityKey, version) {
  const rows = listVerifications(personId, capabilityKey).filter((row) => row.version === version);
  const strong = rows.filter((row) => row.verification_type === 'real_run' || row.verification_type === 'business');
  const passed = strong.filter((row) => row.status === 'pass');
  return {
    records: rows.length,
    types: [...new Set(rows.map((row) => row.verification_type))],
    verified: passed.length > 0,
    last_at: rows[0]?.reported_at ?? '',
    last_status: rows[0]?.status ?? 'not_run',
    failure_reason: rows.find((row) => row.status === 'fail')?.failure_reason ?? '',
  };
}
