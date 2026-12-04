import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { sha256 } from './auth.mjs';
import { listCapabilities, getCapability } from './capabilities.mjs';
import {
  getKnowledgeDoc,
  listKnowledgeCollections,
  listKnowledgeDocs,
  searchKnowledge,
} from './knowledge.mjs';
import {
  distinctAgents,
  getDb,
  getResult,
  listResults,
  memoryRead,
  memoryWrite,
  resultStats,
} from './store.mjs';
import { issueToken, listAudit, listTokens, recordAudit, revokeToken } from './tokens.mjs';
import {
  acquireCapability,
  createExperience,
  getDecision,
  initAssets,
  listAcquisitions,
  listDecisionHistory,
  listDecisionsFor,
  listExperiences,
  releaseCapability,
  setDecision,
} from './assets.mjs';
import { SESSION_COOKIE, createSession, destroySession, initSessions, listSessions, lookupSession } from './sessions.mjs';
import { completeUpload, getUpload, initUpload, writeUploadChunk } from './uploads.mjs';
import { resolveArtifactPath } from './safe-paths.mjs';
import { redactSecrets } from './redact.mjs';

initSessions();
initAssets();

const DECISIONS = ['accepted', 'rejected', 'pending'];

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const raw = part.slice(index + 1).trim();
    try {
      out[part.slice(0, index).trim()] = decodeURIComponent(raw);
    } catch {
      throw fail(400, 'COOKIE_INVALID', 'Cookie 编码非法');
    }
  }
  return out;
}

function fail(status, code, message, detail) {
  const body = { error: { code, message } };
  if (detail !== undefined) body.error.detail = detail;
  const err = new Error(message);
  err.status = status;
  err.body = body;
  return err;
}

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function memoryShape(row) {
  if (!row) return null;
  let value = row.value;
  let tags = [];
  try {
    const parsed = JSON.parse(row.value);
    if (parsed && typeof parsed === 'object' && typeof parsed.value === 'string') {
      value = parsed.value;
      tags = Array.isArray(parsed.tags) ? parsed.tags : [];
    }
  } catch {
    // 普通字符串记忆
  }
  return { key: row.key, value, tags, updated_at: row.updated_at, chars: [...String(value)].length };
}

function identityOf(person, scopes = person.scopes) {
  return { id: person.id, name: person.name, team: person.team, scopes };
}

function safeArtifactPath(result, artifact) {
  if (!artifact?.path) return null;
  try {
    return resolveArtifactPath(result.person_id, result.run_id, artifact.path);
  } catch {
    return null;
  }
}

function mimeFor(name) {
  const ext = path.extname(String(name)).toLowerCase();
  if (ext === '.md' || ext === '.txt' || ext === '.json' || ext === '.csv') return 'text/plain; charset=utf-8';
  if (ext === '.html') return 'text/plain; charset=utf-8';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

function buildChecklistItems(text) {
  const items = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]\s*)?(?:\[[ xX]\]\s*)?(\d+[.、)]\s*)?(.{4,})\s*$/);
    if (!match) continue;
    const content = match[2].trim();
    if (!content || /^#+/.test(content)) continue;
    items.push({ text: content, checked: /\[[xX]\]/.test(line) });
  }
  return items;
}

/**
 * /api/v1 —— 浏览器会话接口。
 * 所有敏感判断都在服务端：会话→token→person，每次请求回查 token 是否被撤销/过期。
 */
export function mountApiV1(app, { peopleById, toolRegistry, mcpUrl }) {
  const loginAttempts = new Map();
  // 真实浏览器登录失败才需要收紧；自动化测试可用环境变量提高上限，避免把测试自身限流。
  const LOGIN_LIMIT = Number(process.env.CAPCLOUD_LOGIN_LIMIT || 10);
  const PEOPLE = [...peopleById.values()];
  const KNOWN_SCOPES = new Set(PEOPLE.flatMap((person) => person.scopes));
  // 浏览器身份页/Token 管理/审计不是普通 Agent 能力：要求当前 Token 具备全部业务 scope，
  // 这样 memory:read 这类低权限 Token 不能借用户身份管理或重签 Token。
  const TOKEN_ADMIN_SCOPES = [
    'memory:read',
    'memory:write',
    'knowledge:read',
    'skill:read',
    'result:sync',
    'result:read',
  ];

  function throttleLogin(ip) {
    const now = Date.now();
    const entry = loginAttempts.get(ip);
    if (!entry || entry.resetAt <= now) {
      loginAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
      return;
    }
    entry.count += 1;
    if (entry.count > LOGIN_LIMIT) throw fail(429, 'LOGIN_RATE_LIMITED', '登录尝试过于频繁，请 1 分钟后重试');
  }

  function webAuth(req, res, next) {
    const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = lookupSession(sid);
    if (!session) {
      return res.status(401).json({ error: { code: 'SESSION_INVALID', message: '会话不存在或已失效，请重新使用 Token 登录' } });
    }
    const person = peopleById.get(session.personId);
    if (!person) {
      destroySession(session.sessionId);
      return res.status(401).json({ error: { code: 'SESSION_INVALID', message: '身份已不存在' } });
    }
    req.session = session;
    req.person = person;
    req.scopes = session.scopes;
    next();
  }

  function requireScope(scope) {
    return (req, res, next) => {
      if (!req.scopes?.includes(scope)) {
        return res.status(403).json({ error: { code: 'SCOPE_DENIED', message: `当前 Token 缺少权限：${scope}`, detail: { required: scope, granted: req.scopes } } });
      }
      next();
    };
  }

  function requireTokenAdmin(req, res, next) {
    const missing = TOKEN_ADMIN_SCOPES.filter((scope) => !req.scopes?.includes(scope));
    if (missing.length > 0) {
      return res.status(403).json({
        error: {
          code: 'TOKEN_ADMIN_SCOPE_REQUIRED',
          message: '当前 Token 权限不足以管理身份、Token 或审计',
          detail: { required: TOKEN_ADMIN_SCOPES, missing, granted: req.scopes },
        },
      });
    }
    next();
  }

  function capabilityOr404(person, name, skill = '') {
    try {
      return getCapability(person, name, skill);
    } catch {
      throw fail(404, 'CAPABILITY_NOT_FOUND', '能力包或技能不存在');
    }
  }

  // CSRF：SameSite=Strict + 自定义头 + 同源校验；缺一不可的写请求直接拒绝。
  function csrf(req, res, next) {
    if (!req.headers['x-system8-request']) {
      return res.status(403).json({ error: { code: 'CSRF_REJECTED', message: '缺少 X-System8-Request 请求头' } });
    }
    const origin = req.headers.origin;
    if (origin) {
      try {
        const host = new URL(origin).host;
        if (host !== req.headers.host) {
          return res.status(403).json({ error: { code: 'ORIGIN_REJECTED', message: '请求来源与当前服务不一致' } });
        }
      } catch {
        return res.status(403).json({ error: { code: 'ORIGIN_REJECTED', message: '非法 Origin' } });
      }
    }
    next();
  }

  const api = express.Router();
  api.use(express.json({ limit: '2mb' }));

  // ---------- 会话 ----------
  api.post('/session', wrap((req, res) => {
    throttleLogin(req.ip ?? 'unknown');
    const token = String(req.body?.token ?? '').trim();
    if (!token) throw fail(400, 'TOKEN_REQUIRED', '请提供 Token');
    const session = createSession(token, { userAgent: req.headers['user-agent'] });
    if (!session) throw fail(401, 'TOKEN_INVALID', 'Token 无效、已撤销或已过期');
    const person = peopleById.get(session.personId);
    if (!person) throw fail(401, 'TOKEN_INVALID', 'Token 绑定的身份不存在');
    recordAudit(person.id, session.tokenId, 'web.login', true, 'browser session');
    res.cookie(SESSION_COOKIE, session.id, {
      httpOnly: true,
      sameSite: 'strict',
      secure: false,
      path: '/',
      maxAge: 1000 * 60 * 60 * 8,
    });
    res.json({ data: { identity: identityOf(person, session.scopes), session: { expires_at: session.expiresAt, token_label: session.tokenLabel } } });
  }));

  api.use(webAuth);

  api.get('/session', wrap((req, res) => {
    res.json({
      data: {
        identity: identityOf(req.person, req.scopes),
        session: {
          expires_at: req.session.expiresAt,
          token_id: req.session.tokenId,
          token_label: req.session.tokenLabel,
          token_expires_at: req.session.tokenExpiresAt,
          scopes: req.scopes,
        },
      },
    });
  }));

  api.delete('/session', csrf, wrap((req, res) => {
    recordAudit(req.person.id, req.session.tokenId, 'web.logout', true, '');
    destroySession(req.session.sessionId);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ data: { logged_out: true } });
  }));

  api.get('/sessions', requireTokenAdmin, wrap((req, res) => {
    res.json({
      data: listSessions(req.person.id).map((row) => ({
        id: row.id,
        token_id: row.token_id,
        current: row.id === req.session.sessionId,
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        expires_at: row.expires_at,
        user_agent: row.user_agent,
      })),
    });
  }));

  api.delete('/sessions/:id', requireTokenAdmin, csrf, wrap((req, res) => {
    const target = listSessions(req.person.id).find((row) => row.id === req.params.id);
    if (!target) throw fail(404, 'SESSION_NOT_FOUND', '会话不存在');
    destroySession(target.id);
    res.json({ data: { revoked: target.id } });
  }));

  // ---------- 工作台 ----------
  api.get('/overview', requireScope('result:read'), wrap((req, res) => {
    const person = req.person;
    const packs = listCapabilities(person);
    const acquisitions = listAcquisitions(person.id).filter((row) => packs.some((pack) => pack.name === row.pack_name));
    const docs = listKnowledgeDocs(person);
    const stats = resultStats(person);
    const agents = distinctAgents(person);
    const tokens = listTokens().filter((row) => row.person_id === person.id);
    const active = tokens.filter((row) => !row.revoked_at && new Date(row.expires_at).getTime() > Date.now());
    const expiring = active.filter((row) => new Date(row.expires_at).getTime() - Date.now() < 7 * 24 * 3600 * 1000);
    const ownerRows = listResults(person, { limit: 100 }).items;
    const decisions = listDecisionsFor(ownerRows);
    const undecided = ownerRows.filter((row) => row.person_id === person.id && !decisions.has(row.id) && (row.acceptance?.status === 'pass'));
    const audit = listAudit(200).filter((row) => row.person_id === person.id).slice(0, 8);

    const now = Date.now();
    const lastSyncAge = stats.last_sync_at ? Math.floor((now - new Date(stats.last_sync_at).getTime()) / 3600_000) : null;

    res.json({
      data: {
        identity: identityOf(person, req.scopes),
        session: { expires_at: req.session.expiresAt, token_expires_at: req.session.tokenExpiresAt, token_label: req.session.tokenLabel },
        capabilities: {
          visible: packs.length,
          acquired: acquisitions.length,
          skills: packs.reduce((sum, pack) => sum + (pack.skills?.length ?? 0), 0),
        },
        knowledge: { docs: docs.length, collections: listKnowledgeCollections(person).length },
        results: { ...stats, undecided: undecided.length },
        agents,
        tokens: { active: active.length, expiring_7d: expiring.length },
        signals: {
          last_sync_age_hours: lastSyncAge,
          token_expires_at: req.session.tokenExpiresAt,
          undecided: undecided.map((row) => ({ id: row.id, run_id: row.run_id, task: row.task, acceptance: row.acceptance?.status ?? 'not_run' })),
        },
        audit,
      },
    });
  }));

  // ---------- 能力中台 ----------
  api.get('/capabilities', requireScope('skill:read'), wrap((req, res) => {
    const packs = listCapabilities(req.person);
    const acquisitions = new Map(listAcquisitions(req.person.id).map((row) => [row.pack_name, row]));
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const items = packs
      .filter((pack) => {
        if (!q) return true;
        return `${pack.name} ${pack.description} ${(pack.skills ?? []).map((s) => s.name + s.title).join(' ')}`.toLowerCase().includes(q);
      })
      .map((pack) => ({
        ...pack,
        skill_count: pack.skills?.length ?? 0,
        acquired: acquisitions.get(pack.name) ?? null,
      }));
    res.json({ data: { total: items.length, items } });
  }));

  api.get('/capabilities/:name', requireScope('skill:read'), wrap((req, res) => {
    const pack = capabilityOr404(req.person, req.params.name, '');
    const acquisition = listAcquisitions(req.person.id).find((row) => row.pack_name === pack.name) ?? null;
    res.json({
      data: {
        ...pack,
        status: {
          published: true,
          acquired: acquisition,
          installed: null,
          verified: null,
          note: '安装与验证需要本地 Agent 回传证据；当前没有回传通道，故不显示已安装/已验证。',
        },
        version_history: [{
          version: pack.version,
          source: 'capabilities/' + pack.name + '/manifest.json',
          published_at: null,
          note: '本地能力包目录为唯一版本来源；无历史版本记录。',
        }],
      },
    });
  }));

  api.get('/capabilities/:name/skills/:skill', requireScope('skill:read'), wrap((req, res) => {
    const pack = capabilityOr404(req.person, req.params.name, req.params.skill);
    res.json({ data: pack.skill });
  }));

  api.post('/capabilities/:name/acquire', requireScope('skill:read'), csrf, wrap((req, res) => {
    const pack = capabilityOr404(req.person, req.params.name, '');
    const record = acquireCapability(req.person.id, pack.name, pack.version, String(req.body?.note ?? '').slice(0, 500));
    recordAudit(req.person.id, req.session.tokenId, 'capability.acquire', true, `${pack.name}@${pack.version}`);
    res.json({ data: record });
  }));

  api.delete('/capabilities/:name/acquire', requireScope('skill:read'), csrf, wrap((req, res) => {
    const pack = capabilityOr404(req.person, req.params.name, '');
    const result = releaseCapability(req.person.id, pack.name);
    recordAudit(req.person.id, req.session.tokenId, 'capability.release', true, pack.name);
    res.json({ data: result });
  }));

  api.get('/skills', requireScope('skill:read'), wrap((req, res) => {
    const packs = listCapabilities(req.person);
    const items = [];
    for (const pack of packs) {
      for (const skill of pack.skills ?? []) {
        items.push({ ...skill, pack: pack.name, pack_version: pack.version });
      }
    }
    res.json({ data: { total: items.length, items } });
  }));

  api.get('/standards', requireScope('skill:read'), wrap((req, res) => {
    const packs = listCapabilities(req.person);
    const items = [];
    for (const pack of packs) {
      const detail = getCapability(req.person, pack.name, '');
      items.push({
        name: pack.name,
        version: pack.version,
        source: `capabilities/${pack.name}/checklists/acceptance.md`,
        items: buildChecklistItems(detail.checklist),
        raw: detail.checklist,
      });
    }
    res.json({ data: { total: items.length, items } });
  }));

  api.get('/knowledge/collections', requireScope('knowledge:read'), wrap((req, res) => {
    res.json({ data: { items: listKnowledgeCollections(req.person) } });
  }));

  api.get('/knowledge/documents', requireScope('knowledge:read'), wrap((req, res) => {
    const items = listKnowledgeDocs(req.person, { collection: req.query.collection });
    res.json({ data: { total: items.length, items } });
  }));

  api.get('/knowledge/search', requireScope('knowledge:read'), wrap((req, res) => {
    const query = String(req.query.q ?? '').trim();
    if (!query) throw fail(400, 'QUERY_REQUIRED', '请输入检索词');
    const result = searchKnowledge(req.person, query, {
      collection: String(req.query.collection ?? ''),
      mode: String(req.query.mode ?? 'hybrid'),
      page: Number(req.query.page ?? 1),
      page_size: Number(req.query.page_size ?? 8),
    });
    res.json({ data: result });
  }));

  api.get('/knowledge/documents/:docId', requireScope('knowledge:read'), wrap((req, res) => {
    const doc = getKnowledgeDoc(req.person, req.params.docId);
    if (!doc) throw fail(404, 'DOC_NOT_FOUND', '文档不存在或无权访问');
    res.json({ data: doc });
  }));

  api.get('/memory', requireScope('memory:read'), wrap((req, res) => {
    const rows = memoryRead(req.person.id);
    res.json({ data: { items: (rows ?? []).map(memoryShape) } });
  }));

  api.put('/memory/:key', requireScope('memory:write'), csrf, wrap((req, res) => {
    const key = String(req.params.key).trim();
    if (!key || [...key].length > 120) throw fail(400, 'KEY_INVALID', '记忆 key 长度需在 1..120');
    const value = String(req.body?.value ?? '');
    if (!value.trim()) throw fail(400, 'VALUE_REQUIRED', '记忆内容不能为空');
    if ([...value].length > 20000) throw fail(400, 'VALUE_TOO_LARGE', '记忆内容超过 20000 字符');
    const tags = Array.isArray(req.body?.tags) ? req.body.tags.map((tag) => String(tag).slice(0, 40)).slice(0, 10) : [];
    const payload = tags.length ? JSON.stringify({ value, tags }) : value;
    const result = memoryWrite(req.person.id, key, payload);
    recordAudit(req.person.id, req.session.tokenId, 'memory.write', true, key);
    res.json({ data: { ...result, tags } });
  }));

  api.delete('/memory/:key', requireScope('memory:write'), csrf, wrap((req, res) => {
    const key = String(req.params.key);
    const info = getDb().prepare('DELETE FROM memory WHERE person_id = ? AND key = ?').run(req.person.id, key);
    recordAudit(req.person.id, req.session.tokenId, 'memory.delete', true, key);
    res.json({ data: { key, removed: info.changes } });
  }));

  // ---------- 交付 ----------
  api.get('/results', requireScope('result:read'), wrap((req, res) => {
    const data = listResults(req.person, {
      query: req.query.q,
      acceptance: req.query.acceptance,
      visibility: req.query.visibility,
      limit: Number(req.query.limit ?? 60),
      offset: Number(req.query.offset ?? 0),
    });
    const decisions = listDecisionsFor(data.items);
    res.json({
      data: {
        ...data,
        items: data.items.map((row) => ({ ...row, decision: decisions.get(row.id) ? decisions.get(row.id).decision : null })),
      },
    });
  }));

  api.get('/results/:id', requireScope('result:read'), wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    const decision = getDecision(result.id, result.version);
    const decision_history = listDecisionHistory(result.id);
    let standard = null;
    if (result.capability_pack) {
      const packName = String(result.capability_pack).split('@')[0];
      try {
        const pack = getCapability(req.person, packName, '');
        standard = { name: pack.name, version: pack.version, items: buildChecklistItems(pack.checklist) };
      } catch {
        standard = null;
      }
    }
    res.json({ data: { ...result, decision, decision_history, standard } });
  }));

  api.get('/results/:id/verify', requireScope('result:read'), wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    const artifacts = Array.isArray(result.payload?.artifacts) ? result.payload.artifacts : [];
    const integrity = [];
    for (const artifact of artifacts) {
      const abs = safeArtifactPath(result, artifact);
      if (!abs || !fs.existsSync(abs)) {
        integrity.push({ name: artifact.name, status: 'fail', detail: '云端磁盘未找到该产物' });
        continue;
      }
      const actual = sha256(fs.readFileSync(abs));
      integrity.push({
        name: artifact.name,
        expected: artifact.sha256 ?? null,
        actual,
        status: artifact.sha256 ? (actual === artifact.sha256 ? 'pass' : 'fail') : 'not_run',
        detail: artifact.sha256 ? (actual === artifact.sha256 ? '落盘文件与记录哈希一致' : '哈希不一致') : '该产物没有记录哈希，无法校验完整性',
      });
    }
    const decision = getDecision(result.id, result.version);
    const acceptance = result.payload?.acceptance?.status ?? 'not_run';
    const sourceIdentityMatches = result.payload?.person_id === result.person_id;
    const sourceAgent = String(result.payload?.agent ?? '').trim();
    const sourceExecution = String(result.payload?.provenance?.execution_id ?? result.payload?.execution_id ?? '').trim();
    const sourceStatus = sourceIdentityMatches ? 'insufficient' : 'fail';
    const integrityFailed = integrity.some((item) => item.status === 'fail');
    const integrityInsufficient = integrity.some((item) => item.status === 'not_run');
    const integrityStatus = !integrity.length ? 'not_run' : (integrityFailed ? 'fail' : (integrityInsufficient ? 'insufficient' : 'pass'));
    const checks = [
      {
        key: 'received',
        label: '云端已接收',
        status: 'pass',
        detail: `${result.artifact_count} 个产物已入库，创建于 ${result.created_at}`,
      },
      {
        key: 'integrity',
        label: '文件完整性',
        status: integrityStatus,
        detail: `${integrity.filter((item) => item.status === 'pass').length}/${integrity.length} 个产物哈希核对通过`,
      },
      {
        key: 'source',
        label: '来源身份',
        status: sourceStatus,
        detail: sourceIdentityMatches
          ? `提交身份与结果所有者一致（person_id=${result.person_id}，agent=${sourceAgent || '未记录'}）；${sourceExecution ? `执行引用=${sourceExecution}` : '没有执行记录或签名'}，不足以判定来源可信`
          : `结果包记录 person_id=${result.payload?.person_id ?? 'missing'}，与结果所有者 ${result.person_id} 不一致`,
      },
      {
        key: 'standard',
        label: '质量标准',
        status: acceptance === 'fail' ? 'fail' : acceptance === 'pass' ? 'insufficient' : 'not_run',
        detail: `Agent 自报验收：${acceptance}${result.payload?.acceptance?.checklist?.length ? `，${result.payload.acceptance.checklist.length} 项清单` : ''}；没有独立的逐项执行证据，不能把自报 pass 当作质量通过`,
      },
      {
        key: 'decision',
        label: '接受决定',
        status: decision ? (decision.decision === 'accepted' ? 'pass' : decision.decision === 'rejected' ? 'fail' : 'not_run') : 'not_run',
        detail: decision ? `${decision.decision} by ${decision.decided_by} @ ${decision.decided_at}` : '尚未做出接受决定',
      },
      {
        key: 'goal',
        label: '业务目标达成',
        status: 'not_run',
        detail: '当前结果模型没有业务目标字段；需要 Agent 回传目标与达成证据后才能判定',
      },
    ];
    const verifiedAt = new Date().toISOString();
    recordAudit(req.person.id, req.session.tokenId, 'result.verify', true, `${result.run_id}@${result.version.slice(0, 12)} source=${sourceStatus} integrity=${integrityStatus}`);
    res.json({ data: { result_id: result.id, result_version: result.version, artifact_manifest_sha256: result.artifact_manifest_sha256, verified_at: verifiedAt, checks, integrity, artifacts } });
  }));

  api.get('/results/:id/artifacts/:index', requireScope('result:read'), wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    const artifacts = result.payload?.artifacts ?? [];
    const index = Number(req.params.index);
    const artifact = Number.isInteger(index) ? artifacts[index] : null;
    if (!artifact) throw fail(404, 'ARTIFACT_NOT_FOUND', '产物不存在');
    const abs = safeArtifactPath(result, artifact);
    if (!abs || !fs.existsSync(abs)) throw fail(404, 'ARTIFACT_MISSING', '产物文件不在云端磁盘');
    const download = req.query.download === '1';
    res.setHeader('Content-Type', mimeFor(artifact.name));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(path.basename(artifact.name))}"`,
    );
    fs.createReadStream(abs).pipe(res);
  }));

  api.post('/results/:id/decision', requireScope('result:sync'), csrf, wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    const decision = String(req.body?.decision ?? '');
    if (!DECISIONS.includes(decision)) throw fail(400, 'DECISION_INVALID', 'decision 只能是 accepted / rejected / pending');
    const canDecide = result.person_id === req.person.id
      || (result.visibility === 'team' && result.team === req.person.team);
    if (!canDecide) throw fail(403, 'DECISION_NOT_ALLOWED', '只有交付人或同团队身份可以做出接受决定');
    const saved = setDecision(
      result.id,
      decision,
      String(req.body?.note ?? '').slice(0, 1000),
      req.person.id,
      result.version,
      result.artifact_manifest_sha256,
      result.visibility,
    );
    recordAudit(req.person.id, req.session.tokenId, 'result.decision', true, `${result.run_id}@${result.version.slice(0, 12)} -> ${decision}`);
    res.json({ data: saved });
  }));

  api.post('/results/:id/share', requireScope('result:sync'), csrf, wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    if (result.person_id !== req.person.id) throw fail(403, 'SHARE_NOT_OWNER', '只有交付人可以改变共享范围');
    const visibility = String(req.body?.visibility ?? '');
    if (!['private', 'team', 'company'].includes(visibility)) throw fail(400, 'VISIBILITY_INVALID', 'visibility 只能是 private / team / company');
    const payload = { ...result.payload, visibility };
    getDb().prepare('UPDATE results SET visibility = ?, payload = ? WHERE id = ?')
      .run(visibility, JSON.stringify(payload), result.id);
    recordAudit(req.person.id, req.session.tokenId, 'result.share', true, `${result.run_id} -> ${visibility}`);
    res.json({ data: { id: result.id, visibility } });
  }));

  // ---------- 经验 ----------
  api.get('/experiences', requireScope('result:read'), wrap((req, res) => {
    res.json({ data: { items: listExperiences(req.person) } });
  }));

  api.post('/results/:id/experience', requireScope('result:sync'), csrf, wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    const title = String(req.body?.title ?? '').trim();
    const lesson = String(req.body?.lesson ?? '').trim();
    if (!title || title.length > 120) throw fail(400, 'TITLE_INVALID', '标题长度 1..120');
    if (!lesson) throw fail(400, 'LESSON_REQUIRED', '经验内容不能为空');
    const visibility = String(req.body?.visibility ?? 'private');
    if (!['private', 'team', 'company'].includes(visibility)) throw fail(400, 'VISIBILITY_INVALID', 'visibility 不合法');
    const experience = createExperience({
      resultId: result.id,
      personId: req.person.id,
      team: req.person.team,
      visibility,
      title,
      lesson,
      tags: Array.isArray(req.body?.tags) ? req.body.tags.slice(0, 10).map((tag) => String(tag).slice(0, 40)) : [],
    });
    recordAudit(req.person.id, req.session.tokenId, 'experience.create', true, title);
    res.json({ data: experience });
  }));

  // ---------- 上传（浏览器会话） ----------
  api.post('/uploads/init', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = initUpload(req.person, req.body ?? {});
    res.status(outcome.status).json(outcome.json);
  }));

  api.put('/uploads/:uploadId/files/:fileId', requireScope('result:sync'), csrf, express.raw({ type: 'application/octet-stream', limit: '50mb' }), wrap((req, res) => {
    const outcome = writeUploadChunk(req.person, req.params.uploadId, req.params.fileId, req.body, req.query.offset);
    res.status(outcome.status).json(outcome.json);
  }));

  api.get('/uploads/:uploadId', requireScope('result:sync'), wrap((req, res) => {
    const outcome = getUpload(req.person, req.params.uploadId);
    res.status(outcome.status).json(outcome.json);
  }));

  api.post('/uploads/:uploadId/complete', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = completeUpload(req.person, req.params.uploadId, req.session.tokenId);
    res.status(outcome.status).json(outcome.json);
  }));

  // ---------- Token / 权限 ----------
  api.get('/tokens', requireTokenAdmin, wrap((req, res) => {
    const items = listTokens()
      .filter((row) => row.person_id === req.person.id)
      .map((row) => ({
        id: row.id,
        label: row.label,
        scopes: JSON.parse(row.scopes),
        created_at: row.created_at,
        expires_at: row.expires_at,
        revoked_at: row.revoked_at,
        last_used_at: row.last_used_at,
        use_count: row.use_count,
        failed_count: row.failed_count,
        current: row.id === req.session.tokenId,
      }));
    res.json({ data: { items } });
  }));

  api.post('/tokens', requireTokenAdmin, csrf, wrap((req, res) => {
    const label = String(req.body?.label ?? '').trim();
    if (!label || label.length > 80) throw fail(400, 'LABEL_INVALID', 'Token 名称长度 1..80');
    if (!Array.isArray(req.body?.scopes)) throw fail(400, 'SCOPES_INVALID', 'scopes 必须是数组');
    const requested = req.body.scopes;
    if (requested.length === 0) throw fail(400, 'SCOPES_INVALID', '至少选择一个权限');
    if (requested.some((scope) => typeof scope !== 'string')) throw fail(400, 'SCOPES_INVALID', 'scope 必须是字符串');
    if (new Set(requested).size !== requested.length) throw fail(400, 'SCOPES_INVALID', 'scope 不能重复');
    const unknown = requested.filter((scope) => !KNOWN_SCOPES.has(scope));
    if (unknown.length > 0) throw fail(400, 'UNKNOWN_SCOPE', '存在未知权限', { unknown });
    const notOwned = requested.filter((scope) => !req.person.scopes.includes(scope));
    if (notOwned.length > 0) throw fail(403, 'SCOPE_NOT_OWNED', '不能申请当前身份不具备的权限', { notOwned });
    // 必须从“当前 Token 实际拥有的 scope”取交集，不能使用 person 的最大权限。
    const escalation = requested.filter((scope) => !req.scopes.includes(scope));
    if (escalation.length > 0) throw fail(403, 'SCOPE_ESCALATION', '低权限 Token 不能签发更高权限', { requested, granted: req.scopes });
    const scopes = [...requested];
    const ttlDays = Number(req.body?.ttl_days ?? 30);
    if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 90) throw fail(400, 'TTL_INVALID', 'ttl_days 需为 1..90 的整数');
    const issued = issueToken(req.person.id, label, scopes, ttlDays);
    recordAudit(req.person.id, req.session.tokenId, 'token.issue', true, `${label} ${scopes.join(',')}`);
    // 明文 token 只在此响应出现一次，不写日志、不写数据库。
    res.status(201).json({ data: { ...issued, warning: '该 Token 只显示这一次，请立即交给本地 Agent 配置。' } });
  }));

  api.post('/tokens/:id/revoke', requireTokenAdmin, csrf, wrap((req, res) => {
    const owned = listTokens().find((row) => row.id === req.params.id && row.person_id === req.person.id);
    if (!owned) throw fail(404, 'TOKEN_NOT_FOUND', 'Token 不存在或不属于当前身份');
    if (owned.revoked_at) throw fail(409, 'TOKEN_ALREADY_REVOKED', 'Token 已撤销');
    const result = revokeToken(owned.id);
    recordAudit(req.person.id, req.session.tokenId, 'token.revoke', true, owned.label);
    res.json({ data: { ...result, current_token: owned.id === req.session.tokenId } });
  }));

  api.get('/access-scope', requireTokenAdmin, wrap((req, res) => {
    const docs = listKnowledgeDocs(req.person);
    const byVisibility = docs.reduce((map, doc) => {
      map[doc.visibility] = (map[doc.visibility] ?? 0) + 1;
      return map;
    }, {});
    const results = listResults(req.person, { limit: 100 });
    res.json({
      data: {
        person: identityOf(req.person),
        scopes: req.scopes,
        knowledge: { docs: docs.length, collections: listKnowledgeCollections(req.person), by_visibility: byVisibility },
        results: {
          visible: results.total,
          owned: results.items.filter((row) => row.person_id === req.person.id).length,
          team: results.items.filter((row) => row.visibility === 'team').length,
          company: results.items.filter((row) => row.visibility === 'company').length,
        },
      },
    });
  }));

  api.get('/audit', requireTokenAdmin, wrap((req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 80), 1), 200);
    const items = listAudit(500).filter((row) => row.person_id === req.person.id).slice(0, limit);
    res.json({ data: { items } });
  }));

  // ---------- Agent 连接 ----------
  api.get('/agent', requireScope('result:read'), wrap((req, res) => {
    const stats = resultStats(req.person);
    res.json({
      data: {
        identity: identityOf(req.person, req.scopes),
        endpoint: { url: mcpUrl, transport: 'streamable-http', auth: 'Bearer token', protocol: 'MCP JSON-RPC 2.0' },
        scopes: req.scopes,
        tools: toolRegistry.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          required_scope: tool.scope ?? null,
          granted: tool.scope ? req.scopes.includes(tool.scope) : true,
        })),
        runtimes: distinctAgents(req.person),
        last_sync_at: stats.last_sync_at,
        sessions: listSessions(req.person.id).map((row) => ({
          id: row.id,
          current: row.id === req.session.sessionId,
          created_at: row.created_at,
          last_seen_at: row.last_seen_at,
          user_agent: row.user_agent,
        })),
      },
    });
  }));

  api.post('/agent/diagnostics', requireScope('result:read'), csrf, wrap(async (req, res) => {
    const token = String(req.body?.token ?? '').trim();
    if (!token) {
      // 不带 token 的真实探测：MCP 端点应当以 401 拒绝匿名请求。
      const response = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'system8-probe', version: '0.1.0' } } }),
      });
      res.json({
        data: {
          mode: 'anonymous_probe',
          reachable: true,
          http_status: response.status,
          auth_enforced: response.status === 401,
          detail: response.status === 401 ? '匿名请求被 401 拒绝，端点存活且要求 Bearer Token' : `匿名请求返回 ${response.status}，请检查鉴权中间件`,
        },
      });
      return;
    }
    const client = new Client({ name: 'system8-diagnostics', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
        authProvider: { token: async () => token },
      }));
      const who = await client.callTool({ name: 'whoami', arguments: {} });
      const text = (who.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
      const listed = await client.listTools();
      const identity = JSON.parse(text);
      res.json({
        data: {
          mode: 'authenticated',
          connected: true,
          identity,
          tool_count: listed.tools.length,
          tools: listed.tools.map((tool) => tool.name),
        },
      });
    } catch (error) {
      res.json({
        data: {
          mode: 'authenticated',
          connected: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      await client.close().catch(() => {});
    }
  }));

  api.get('/meta', wrap((req, res) => {
    res.json({
      data: {
        service: 'capcloud',
        version: '0.3.0',
        api: 'v1',
        mcp_url: mcpUrl,
        session_ttl_hours: 8,
        scopes: req.scopes,
      },
    });
  }));

  app.use('/api/v1', api);

  app.use('/api/v1', (req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `接口不存在：${req.method} ${req.originalUrl}` } });
  });

  app.use('/api', (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.body) return res.status(error.status ?? 400).json(error.body);
    if (error?.code === 'PATH_REJECTED') {
      return res.status(400).json({ error: { code: 'PATH_REJECTED', message: redactSecrets(error.message) } });
    }
    const safeMessage = redactSecrets(error instanceof Error ? (error.stack || error.message) : String(error ?? 'internal error'));
    console.error('[capcloud] api error', safeMessage);
    return res.status(500).json({ error: { code: 'INTERNAL', message: redactSecrets(error instanceof Error ? error.message : 'internal error') } });
  });
}

export { parseCookies, SESSION_COOKIE };
