import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { issueToken, verifyToken } from './tokens.mjs';

const SESSION_TTL_MINUTES = Number(process.env.CAPCLOUD_SESSION_TTL_MINUTES ?? 480);
const SESSION_COOKIE = 's8_session';

export function initSessions() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS web_sessions (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_web_sessions_person ON web_sessions(person_id);
  `);
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 浏览器会话：服务端保存不透明 session id，原始 Bearer Token 不落到浏览器存储。
 * 会话只引用 token_id；每次请求都会回查 tokens 表，撤销/过期立即生效。
 */
export function createSession(rawToken, meta = {}) {
  const verified = verifyToken(rawToken);
  if (!verified) return null;
  const db = getDb();
  const id = crypto.randomBytes(32).toString('hex');
  const now = nowIso();
  const expires = new Date(Date.now() + SESSION_TTL_MINUTES * 60_000).toISOString();
  db.prepare(`
    INSERT INTO web_sessions(id, person_id, token_id, created_at, last_seen_at, expires_at, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, verified.personId, verified.tokenId, now, now, expires, String(meta.userAgent ?? '').slice(0, 300));
  return {
    id,
    personId: verified.personId,
    tokenId: verified.tokenId,
    scopes: verified.scopes,
    tokenExpiresAt: verified.expiresAt,
    expiresAt: expires,
  };
}

/**
 * 账号密码登录：密码只在 auth 层校验；成功后签发一个不返回给浏览器的
 * 内部 token，沿用既有 web_sessions -> tokens 审计与会话失效模型。
 */
export function createPasswordSession(person, meta = {}) {
  const ttlDays = SESSION_TTL_MINUTES / (24 * 60);
  const issued = issueToken(person.id, '账号密码登录', person.scopes, ttlDays);
  return createSession(issued.token, meta);
}

export function lookupSession(sessionId) {
  if (!sessionId) return null;
  const db = getDb();
  const row = db.prepare(`
    SELECT s.id, s.person_id, s.token_id, s.expires_at, s.last_seen_at,
           t.scopes, t.label, t.expires_at AS token_expires_at, t.revoked_at
    FROM web_sessions s
    JOIN tokens t ON t.id = s.token_id
    WHERE s.id = ?
  `).get(sessionId);
  if (!row) return null;
  const expired = new Date(row.expires_at).getTime() <= Date.now();
  const tokenDead = row.revoked_at || new Date(row.token_expires_at).getTime() <= Date.now();
  if (expired || tokenDead) {
    db.prepare('DELETE FROM web_sessions WHERE id = ?').run(sessionId);
    return null;
  }
  db.prepare('UPDATE web_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sessionId);
  let scopes = [];
  try {
    scopes = JSON.parse(row.scopes);
  } catch {
    scopes = [];
  }
  return {
    sessionId: row.id,
    personId: row.person_id,
    tokenId: row.token_id,
    tokenLabel: row.label,
    scopes,
    tokenExpiresAt: row.token_expires_at,
    expiresAt: row.expires_at,
  };
}

export function destroySession(sessionId) {
  if (!sessionId) return;
  getDb().prepare('DELETE FROM web_sessions WHERE id = ?').run(sessionId);
}

export function listSessions(personId) {
  return getDb().prepare(`
    SELECT id, token_id, created_at, last_seen_at, expires_at, user_agent
    FROM web_sessions WHERE person_id = ? ORDER BY created_at DESC
  `).all(personId);
}

/**
 * 清理过期会话与它们背后的登录 token。
 * 之前只删 web_sessions，账号密码登录签发的内部 token 永远留在 tokens 表里，
 * 身份页与治理体检里堆出上百条「已过期」。
 */
export function gcSessions() {
  const db = getDb();
  const now = nowIso();
  db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
  // 过期且没被撤销的 token 已无法再通过校验，直接清掉；被撤销的保留作审计记录。
  db.prepare("DELETE FROM tokens WHERE (revoked_at IS NULL OR revoked_at = '') AND expires_at <= ?").run(now);
}

export { SESSION_COOKIE };
