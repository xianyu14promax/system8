import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { sha256, verifyPassword } from './auth.mjs';
import { listCapabilities, getCapability } from './capabilities.mjs';
import {
  getKnowledgeDoc,
  listKnowledgeCollections,
  listKnowledgeDocs,
  searchKnowledge,
  setKnowledgeDocState,
} from './knowledge.mjs';
import {
  distinctAgents,
  getDb,
  getResult,
  listResults,
  memoryRead,
  memoryWrite,
  resultStats,
  syncResult,
} from './store.mjs';
import { issueToken, listAudit, listTokens, recordAudit, revokeToken } from './tokens.mjs';
import { emitEvent } from './events.mjs';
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
import { SESSION_COOKIE, createPasswordSession, createSession, destroySession, gcSessions, initSessions, listSessions, lookupSession } from './sessions.mjs';
import { setWorkspaceStatus } from './workspaces.mjs';
import { completeUpload, getUpload, initUpload, writeUploadChunk } from './uploads.mjs';
import { resolveArtifactPath } from './safe-paths.mjs';
import { redactSecrets } from './redact.mjs';
import { listCapabilityKeys, syncCapabilityRegistry, compareVersions, currentVersionOf } from './capability-catalog.mjs';
import { diffVersions } from './capability-catalog.mjs';
import {
  capabilityDetail,
  catalogFacets,
  catalogFor,
  myCapabilities,
  dependenciesFor,
  readSkillContent,
  updateCheckFor,
  verificationRecords,
  visibleCapabilityVersion,
} from './capability-service.mjs';
import {
  createFeedback,
  feedbackStatusCounts,
  getFeedback,
  listFeedback,
  listInstallations,
  listUpdates,
  listVerifications,
  recordUpdateDecision,
  reportInstallation,
  reportVerification,
  updateFeedbackStatus,
} from './capability-records.mjs';
import { createDraft,
  discardDraft,
  getDraftDetail,
  initPublisherSchema,
  lifecycleOf,
  listFeedbackForCapability,
  listPublisherCapabilities,
  publishDraft,
  publisherCapabilityDetail,
  setLifecycle,
  sourceForClone,
  updateDraft,
  validateDraft,
} from './capability-publisher.mjs';
import { mountWorkspaceRoutes } from './workspace-api.mjs';
import { mountAgentConnectRoutes } from './agent-connect-api.mjs';
import { mountGatewayRoutes } from './gateway-api.mjs';
import { mountEventReadRoutes } from './event-api.mjs';
import { mountMessageRoutes } from './message-api.mjs';
import { mountAgentMessageRoutes } from './agent-message-api.mjs';
import { mountPartyRoutes } from './parties.mjs';
import { mountChatRoutes, notifyDeliveryRejected } from './chat.mjs';
import { updateDeliveryCards, findDeliveryCardRows } from './chat-bridge.mjs';
import { mountThreadRoutes } from './threads.mjs';

initSessions();
initAssets();
initPublisherSchema();
syncCapabilityRegistry();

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
  return {
    key: row.key,
    value,
    tags,
    updated_at: row.updated_at,
    source_ref: row.source_ref ?? null,
    agent_id: row.agent_id ?? null,
    created_at: row.created_at ?? null,
    chars: [...String(value)].length,
  };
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

  // 发布者工作台：前端隐藏按钮只是体验，真正拒绝发生在服务端。
  function requirePublisher(req, res, next) {
    if (!req.scopes?.includes('capability:publish')) {
      return res.status(403).json({
        error: {
          code: 'PUBLISHER_SCOPE_REQUIRED',
          message: '只有具备 capability:publish 的发布者才能管理能力版本',
          detail: { required: 'capability:publish', granted: req.scopes },
        },
      });
    }
    next();
  }

  function capabilityOr404(person, name, skill = '') {    try {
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
    const username = String(req.body?.username ?? '').trim();
    const password = String(req.body?.password ?? '');

    let session;
    if (token) {
      session = createSession(token, { userAgent: req.headers['user-agent'] });
      if (!session) throw fail(401, 'TOKEN_INVALID', 'Token 无效、已撤销或已过期');
    } else if (username && password) {
      const person = PEOPLE.find((candidate) =>
        candidate.id.toLowerCase() === username.toLowerCase()
        || String(candidate.name ?? '').toLowerCase() === username.toLowerCase()
      );
      if (!person || !verifyPassword(person, password)) {
        throw fail(401, 'CREDENTIALS_INVALID', '账号或密码不正确');
      }
      // 先清掉过期的旧登录会话与遗留 token，再签发新会话，别让每次登录都留一条垃圾记录。
      gcSessions();
      session = createPasswordSession(person, { userAgent: req.headers['user-agent'] });
      if (!session) throw fail(500, 'SESSION_CREATE_FAILED', '无法建立会话');
    } else {
      throw fail(400, 'CREDENTIALS_REQUIRED', '请输入账号和密码');
    }

    const person = peopleById.get(session.personId);
    if (!person) throw fail(401, 'TOKEN_INVALID', 'Token 绑定的身份不存在');
    recordAudit(person.id, session.tokenId, 'web.login', true, token ? 'token session' : 'password session');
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
    // 账号密码登录的内部会话 token 不算用户管理的 Agent 令牌：不列入令牌清单，也不参与即将到期统计。
    const tokens = listTokens().filter((row) => row.person_id === person.id && row.label !== '账号密码登录');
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

  // ---------- 能力中台（P3 能力中心） ----------
  function apiError(error) {
    if (error?.body) return error;
    if (error?.status && error?.code) return fail(error.status, error.code, error.message, error.detail);
    return error;
  }

  api.get('/capabilities', requireScope('skill:read'), wrap((req, res) => {
    const data = catalogFor(req.person, {
      q: req.query.q,
      category: req.query.category,
      runtime: req.query.runtime,
      status: req.query.status,
      version: req.query.version,
      acquired: req.query.acquired,
    });
    res.json({ data: { ...data, facets: catalogFacets(req.person) } });
  }));

  // 必须注册在 /capabilities/:name 之前，否则 mine 会被当成能力名。
  api.get('/capabilities/mine', requireScope('skill:read'), wrap((req, res) => {
    res.json({ data: myCapabilities(req.person) });
  }));

  api.get('/verifications', requireScope('skill:read'), wrap((req, res) => {
    res.json({
      data: verificationRecords(req.person, {
        capability: req.query.capability ? String(req.query.capability) : null,
        version: req.query.version ? String(req.query.version) : null,
      }),
    });
  }));

  api.get('/capability-updates', requireScope('skill:read'), wrap((req, res) => {
    res.json({ data: { items: listUpdates(req.person.id) } });
  }));

  api.get('/capabilities/:name', requireScope('skill:read'), wrap((req, res) => {
    const detail = capabilityDetail(req.person, req.params.name, {
      version: req.query.version ? String(req.query.version) : null,
      runtime: req.query.runtime ? String(req.query.runtime) : null,
      runtimeVersion: req.query.runtime_version ? String(req.query.runtime_version) : null,
      os: req.query.os ? String(req.query.os) : null,
    });
    if (!detail) throw fail(404, 'CAPABILITY_NOT_FOUND', '能力不存在、版本不存在，或当前身份无权读取');
    res.json({ data: detail });
  }));

  api.get('/capabilities/:name/versions', requireScope('skill:read'), wrap((req, res) => {
    const detail = capabilityDetail(req.person, req.params.name, {});
    if (!detail) throw fail(404, 'CAPABILITY_NOT_FOUND', '能力不存在或无权读取');
    res.json({
      data: {
        capability_key: detail.capability_key,
        current_version: detail.current_version,
        items: detail.versions,
      },
    });
  }));

  api.get('/capabilities/:name/versions/:version', requireScope('skill:read'), wrap((req, res) => {
    const detail = capabilityDetail(req.person, req.params.name, { version: req.params.version });
    if (!detail) throw fail(404, 'CAPABILITY_VERSION_NOT_FOUND', '该版本不存在或无权读取');
    res.json({ data: detail });
  }));

  api.get('/capabilities/:name/versions/:version/diff', requireScope('skill:read'), wrap((req, res) => {
    const current = visibleCapabilityVersion(req.person, req.params.name, req.params.version);
    if (!current) throw fail(404, 'CAPABILITY_VERSION_NOT_FOUND', '该版本不存在或无权读取');
    const from = String(req.query.from ?? '').trim();
    if (!from) throw fail(400, 'FROM_REQUIRED', '请提供 from 版本');
    const diff = diffVersions(req.params.name, from, current.version);
    if (!diff) throw fail(404, 'VERSION_DIFF_UNAVAILABLE', '没有可比较的两个版本');
    res.json({ data: diff });
  }));

  api.get('/capabilities/:name/updates', requireScope('skill:read'), wrap((req, res) => {
    const update = updateCheckFor(req.person, req.params.name, req.query.from ? String(req.query.from) : null);
    if (!update) throw fail(404, 'UPDATE_CHECK_UNAVAILABLE', '能力不存在或没有可比较版本');
    res.json({
      data: {
        ...update,
        records: listUpdates(req.person.id, req.params.name),
        acquisition: listAcquisitions(req.person.id).find((row) => row.pack_name === req.params.name) ?? null,
        latest: currentVersionOf(req.params.name)?.version ?? null,
      },
    });
  }));

  api.post('/capabilities/:name/acquire', requireScope('skill:read'), csrf, wrap((req, res) => {
    const requested = String(req.body?.version ?? '').trim();
    const record = visibleCapabilityVersion(req.person, req.params.name, requested || null);
    if (!record) throw fail(404, 'CAPABILITY_VERSION_NOT_FOUND', '能力版本不存在或无权读取');
    if (record.content_conflict) throw fail(409, 'VERSION_CONTENT_CONFLICT', '该版本内容与已发布快照不一致，已暂停获取');
    if (lifecycleOf(req.params.name).state === 'unpublished') {
      throw fail(409, 'CAPABILITY_UNPUBLISHED', '该能力已下架，不能再获取；已获取记录与安装、验证历史仍然保留');
    }
    if (record.registry_status === 'deprecated') throw fail(409, 'VERSION_DEPRECATED', '该版本已停止推荐，不能新获取');
    const unmet = dependenciesFor(req.person, record).filter((dep) => dep.required && !dep.satisfied);
    if (unmet.length > 0) {
      throw fail(409, 'DEPENDENCY_UNSATISFIED', '依赖能力未满足，不能获取', unmet);
    }
    if ((record.required_permissions ?? []).length > 0 && req.body?.accept_permissions !== true) {
      throw fail(400, 'PERMISSION_ACK_REQUIRED', '获取前必须确认权限范围');
    }
    const note = String(req.body?.note ?? '').slice(0, 500);
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    let saved;
    try {
      saved = acquireCapability(
        req.person.id,
        req.params.name,
        record.version,
        note,
        { source: 'web', granted_permissions: record.required_permissions ?? [] },
      );
      emitEvent({
        eventType: 'capability.installed',
        workspaceId: '',
        recipient: { type: 'capability', id: req.params.name },
        sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
        correlationId: req.params.name,
        payload: {
          capability_key: req.params.name,
          version: record.version,
          actor: req.person.id,
          actor_name: req.person.name ?? req.person.id,
          before: null,
          after: {
            pack_name: saved.pack_name,
            version: saved.version,
            acquired_at: saved.acquired_at,
            status: saved.status,
            source: saved.source,
            granted_permissions: saved.granted_permissions,
          },
        },
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    recordAudit(req.person.id, req.session.tokenId, 'capability.acquire', true, `${req.params.name}@${record.version}`);
    res.json({
      data: {
        ...saved,
        content_hash: record.content_hash,
        dependencies: dependenciesFor(req.person, record),
        message: '已记录获取。安装仍需你自己的 Agent 在本地完成，并主动回报。',
      },
    });
  }));

  api.delete('/capabilities/:name/acquire', requireScope('skill:read'), csrf, wrap((req, res) => {
    if (!visibleCapabilityVersion(req.person, req.params.name, null)) {
      throw fail(404, 'CAPABILITY_NOT_FOUND', '能力不存在或无权读取');
    }
    const result = releaseCapability(req.person.id, req.params.name);
    if (!result.removed) throw fail(409, 'ACQUISITION_NOT_ACTIVE', '当前没有生效中的获取记录');
    recordAudit(req.person.id, req.session.tokenId, 'capability.release', true, req.params.name);
    res.json({ data: { ...result, message: '获取已撤销；本地已安装的副本不会被云端删除，需要你自己处理。' } });
  }));

  api.get('/capabilities/:name/installations', requireScope('skill:read'), wrap((req, res) => {
    res.json({ data: { items: listInstallations(req.person.id, req.params.name) } });
  }));

  api.post('/capabilities/:name/installations', requireScope('result:sync'), csrf, wrap((req, res) => {
    try {
      const saved = reportInstallation(
        req.person.id,
        { ...req.body, capability_key: req.params.name },
        { reportedByAgent: req.body?.reported_by_agent === true },
      );
      recordAudit(req.person.id, req.session.tokenId, 'capability.install_report', true, `${req.params.name}@${saved.version} ${saved.agent_id}`);
      res.status(201).json({
        data: { ...saved, note: saved.reported_by_agent ? '这是 Agent 主动回报的记录，不是云端控制的结果。' : '这是用户手动登记的记录，云端没有本地安装的直接证据。' },
      });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/capabilities/:name/verifications', requireScope('skill:read'), wrap((req, res) => {
    res.json({ data: { items: listVerifications(req.person.id, req.params.name) } });
  }));

  api.post('/capabilities/:name/verifications', requireScope('result:sync'), csrf, wrap((req, res) => {
    try {
      const saved = reportVerification(
        req.person.id,
        { ...req.body, capability_key: req.params.name },
        { reportedByAgent: req.body?.reported_by_agent === true },
      );
      recordAudit(req.person.id, req.session.tokenId, 'capability.verification_report', saved.status === 'pass', `${req.params.name}@${saved.version} ${saved.verification_type}=${saved.status}`);
      res.status(201).json({ data: saved });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/capabilities/:name/feedback', requireScope('skill:read'), wrap((req, res) => {
    res.json({ data: { items: listFeedback(req.person.id, req.params.name) } });
  }));

  api.post('/capabilities/:name/feedback', requireScope('result:sync'), csrf, wrap((req, res) => {
    const acquisition = listAcquisitions(req.person.id).find((row) => row.pack_name === req.params.name);
    if (!acquisition) throw fail(409, 'CAPABILITY_NOT_ACQUIRED', '请先获取该能力，再基于实际版本提交反馈');
    const requested = String(req.body?.version ?? '').trim();
    if (requested && requested !== acquisition.version) {
      throw fail(409, 'VERSION_NOT_ACQUIRED', `反馈版本 ${requested} 与已获取版本 ${acquisition.version} 不一致`);
    }
    try {
      const saved = createFeedback(req.person.id, {
        ...req.body,
        capability_key: req.params.name,
        version: acquisition.version,
      });
      recordAudit(req.person.id, req.session.tokenId, 'capability.feedback', true, `${req.params.name}@${saved.version} ${saved.kind}`);
      res.status(201).json({ data: saved });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/feedback', requireScope('skill:read'), wrap((req, res) => {
    const items = listFeedback(req.person.id).map((row) => ({
      ...row,
      capability_name: currentVersionOf(row.capability_key)?.name ?? row.capability_key,
    }));
    res.json({ data: { total: items.length, items, counts: feedbackStatusCounts(req.person.id) } });
  }));

  api.get('/feedback/:id', requireScope('skill:read'), wrap((req, res) => {
    const row = getFeedback(req.person.id, req.params.id);
    if (!row) throw fail(404, 'FEEDBACK_NOT_FOUND', '反馈不存在，或不属于当前身份');
    res.json({ data: { ...row, capability_name: currentVersionOf(row.capability_key)?.name ?? row.capability_key } });
  }));

  // ---------- 发布者工作台（P3.1） ----------
  api.get('/publisher/capabilities', requirePublisher, wrap((req, res) => {
    res.json({ data: listPublisherCapabilities() });
  }));

  api.get('/publisher/capabilities/:name', requirePublisher, wrap((req, res) => {
    try {
      res.json({ data: publisherCapabilityDetail(req.params.name) });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/publisher/capabilities/:name/source', requirePublisher, wrap((req, res) => {
    try {
      res.json({ data: sourceForClone(req.person, req.params.name, req.query.version ? String(req.query.version) : null) });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/publisher/capabilities/:name/feedback', requirePublisher, wrap((req, res) => {
    const data = listFeedbackForCapability(req.params.name);
    res.json({ data: { total: data.length, items: data, counts: feedbackStatusCounts(null, req.params.name) } });
  }));

  api.post('/publisher/capabilities/:name/drafts', requirePublisher, csrf, wrap((req, res) => {
    try {
      const draft = createDraft(req.person, { ...req.body, capability_key: req.params.name });
      recordAudit(req.person.id, req.session.tokenId, 'capability.draft.create', true, `${req.params.name}@${draft.version} ${draft.id}`);
      res.status(201).json({ data: draft });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.get('/publisher/drafts/:id', requirePublisher, wrap((req, res) => {
    try {
      res.json({ data: getDraftDetail(req.person, req.params.id) });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.put('/publisher/drafts/:id', requirePublisher, csrf, wrap((req, res) => {
    try {
      const draft = updateDraft(req.person, req.params.id, req.body ?? {});
      recordAudit(req.person.id, req.session.tokenId, 'capability.draft.update', true, `${draft.capability_key}@${draft.version} ${draft.id}`);
      res.json({ data: draft });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.delete('/publisher/drafts/:id', requirePublisher, csrf, wrap((req, res) => {
    try {
      const draft = discardDraft(req.person, req.params.id);
      recordAudit(req.person.id, req.session.tokenId, 'capability.draft.discard', true, `${draft.capability_key}@${draft.version} ${draft.id}`);
      res.json({ data: draft });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/publisher/drafts/:id/validate', requirePublisher, csrf, wrap((req, res) => {
    try {
      res.json({ data: validateDraft(req.person, req.params.id) });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/publisher/drafts/:id/publish', requirePublisher, csrf, wrap((req, res) => {
    try {
      const result = publishDraft(req.person, req.params.id, { acceptWarnings: req.body?.accept_warnings === true });
      recordAudit(req.person.id, req.session.tokenId, 'capability.publish', true, `${result.capability_key}@${result.version} ${result.content_hash}`);
      res.status(201).json({
        data: { ...result, message: '版本已发布并写入磁盘；已发布版本不可静默覆盖，后续修改必须新建版本。' },
      });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/publisher/capabilities/:name/unpublish', requirePublisher, csrf, wrap((req, res) => {
    try {
      const lifecycle = setLifecycle(req.person, req.params.name, 'unpublished', req.body?.reason);
      recordAudit(req.person.id, req.session.tokenId, 'capability.unpublish', true, `${req.params.name} ${String(req.body?.reason ?? '')}`);
      res.json({ data: { lifecycle, message: '已下架：禁止新获取；已获取、安装与验证历史不受影响。' } });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/publisher/capabilities/:name/republish', requirePublisher, csrf, wrap((req, res) => {
    try {
      const lifecycle = setLifecycle(req.person, req.params.name, 'published', req.body?.reason);
      recordAudit(req.person.id, req.session.tokenId, 'capability.republish', true, req.params.name);
      res.json({ data: { lifecycle, message: '已重新上架。' } });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/publisher/feedback/:id/status', requirePublisher, csrf, wrap((req, res) => {
    try {
      const updated = updateFeedbackStatus(req.params.id, String(req.body?.status ?? ''), req.body?.note, req.person.id);
      recordAudit(req.person.id, req.session.tokenId, 'capability.feedback.status', true, `${updated.id} ${updated.status}`);
      res.json({ data: updated });
    } catch (error) {
      throw apiError(error);
    }
  }));

  api.post('/capabilities/:name/update', requireScope('result:sync'), csrf, wrap((req, res) => {
    const acquisition = listAcquisitions(req.person.id).find((row) => row.pack_name === req.params.name);
    if (!acquisition) throw fail(409, 'CAPABILITY_NOT_ACQUIRED', '尚未获取该能力，不能执行更新');
    const requested = String(req.body?.to_version ?? '').trim();
    const target = visibleCapabilityVersion(req.person, req.params.name, requested || null);
    if (!target) throw fail(404, 'CAPABILITY_VERSION_NOT_FOUND', '目标版本不存在或无权读取');
    if (target.registry_status === 'deprecated') throw fail(409, 'VERSION_DEPRECATED', '目标版本已停止推荐');
    if (compareVersions(target.version, acquisition.version) <= 0) {
      throw fail(409, 'VERSION_NOT_NEWER', `目标版本 ${target.version} 不高于当前获取版本 ${acquisition.version}`);
    }
    const decision = String(req.body?.decision ?? '');
    if (!['confirmed', 'dismissed'].includes(decision)) throw fail(400, 'DECISION_INVALID', 'decision 只能是 confirmed / dismissed');
    const update = updateCheckFor(req.person, req.params.name, acquisition.version);
    if (decision === 'confirmed' && update?.requires_reconfirmation && req.body?.accept_permissions !== true) {
      throw fail(400, 'PERMISSION_ACK_REQUIRED', '新版本增加权限或依赖，必须重新确认后才可更新');
    }
    if (decision === 'confirmed') {
      if (lifecycleOf(req.params.name).state === 'unpublished') {
        throw fail(409, 'CAPABILITY_UNPUBLISHED', '该能力已下架，不能更新到新版本；已获取版本与历史记录保留');
      }
      const unmet = dependenciesFor(req.person, target).filter((dep) => dep.required && !dep.satisfied);
      if (unmet.length > 0) throw fail(409, 'DEPENDENCY_UNSATISFIED', '目标版本依赖未满足', unmet);
    }
    const record = recordUpdateDecision(
      req.person.id,
      {
        capability_key: req.params.name,
        from_version: acquisition.version,
        to_version: target.version,
        decision,
        note: req.body?.note,
      },
      update?.diff ?? {},
    );
    let nextAcquisition = acquisition;
    if (decision === 'confirmed') {
      nextAcquisition = acquireCapability(
        req.person.id,
        req.params.name,
        target.version,
        '用户确认更新',
        { source: 'web', granted_permissions: target.required_permissions ?? [] },
      );
    }
    recordAudit(
      req.person.id,
      req.session.tokenId,
      'capability.update',
      true,
      `${req.params.name} ${acquisition.version}->${target.version} ${decision}`,
    );
    res.json({
      data: {
        record,
        acquisition: nextAcquisition,
        message: decision === 'confirmed'
          ? '获取版本已更新。本地安装仍由你的 Agent 自行完成，完成后可回报安装与验证。'
          : '已记录你的决定：保留当前版本。云端不会静默覆盖本地版本。',
      },
    });
  }));

  api.get('/capabilities/:name/skills/:skill', requireScope('skill:read'), wrap((req, res) => {
    const payload = readSkillContent(req.person, req.params.name, req.params.skill);
    if (!payload) throw fail(404, 'SKILL_NOT_FOUND', '技能不存在、文件缺失或当前身份无权读取');
    res.json({ data: payload });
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
    const items = listKnowledgeDocs(req.person, { collection: req.query.collection, state: req.query.state });
    res.json({ data: { total: items.length, items } });
  }));

  api.get('/knowledge/search', requireScope('knowledge:read'), wrap((req, res) => {
    const query = String(req.query.q ?? '').trim();
    if (!query) throw fail(400, 'QUERY_REQUIRED', '请输入检索词');
    const result = searchKnowledge(req.person, query, {
      collection: String(req.query.collection ?? ''),
      mode: String(req.query.mode ?? 'hybrid'),
      page: Number(req.query.page ?? 1),
      top_k: req.query.top_k === undefined ? 8 : Number(req.query.top_k),
      min_score: req.query.min_score === undefined ? 0 : Number(req.query.min_score),
    });
    res.json({ data: result });
  }));

  api.get('/knowledge/documents/:docId', requireScope('knowledge:read'), wrap((req, res) => {
    const doc = getKnowledgeDoc(req.person, req.params.docId);
    if (!doc) throw fail(404, 'DOC_NOT_FOUND', '文档不存在或无权访问');
    res.json({ data: doc });
  }));

  api.post('/knowledge/documents/:docId/state', requireScope('knowledge:read'), csrf, wrap((req, res) => {
    const state = String(req.body?.state ?? '').trim();
    if (!['active', 'disabled', 'archived'].includes(state)) {
      throw fail(400, 'DOC_STATE_INVALID', 'state 只能是 active / disabled / archived');
    }
    let saved;
    try {
      saved = setKnowledgeDocState(req.person, req.params.docId, state);
    } catch (error) {
      throw fail(400, 'DOC_STATE_INVALID', error instanceof Error ? error.message : String(error));
    }
    if (!saved) throw fail(404, 'DOC_NOT_FOUND', '文档不存在或无权访问');
    recordAudit(req.person.id, req.session.tokenId, 'knowledge.doc.state', true, `${req.params.docId} -> ${state}`);
    res.json({ data: saved });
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
    const sourceRef = req.body?.source_ref == null ? null : (String(req.body.source_ref).trim() || null);
    const agentId = req.body?.agent_id == null ? null : (String(req.body.agent_id).trim() || null);
    const payload = tags.length ? JSON.stringify({ value, tags }) : value;
    const beforeRow = memoryRead(req.person.id, key);
    let before = null;
    if (beforeRow) {
      try {
        const parsed = JSON.parse(beforeRow.value);
        before = parsed && typeof parsed === 'object' && typeof parsed.value === 'string' ? parsed.value : beforeRow.value;
      } catch {
        before = beforeRow.value;
      }
    }
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = memoryWrite(req.person.id, key, payload, sourceRef, agentId);
      emitEvent({
        eventType: 'memory.added',
        workspaceId: '',
        recipient: { type: 'memory', id: key },
        sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
        correlationId: key,
        payload: {
          actor: req.person.id,
          actor_name: req.person.name ?? req.person.id,
          source_ref: sourceRef,
          agent_id: agentId,
          key,
          before: before == null ? null : String(before).slice(0, 200),
          after: String(value).slice(0, 200),
        },
      });
      db.exec('COMMIT');
      recordAudit(req.person.id, req.session.tokenId, 'memory.write', true, key);
      res.json({ data: { ...result, tags } });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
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

  /**
   * 本地 Runtime 主动回传结果包的 REST 入口。与 MCP result_sync 使用同一
   * syncResult/落盘逻辑；不新增第二条存储路径，也不替用户执行。
   */
  api.post('/results', requireScope('result:sync'), csrf, wrap((req, res) => {
    const body = req.body ?? {};
    if (!String(body.run_id ?? '').trim() || !String(body.task ?? '').trim() || !String(body.agent ?? '').trim()) {
      throw fail(400, 'RESULT_FIELDS_REQUIRED', 'run_id、task、agent 不能为空');
    }
    if (Array.isArray(body.artifacts) && body.artifacts.length > 20) {
      throw fail(400, 'RESULT_ARTIFACTS_TOO_MANY', '一次最多回传 20 个产物');
    }
    let saved;
    try {
      saved = syncResult(req.person, { ...body, origin: 'agent' });
    } catch (error) {
      throw fail(400, 'RESULT_SYNC_INVALID', error instanceof Error ? error.message : String(error));
    }
    res.status(201).json({ data: saved });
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
    // 旧交付深链落地：告诉前端这条结果对应的交付卡在哪个会话里
    let deliveryId = '';
    let deliveryCardChatId = '';
    try {
      const wsId = result.payload?.workspace_id || '';
      if (wsId) {
        const deliveryRow = getDb().prepare('SELECT id FROM workspace_deliveries WHERE workspace_id = ? AND result_id = ? ORDER BY created_at DESC LIMIT 1').get(wsId, result.id);
        if (deliveryRow?.id) {
          deliveryId = deliveryRow.id;
          deliveryCardChatId = findDeliveryCardRows(wsId, deliveryRow.id)[0]?.conversation_id || '';
        }
      }
    } catch { /* ignore */ }
    res.json({ data: { ...result, decision, decision_history, standard, delivery_id: deliveryId, delivery_card_chat_id: deliveryCardChatId } });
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
    if (result.person_id === req.person.id) {
      throw fail(403, 'SELF_DECISION_FORBIDDEN', '不能验收自己提交的交付；请让同团队的其他人来判定，或先把交付共享给团队');
    }
    const canDecide = result.visibility === 'team' && result.team === req.person.team;
    if (!canDecide) throw fail(403, 'DECISION_NOT_ALLOWED', '只有同团队身份可以做出接受决定；私有交付先改成团队可见');
    const note = String(req.body?.note ?? '').slice(0, 1000);
    const checklist = Array.isArray(result.payload?.acceptance?.checklist)
      ? result.payload.acceptance.checklist.map((item) => String(item ?? '').trim()).filter(Boolean)
      : [];
    const checklistConfirmed = req.body?.checklist_confirmed === true;
    if (decision === 'accepted' && checklist.length > 0 && !checklistConfirmed) {
      throw fail(409, 'CHECKLIST_NOT_CONFIRMED', `通过前要逐项确认交付清单（共 ${checklist.length} 项）`, {
        checklist_count: checklist.length,
        checklist_required: true,
      });
    }
    const beforeDecision = getDecision(result.id, result.version);
    const eventType = { accepted: 'delivery.accepted', rejected: 'delivery.rejected', pending: 'delivery.pending' }[decision];
    const workspaceId = result.payload?.workspace_id ?? '';
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const saved = setDecision(
        result.id,
        decision,
        note,
        req.person.id,
        result.version,
        result.artifact_manifest_sha256,
        result.visibility,
      );
      // 接受 / 打回是人工验收结论：只回写交付记录的验收状态，不改结果的 payload。
      // 结果版本由 payload 哈希得出，判定记录绑定在版本上；改 payload 会把刚定稿的结论冲掉。
      // 界面上的「验收结论」从 decision 读，提交时的自报验收保持原样，两者不再打架。
      if (decision === 'accepted' || decision === 'rejected') {
        db.prepare('UPDATE workspace_deliveries SET acceptance_status = ? WHERE result_id = ?')
          .run(decision === 'accepted' ? 'pass' : 'fail', result.id);
      }
      emitEvent({
        eventType,
        workspaceId,
        recipient: { type: 'result', id: result.id },
        sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
        correlationId: saved?.id ?? '',
        payload: {
          result_id: result.id,
          workspace_id: workspaceId,
          decision,
          note,
          checklist_count: checklist.length,
          checklist_confirmed: checklist.length > 0 ? checklistConfirmed : null,
          actor: req.person.id,
          actor_name: req.person.name ?? req.person.id,
          before: beforeDecision
            ? { decision: beforeDecision.decision, note: beforeDecision.note, decided_at: beforeDecision.decided_at }
            : null,
          after: saved
            ? { decision: saved.decision, note: saved.note, decided_at: saved.decided_at, scope: saved.scope }
            : null,
        },
      });
      if (workspaceId && (decision === 'accepted' || decision === 'rejected')) {
        const closed = decision === 'accepted';
        setWorkspaceStatus(workspaceId, closed ? 'closed' : 'active');
        emitEvent({
          eventType: closed ? 'workspace.closed' : 'workspace.reopened',
          workspaceId,
          recipient: { type: 'workspace', id: workspaceId },
          sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
          correlationId: result.id,
          payload: {
            result_id: result.id,
            decision,
            actor: req.person.id,
            actor_name: req.person.name ?? req.person.id,
            after: { status: closed ? 'closed' : 'active' },
          },
        });
      }
      db.exec('COMMIT');
      // 交付验收结果同步到会话流（卡片状态只写一处）：
      // - accepted：这里更新卡片为 accepted；
      // - rejected：统一由 notifyDeliveryRejected 更新卡片为 rejected（含退回人/理由）并只写一条退回消息；
      //   对同一 result 同一版本重复提交 rejected 时幂等跳过，不再二次唤醒 Agent。
      const duplicateRejected = decision === 'rejected' && beforeDecision?.decision === 'rejected';
      try {
        const deliveryRow = db.prepare('SELECT id FROM workspace_deliveries WHERE result_id = ? ORDER BY created_at DESC LIMIT 1').get(result.id);
        if (deliveryRow?.id) {
          if (decision === 'accepted') {
            updateDeliveryCards(workspaceId, deliveryRow.id, {
              status: 'accepted',
              decided_by_name: req.person.name ?? req.person.id,
              decision_note: note,
              decided_at: new Date().toISOString(),
            });
          } else if (decision === 'rejected' && workspaceId && !duplicateRejected) {
            notifyDeliveryRejected({
              workspaceId,
              resultId: result.id,
              deliveryId: deliveryRow?.id || '',
              note,
              actorId: req.person.id,
              actorName: req.person.name ?? req.person.id,
            });
          }
        }
      } catch (chatErr) {
        console.error('[decision] chat bridge failed:', chatErr?.message || chatErr);
      }
      recordAudit(req.person.id, req.session.tokenId, 'result.decision', true, `${result.run_id}@${result.version.slice(0, 12)} -> ${decision}`);
      res.json({ data: duplicateRejected ? { ...saved, idempotent: true, already: true } : saved });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }));

  api.post('/results/:id/share', requireScope('result:sync'), csrf, wrap((req, res) => {
    const result = getResult(req.person, req.params.id);
    if (!result) throw fail(404, 'RESULT_NOT_FOUND', '交付不存在或无权访问');
    if (result.person_id !== req.person.id) throw fail(403, 'SHARE_NOT_OWNER', '只有交付人可以改变共享范围');
    const visibility = String(req.body?.visibility ?? '');
    if (!['private', 'team', 'company'].includes(visibility)) throw fail(400, 'VISIBILITY_INVALID', 'visibility 只能是 private / team / company');
    // 只改 results.visibility 列（可见性读这一列）；payload 不动，避免版本哈希变化把已定稿的验收结论冲掉。
    getDb().prepare('UPDATE results SET visibility = ? WHERE id = ?')
      .run(visibility, result.id);
    // 交付的共享范围跟所属工作保持一致，改结果可见性时把工作一并同步。
    const shareWsId = result.payload?.workspace_id;
    if (shareWsId) {
      const shareWs = getDb().prepare('SELECT id, person_id FROM workspaces WHERE id = ?').get(shareWsId);
      if (shareWs && shareWs.person_id === req.person.id) {
        const at = new Date().toISOString();
        getDb().prepare('UPDATE workspaces SET visibility = ?, updated_at = ? WHERE id = ?').run(visibility, at, shareWs.id);
        getDb().prepare('UPDATE workspace_deliveries SET visibility = ? WHERE workspace_id = ?').run(visibility, shareWs.id);
      }
    }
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
      .filter((row) => row.person_id === req.person.id && row.label !== '账号密码登录')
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
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    let issued;
    try {
      issued = issueToken(req.person.id, label, scopes, ttlDays);
      emitEvent({
        eventType: 'token.issued',
        workspaceId: '',
        recipient: { type: 'token', id: issued.id },
        sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
        correlationId: issued.id,
        payload: {
          token_id: issued.id,
          label,
          scopes,
          expires_at: issued.expires_at,
          actor: req.person.id,
          actor_name: req.person.name ?? req.person.id,
          before: null,
          after: {
            id: issued.id,
            label,
            scopes,
            expires_at: issued.expires_at,
            created_at: issued.created_at,
          },
        },
      });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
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

  mountWorkspaceRoutes(api, {
    requireScope,
    csrf,
    fail,
    wrap,
    registerPerson(person, req) {
      peopleById.set(person.id, person);
      const index = PEOPLE.findIndex((row) => row.id === person.id);
      if (index >= 0) PEOPLE[index] = person;
      else PEOPLE.push(person);
      for (const scope of person.scopes ?? []) KNOWN_SCOPES.add(scope);
      recordAudit(req.person.id, req.session?.tokenId ?? null, 'team.member.create', true, person.id);
    },
  });
  const gatewayUrl = new URL('/gw/v1', mcpUrl).href;
  mountAgentConnectRoutes(api, { requireScope, csrf, fail, wrap, mcpUrl });
  mountGatewayRoutes(api, { requireScope, csrf, wrap, gatewayUrl });
  mountEventReadRoutes(api, { requireScope, wrap });
  mountMessageRoutes(api, { requireScope, csrf, wrap, recordAudit });
  mountAgentMessageRoutes(api, { requireScope, wrap });
  mountPartyRoutes(api, { requireScope, csrf, wrap, fail });
  mountChatRoutes(api, { requireScope, csrf, wrap, gatewayUrl });
  mountThreadRoutes(api, { requireScope, csrf, wrap });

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
