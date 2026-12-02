import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { sha256 } from './auth.mjs';

function nowIso() {
  return new Date().toISOString();
}

export function initTokens(people) {
  const db = getDb();
  const count = db.prepare('SELECT COUNT(*) AS n FROM tokens').get().n;
  if (count > 0) return { seeded: 0 };
  let seeded = 0;
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const insert = db.prepare(`
    INSERT INTO tokens(id, person_id, token_hash, label, scopes, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const person of people) {
    if (!person.token_sha256) continue;
    insert.run(
      `demo-${person.id}`,
      person.id,
      person.token_sha256,
      'demo token',
      JSON.stringify(person.scopes ?? []),
      nowIso(),
      expires,
    );
    seeded += 1;
  }
  return { seeded };
}

export function verifyToken(token) {
  if (!token) return null;
  const db = getDb();
  const hash = sha256(token);
  const row = db.prepare(
    'SELECT id, person_id, scopes, expires_at, revoked_at FROM tokens WHERE token_hash = ?',
  ).get(hash);
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;

  db.prepare('UPDATE tokens SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(nowIso(), row.id);
  return {
    tokenId: row.id,
    personId: row.person_id,
    scopes: JSON.parse(row.scopes),
    expiresAt: row.expires_at,
  };
}

export function recordTokenFailure(token) {
  if (!token) return;
  const db = getDb();
  const hash = sha256(token);
  db.prepare('UPDATE tokens SET failed_count = failed_count + 1 WHERE token_hash = ?').run(hash);
}

export function issueToken(personId, label, scopes, ttlDays = 30) {
  const db = getDb();
  const token = `cc_${crypto.randomBytes(32).toString('hex')}`;
  const hash = sha256(token);
  const id = `tok_${crypto.randomBytes(8).toString('hex')}`;
  const now = nowIso();
  const expires = new Date(Date.now() + Number(ttlDays) * 24 * 3600 * 1000).toISOString();
  db.prepare(`
    INSERT INTO tokens(id, person_id, token_hash, label, scopes, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, personId, hash, label, JSON.stringify(scopes), now, expires);
  return { id, person_id: personId, label, scopes, created_at: now, expires_at: expires, token };
}

export function revokeToken(tokenId) {
  const db = getDb();
  db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?').run(nowIso(), tokenId);
  return db.prepare('SELECT id, person_id, label, revoked_at FROM tokens WHERE id = ?').get(tokenId) ?? null;
}

export function listTokens() {
  return getDb().prepare(
    'SELECT id, person_id, label, scopes, created_at, expires_at, revoked_at, last_used_at, use_count, failed_count FROM tokens ORDER BY created_at DESC',
  ).all();
}

export function recordAudit(personId, tokenId, tool, ok, detail = '') {
  try {
    getDb().prepare(
      'INSERT INTO audit(person_id, token_id, tool, ok, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(personId ?? null, tokenId ?? null, tool, ok ? 1 : 0, detail, nowIso());
  } catch {
    // 审计失败不阻断业务；但会在测试里单独查。
  }
}

export function listAudit(limit = 50) {
  return getDb().prepare(
    'SELECT id, person_id, token_id, tool, ok, detail, created_at FROM audit ORDER BY id DESC LIMIT ?',
  ).all(limit);
}
