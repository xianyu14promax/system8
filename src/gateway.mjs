import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { invalidateScan, scanClients } from './agent-clients.mjs';
import { redactSecrets } from './redact.mjs';

/**
 * System8 本地模型网关：共享供应商、每请求路由、协议互转、失败切换与请求记录。
 *
 * 边界：
 * - 供应商 Key 只存在本机 SQLite，任何接口都只返回掩码，不再回传明文。
 * - 请求日志只记录模型名、用量、状态与脱敏错误，不记录请求体和密钥。
 * - 网关只监听本机 loopback，与主服务同进程同端口，路径前缀 /gw/v1。
 */

export const GATEWAY_PROTOCOLS = ['chat', 'responses', 'anthropic', 'gemini'];
const PROTOCOL_LABEL = { chat: 'Chat Completions', responses: 'Responses', anthropic: 'Anthropic Messages', gemini: 'Gemini Native' };
const KEY_POLICIES = ['sticky', 'rotate'];

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function gatewayError(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message, ...(detail === undefined ? {} : { detail }) } };
  return error;
}

getDb().exec(`
  CREATE TABLE IF NOT EXISTS gateway_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'chat',
    base_url TEXT NOT NULL,
    keys_json TEXT NOT NULL DEFAULT '[]',
    models_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    key_policy TEXT NOT NULL DEFAULT 'sticky',
    rpm_limit INTEGER NOT NULL DEFAULT 0,
    input_price REAL NOT NULL DEFAULT 0,
    output_price REAL NOT NULL DEFAULT 0,
    models_checked_at TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    key_policy TEXT NOT NULL DEFAULT 'sticky',
    disable_on_auth_error INTEGER NOT NULL DEFAULT 1,
    gateway_token TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_bindings (
    person_id TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'gateway',
    model TEXT NOT NULL DEFAULT '',
    config_path TEXT,
    backup_path TEXT,
    config_sha256 TEXT,
    status TEXT NOT NULL DEFAULT 'connected',
    connected_at TEXT,
    disconnected_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (person_id, agent_key)
  );
  CREATE TABLE IF NOT EXISTS gateway_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id TEXT,
    agent TEXT NOT NULL DEFAULT 'gateway',
    path TEXT NOT NULL,
    request_model TEXT NOT NULL DEFAULT '',
    provider_id TEXT,
    provider_name TEXT,
    upstream_model TEXT,
    protocol_in TEXT,
    protocol_upstream TEXT,
    status TEXT NOT NULL,
    http_status INTEGER,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    cost_cny REAL,
    failovers INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gateway_requests_created ON gateway_requests(created_at);
  CREATE TABLE IF NOT EXISTS gateway_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    strategy TEXT NOT NULL DEFAULT 'sequential',
    sticky TEXT NOT NULL DEFAULT 'session',
    hidden INTEGER NOT NULL DEFAULT 0,
    members_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

function ensureColumn(table, column, definition) {
  const db = getDb();
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// 已有安装的增量迁移：不改旧列，只补新列。
ensureColumn('gateway_bindings', 'agent_token', 'TEXT');
ensureColumn('gateway_bindings', 'managed_json', 'TEXT');
ensureColumn('gateway_requests', 'session_key', 'TEXT');
ensureColumn('gateway_requests', 'ttft_ms', 'INTEGER');
ensureColumn('gateway_requests', 'cache_read_tokens', 'INTEGER');
ensureColumn('gateway_requests', 'cache_write_tokens', 'INTEGER');
ensureColumn('gateway_requests', 'attempts_json', 'TEXT');
ensureColumn('gateway_requests', 'model_group_id', 'TEXT');
ensureColumn('gateway_providers', 'accounts_json', "TEXT NOT NULL DEFAULT '[]'");

function ensureSettings() {
  const db = getDb();
  const row = db.prepare('SELECT * FROM gateway_settings WHERE id = 1').get();
  if (row) return row;
  const token = `s8gw_${crypto.randomBytes(24).toString('hex')}`;
  db.prepare('INSERT OR IGNORE INTO gateway_settings (id, key_policy, disable_on_auth_error, gateway_token, updated_at) VALUES (1, ?, 1, ?, ?)')
    .run('sticky', token, nowIso());
  return db.prepare('SELECT * FROM gateway_settings WHERE id = 1').get();
}

export function getGatewaySettings() {
  const row = ensureSettings();
  return {
    key_policy: KEY_POLICIES.includes(row.key_policy) ? row.key_policy : 'sticky',
    disable_on_auth_error: Boolean(row.disable_on_auth_error),
    gateway_token: row.gateway_token,
    updated_at: row.updated_at,
  };
}

export function gatewayTokenHint() {
  const token = getGatewaySettings().gateway_token;
  return token.length > 10 ? `${token.slice(0, 7)}…${token.slice(-4)}` : '••••';
}

function maskAgentToken(token) {
  const text = String(token ?? '');
  if (!text) return '';
  return text.length > 10 ? `${text.slice(0, 7)}…${text.slice(-4)}` : '••••';
}

/** 解析网关令牌：既支持全局令牌（手动接入），也支持每个 Agent 绑定的独立令牌。 */
export function resolveGatewayToken(token) {
  const value = String(token ?? '').trim();
  if (!value) return null;
  const settings = getGatewaySettings();
  if (value === settings.gateway_token) return { kind: 'global', agentKey: null, personId: null };
  const row = getDb().prepare("SELECT person_id, agent_key FROM gateway_bindings WHERE status = 'connected' AND agent_token = ?").get(value);
  if (row) return { kind: 'agent', agentKey: row.agent_key, personId: row.person_id };
  return null;
}

export function rotateGatewayToken() {
  const token = `s8gw_${crypto.randomBytes(24).toString('hex')}`;
  getDb().prepare('UPDATE gateway_settings SET gateway_token = ?, updated_at = ? WHERE id = 1').run(token, nowIso());
  return gatewayTokenHint();
}

export function updateGatewaySettings(input = {}) {
  const current = getGatewaySettings();
  const keyPolicy = input.key_policy && KEY_POLICIES.includes(input.key_policy) ? input.key_policy : current.key_policy;
  const disable = input.disable_on_auth_error === undefined ? current.disable_on_auth_error : Boolean(input.disable_on_auth_error);
  getDb().prepare('UPDATE gateway_settings SET key_policy = ?, disable_on_auth_error = ?, updated_at = ? WHERE id = 1')
    .run(keyPolicy, disable ? 1 : 0, nowIso());
  return getGatewaySettings();
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function maskKey(key) {
  const text = String(key ?? '');
  if (text.length < 10) return text ? '••••' : '';
  return `••••${text.slice(-4)}`;
}

function normalizeModels(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,，]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const value = String(raw ?? '').trim();
    if (!value || seen.has(value)) continue;
    if (value.length > 120) throw gatewayError(400, 'MODEL_NAME_TOO_LONG', `模型名过长：${value.slice(0, 40)}…`);
    seen.add(value);
    out.push(value);
    if (out.length >= 200) break;
  }
  return out;
}

function validateBaseUrl(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  if (!raw) throw gatewayError(400, 'BASE_URL_REQUIRED', '填写上游地址');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw gatewayError(400, 'BASE_URL_INVALID', '上游地址不是合法 URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw gatewayError(400, 'BASE_URL_INVALID', '上游地址只支持 http 或 https');
  if (raw.length > 500) throw gatewayError(400, 'BASE_URL_TOO_LONG', '上游地址过长');
  return raw;
}

function validateKey(value, { max = 4000, label = 'API Key' } = {}) {
  const key = String(value ?? '').trim();
  if (!key) return '';
  if (key.length > max) throw gatewayError(400, 'API_KEY_TOO_LONG', `${label} 过长`);
  if (/[\r\n]/.test(key)) throw gatewayError(400, 'API_KEY_INVALID', `${label} 不能包含换行`);
  return key;
}

export function joinUpstreamUrl(baseUrl, suffix) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const tail = suffix.startsWith('/') ? suffix : `/${suffix}`;
  try {
    const parsed = new URL(base);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (/\/v\d+$/.test(pathname) || pathname.includes('/v1/')) {
      return `${parsed.origin}${pathname}${tail}`;
    }
    return `${parsed.origin}${pathname}/v1${tail}`;
  } catch {
    return `${base}${tail}`;
  }
}

function accountStatus(account) {
  if (account.enabled === false) return 'disabled';
  if (account.expires_at && Number.isFinite(Date.parse(account.expires_at)) && Date.parse(account.expires_at) <= Date.now()) return 'expired';
  if (Number(account.quota_total ?? 0) > 0 && Number(account.quota_used ?? 0) >= Number(account.quota_total ?? 0)) return 'exhausted';
  return 'active';
}

function parseAccounts(row) {
  return parseJsonArray(row?.accounts_json).filter((item) => item && typeof item === 'object' && typeof item.access_token === 'string' && item.access_token);
}

function publicAccount(account) {
  return {
    id: account.id,
    label: account.label ?? '订阅账号',
    plan: account.plan ?? '',
    expires_at: account.expires_at ?? null,
    quota_total: Number(account.quota_total ?? 0),
    quota_used: Number(account.quota_used ?? 0),
    enabled: account.enabled !== false,
    has_refresh_token: Boolean(account.refresh_token),
    status: accountStatus(account),
    last_used_at: account.last_used_at ?? null,
    created_at: account.created_at ?? null,
  };
}

function publicProvider(row) {
  const keys = parseJsonArray(row.keys_json).filter((item) => item && typeof item.key === 'string' && item.key);
  const accounts = parseAccounts(row);
  const activeAccounts = accounts.filter((account) => accountStatus(account) === 'active');
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    protocol_label: PROTOCOL_LABEL[row.protocol] ?? row.protocol,
    base_url: row.base_url,
    models: parseJsonArray(row.models_json).filter((item) => typeof item === 'string'),
    enabled: Boolean(row.enabled),
    key_policy: KEY_POLICIES.includes(row.key_policy) ? row.key_policy : 'sticky',
    rpm_limit: Number(row.rpm_limit ?? 0),
    input_price: Number(row.input_price ?? 0),
    output_price: Number(row.output_price ?? 0),
    keys: keys.map((item) => ({ id: item.id, hint: maskKey(item.key) })),
    key_count: keys.length,
    accounts: accounts.map(publicAccount),
    account_count: accounts.length,
    active_account_count: activeAccounts.length,
    has_key: keys.length > 0 || activeAccounts.length > 0,
    models_checked_at: row.models_checked_at ?? null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listProviders({ includeDisabled = true } = {}) {
  const rows = includeDisabled
    ? getDb().prepare('SELECT * FROM gateway_providers ORDER BY created_at ASC').all()
    : getDb().prepare('SELECT * FROM gateway_providers WHERE enabled = 1 ORDER BY created_at ASC').all();
  return rows.map(publicProvider);
}

export function getProvider(id) {
  const row = getDb().prepare('SELECT * FROM gateway_providers WHERE id = ?').get(String(id ?? ''));
  return row ? publicProvider(row) : null;
}

export function getProviderInternal(id) {
  const row = getDb().prepare('SELECT * FROM gateway_providers WHERE id = ?').get(String(id ?? ''));
  if (!row) return null;
  return {
    ...publicProvider(row),
    keys: parseJsonArray(row.keys_json).filter((item) => item && typeof item.key === 'string' && item.key),
    accounts: parseAccounts(row),
  };
}

export function createProvider(personId, input = {}) {
  const name = String(input.name ?? '').trim();
  if (!name) throw gatewayError(400, 'NAME_REQUIRED', '填写供应商名称');
  if (name.length > 80) throw gatewayError(400, 'NAME_TOO_LONG', '供应商名称不能超过 80 个字符');
  const protocol = PROTOCOL_LABELS_KEY(input.protocol);
  if (!protocol) throw gatewayError(400, 'PROTOCOL_INVALID', `协议只支持：${GATEWAY_PROTOCOLS.map((item) => PROTOCOL_LABEL[item]).join(' / ')}`);
  const baseUrl = validateBaseUrl(input.base_url);
  const models = normalizeModels(input.models);
  const apiKey = validateKey(input.api_key);
  const keys = apiKey ? [{ id: makeId('key'), key: apiKey }] : [];
  const enabled = input.enabled === false ? 0 : 1;
  const keyPolicy = KEY_POLICIES.includes(input.key_policy) ? input.key_policy : 'sticky';
  const rpm = Math.max(0, Math.trunc(Number(input.rpm_limit ?? 0) || 0));
  const inputPrice = Math.max(0, Number(input.input_price ?? 0) || 0);
  const outputPrice = Math.max(0, Number(input.output_price ?? 0) || 0);
  const id = makeId('gw');
  const now = nowIso();
  getDb().prepare(`INSERT INTO gateway_providers
    (id, name, protocol, base_url, keys_json, models_json, enabled, key_policy, rpm_limit, input_price, output_price, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, name, protocol, baseUrl, JSON.stringify(keys), JSON.stringify(models), enabled, keyPolicy, rpm, inputPrice, outputPrice, personId, now, now,
  );
  return getProvider(id);
}

function PROTOCOL_LABELS_KEY(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (GATEWAY_PROTOCOLS.includes(text)) return text;
  if (text === 'chatcompletions' || text === 'chat_completions' || text === 'openai' || text === 'openai_chat') return 'chat';
  if (text === 'openai_responses' || text === 'response') return 'responses';
  if (text === 'claude' || text === 'anthropic_messages' || text === 'messages') return 'anthropic';
  if (text === 'google' || text === 'gemini_native' || text === 'google_gemini') return 'gemini';
  return '';
}

export function updateProvider(id, input = {}) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const name = input.name === undefined ? existing.name : String(input.name).trim();
  if (!name) throw gatewayError(400, 'NAME_REQUIRED', '填写供应商名称');
  if (name.length > 80) throw gatewayError(400, 'NAME_TOO_LONG', '供应商名称不能超过 80 个字符');
  const protocol = input.protocol === undefined ? existing.protocol : PROTOCOL_LABELS_KEY(input.protocol);
  if (!protocol) throw gatewayError(400, 'PROTOCOL_INVALID', '协议不合法');
  const baseUrl = input.base_url === undefined ? existing.base_url : validateBaseUrl(input.base_url);
  const models = input.models === undefined ? existing.models : normalizeModels(input.models);
  const enabled = input.enabled === undefined ? (existing.enabled ? 1 : 0) : (input.enabled ? 1 : 0);
  const keyPolicy = input.key_policy === undefined
    ? existing.key_policy
    : (KEY_POLICIES.includes(input.key_policy) ? input.key_policy : existing.key_policy);
  const rpm = input.rpm_limit === undefined ? existing.rpm_limit : Math.max(0, Math.trunc(Number(input.rpm_limit) || 0));
  const inputPrice = input.input_price === undefined ? existing.input_price : Math.max(0, Number(input.input_price) || 0);
  const outputPrice = input.output_price === undefined ? existing.output_price : Math.max(0, Number(input.output_price) || 0);
  const keysJson = JSON.stringify(existing.keys.map((item) => ({ id: item.id, key: item.key })));
  getDb().prepare(`UPDATE gateway_providers SET name = ?, protocol = ?, base_url = ?, keys_json = ?, models_json = ?,
    enabled = ?, key_policy = ?, rpm_limit = ?, input_price = ?, output_price = ?, updated_at = ? WHERE id = ?`).run(
    name, protocol, baseUrl, keysJson, JSON.stringify(models), enabled, keyPolicy, rpm, inputPrice, outputPrice, nowIso(), existing.id,
  );
  return getProvider(existing.id);
}

export function setProviderEnabled(id, enabled) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  getDb().prepare('UPDATE gateway_providers SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, nowIso(), id);
  return getProvider(id);
}

export function addProviderKey(id, apiKey) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const key = validateKey(apiKey);
  if (!key) throw gatewayError(400, 'API_KEY_REQUIRED', '填写 API Key');
  if (existing.keys.some((item) => item.key === key)) throw gatewayError(409, 'KEY_DUPLICATE', '这个供应商里已有相同的 Key');
  existing.keys.push({ id: makeId('key'), key });
  getDb().prepare('UPDATE gateway_providers SET keys_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(existing.keys), nowIso(), id);
  return getProvider(id);
}

export function removeProviderKey(id, keyId) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const next = existing.keys.filter((item) => item.id !== keyId);
  if (next.length === existing.keys.length) throw gatewayError(404, 'KEY_NOT_FOUND', 'Key 不存在');
  getDb().prepare('UPDATE gateway_providers SET keys_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), nowIso(), id);
  return getProvider(id);
}

export function addProviderAccount(id, input = {}) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const accessToken = validateKey(input.access_token, { label: '订阅令牌' });
  if (!accessToken) throw gatewayError(400, 'ACCOUNT_TOKEN_REQUIRED', '填写订阅账号的 Access Token');
  if (existing.accounts.some((item) => item.access_token === accessToken)) throw gatewayError(409, 'ACCOUNT_DUPLICATE', '这个供应商里已有相同的订阅令牌');
  const refreshToken = validateKey(input.refresh_token, { label: 'Refresh Token' });
  let expiresAt = null;
  if (input.expires_at) {
    const parsed = Date.parse(input.expires_at);
    if (!Number.isFinite(parsed)) throw gatewayError(400, 'ACCOUNT_EXPIRY_INVALID', '过期时间格式不合法');
    expiresAt = new Date(parsed).toISOString();
  }
  const account = {
    id: makeId('acct'),
    label: String(input.label ?? '').trim().slice(0, 60) || '订阅账号',
    plan: String(input.plan ?? '').trim().slice(0, 40),
    access_token: accessToken,
    refresh_token: refreshToken || '',
    expires_at: expiresAt,
    quota_total: Math.max(0, Math.trunc(Number(input.quota_total ?? 0) || 0)),
    quota_used: Math.max(0, Math.trunc(Number(input.quota_used ?? 0) || 0)),
    enabled: input.enabled !== false,
    created_at: nowIso(),
  };
  existing.accounts.push(account);
  getDb().prepare('UPDATE gateway_providers SET accounts_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(existing.accounts), nowIso(), existing.id);
  return getProvider(existing.id);
}

export function updateProviderAccount(id, accountId, patch = {}) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const account = existing.accounts.find((item) => item.id === accountId);
  if (!account) throw gatewayError(404, 'ACCOUNT_NOT_FOUND', '订阅账号不存在');
  if (patch.label !== undefined) account.label = String(patch.label ?? '').trim().slice(0, 60) || '订阅账号';
  if (patch.plan !== undefined) account.plan = String(patch.plan ?? '').trim().slice(0, 40);
  if (patch.enabled !== undefined) account.enabled = Boolean(patch.enabled);
  if (patch.quota_total !== undefined) account.quota_total = Math.max(0, Math.trunc(Number(patch.quota_total) || 0));
  if (patch.quota_used !== undefined) account.quota_used = Math.max(0, Math.trunc(Number(patch.quota_used) || 0));
  if (patch.expires_at !== undefined) {
    if (!patch.expires_at) account.expires_at = null;
    else {
      const parsed = Date.parse(patch.expires_at);
      if (!Number.isFinite(parsed)) throw gatewayError(400, 'ACCOUNT_EXPIRY_INVALID', '过期时间格式不合法');
      account.expires_at = new Date(parsed).toISOString();
    }
  }
  if (patch.access_token) account.access_token = validateKey(patch.access_token, { label: '订阅令牌' });
  getDb().prepare('UPDATE gateway_providers SET accounts_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(existing.accounts), nowIso(), existing.id);
  return getProvider(existing.id);
}

export function removeProviderAccount(id, accountId) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const next = existing.accounts.filter((item) => item.id !== accountId);
  if (next.length === existing.accounts.length) throw gatewayError(404, 'ACCOUNT_NOT_FOUND', '订阅账号不存在');
  getDb().prepare('UPDATE gateway_providers SET accounts_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(next), nowIso(), existing.id);
  return getProvider(existing.id);
}

export function bumpProviderAccountUsage(providerId, accountId) {
  const existing = getProviderInternal(providerId);
  if (!existing) return;
  const account = (existing.accounts ?? []).find((item) => item.id === accountId);
  if (!account) return;
  if (Number(account.quota_total ?? 0) > 0) account.quota_used = Math.min(Number(account.quota_total), Number(account.quota_used ?? 0) + 1);
  account.last_used_at = nowIso();
  getDb().prepare('UPDATE gateway_providers SET accounts_json = ? WHERE id = ?').run(JSON.stringify(existing.accounts), existing.id);
}

export function upstreamAuthHeaders(provider, credential) {
  const headers = {};
  const key = credential?.key ?? '';
  if (credential?.kind === 'oauth') {
    if (key) headers.authorization = `Bearer ${key}`;
    if (provider.protocol === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-beta'] = 'oauth-2025-04-20';
    }
    return headers;
  }
  if (provider.protocol === 'anthropic') {
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (provider.protocol === 'gemini') {
    if (key) headers['x-goog-api-key'] = key;
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

function preferredCredential(provider) {
  const key = provider.keys?.[0];
  if (key) return { id: key.id, kind: 'api_key', key: key.key };
  const account = (provider.accounts ?? []).find((item) => accountStatus(item) === 'active');
  if (account) return { id: account.id, kind: 'oauth', key: account.access_token };
  return null;
}

function geminiApiBase(baseUrl) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  if (/\/v1beta$/.test(base)) return base;
  if (/\/v1$/.test(base)) return base.replace(/\/v1$/, '/v1beta');
  return `${base}/v1beta`;
}

export function providerTestUrl(provider, model) {
  if (provider.protocol === 'gemini') {
    const encoded = String(model || '').split('/').map((part) => encodeURIComponent(part)).join('/');
    return `${geminiApiBase(provider.base_url)}/models/${encoded}:generateContent`;
  }
  const suffix = provider.protocol === 'anthropic' ? '/messages' : provider.protocol === 'responses' ? '/responses' : '/chat/completions';
  return joinUpstreamUrl(provider.base_url, suffix);
}

export async function testProvider(id, input = {}) {
  const provider = getProviderInternal(id);
  if (!provider) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const model = String(input.model ?? '').trim() || provider.models[0] || '';
  if (!model) throw gatewayError(400, 'MODEL_REQUIRED', '供应商还没有模型，先在模型列表里填一个模型再测试');
  const credential = pickProviderKey(provider, 'provider-test');
  if (!credential) throw gatewayError(400, 'NO_CREDENTIAL', '这个供应商还没有可用的 API Key 或订阅账号');
  const url = providerTestUrl(provider, model);
  const headers = { accept: 'application/json', 'content-type': 'application/json', ...upstreamAuthHeaders(provider, credential) };
  let payload;
  if (provider.protocol === 'gemini') payload = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] };
  else if (provider.protocol === 'anthropic') payload = { model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] };
  else if (provider.protocol === 'responses') payload = { model, input: 'ping', max_output_tokens: 16, stream: false };
  else payload = { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false };
  const started = Date.now();
  let response;
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
  } catch (error) {
    return {
      ok: false, http_status: 0, status_code: 0, ttft_ms: null, duration_ms: Date.now() - started,
      model, protocol: provider.protocol, url, credential_kind: credential.kind,
      error_excerpt: redactSecrets(error?.message ?? String(error)).slice(0, 500),
    };
  }
  let ttftMs = null;
  let text = '';
  try {
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (ttftMs == null) ttftMs = Date.now() - started;
        text += decoder.decode(value, { stream: true });
      }
    } else {
      text = await response.text();
      ttftMs = Date.now() - started;
    }
  } catch (error) {
    if (ttftMs == null) ttftMs = Date.now() - started;
    if (!response.ok) text = String(error?.message ?? '');
  }
  return {
    ok: response.ok,
    http_status: response.status,
    status_code: response.status,
    ttft_ms: ttftMs,
    duration_ms: Date.now() - started,
    model,
    protocol: provider.protocol,
    url,
    credential_kind: credential.kind,
    error_excerpt: response.ok ? null : redactSecrets(text).slice(0, 500),
  };
}

function resolveBindingProvider(providers, model) {
  if (!model) return null;
  if (model.startsWith('group/')) {
    const group = resolveGroupRef(model.slice('group/'.length));
    const first = group ? expandGroupCandidates(group)[0] : null;
    return first ? providers.find((provider) => provider.id === first.provider.id) ?? null : null;
  }
  if (model.includes('/')) {
    const prefix = model.slice(0, model.indexOf('/'));
    const prefixed = providers.find((provider) => provider.id === prefix || provider.name.toLowerCase() === prefix.toLowerCase());
    if (prefixed) return prefixed;
  }
  return providers.find((provider) => provider.models.includes(model)) ?? null;
}

export function deleteProvider(id) {
  const existing = getProviderInternal(id);
  if (!existing) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  // 绑定记录里是模型名；只有已接入 Agent 用的模型只存在于这个供应商时才阻止删除，避免误删正在使用的上游。
  const allProviders = listProviders();
  const bindings = getDb().prepare("SELECT model FROM gateway_bindings WHERE status = 'connected'").all();
  const affected = bindings.some((row) => {
    if (resolveBindingProvider(allProviders, row.model)?.id !== id) return false;
    const baseModel = row.model.includes('/') ? row.model.slice(row.model.indexOf('/') + 1) : row.model;
    return !allProviders.some((p) => p.id !== id && p.enabled && p.models.includes(baseModel));
  });
  if (affected) throw gatewayError(409, 'PROVIDER_IN_USE', '有已接入的 Agent 正在使用只存在于这个供应商的模型，先切换或断开再删除');
  getDb().prepare('DELETE FROM gateway_providers WHERE id = ?').run(id);
  return { ok: true, id };
}

export async function discoverProviderModels(id) {
  const row = getProviderInternal(id);
  if (!row) throw gatewayError(404, 'PROVIDER_NOT_FOUND', '供应商不存在');
  const credential = preferredCredential(row);
  let url;
  const headers = { accept: 'application/json', ...upstreamAuthHeaders(row, credential) };
  if (row.protocol === 'gemini') {
    url = `${geminiApiBase(row.base_url)}/models`;
  } else {
    url = joinUpstreamUrl(row.base_url, '/models');
  }
  let response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw gatewayError(502, 'MODEL_DISCOVERY_FAILED', `无法连接上游：${redactSecrets(error?.message ?? String(error)).slice(0, 200)}`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw gatewayError(502, 'MODEL_DISCOVERY_FAILED', `上游返回 ${response.status}：${redactSecrets(text).slice(0, 200)}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw gatewayError(502, 'MODEL_DISCOVERY_FAILED', '上游 /models 返回的不是 JSON');
  }
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
  const models = normalizeModels(items.map((item) => {
    if (typeof item === 'string') return item;
    const raw = item?.id ?? item?.name ?? '';
    return String(raw).replace(/^models\//, '');
  }).filter(Boolean));
  const before = new Set(row.models);
  const after = new Set(models);
  getDb().prepare('UPDATE gateway_providers SET models_json = ?, models_checked_at = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(models), nowIso(), nowIso(), row.id);
  return {
    provider: getProvider(row.id),
    count: models.length,
    added: models.filter((model) => !before.has(model)),
    removed: row.models.filter((model) => !after.has(model)),
  };
}

/* ---------- 运行时状态（冷却、熔断、RPM、轮换） ---------- */

const RUNTIME = {
  cooldown: new Map(), // key -> until ms
  failures: new Map(), // providerId -> { count, until }
  breaker: new Map(), // providerId -> until ms
  rpm: new Map(), // providerId -> [timestamps]
  rotate: new Map(), // providerId -> next index
};

export function cooldownKey(keyId, ms = 60_000) {
  RUNTIME.cooldown.set(keyId, Date.now() + ms);
}
export function isKeyCooling(keyId) {
  return (RUNTIME.cooldown.get(keyId) ?? 0) > Date.now();
}
export function clearKeyCooldown(keyId) {
  RUNTIME.cooldown.delete(keyId);
}
export function markKeyAuthFailed(keyId) {
  RUNTIME.cooldown.set(keyId, Number.MAX_SAFE_INTEGER);
}
export function isKeyBlocked(keyId) {
  return RUNTIME.cooldown.get(keyId) === Number.MAX_SAFE_INTEGER;
}
export function resetProviderHealth(providerId) {
  RUNTIME.cooldown.forEach((value, key) => {
    if (key.startsWith(`${providerId}:`)) RUNTIME.cooldown.delete(key);
  });
  RUNTIME.failures.delete(providerId);
  RUNTIME.breaker.delete(providerId);
  RUNTIME.rpm.delete(providerId);
}
export function isBreakerOpen(providerId) {
  return (RUNTIME.breaker.get(providerId) ?? 0) > Date.now();
}
export function markProviderFailure(providerId) {
  const next = (RUNTIME.failures.get(providerId)?.count ?? 0) + 1;
  RUNTIME.failures.set(providerId, { count: next });
  if (next >= 3) {
    RUNTIME.breaker.set(providerId, Date.now() + 30_000);
    RUNTIME.failures.set(providerId, { count: 0 });
  }
}
export function markProviderSuccess(providerId) {
  RUNTIME.failures.delete(providerId);
  RUNTIME.breaker.delete(providerId);
}
export function providerRpmAllowed(providerId, limit) {
  if (!limit || limit <= 0) return true;
  const now = Date.now();
  const arr = (RUNTIME.rpm.get(providerId) ?? []).filter((ts) => now - ts < 60_000);
  if (arr.length >= limit) {
    RUNTIME.rpm.set(providerId, arr);
    return false;
  }
  arr.push(now);
  RUNTIME.rpm.set(providerId, arr);
  return true;
}
export function runtimeCounts() {
  const now = Date.now();
  let cooling = 0;
  for (const until of RUNTIME.cooldown.values()) if (until > now) cooling += 1;
  let breaker = 0;
  for (const until of RUNTIME.breaker.values()) if (until > now) breaker += 1;
  return { cooldown_keys: cooling, breaker_open: breaker };
}
export function pickProviderKey(provider, sessionKey) {
  const keys = (provider.keys ?? []).map((item) => ({ ...item, kind: 'api_key' }));
  const accounts = (provider.accounts ?? [])
    .filter((item) => accountStatus(item) === 'active')
    .map((item) => ({ id: item.id, key: item.access_token, kind: 'oauth', account: item }));
  const all = [...keys, ...accounts];
  if (all.length === 0) return null;
  const usable = all.map((item, index) => ({ ...item, index }))
    .filter((item) => !isKeyBlocked(`${provider.id}:${item.id}`));
  const pool = usable.length ? usable : all.map((item, index) => ({ ...item, index }));
  const cooled = pool.filter((item) => !isKeyCooling(`${provider.id}:${item.id}`));
  const candidates = cooled.length ? cooled : pool;
  if (provider.key_policy === 'rotate') {
    const next = RUNTIME.rotate.get(provider.id) ?? 0;
    const chosen = candidates[next % candidates.length];
    RUNTIME.rotate.set(provider.id, next + 1);
    return chosen;
  }
  const hash = crypto.createHash('sha256').update(`${sessionKey}:${provider.id}`).digest();
  return candidates[hash[0] % candidates.length];
}

export function providerQuotaRemaining(provider) {
  const accounts = (provider.accounts ?? []).filter((item) => item && Number(item.quota_total ?? 0) > 0);
  if (accounts.length === 0) return 0;
  return accounts.reduce((sum, account) => {
    if (accountStatus(account) !== 'active') return sum;
    return sum + Math.max(0, Number(account.quota_total) - Number(account.quota_used ?? 0));
  }, 0);
}

/* ---------- 模型组 / 路由策略 ---------- */

export const GROUP_STRATEGIES = ['sequential', 'round_robin', 'weighted', 'quota', 'speed', 'manual'];
const GROUP_STRATEGY_LABEL = {
  sequential: '依次',
  round_robin: '轮换',
  weighted: '按权重',
  quota: '额度优先',
  speed: '速度优先',
  manual: '手动',
};
const GROUP_STICKY = ['session', 'cache'];
const GROUP_RUNTIME = {
  sticky: new Map(),
  rr: new Map(),
  weighted: new Map(),
};

function normalizeGroupMembers(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    const providerId = String(raw?.provider_id ?? '').trim();
    const model = String(raw?.model ?? '').trim();
    if (!providerId || !model) continue;
    const key = `${providerId}|${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (model.length > 160) throw gatewayError(400, 'MODEL_NAME_TOO_LONG', '模型名过长');
    out.push({
      provider_id: providerId,
      model,
      weight: Math.min(100, Math.max(1, Math.trunc(Number(raw?.weight ?? 1) || 1))),
      enabled: raw?.enabled !== false,
    });
    if (out.length >= 30) break;
  }
  return out;
}

function publicGroup(row) {
  const members = parseJsonArray(row.members_json).filter((item) => item && item.provider_id && item.model);
  return {
    id: row.id,
    name: row.name,
    model_ref: `group/${row.id}`,
    strategy: GROUP_STRATEGIES.includes(row.strategy) ? row.strategy : 'sequential',
    strategy_label: GROUP_STRATEGY_LABEL[row.strategy] ?? row.strategy,
    sticky: GROUP_STICKY.includes(row.sticky) ? row.sticky : 'session',
    hidden: Boolean(row.hidden),
    members,
    member_count: members.length,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listGroups() {
  return getDb().prepare('SELECT * FROM gateway_groups ORDER BY created_at ASC').all().map(publicGroup);
}

export function getGroupInternal(id) {
  const row = getDb().prepare('SELECT * FROM gateway_groups WHERE id = ?').get(String(id ?? ''));
  return row ? publicGroup(row) : null;
}

export function resolveGroupRef(ref) {
  const value = String(ref ?? '').trim();
  if (!value) return null;
  const db = getDb();
  const byId = db.prepare('SELECT * FROM gateway_groups WHERE id = ?').get(value);
  if (byId) return publicGroup(byId);
  const byName = db.prepare('SELECT * FROM gateway_groups WHERE name = ?').get(value);
  return byName ? publicGroup(byName) : null;
}

function validateGroupInput(input, existing = null) {
  const name = input.name === undefined ? existing?.name : String(input.name ?? '').trim();
  if (!name) throw gatewayError(400, 'NAME_REQUIRED', '填写模型组名称');
  if (name.length > 80) throw gatewayError(400, 'NAME_TOO_LONG', '模型组名称不能超过 80 个字符');
  const strategy = input.strategy === undefined ? (existing?.strategy ?? 'sequential') : String(input.strategy);
  if (!GROUP_STRATEGIES.includes(strategy)) throw gatewayError(400, 'GROUP_STRATEGY_INVALID', '分配策略不合法');
  const sticky = input.sticky === undefined ? (existing?.sticky ?? 'session') : String(input.sticky);
  if (!GROUP_STICKY.includes(sticky)) throw gatewayError(400, 'GROUP_STICKY_INVALID', '固定方式不合法');
  const hidden = input.hidden === undefined ? Boolean(existing?.hidden) : Boolean(input.hidden);
  const members = input.members === undefined ? (existing?.members ?? []) : normalizeGroupMembers(input.members);
  const providers = new Map(listProviders().map((item) => [item.id, item]));
  for (const member of members) {
    if (!providers.has(member.provider_id)) throw gatewayError(400, 'GROUP_MEMBER_PROVIDER_INVALID', `成员供应商不存在：${member.provider_id}`);
  }
  if (members.length === 0) throw gatewayError(400, 'GROUP_EMPTY', '模型组至少需要一个成员');
  return { name, strategy, sticky, hidden, members };
}

export function createGroup(personId, input = {}) {
  const data = validateGroupInput(input);
  const id = makeId('grp');
  const now = nowIso();
  getDb().prepare(`INSERT INTO gateway_groups (id, name, strategy, sticky, hidden, members_json, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, data.name, data.strategy, data.sticky, data.hidden ? 1 : 0, JSON.stringify(data.members), personId, now, now,
  );
  return getGroupInternal(id);
}

export function updateGroup(id, input = {}) {
  const existing = getGroupInternal(id);
  if (!existing) throw gatewayError(404, 'GROUP_NOT_FOUND', '模型组不存在');
  const data = validateGroupInput(input, existing);
  getDb().prepare(`UPDATE gateway_groups SET name = ?, strategy = ?, sticky = ?, hidden = ?, members_json = ?, updated_at = ? WHERE id = ?`)
    .run(data.name, data.strategy, data.sticky, data.hidden ? 1 : 0, JSON.stringify(data.members), nowIso(), existing.id);
  return getGroupInternal(existing.id);
}

export function deleteGroup(id) {
  const existing = getGroupInternal(id);
  if (!existing) throw gatewayError(404, 'GROUP_NOT_FOUND', '模型组不存在');
  const bindings = getDb().prepare("SELECT model FROM gateway_bindings WHERE status = 'connected'").all();
  if (bindings.some((row) => row.model === `group/${existing.id}` || row.model === `group/${existing.name}`)) {
    throw gatewayError(409, 'GROUP_IN_USE', '有已接入的 Agent 正在使用这个模型组，先切换或断开再删除');
  }
  getDb().prepare('DELETE FROM gateway_groups WHERE id = ?').run(existing.id);
  return { ok: true, id: existing.id };
}

function globMatch(pattern, value) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(String(value));
}

function expandGroupCandidates(group) {
  const out = [];
  for (const member of group.members ?? []) {
    if (member.enabled === false) continue;
    const provider = getProviderInternal(member.provider_id);
    if (!provider || !provider.enabled || !provider.has_key) continue;
    const model = String(member.model ?? '');
    if (model.includes('*') || model.includes('?')) {
      for (const matched of provider.models.filter((item) => globMatch(model, item))) {
        out.push({ provider, upstreamModel: matched, weight: member.weight ?? 1, group_id: group.id });
      }
    } else {
      out.push({ provider, upstreamModel: model, weight: member.weight ?? 1, group_id: group.id });
    }
  }
  return out;
}

function recentModelSpeed(providerId, model) {
  const row = getDb().prepare(`SELECT AVG(ttft_ms) AS avg_ttft, COUNT(*) AS calls FROM gateway_requests
    WHERE status = 'ok' AND provider_id = ? AND upstream_model = ? AND ttft_ms IS NOT NULL AND created_at >= ?`)
    .get(providerId, model, dayAgoIso());
  if (!row || Number(row.calls ?? 0) === 0) return Number.POSITIVE_INFINITY;
  return Number(row.avg_ttft);
}

function stickyPrimary(group, sessionKey, candidates, choose) {
  const cacheKey = `${group.id}:${sessionKey}`;
  const existing = GROUP_RUNTIME.sticky.get(cacheKey);
  if (existing && (group.sticky === 'session' || existing.at + 300_000 > Date.now()) && candidates.some((item) => keyOfCandidate(item) === existing.key)) {
    return existing.key;
  }
  const key = choose();
  if (GROUP_RUNTIME.sticky.size > 800) {
    const oldest = GROUP_RUNTIME.sticky.keys().next().value;
    if (oldest !== undefined) GROUP_RUNTIME.sticky.delete(oldest);
  }
  GROUP_RUNTIME.sticky.set(cacheKey, { key, at: Date.now() });
  return key;
}

function keyOfCandidate(item) {
  return `${item.provider.id}|${item.upstreamModel}`;
}

export function groupCandidates(group, sessionKey = 'default') {
  let candidates = expandGroupCandidates(group);
  if (candidates.length === 0) return [];
  const keyOf = keyOfCandidate;
  let primaryKey = keyOf(candidates[0]);
  if (group.strategy === 'manual') return [candidates[0]];
  if (group.strategy === 'sequential') return candidates;
  if (group.strategy === 'round_robin') {
    primaryKey = stickyPrimary(group, sessionKey, candidates, () => {
      const next = GROUP_RUNTIME.rr.get(group.id) ?? 0;
      GROUP_RUNTIME.rr.set(group.id, next + 1);
      return keyOf(candidates[next % candidates.length]);
    });
  } else if (group.strategy === 'weighted') {
    primaryKey = stickyPrimary(group, sessionKey, candidates, () => {
      const total = candidates.reduce((sum, item) => sum + Math.max(1, item.weight ?? 1), 0);
      const next = GROUP_RUNTIME.weighted.get(group.id) ?? 0;
      GROUP_RUNTIME.weighted.set(group.id, next + 1);
      let cursor = next % total;
      for (const item of candidates) {
        cursor -= Math.max(1, item.weight ?? 1);
        if (cursor < 0) return keyOf(item);
      }
      return keyOf(candidates[0]);
    });
  } else if (group.strategy === 'quota') {
    candidates = candidates
      .map((item, index) => ({ item, index, quota: providerQuotaRemaining(item.provider) }))
      .sort((a, b) => b.quota - a.quota || a.index - b.index)
      .map((entry) => entry.item);
    primaryKey = stickyPrimary(group, sessionKey, candidates, () => keyOf(candidates[0]));
  } else if (group.strategy === 'speed') {
    candidates = candidates
      .map((item, index) => ({ item, index, speed: recentModelSpeed(item.provider.id, item.upstreamModel) }))
      .sort((a, b) => (Number.isFinite(a.speed) ? a.speed : Number.MAX_SAFE_INTEGER) - (Number.isFinite(b.speed) ? b.speed : Number.MAX_SAFE_INTEGER) || a.index - b.index)
      .map((entry) => entry.item);
    primaryKey = stickyPrimary(group, sessionKey, candidates, () => keyOf(candidates[0]));
  }
  const primaryIndex = candidates.findIndex((item) => keyOf(item) === primaryKey);
  if (primaryIndex <= 0) return candidates;
  return [...candidates.slice(primaryIndex), ...candidates.slice(0, primaryIndex)];
}

export function hiddenModelKeys() {
  const keys = new Set();
  for (const group of listGroups()) {
    if (!group.hidden) continue;
    for (const member of group.members ?? []) {
      if (member.enabled !== false) keys.add(`${member.provider_id}|${member.model}`);
    }
  }
  return keys;
}

/* ---------- 请求记录与统计 ---------- */

function costOf(provider, promptTokens, completionTokens) {
  const inputPrice = Number(provider?.input_price ?? 0);
  const outputPrice = Number(provider?.output_price ?? 0);
  if (!provider || (inputPrice <= 0 && outputPrice <= 0)) return null;
  if (promptTokens == null && completionTokens == null) return null;
  const cost = ((promptTokens ?? 0) / 1_000_000) * inputPrice + ((completionTokens ?? 0) / 1_000_000) * outputPrice;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function recordGatewayRequest(entry = {}) {
  const provider = entry.provider_id ? getProviderInternal(entry.provider_id) : null;
  const prompt = Number.isFinite(entry.prompt_tokens) ? entry.prompt_tokens : null;
  const completion = Number.isFinite(entry.completion_tokens) ? entry.completion_tokens : null;
  const total = Number.isFinite(entry.total_tokens) ? entry.total_tokens : (prompt != null || completion != null ? (prompt ?? 0) + (completion ?? 0) : null);
  const cost = entry.cost_cny !== undefined ? entry.cost_cny : costOf(provider, prompt, completion);
  const cacheRead = Number.isFinite(entry.cache_read_tokens) ? entry.cache_read_tokens : null;
  const cacheWrite = Number.isFinite(entry.cache_write_tokens) ? entry.cache_write_tokens : null;
  const ttft = Number.isFinite(entry.ttft_ms) ? Math.max(0, Math.trunc(entry.ttft_ms)) : null;
  const attempts = Array.isArray(entry.attempts) && entry.attempts.length
    ? JSON.stringify(entry.attempts.slice(0, 8))
    : null;
  const id = getDb().prepare(`INSERT INTO gateway_requests
    (person_id, agent, path, request_model, provider_id, provider_name, upstream_model, protocol_in, protocol_upstream, status, http_status,
     prompt_tokens, completion_tokens, total_tokens, cost_cny, failovers, duration_ms, ttft_ms, session_key, cache_read_tokens, cache_write_tokens,
     attempts_json, model_group_id, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    entry.person_id ?? null,
    String(entry.agent ?? 'gateway').slice(0, 80) || 'gateway',
    String(entry.path ?? '').slice(0, 120),
    String(entry.request_model ?? '').slice(0, 160),
    entry.provider_id ?? null,
    provider?.name ?? entry.provider_name ?? null,
    String(entry.upstream_model ?? '').slice(0, 160),
    entry.protocol_in ?? null,
    entry.protocol_upstream ?? null,
    entry.status === 'ok' ? 'ok' : 'error',
    Number.isFinite(entry.http_status) ? entry.http_status : null,
    prompt, completion, total,
    cost,
    Math.max(0, Math.trunc(Number(entry.failovers ?? 0) || 0)),
    Number.isFinite(entry.duration_ms) ? Math.max(0, Math.trunc(entry.duration_ms)) : null,
    ttft,
    entry.session_key ? String(entry.session_key).slice(0, 160) : null,
    cacheRead, cacheWrite,
    attempts,
    entry.model_group_id ? String(entry.model_group_id).slice(0, 80) : null,
    entry.error ? redactSecrets(String(entry.error)).slice(0, 400) : null,
    nowIso(),
  );
  return Number(id.lastInsertRowid);
}

function todayStartIso() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

function dayAgoIso() {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}

export function listGatewayRequests({ limit = 30, personId = null } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 30)));
  const rows = personId
    ? getDb().prepare('SELECT * FROM gateway_requests WHERE person_id = ? OR person_id IS NULL ORDER BY id DESC LIMIT ?').all(personId, safeLimit)
    : getDb().prepare('SELECT * FROM gateway_requests ORDER BY id DESC LIMIT ?').all(safeLimit);
  return rows.map((row) => ({
    id: row.id,
    agent: row.agent,
    path: row.path,
    request_model: row.request_model,
    provider_id: row.provider_id,
    provider_name: row.provider_name,
    upstream_model: row.upstream_model,
    protocol_in: row.protocol_in,
    protocol_upstream: row.protocol_upstream,
    status: row.status,
    http_status: row.http_status,
    prompt_tokens: row.prompt_tokens,
    completion_tokens: row.completion_tokens,
    total_tokens: row.total_tokens,
    cost_cny: row.cost_cny,
    failovers: row.failovers,
    duration_ms: row.duration_ms,
    ttft_ms: row.ttft_ms ?? null,
    session_key: row.session_key ?? null,
    cache_read_tokens: row.cache_read_tokens ?? null,
    cache_write_tokens: row.cache_write_tokens ?? null,
    attempts: (() => { try { const value = JSON.parse(row.attempts_json ?? '[]'); return Array.isArray(value) ? value : []; } catch { return []; } })(),
    model_group_id: row.model_group_id ?? null,
    error: row.error,
    created_at: row.created_at,
  }));
}

export function gatewayStats(personId = null) {
  const db = getDb();
  const today = todayStartIso();
  const recent = dayAgoIso();
  const scope = personId ? 'WHERE (person_id = ? OR person_id IS NULL) AND created_at >= ?' : 'WHERE created_at >= ?';
  const params = personId ? [personId, today] : [today];
  const day = db.prepare(`SELECT COUNT(*) AS calls,
      SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_calls,
      SUM(COALESCE(total_tokens, 0)) AS tokens,
      SUM(CASE WHEN total_tokens IS NOT NULL THEN 1 ELSE 0 END) AS token_rows,
      SUM(cost_cny) AS cost,
      SUM(CASE WHEN cost_cny IS NOT NULL THEN 1 ELSE 0 END) AS cost_rows
    FROM gateway_requests ${scope}`).get(...params);
  const recentParams = personId ? [personId, recent] : [recent];
  const recentRow = db.prepare(`SELECT COUNT(*) AS calls, SUM(failovers) AS failovers FROM gateway_requests ${scope}`).get(...recentParams);
  const calls = Number(day.calls ?? 0);
  const ok = Number(day.ok_calls ?? 0);
  return {
    today: {
      calls,
      success_rate: calls > 0 ? Math.round((ok / calls) * 1000) / 10 : null,
      tokens: calls > 0 ? Number(day.tokens ?? 0) : null,
      cost_cny: Number(day.cost_rows ?? 0) > 0 ? Math.round(Number(day.cost ?? 0) * 1_000_000) / 1_000_000 : null,
    },
    gateway: {
      recent_calls: Number(recentRow.calls ?? 0),
      recent_failovers: Number(recentRow.failovers ?? 0),
      ...runtimeCounts(),
    },
  };
}

/* ---------- Agent 接入 Codex ---------- */

function homeDir() {
  return process.env.CAPCLOUD_HOME_DIR ? path.resolve(process.env.CAPCLOUD_HOME_DIR) : os.homedir();
}

function codexConfigPath() {
  return path.join(homeDir(), '.codex', 'config.toml');
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

function codexDirectSummary() {
  const text = readText(codexConfigPath()) ?? '';
  const root = text.split(/\r?\n/);
  const firstTable = root.findIndex((line) => /^\s*\[/.test(line));
  const head = firstTable === -1 ? root : root.slice(0, firstTable);
  const pick = (key) => {
    const line = head.find((item) => new RegExp(`^\\s*${key}\\s*=`).test(item));
    const match = line?.match(/=\s*"([^"]*)"/);
    return match?.[1] ?? '';
  };
  return { model_provider: pick('model_provider'), model: pick('model') };
}

const GATEWAY_ROOT_BEGIN = '# >>> system8 gateway root >>>';
const GATEWAY_ROOT_END = '# <<< system8 gateway root <<<';
const GATEWAY_PROVIDER_BEGIN = '# >>> system8 gateway provider >>>';
const GATEWAY_PROVIDER_END = '# <<< system8 gateway provider <<<';

function stripManagedSections(text) {
  let out = String(text ?? '').replace(/\r\n/g, '\n');
  for (const [begin, end] of [[GATEWAY_ROOT_BEGIN, GATEWAY_ROOT_END], [GATEWAY_PROVIDER_BEGIN, GATEWAY_PROVIDER_END]]) {
    const pattern = new RegExp(`${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'g');
    out = out.replace(pattern, '');
  }
  return out;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex');
}

function splitConfigRoot(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTable === -1) firstTable = lines.length;
  return { rootLines: lines.slice(0, firstTable), tableLines: lines.slice(firstTable) };
}

function configBodyForCompare(text) {
  const cleaned = stripManagedSections(text);
  const { rootLines, tableLines } = splitConfigRoot(cleaned);
  const root = rootLines.filter((line) => !/^\s*(model_provider|model)\s*=/.test(line));
  while (root.length && !root[root.length - 1].trim()) root.pop();
  while (tableLines.length && !tableLines[tableLines.length - 1].trim()) tableLines.pop();
  const rootText = root.join('\n').trim();
  const tableText = tableLines.join('\n').trimEnd();
  if (rootText && tableText) return `${rootText}\n\n${tableText}`;
  return rootText || tableText;
}

function managedRootLinesOf(text) {
  const { rootLines } = splitConfigRoot(stripManagedSections(text));
  return rootLines.filter((line) => /^\s*(model_provider|model)\s*=/.test(line));
}

function parseManagedSnapshot(binding) {
  try {
    const parsed = JSON.parse(binding?.managed_json ?? 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildCodexGatewayConfig(before, { gatewayUrl, token, model }) {
  const cleaned = stripManagedSections(before ?? '');
  const lines = cleaned.split(/\r?\n/);
  let firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTable === -1) firstTable = lines.length;
  const rootLines = lines.slice(0, firstTable)
    .filter((line) => !/^\s*model_provider\s*=/.test(line) && !/^\s*model\s*=/.test(line));
  while (rootLines.length > 0 && !rootLines[rootLines.length - 1].trim()) rootLines.pop();
  const restLines = lines.slice(firstTable);
  const rootBlock = [
    GATEWAY_ROOT_BEGIN,
    'model_provider = "system8"',
    `model = ${JSON.stringify(model)}`,
    GATEWAY_ROOT_END,
  ].join('\n');
  const providerBlock = [
    GATEWAY_PROVIDER_BEGIN,
    '[model_providers.system8]',
    'name = "System8"',
    `base_url = ${JSON.stringify(gatewayUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    `experimental_bearer_token = ${JSON.stringify(token)}`,
    GATEWAY_PROVIDER_END,
  ].join('\n');
  const parts = [rootBlock];
  if (rootLines.join('\n').trim()) parts.push(rootLines.join('\n'));
  if (restLines.join('\n').trim()) parts.push(restLines.join('\n').trimEnd());
  parts.push(providerBlock);
  return `${parts.join('\n\n')}\n`;
}

function maskGatewaySecrets(text) {
  if (!text) return text;
  return String(text)
    .replace(/(experimental_bearer_token\s*=\s*")[^"]*(")/gi, '$1<redacted>$2')
    .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, '$1<redacted>')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<redacted>');
}

function lineDiff(before, after) {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  const n = a.length;
  const m = b.length;
  // 配置通常只有几十行；超大文件退化为尾段对比，避免在请求线程里做 O(n*m) 的大矩阵。
  if (n * m > 600_000) {
    const rows = [];
    for (let i = 0; i < Math.min(n, m); i += 1) rows.push(a[i] === b[i] ? { type: 'same', text: a[i] } : { type: 'replace-old', text: a[i] });
    for (let i = Math.min(n, m); i < n; i += 1) rows.push({ type: 'remove', text: a[i] });
    for (let i = Math.min(n, m); i < m; i += 1) rows.push({ type: 'add', text: b[i] });
    return rows.map((row) => (row.type === 'replace-old' ? { type: 'remove', text: row.text } : row));
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'remove', text: a[i] });
      i += 1;
    } else {
      rows.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) { rows.push({ type: 'remove', text: a[i] }); i += 1; }
  while (j < m) { rows.push({ type: 'add', text: b[j] }); j += 1; }
  return rows;
}

function backupPathFor(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${file}.system8-gateway-backup-${stamp}`;
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${file}.system8-gateway-backup-${stamp}-${index}`;
    index += 1;
  }
  return candidate;
}

function atomicWrite(file, text) {
  const tmp = `${file}.system8-gateway-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function getBinding(personId, agentKey) {
  return getDb().prepare('SELECT * FROM gateway_bindings WHERE person_id = ? AND agent_key = ?').get(personId, agentKey) ?? null;
}

function saveBinding(personId, agentKey, patch) {
  const now = nowIso();
  const existing = getBinding(personId, agentKey);
  const status = patch.status ?? existing?.status ?? 'connected';
  const next = {
    model: patch.model !== undefined ? patch.model : (existing?.model ?? ''),
    config_path: patch.config_path !== undefined ? patch.config_path : (existing?.config_path ?? null),
    backup_path: patch.backup_path !== undefined ? patch.backup_path : (existing?.backup_path ?? null),
    config_sha256: patch.config_sha256 !== undefined ? patch.config_sha256 : (existing?.config_sha256 ?? null),
    status,
    agent_token: patch.agent_token !== undefined ? patch.agent_token : (existing?.agent_token ?? null),
    managed_json: patch.managed_json !== undefined ? patch.managed_json : (existing?.managed_json ?? null),
    connected_at: status === 'connected'
      ? (existing?.status === 'connected' && existing?.connected_at ? existing.connected_at : now)
      : (existing?.connected_at ?? null),
    disconnected_at: status === 'disconnected' ? now : (existing?.disconnected_at ?? null),
  };
  if (!existing) {
    getDb().prepare(`INSERT INTO gateway_bindings
      (person_id, agent_key, mode, model, config_path, backup_path, config_sha256, status, connected_at, disconnected_at, updated_at, agent_token, managed_json)
      VALUES (?, ?, 'gateway', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      personId, agentKey, next.model, next.config_path, next.backup_path, next.config_sha256,
      next.status, next.connected_at, next.disconnected_at, now, next.agent_token, next.managed_json,
    );
  } else {
    getDb().prepare(`UPDATE gateway_bindings SET mode = 'gateway', model = ?, config_path = ?, backup_path = ?, config_sha256 = ?,
      status = ?, connected_at = ?, disconnected_at = ?, updated_at = ?, agent_token = ?, managed_json = ?
      WHERE person_id = ? AND agent_key = ?`).run(
      next.model, next.config_path, next.backup_path, next.config_sha256,
      next.status, next.connected_at, next.disconnected_at, now, next.agent_token, next.managed_json,
      personId, agentKey,
    );
  }
  return getBinding(personId, agentKey);
}

export function listGatewayAgents(personId) {
  return scanClients().then((items) => items.map((item) => {
    const binding = getBinding(personId, item.key);
    const providers = listProviders();
    const boundProvider = binding?.status === 'connected' && binding.model
      ? resolveBindingProvider(providers, binding.model)
      : null;
    const connected = binding?.status === 'connected';
    const baseModel = binding?.model?.includes('/') ? binding.model.slice(binding.model.indexOf('/') + 1) : binding?.model;
    const changed = connected && binding.config_sha256 && item.config_sha256 && binding.config_sha256 !== item.config_sha256;
    const direct = item.key === 'codex' ? codexDirectSummary() : { model_provider: '', model: '' };
    return {
      key: item.key,
      name: item.name,
      vendor: item.vendor,
      installed: item.installed,
      version: item.version,
      config_path: item.config_path,
      config_exists: item.config_exists,
      supported: item.key === 'codex',
      mode: connected ? 'gateway' : 'direct',
      label: connected
        ? `本地服务${baseModel ? ` · ${baseModel}` : ''}`
        : item.key === 'codex'
          ? (direct.model || direct.model_provider ? `直连${direct.model ? ` · ${direct.model}` : direct.model_provider ? ` · ${direct.model_provider}` : ''}` : '直连')
          : '未接入本地服务',
      direct_provider: direct.model_provider,
      direct_model: direct.model,
      binding: connected ? {
        model: binding.model,
        provider_id: boundProvider?.id ?? null,
        provider_name: boundProvider?.name ?? null,
        config_path: binding.config_path,
        backup_path: binding.backup_path,
        config_sha256: binding.config_sha256,
        token_hint: binding.agent_token ? maskAgentToken(binding.agent_token) : null,
        connected_at: binding.connected_at,
        config_changed: Boolean(changed),
      } : null,
    };
  }));
}

// 写进 Codex 配置的 model 尽量保持干净的模型名；只有多个可用供应商提供同名模型时才保留 providerId/model 前缀来指定上游。
function configModelFor(providers, model) {
  if (!model.includes('/')) return model;
  const slash = model.indexOf('/');
  const prefix = model.slice(0, slash);
  const upstreamModel = model.slice(slash + 1);
  const chosen = providers.find((provider) => provider.id === prefix || provider.name.toLowerCase() === prefix.toLowerCase());
  if (!chosen) return model;
  const ambiguous = providers.some((provider) => provider.id !== chosen.id && provider.enabled && provider.has_key && provider.models.includes(upstreamModel));
  return ambiguous ? model : upstreamModel;
}

export function previewGatewayAgent(personId, agentKey, gatewayUrl, input = {}) {
  if (agentKey !== 'codex') throw gatewayError(400, 'AGENT_UNSUPPORTED', '当前版本只支持一键接入 Codex；其他客户端可稍后手动配置');
  const rawModel = String(input.model ?? '').trim();
  if (!rawModel) throw gatewayError(400, 'MODEL_REQUIRED', '先选择要使用的模型');
  const model = configModelFor(listProviders({ includeDisabled: false }), rawModel);
  const settings = getGatewaySettings();
  const file = codexConfigPath();
  const before = readText(file);
  const binding = getBinding(personId, agentKey);
  const existingBlock = /^\s*\[model_providers\.system8\]/m.test(before ?? '') && !stripManagedSections(before ?? '').includes('[model_providers.system8]');
  if (existingBlock) throw gatewayError(409, 'CONFIG_CONFLICT', '配置文件里已有手写的 [model_providers.system8]，System8 不覆盖，请先移走');
  const previewToken = binding?.status === 'connected' && binding.agent_token ? binding.agent_token : 's8gw_preview_token';
  const desired = buildCodexGatewayConfig(before, { gatewayUrl, token: previewToken, model });
  return {
    key: agentKey,
    name: 'Codex CLI',
    file,
    exists: before !== null,
    configured: binding?.status === 'connected',
    backup_path: before !== null ? `${file}.system8-gateway-backup-<timestamp>` : null,
    preserved_note: '只替换受管的 model_provider / model 根键并追加 system8 供应商块；其他配置原样保留，断开时只撤销这些改动',
    token_note: '为这个 Agent 单独生成网关令牌写入本机配置，不会返回给浏览器；断开后令牌立即失效',
    model,
    gateway_url: gatewayUrl,
    diff: lineDiff(maskGatewaySecrets(before ?? ''), maskGatewaySecrets(desired)),
  };
}

export function connectGatewayAgent(personId, agentKey, gatewayUrl, input = {}) {
  if (agentKey !== 'codex') throw gatewayError(400, 'AGENT_UNSUPPORTED', '当前版本只支持一键接入 Codex');
  if (input.confirm !== true) throw gatewayError(400, 'CONFIRM_REQUIRED', '写入客户端配置需要显式确认');
  const rawModel = String(input.model ?? '').trim();
  if (!rawModel) throw gatewayError(400, 'MODEL_REQUIRED', '先选择要使用的模型');
  const enabledProviders = listProviders({ includeDisabled: false });
  const upstreamModel = rawModel.includes('/') ? rawModel.slice(rawModel.indexOf('/') + 1) : rawModel;
  const groupTarget = rawModel.startsWith('group/') ? resolveGroupRef(rawModel.slice('group/'.length)) : null;
  if (!groupTarget && !enabledProviders.some((provider) => provider.enabled && provider.has_key && provider.models.includes(upstreamModel))) {
    throw gatewayError(400, 'MODEL_UNAVAILABLE', '启用的共享供应商里没有带 Key 的这个模型');
  }
  if (groupTarget && groupCandidates(groupTarget, 'model-check').length === 0) {
    throw gatewayError(400, 'GROUP_EMPTY', '这个模型组里没有当前可用的成员');
  }
  const model = configModelFor(enabledProviders, rawModel);
  const file = codexConfigPath();
  const before = readText(file);
  if (before !== null && /^\s*\[model_providers\.system8\]/m.test(before) && !stripManagedSections(before).includes('[model_providers.system8]')) {
    throw gatewayError(409, 'CONFIG_CONFLICT', '配置文件里已有手写 [model_providers.system8]，System8 不覆盖');
  }
  const existing = getBinding(personId, agentKey);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = existing?.status === 'connected' ? existing.backup_path : null;
  if (before !== null && !backup) {
    backup = backupPathFor(file);
    fs.copyFileSync(file, backup);
  }
  const managedJson = existing?.status === 'connected' && existing.managed_json
    ? existing.managed_json
    : JSON.stringify({
      original_root_lines: managedRootLinesOf(before ?? ''),
      base_body_sha256: sha256Text(configBodyForCompare(before ?? '')),
    });
  const agentToken = existing?.status === 'connected' && existing.agent_token
    ? existing.agent_token
    : `s8gw_${agentKey}_${crypto.randomBytes(24).toString('hex')}`;
  const after = buildCodexGatewayConfig(before, { gatewayUrl, token: agentToken, model });
  atomicWrite(file, after);
  const verifyText = readText(file) ?? '';
  if (!verifyText.includes('base_url = ' + JSON.stringify(gatewayUrl)) || !/^\s*model_provider\s*=\s*"system8"/m.test(verifyText)) {
    if (before !== null) atomicWrite(file, before);
    else fs.rmSync(file, { force: true });
    throw gatewayError(500, 'WRITE_VERIFY_FAILED', '写入后校验失败，已回滚');
  }
  invalidateScan();
  const binding = saveBinding(personId, agentKey, {
    model,
    config_path: file,
    backup_path: backup,
    config_sha256: sha256File(file),
    status: 'connected',
    agent_token: agentToken,
    managed_json: managedJson,
  });
  return {
    ok: true,
    key: agentKey,
    file,
    backup_path: binding.backup_path,
    config_sha256: binding.config_sha256,
    model,
    token_hint: maskAgentToken(binding.agent_token),
    gateway_url: gatewayUrl,
    status: 'connected',
  };
}

function restoreTextForBinding(binding, currentText) {
  const current = currentText ?? readText(binding?.config_path || codexConfigPath()) ?? '';
  const snapshot = parseManagedSnapshot(binding);
  if (!snapshot || typeof snapshot.base_body_sha256 !== 'string') {
    // 兼容没有受管快照的旧绑定：有备份就恢复备份，否则只移除受管块。
    if (binding?.backup_path && fs.existsSync(binding.backup_path)) {
      return { text: readText(binding.backup_path) ?? '', mode: 'backup' };
    }
    return { text: stripManagedSections(current).replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n'), mode: 'strip' };
  }
  const currentBodySha = sha256Text(configBodyForCompare(current));
  if (snapshot.base_body_sha256 === currentBodySha && binding?.backup_path && fs.existsSync(binding.backup_path)) {
    return { text: readText(binding.backup_path) ?? '', mode: 'backup' };
  }
  // 外部工具在接入期间改过其他配置：只撤销 System8 写过的受管内容，保留当前文件里的其他改动。
  const cleaned = stripManagedSections(current).replace(/\n{3,}/g, '\n\n');
  const { rootLines, tableLines } = splitConfigRoot(cleaned);
  const remainingRoot = rootLines.filter((line) => !/^\s*(model_provider|model)\s*=/.test(line));
  while (remainingRoot.length && !remainingRoot[remainingRoot.length - 1].trim()) remainingRoot.pop();
  const originalRoot = Array.isArray(snapshot.original_root_lines) ? snapshot.original_root_lines : [];
  const root = [...originalRoot, ...remainingRoot];
  while (root.length && !root[0].trim()) root.shift();
  while (tableLines.length && !tableLines[tableLines.length - 1].trim()) tableLines.pop();
  const parts = [];
  if (root.some((line) => line.trim())) parts.push(root.join('\n').trim());
  if (tableLines.some((line) => line.trim())) parts.push(tableLines.join('\n').trimEnd());
  return { text: `${parts.join('\n\n')}\n`, mode: 'field-level' };
}

export function previewGatewayDisconnect(personId, agentKey) {
  const binding = getBinding(personId, agentKey);
  if (!binding || binding.status !== 'connected') throw gatewayError(409, 'NOT_CONNECTED', '这个 Agent 当前没有接入本地服务');
  const file = binding.config_path || codexConfigPath();
  const current = readText(file) ?? '';
  const outcome = restoreTextForBinding(binding, current);
  const snapshot = parseManagedSnapshot(binding);
  const changed = snapshot?.base_body_sha256
    ? sha256Text(configBodyForCompare(current)) !== snapshot.base_body_sha256
    : Boolean(binding.config_sha256 && sha256File(file) && binding.config_sha256 !== sha256File(file));
  return {
    key: agentKey,
    file,
    backup_path: binding.backup_path,
    changed,
    restore_mode: outcome.mode,
    diff: lineDiff(maskGatewaySecrets(current), maskGatewaySecrets(outcome.text)),
  };
}

export function disconnectGatewayAgent(personId, agentKey, input = {}) {
  const binding = getBinding(personId, agentKey);
  if (!binding || binding.status !== 'connected') throw gatewayError(409, 'NOT_CONNECTED', '这个 Agent 当前没有接入本地服务');
  const file = binding.config_path || codexConfigPath();
  if (!fs.existsSync(file)) throw gatewayError(409, 'CONFIG_MISSING', '客户端配置文件已经不存在');
  const currentSha = sha256File(file);
  if (input.force !== true && binding.config_sha256 && currentSha !== binding.config_sha256) {
    throw gatewayError(409, 'CONFIG_CHANGED', '接入之后配置文件被外部修改过，先查看差异再确认还原', {
      changed: true,
      file,
      diff: previewGatewayDisconnect(personId, agentKey).diff,
    });
  }
  const current = readText(file) ?? '';
  const safety = backupPathFor(file);
  fs.copyFileSync(file, safety);
  const outcome = restoreTextForBinding(binding, current);
  atomicWrite(file, outcome.text);
  invalidateScan();
  const record = saveBinding(personId, agentKey, {
    status: 'disconnected',
    config_sha256: sha256File(file),
    agent_token: null,
  });
  return {
    ok: true,
    key: agentKey,
    file,
    restored_from: outcome.mode === 'backup' ? binding.backup_path ?? null : null,
    restore_mode: outcome.mode,
    safety_backup: safety,
    config_sha256: record.config_sha256,
    status: 'disconnected',
  };
}

export async function getGatewayOverview(personId, gatewayUrl) {
  const agents = await listGatewayAgents(personId);
  const stats = gatewayStats(personId);
  const today = todayStartIso();
  const todayCalls = new Map(
    getDb().prepare(`SELECT provider_id, COUNT(*) AS calls FROM gateway_requests
      WHERE provider_id IS NOT NULL AND created_at >= ? ${personId ? 'AND (person_id = ? OR person_id IS NULL)' : ''} GROUP BY provider_id`)
      .all(...(personId ? [today, personId] : [today])).map((row) => [row.provider_id, Number(row.calls)]),
  );
  const providers = listProviders().map((provider) => ({
    ...provider,
    today_calls: todayCalls.get(provider.id) ?? 0,
  }));
  const settings = getGatewaySettings();
  return {
    gateway: {
      base_url: gatewayUrl,
      token_hint: gatewayTokenHint(),
      key_policy: settings.key_policy,
      disable_on_auth_error: settings.disable_on_auth_error,
      ...stats.gateway,
    },
    today: stats.today,
    agents,
    providers,
    groups: listGroups(),
    requests: listGatewayRequests({ limit: 12, personId }),
    protocols: GATEWAY_PROTOCOLS.map((item) => ({ key: item, label: PROTOCOL_LABEL[item] })),
  };
}