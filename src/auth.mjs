import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './paths.mjs';

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function loadPeople() {
  const file = path.join(DATA_DIR, 'people.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  return rows.map((row) => ({
    ...row,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
  }));
}

/** 账号密码使用 scrypt 单向校验；people.json 只保存 salt 与 hash。 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32).toString('hex');
  return `scrypt$${salt}$${digest}`;
}

export function verifyPassword(person, password) {
  const stored = String(person?.password_hash ?? '');
  if (!stored || !password) return false;
  const [algorithm, salt, digest] = stored.split('$');
  if (algorithm !== 'scrypt' || !salt || !digest) return false;
  try {
    const expected = Buffer.from(digest, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
