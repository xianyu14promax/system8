import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { gatewayError } from './gateway.mjs';

/**
 * MCP / Prompt / Skill 共享资产库与按客户端同步。
 * - 只管理 System8 自己的条目和受管块，不覆盖用户的其他配置。
 * - 写入前备份，写入后记录校验值；外部改过就报冲突，不盲写。
 * - “写了配置”不等于“客户端已加载”，界面按写入与冲突事实展示。
 */

export const ASSET_KINDS = ['mcp', 'prompt', 'skill'];

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function homeDir() {
  return process.env.CAPCLOUD_HOME_DIR ? path.resolve(process.env.CAPCLOUD_HOME_DIR) : os.homedir();
}

function expandHome(p) {
  return p.startsWith('~/') || p.startsWith('~\\') ? path.join(homeDir(), p.slice(2)) : p;
}

function backupFile(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const target = `${file}.system8-assets-backup-${stamp}`;
  fs.copyFileSync(file, target);
  return target;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

getDb().exec(`
  CREATE TABLE IF NOT EXISTS gateway_assets (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL DEFAULT '{}',
    content TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_asset_syncs (
    asset_id TEXT NOT NULL,
    client_key TEXT NOT NULL,
    target_path TEXT,
    detail TEXT NOT NULL DEFAULT '',
    written_json TEXT NOT NULL DEFAULT '{}',
    written_sha256 TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL,
    PRIMARY KEY (asset_id, client_key)
  );
`);

const MCP_BLOCK_START = '# >>> system8 assets mcp >>>';
const MCP_BLOCK_END = '# <<< system8 assets mcp <<<';
const PROMPT_BLOCK_START = '<!-- >>> system8 prompts >>> -->';
const PROMPT_BLOCK_END = '<!-- <<< system8 prompts <<< -->';

export const ASSET_CLIENTS = [
  {
    key: 'claude-code', name: 'Claude Code', format: 'json',
    mcp: { path: '~/.claude.json', root: 'mcpServers' },
    prompt: { path: '~/.claude/CLAUDE.md' },
    skillDir: '~/.claude/skills',
  },
  {
    key: 'codex', name: 'Codex CLI', format: 'toml-block',
    mcp: { path: '~/.codex/config.toml' },
    prompt: { path: '~/.codex/AGENTS.md' },
    skillDir: null,
  },
  {
    key: 'hermes', name: 'Hermes Agent', format: 'yaml-block',
    mcp: { path: '~/.hermes/config.yaml' },
    prompt: { path: '~/.hermes/SOUL.md' },
    skillDir: '~/.hermes/skills',
  },
  {
    key: 'opencode', name: 'OpenCode', format: 'json',
    mcp: { path: '~/.config/opencode/opencode.json', root: 'mcp' },
    prompt: { path: '~/.config/opencode/AGENTS.md' },
    skillDir: '~/.config/opencode/skills',
  },
  {
    key: 'gemini-cli', name: 'Gemini CLI', format: 'json',
    mcp: { path: '~/.gemini/settings.json', root: 'mcpServers' },
    prompt: { path: '~/.gemini/GEMINI.md' },
    skillDir: null,
  },
];

function clientByKey(key) {
  const client = ASSET_CLIENTS.find((item) => item.key === key);
  if (!client) throw gatewayError(400, 'ASSET_CLIENT_INVALID', '同步目标客户端不存在');
  return client;
}

export function assetClientsPublic() {
  return ASSET_CLIENTS.map((client) => ({
    key: client.key,
    name: client.name,
    supports: {
      mcp: true,
      prompt: Boolean(client.prompt),
      skill: Boolean(client.skillDir),
    },
  }));
}

function parseJson(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function slugify(name) {
  const raw = String(name ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return raw || 'item';
}

function uniqueSlug(kind, name, ignoreId = null) {
  const db = getDb();
  const base = slugify(name);
  let candidate = base;
  for (let n = 2; n < 100; n += 1) {
    const clash = db.prepare('SELECT id FROM gateway_assets WHERE kind = ? AND slug = ? AND id <> ?').get(kind, candidate, ignoreId ?? '');
    if (!clash) return candidate;
    candidate = `${base}-${n}`;
  }
  return `${base}-${crypto.randomBytes(2).toString('hex')}`;
}

function maskMap(map) {
  const out = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = '••••';
  }
  return out;
}

function cleanMap(input, existing = {}, label = '值') {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = String(rawKey ?? '').trim();
    if (!key) continue;
    if (key.length > 120) throw gatewayError(400, 'ASSET_CONFIG_INVALID', `${label}名过长`);
    let value = String(rawValue ?? '');
    if (value === '••••') value = existing[key] ?? '';
    if (!value) continue;
    if (value.length > 4000 || /[\r\n]/.test(value)) throw gatewayError(400, 'ASSET_CONFIG_INVALID', `${label}不能包含换行或过长`);
    out[key] = value;
  }
  return out;
}

function normalizeMcpConfig(input = {}, existingConfig = null) {
  const transport = input.transport === 'stdio' ? 'stdio' : 'http';
  const headers = cleanMap(input.headers, existingConfig?.headers ?? {}, '请求头');
  const env = cleanMap(input.env, existingConfig?.env ?? {}, '环境变量');
  if (transport === 'http') {
    const url = String(input.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) throw gatewayError(400, 'ASSET_CONFIG_INVALID', 'HTTP MCP 需要一个 http:// 或 https:// 地址');
    if (url.length > 1000) throw gatewayError(400, 'ASSET_CONFIG_INVALID', 'MCP 地址过长');
    return { transport, url, headers };
  }
  const command = String(input.command ?? '').trim();
  if (!command) throw gatewayError(400, 'ASSET_CONFIG_INVALID', '本地 MCP 需要可执行命令');
  if (command.length > 500) throw gatewayError(400, 'ASSET_CONFIG_INVALID', '命令过长');
  let args = [];
  if (Array.isArray(input.args)) args = input.args.map((item) => String(item)).filter(Boolean);
  else if (typeof input.args === 'string' && input.args.trim()) args = input.args.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  if (args.length > 40) throw gatewayError(400, 'ASSET_CONFIG_INVALID', '参数过多');
  return { transport, command, args, env };
}

function publicAsset(row) {
  const db = getDb();
  const syncs = db.prepare('SELECT * FROM gateway_asset_syncs WHERE asset_id = ? ORDER BY client_key ASC').all(row.id)
    .map((sync) => ({
      client_key: sync.client_key,
      target_path: sync.target_path,
      detail: sync.detail,
      synced_at: sync.synced_at,
    }));
  const config = parseJson(row.config_json, {});
  const safeConfig = row.kind === 'mcp'
    ? (config.transport === 'stdio'
      ? { transport: 'stdio', command: config.command ?? '', args: config.args ?? [], env: maskMap(config.env) }
      : { transport: 'http', url: config.url ?? '', headers: maskMap(config.headers) })
    : {};
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    slug: row.slug,
    description: row.description ?? '',
    config: safeConfig,
    content: row.content ?? '',
    enabled: Boolean(row.enabled),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    syncs,
  };
}

export function getAssetInternal(id) {
  const row = getDb().prepare('SELECT * FROM gateway_assets WHERE id = ?').get(String(id ?? ''));
  if (!row) return null;
  return { ...row, config: parseJson(row.config_json, {}), enabled: Boolean(row.enabled) };
}

export function listAssets() {
  const rows = getDb().prepare('SELECT * FROM gateway_assets ORDER BY kind ASC, created_at ASC').all();
  return { items: rows.map(publicAsset), clients: assetClientsPublic() };
}

function validateAssetKind(kind) {
  if (!ASSET_KINDS.includes(kind)) throw gatewayError(400, 'ASSET_KIND_INVALID', '资产类型只能是 MCP / Prompt / Skill');
}

function validateAssetBasics(input, existing = null) {
  const kind = existing?.kind ?? String(input.kind ?? '');
  validateAssetKind(kind);
  const name = input.name === undefined ? existing?.name : String(input.name ?? '').trim();
  if (!name) throw gatewayError(400, 'NAME_REQUIRED', '填写资产名称');
  if (name.length > 80) throw gatewayError(400, 'NAME_TOO_LONG', '资产名称不能超过 80 个字符');
  const description = input.description === undefined ? (existing?.description ?? '') : String(input.description ?? '').trim();
  if (description.length > 300) throw gatewayError(400, 'DESCRIPTION_TOO_LONG', '说明不能超过 300 个字符');
  let config = existing?.config ?? {};
  let content = input.content === undefined ? (existing?.content ?? '') : String(input.content ?? '');
  if (input.content !== undefined && content.length > 60_000) throw gatewayError(400, 'CONTENT_TOO_LONG', '内容不能超过 60000 个字符');
  if (kind === 'mcp') {
    const merged = input.config === undefined ? config : input.config;
    config = normalizeMcpConfig(merged, existing?.config ?? null);
  } else {
    config = {};
    if (input.content !== undefined || !existing) content = content.trim();
    if (!content) throw gatewayError(400, 'CONTENT_REQUIRED', kind === 'prompt' ? '填写提示词内容' : '填写 Skill 内容');
  }
  const enabled = input.enabled === undefined ? (existing ? existing.enabled : true) : Boolean(input.enabled);
  return { kind, name, description, config, content, enabled };
}

export function createAsset(personId, input = {}) {
  const data = validateAssetBasics(input);
  const id = makeId('asset');
  const now = nowIso();
  const slug = uniqueSlug(data.kind, data.name);
  getDb().prepare(`INSERT INTO gateway_assets (id, kind, name, slug, description, config_json, content, enabled, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, data.kind, data.name, slug, data.description, JSON.stringify(data.config), data.content, data.enabled ? 1 : 0, personId, now, now,
  );
  return publicAsset(getDb().prepare('SELECT * FROM gateway_assets WHERE id = ?').get(id));
}

export function updateAsset(id, input = {}) {
  const existing = getAssetInternal(id);
  if (!existing) throw gatewayError(404, 'ASSET_NOT_FOUND', '资产不存在');
  const data = validateAssetBasics(input, existing);
  getDb().prepare(`UPDATE gateway_assets SET name = ?, description = ?, config_json = ?, content = ?, enabled = ?, updated_at = ? WHERE id = ?`)
    .run(data.name, data.description, JSON.stringify(data.config), data.content, data.enabled ? 1 : 0, nowIso(), existing.id);
  return publicAsset(getDb().prepare('SELECT * FROM gateway_assets WHERE id = ?').get(existing.id));
}

function stripBlock(text, start, end) {
  const source = String(text ?? '');
  const i = source.indexOf(start);
  if (i < 0) return source;
  const j = source.indexOf(end, i + start.length);
  if (j < 0) return source;
  const before = source.slice(0, i).replace(/\s+$/, '');
  const after = source.slice(j + end.length).replace(/^\s*\n/, '');
  if (!before) return after;
  if (!after.trim()) return `${before}\n`;
  return `${before}\n\n${after}`;
}

function replaceBlock(text, start, end, block) {
  const stripped = stripBlock(text, start, end).replace(/\s+$/, '');
  const body = String(block ?? '').trim();
  if (!body) return stripped ? `${stripped}\n` : '';
  return `${stripped ? `${stripped}\n\n` : ''}${body}\n`;
}

function buildJsonMcpEntry(clientKey, config) {
  if (clientKey === 'claude-code') {
    return config.transport === 'http'
      ? { type: 'http', url: config.url, headers: config.headers ?? {} }
      : { type: 'stdio', command: config.command, args: config.args ?? [], env: config.env ?? {} };
  }
  if (clientKey === 'gemini-cli') {
    return config.transport === 'http'
      ? { httpUrl: config.url, headers: config.headers ?? {} }
      : { command: config.command, args: config.args ?? [], env: config.env ?? {} };
  }
  if (clientKey === 'opencode') {
    return config.transport === 'http'
      ? { type: 'remote', url: config.url, headers: config.headers ?? {}, enabled: true }
      : { type: 'local', command: [config.command, ...(config.args ?? [])], environment: config.env ?? {}, enabled: true };
  }
  throw gatewayError(400, 'ASSET_CLIENT_INVALID', '这个客户端不是 JSON 配置');
}

function tomlInlineMap(map) {
  const entries = Object.entries(map ?? {}).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(String(value))}`);
  return `{ ${entries.join(', ')} }`;
}

function buildTomlMcpBlock(entries) {
  const lines = [MCP_BLOCK_START];
  for (const { name, config } of entries) {
    lines.push(`[mcp_servers.${JSON.stringify(name)}]`);
    if (config.transport === 'http') {
      lines.push(`url = ${JSON.stringify(config.url)}`);
      if (Object.keys(config.headers ?? {}).length > 0) lines.push(`http_headers = ${tomlInlineMap(config.headers)}`);
    } else {
      lines.push(`command = ${JSON.stringify(config.command)}`);
      if ((config.args ?? []).length > 0) lines.push(`args = [${config.args.map((item) => JSON.stringify(String(item))).join(', ')}]`);
      if (Object.keys(config.env ?? {}).length > 0) lines.push(`env = ${tomlInlineMap(config.env)}`);
    }
    lines.push('');
  }
  lines.push(MCP_BLOCK_END);
  return lines.join('\n');
}

function yamlKey(key) {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

function buildYamlMcpBlock(entries) {
  const lines = [MCP_BLOCK_START, 'mcp_servers:'];
  for (const { name, config } of entries) {
    lines.push(`  ${yamlKey(name)}:`);
    if (config.transport === 'http') {
      lines.push(`    url: ${JSON.stringify(config.url)}`);
      const headers = Object.entries(config.headers ?? {});
      if (headers.length > 0) {
        lines.push('    headers:');
        for (const [key, value] of headers) lines.push(`      ${yamlKey(key)}: ${JSON.stringify(String(value))}`);
      }
    } else {
      lines.push(`    command: ${JSON.stringify(config.command)}`);
      if ((config.args ?? []).length > 0) lines.push(`    args: [${config.args.map((item) => JSON.stringify(String(item))).join(', ')}]`);
      const env = Object.entries(config.env ?? {});
      if (env.length > 0) {
        lines.push('    env:');
        for (const [key, value] of env) lines.push(`      ${yamlKey(key)}: ${JSON.stringify(String(value))}`);
      }
    }
  }
  lines.push(MCP_BLOCK_END);
  return lines.join('\n');
}

function readJsonConfig(file) {
  if (!fs.existsSync(file)) return { exists: false, data: {} };
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return { exists: true, data: {} };
  let data;
  try { data = JSON.parse(text); } catch {
    throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${file} 不是合法 JSON，未写入`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${file} 根结构不是对象，未写入`);
  return { exists: true, data };
}

function writeTextFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backupPath = backupFile(file);
  fs.writeFileSync(file, text, 'utf8');
  return backupPath;
}

function hasForeignTomlMcp(text, names) {
  const stripped = stripBlock(text, MCP_BLOCK_START, MCP_BLOCK_END);
  return names.some((name) => new RegExp(`^\\s*\\[mcp_servers\\.(?:${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|"${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}")\\]`, 'm').test(stripped));
}

function hasForeignYamlMcp(text) {
  const stripped = stripBlock(text, MCP_BLOCK_START, MCP_BLOCK_END);
  return /^\s*mcp_servers\s*:/m.test(stripped);
}

function mcpSyncRows(clientKey, include = null) {
  const rows = getDb().prepare(`SELECT s.asset_id, s.written_json, a.name, a.config_json, a.enabled, a.kind
    FROM gateway_asset_syncs s JOIN gateway_assets a ON a.id = s.asset_id
    WHERE s.client_key = ? AND a.kind = 'mcp'`).all(clientKey);
  const out = rows.filter((row) => Boolean(row.enabled) && row.asset_id !== include?.id);
  if (include) out.push({ asset_id: include.id, name: include.name, config: include.config });
  return out.map((row) => ({ asset_id: row.asset_id, name: row.name, config: row.config ?? parseJson(row.config_json, {}) }));
}

function writeSyncRecord(assetId, clientKey, targetPath, detail, written, digest = '') {
  getDb().prepare(`INSERT INTO gateway_asset_syncs (asset_id, client_key, target_path, detail, written_json, written_sha256, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(asset_id, client_key) DO UPDATE SET target_path = excluded.target_path, detail = excluded.detail,
      written_json = excluded.written_json, written_sha256 = excluded.written_sha256, synced_at = excluded.synced_at`)
    .run(assetId, clientKey, targetPath, detail, JSON.stringify(written ?? {}), digest, nowIso());
}

function removeSyncRecord(assetId, clientKey) {
  getDb().prepare('DELETE FROM gateway_asset_syncs WHERE asset_id = ? AND client_key = ?').run(assetId, clientKey);
}

function syncMcpAsset(asset, client) {
  const file = expandHome(client.mcp.path);
  if (client.format === 'json') {
    const { exists, data } = readJsonConfig(file);
    const root = data[client.mcp.root] && typeof data[client.mcp.root] === 'object' && !Array.isArray(data[client.mcp.root])
      ? data[client.mcp.root]
      : {};
    const row = getDb().prepare('SELECT * FROM gateway_asset_syncs WHERE asset_id = ? AND client_key = ?').get(asset.id, client.key);
    if (Object.prototype.hasOwnProperty.call(root, asset.name)) {
      const current = root[asset.name];
      if (!row) throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 里已经有一个不是 System8 管理的同名 MCP 条目“${asset.name}”，未覆盖`);
      if (row.written_json && JSON.stringify(current) !== row.written_json) {
        throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 里的“${asset.name}”被外部改过，未覆盖`);
      }
    }
    const entry = buildJsonMcpEntry(client.key, asset.config);
    root[asset.name] = entry;
    data[client.mcp.root] = root;
    const backup = writeTextFile(file, `${JSON.stringify(data, null, 2)}\n`);
    writeSyncRecord(asset.id, client.key, client.mcp.path, '已写入配置（未验证客户端加载）', entry);
    return { client_key: client.key, ok: true, target: client.mcp.path, backup_path: backup, detail: '已写入配置（未验证客户端加载）' };
  }
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rows = mcpSyncRows(client.key, asset).sort((a, b) => a.name.localeCompare(b.name));
  const existingRow = getDb().prepare('SELECT * FROM gateway_asset_syncs WHERE asset_id = ? AND client_key = ?').get(asset.id, client.key);
  if (client.format === 'toml-block') {
    if (hasForeignTomlMcp(text, [asset.name]) && !existingRow) {
      throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 里已经存在同名 MCP 条目“${asset.name}”，或外部已有的配置块无法安全合并，未写入`);
    }
    const block = buildTomlMcpBlock(rows);
    const next = replaceBlock(text, MCP_BLOCK_START, MCP_BLOCK_END, block);
    const backup = writeTextFile(file, next);
    writeSyncRecord(asset.id, client.key, client.mcp.path, '已写入受管块（未验证客户端加载）', asset.config);
    getDb().prepare('UPDATE gateway_asset_syncs SET target_path = ? WHERE client_key = ? AND asset_id IN (SELECT id FROM gateway_assets WHERE kind = ?)')
      .run(client.mcp.path, client.key, 'mcp');
    return { client_key: client.key, ok: true, target: client.mcp.path, backup_path: backup, detail: '已写入受管块（未验证客户端加载）' };
  }
  if (hasForeignYamlMcp(text) && !existingRow) {
    throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 已有自己的 mcp_servers 配置块，无法安全合并，未写入`);
  }
  const block = buildYamlMcpBlock(rows);
  const next = replaceBlock(text, MCP_BLOCK_START, MCP_BLOCK_END, block);
  const backup = writeTextFile(file, next);
  writeSyncRecord(asset.id, client.key, client.mcp.path, '已写入受管块（未验证客户端加载）', asset.config);
  return { client_key: client.key, ok: true, target: client.mcp.path, backup_path: backup, detail: '已写入受管块（未验证客户端加载）' };
}

function syncPromptAsset(asset, client) {
  const file = expandHome(client.prompt.path);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const allRows = getDb().prepare(`SELECT s.asset_id, a.name, a.content, a.enabled FROM gateway_asset_syncs s
    JOIN gateway_assets a ON a.id = s.asset_id
    WHERE s.client_key = ? AND a.kind = 'prompt'`).all(client.key)
    .filter((row) => row.enabled && row.asset_id !== asset.id);
  allRows.push({ asset_id: asset.id, name: asset.name, content: asset.content, enabled: true });
  const blocks = allRows.map((row) => `## ${row.name}\n\n${String(row.content ?? '').trim()}`).join('\n\n');
  const block = `${PROMPT_BLOCK_START}\n${blocks}\n${PROMPT_BLOCK_END}`;
  const next = replaceBlock(text, PROMPT_BLOCK_START, PROMPT_BLOCK_END, block);
  const backup = writeTextFile(file, next);
  writeSyncRecord(asset.id, client.key, client.prompt.path, '已写入指令文件受管块（未验证客户端加载）', asset.content);
  return { client_key: client.key, ok: true, target: client.prompt.path, backup_path: backup, detail: '已写入指令文件受管块（未验证客户端加载）' };
}

function skillFileContent(asset) {
  const body = String(asset.content ?? '').trim();
  if (body.startsWith('---')) return `${body}\n`;
  const description = String(asset.description ?? '').replace(/[\r\n]+/g, ' ').trim() || `${asset.name}（由 System8 同步）`;
  return `---\nname: ${asset.slug}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

function syncSkillAsset(asset, client) {
  const dir = path.join(expandHome(client.skillDir), asset.slug);
  const file = path.join(dir, 'SKILL.md');
  const display = path.join(client.skillDir, asset.slug, 'SKILL.md');
  const row = getDb().prepare('SELECT * FROM gateway_asset_syncs WHERE asset_id = ? AND client_key = ?').get(asset.id, client.key);
  if (fs.existsSync(file)) {
    const current = fs.readFileSync(file, 'utf8');
    if (!row) throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 里已经有同名 Skill 目录“${asset.slug}”，未覆盖`);
    if (row.written_sha256 && sha256(current) !== row.written_sha256) {
      throw gatewayError(409, 'ASSET_CONFIG_CONFLICT', `${client.name} 里的 Skill“${asset.slug}”被外部改过，未覆盖`);
    }
  }
  const content = skillFileContent(asset);
  const backup = writeTextFile(file, content);
  const digest = sha256(content);
  writeSyncRecord(asset.id, client.key, display, '已写入 Skill 文件（未验证客户端加载）', content, digest);
  return { client_key: client.key, ok: true, target: display, backup_path: backup, detail: '已写入 Skill 文件（未验证客户端加载）' };
}

export function syncAsset(id, input = {}) {
  const asset = getAssetInternal(id);
  if (!asset) throw gatewayError(404, 'ASSET_NOT_FOUND', '资产不存在');
  if (!asset.enabled) throw gatewayError(400, 'ASSET_DISABLED', '资产已停用，先启用再同步');
  const requested = Array.isArray(input.clients) && input.clients.length > 0 ? input.clients.map(String) : ASSET_CLIENTS.map((item) => item.key);
  const outcomes = [];
  for (const key of [...new Set(requested)]) {
    const client = ASSET_CLIENTS.find((item) => item.key === key);
    if (!client) {
      outcomes.push({ client_key: key, ok: false, code: 'ASSET_CLIENT_INVALID', message: '同步目标客户端不存在' });
      continue;
    }
    try {
      if (asset.kind === 'mcp') outcomes.push(syncMcpAsset(asset, client));
      else if (asset.kind === 'prompt') outcomes.push(syncPromptAsset(asset, client));
      else {
        if (!client.skillDir) throw gatewayError(400, 'ASSET_CLIENT_UNSUPPORTED', `${client.name} 不支持 Skill 目录同步`);
        outcomes.push(syncSkillAsset(asset, client));
      }
    } catch (error) {
      outcomes.push({ client_key: key, ok: false, code: error?.code ?? 'ASSET_SYNC_FAILED', message: error?.message ?? String(error) });
    }
  }
  return { asset: publicAsset(getDb().prepare('SELECT * FROM gateway_assets WHERE id = ?').get(asset.id)), outcomes };
}

function rebuildPromptBlock(client) {
  const file = expandHome(client.prompt.path);
  if (!fs.existsSync(file)) return null;
  const rows = getDb().prepare(`SELECT s.asset_id, a.name, a.content, a.enabled FROM gateway_asset_syncs s
    JOIN gateway_assets a ON a.id = s.asset_id
    WHERE s.client_key = ? AND a.kind = 'prompt'`).all(client.key).filter((row) => row.enabled);
  const text = fs.readFileSync(file, 'utf8');
  const block = rows.length > 0
    ? `${PROMPT_BLOCK_START}\n${rows.map((row) => `## ${row.name}\n\n${String(row.content ?? '').trim()}`).join('\n\n')}\n${PROMPT_BLOCK_END}`
    : '';
  const next = replaceBlock(text, PROMPT_BLOCK_START, PROMPT_BLOCK_END, block);
  const backup = writeTextFile(file, next);
  return { target: client.prompt.path, backup_path: backup };
}

export function unsyncAsset(id, input = {}) {
  const asset = getAssetInternal(id);
  if (!asset) throw gatewayError(404, 'ASSET_NOT_FOUND', '资产不存在');
  const clients = input.client
    ? [String(input.client)]
    : getDb().prepare('SELECT client_key FROM gateway_asset_syncs WHERE asset_id = ?').all(id).map((row) => row.client_key);
  const outcomes = [];
  for (const key of clients) {
    const client = ASSET_CLIENTS.find((item) => item.key === key);
    if (!client) {
      outcomes.push({ client_key: key, ok: false, code: 'ASSET_CLIENT_INVALID', message: '同步目标客户端不存在' });
      continue;
    }
    try {
      const row = getDb().prepare('SELECT * FROM gateway_asset_syncs WHERE asset_id = ? AND client_key = ?').get(id, key);
      if (!row) { outcomes.push({ client_key: key, ok: true, detail: '本来就没有同步' }); continue; }
      if (asset.kind === 'mcp' && client.format === 'json') {
        const file = expandHome(client.mcp.path);
        if (fs.existsSync(file)) {
          const { data } = readJsonConfig(file);
          const root = data[client.mcp.root];
          if (root && typeof root === 'object' && Object.prototype.hasOwnProperty.call(root, asset.name)) {
            const currentJson = JSON.stringify(root[asset.name]);
            if (row.written_json && currentJson !== row.written_json) {
              outcomes.push({ client_key: key, ok: false, code: 'ASSET_EXTERNAL_MODIFIED', message: `${client.name} 里的“${asset.name}”被外部改过，保留文件并解除同步记录` });
              removeSyncRecord(id, key);
              continue;
            }
            delete root[asset.name];
            const backup = writeTextFile(file, `${JSON.stringify(data, null, 2)}\n`);
            removeSyncRecord(id, key);
            outcomes.push({ client_key: key, ok: true, target: client.mcp.path, backup_path: backup, detail: '已从配置移除受管条目' });
            continue;
          }
        }
        removeSyncRecord(id, key);
        outcomes.push({ client_key: key, ok: true, detail: '配置里已经没有该条目，已清理同步记录' });
        continue;
      }
      if (asset.kind === 'mcp') {
        removeSyncRecord(id, key);
        const file = expandHome(client.mcp.path);
        if (fs.existsSync(file)) {
          const text = fs.readFileSync(file, 'utf8');
          const rows = mcpSyncRows(key);
          const block = rows.length > 0
            ? (client.format === 'toml-block' ? buildTomlMcpBlock(rows) : buildYamlMcpBlock(rows))
            : '';
          const next = replaceBlock(text, MCP_BLOCK_START, MCP_BLOCK_END, block);
          const backup = writeTextFile(file, next);
          outcomes.push({ client_key: key, ok: true, target: client.mcp.path, backup_path: backup, detail: rows.length > 0 ? '已更新受管块' : '已移除受管块' });
        } else outcomes.push({ client_key: key, ok: true, detail: '配置文件不存在，已清理同步记录' });
        continue;
      }
      if (asset.kind === 'prompt') {
        removeSyncRecord(id, key);
        const rebuilt = rebuildPromptBlock(client);
        outcomes.push({ client_key: key, ok: true, ...(rebuilt ?? {}), detail: '已更新指令文件受管块' });
        continue;
      }
      // skill
      const file = path.join(expandHome(client.skillDir), asset.slug, 'SKILL.md');
      if (fs.existsSync(file)) {
        const current = fs.readFileSync(file, 'utf8');
        if (row.written_sha256 && sha256(current) !== row.written_sha256) {
          removeSyncRecord(id, key);
          outcomes.push({ client_key: key, ok: false, code: 'ASSET_EXTERNAL_MODIFIED', message: `${client.name} 里的 Skill“${asset.slug}”被外部改过，保留文件并解除同步记录` });
          continue;
        }
        fs.unlinkSync(file);
        try { fs.rmdirSync(path.dirname(file)); } catch { /* 目录非空就保留 */ }
      }
      removeSyncRecord(id, key);
      outcomes.push({ client_key: key, ok: true, target: path.join(client.skillDir, asset.slug, 'SKILL.md'), detail: '已移除 Skill 文件' });
    } catch (error) {
      outcomes.push({ client_key: key, ok: false, code: error?.code ?? 'ASSET_UNSYNC_FAILED', message: error?.message ?? String(error) });
    }
  }
  return { asset: publicAsset(getDb().prepare('SELECT * FROM gateway_assets WHERE id = ?').get(asset.id)), outcomes };
}

export function deleteAsset(id) {
  const asset = getAssetInternal(id);
  if (!asset) throw gatewayError(404, 'ASSET_NOT_FOUND', '资产不存在');
  unsyncAsset(id, {});
  getDb().prepare('DELETE FROM gateway_asset_syncs WHERE asset_id = ?').run(id);
  getDb().prepare('DELETE FROM gateway_assets WHERE id = ?').run(id);
  return { ok: true, id };
}