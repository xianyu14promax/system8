import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';
import { listCapabilities, getCapability } from './capabilities.mjs';

/**
 * Cross-engine System8 sync:
 * - global config path resolution (always injectable through CAPCLOUD_SYNC_HOME in tests)
 * - safe merge / backup / restore / ledger for MCP, Skills and prompt marker blocks
 * - MCP registry row helpers + session prompt rules shared by all harness transports
 */

export const SYNC_HARNESSES = ['claude', 'codex', 'opencode', 'hermes', 'openclaw'];
export const SYNC_LABELS = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', hermes: 'Hermes', openclaw: 'OpenClaw' };
export const SYNC_KINDS = ['mcp', 'skills', 'prompt'];
export const PROMPT_BEGIN = '<!-- SYSTEM8:BEGIN -->';
export const PROMPT_END = '<!-- SYSTEM8:END -->';

function safeJsonParse(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch (error) { return { ok: false, error: error?.message || String(error) }; }
}

export function syncHome() {
  const override = String(process.env.CAPCLOUD_SYNC_HOME || '').trim();
  return override ? path.resolve(override) : os.homedir();
}

export function resolveGlobalPaths({ home } = {}) {
  const baseHome = path.resolve(home || syncHome());
  const fake = Boolean(String(process.env.CAPCLOUD_SYNC_HOME || '').trim()) || Boolean(home);
  const appDataLocal = fake ? path.join(baseHome, 'AppData', 'Local') : (process.env.LOCALAPPDATA || path.join(baseHome, 'AppData', 'Local'));
  const hermesEnv = fake ? '' : String(process.env.HERMES_HOME || '').trim();
  const defaultHermesConfig = path.join(appDataLocal, 'hermes', 'config.yaml');
  const hermesCandidates = [
    hermesEnv ? path.join(path.resolve(hermesEnv), 'config.yaml') : '',
    defaultHermesConfig,
    path.join(baseHome, '.hermes', 'config.yaml'),
  ].filter(Boolean);
  const hermesConfig = hermesCandidates.find((file) => fs.existsSync(file)) || defaultHermesConfig;
  const hermesRoot = path.dirname(hermesConfig);
  let hermesSkills = path.join(hermesRoot, 'skills');
  if (!fs.existsSync(hermesSkills) && fs.existsSync(path.join(baseHome, '.hermes', 'skills'))) {
    hermesSkills = path.join(baseHome, '.hermes', 'skills');
  }
  const openClawEnv = String(process.env.OPENCLAW_CONFIG_PATH || '').trim();
  const openClawConfig = (!fake && openClawEnv) ? path.resolve(openClawEnv) : path.join(baseHome, '.openclaw', 'openclaw.json');
  const openClawSkills = path.join(path.dirname(openClawConfig), 'skills');
  const opencodeDir = path.join(baseHome, '.config', 'opencode');
  const opencodeExisting = [path.join(opencodeDir, 'opencode.json'), path.join(opencodeDir, 'opencode.jsonc')].find((file) => fs.existsSync(file));
  const targets = {
    claude: {
      mcp: { path: path.join(baseHome, '.claude.json'), supported: true },
      skills: { path: path.join(baseHome, '.claude', 'skills'), supported: true },
      prompt: { path: path.join(baseHome, '.claude', 'CLAUDE.md'), supported: true },
    },
    codex: {
      mcp: { path: path.join(baseHome, '.codex', 'config.toml'), supported: true },
      skills: { path: path.join(baseHome, '.codex', 'skills'), supported: true },
      prompt: { path: path.join(baseHome, '.codex', 'AGENTS.md'), supported: true },
    },
    opencode: {
      mcp: { path: opencodeExisting || path.join(opencodeDir, 'opencode.json'), supported: true, jsonc: /\.jsonc$/i.test(opencodeExisting || '') },
      skills: { path: path.join(opencodeDir, 'skills'), supported: true },
      prompt: { path: path.join(opencodeDir, 'AGENTS.md'), supported: true },
    },
    hermes: {
      mcp: { path: hermesConfig, supported: true },
      skills: { path: hermesSkills, supported: true },
      prompt: { path: path.join(hermesRoot, 'AGENTS.md'), supported: true, note: '不修改 SOUL.md，仅写入 AGENTS.md' },
    },
    openclaw: {
      mcp: { path: openClawConfig, supported: true },
      skills: { path: openClawSkills, supported: true },
      prompt: { path: '', supported: false, note: '不支持全局提示词同步，会话内自动生效' },
    },
  };
  return { home: baseHome, dataDir: path.join(baseHome, '.s8-sync'), fake, targets };
}

/* ---------- prompt rules shared by runtime + global sync ---------- */

export function buildSessionRules(chatMode = 'craft', permission = 'read-only', harness = '') {
  const workspace = permission === 'workspace';
  const mode = ['craft', 'plan', 'ask'].includes(chatMode) ? chatMode : 'craft';
  const lines = [
    '【System8 会话规则】',
    `当前工作模式：${mode === 'craft' ? 'craft（直接做事）' : mode === 'plan' ? 'plan（先出方案）' : 'ask（只聊一聊）'}；权限档：${workspace ? 'workspace（可改工作区）' : 'read-only（只读）'}。`,
  ];
  if (mode === 'ask') lines.push('只回答问题、解释或讨论，不要修改任何文件，不要执行写入或系统变更命令。');
  else if (mode === 'plan') lines.push('只阅读信息并给出清晰方案，不要修改文件，不要执行写入或系统变更命令。');
  else if (workspace) lines.push('按用户目标直接执行并真实修改工作区文件；有需要授权的外部命令或敏感操作时遵守当前引擎的审批策略。');
  else lines.push('可以阅读和分析，但不要修改文件，也不要把只读请求当成写文件任务。');
  if (harness === 'hermes' && !workspace) lines.push('Hermes 当前为只读档：不要尝试写文件或执行破坏性命令。');
  if (harness === 'openclaw') lines.push('当前 OpenClaw 通过会话规则约束权限，不逐条弹出审批卡；请严格遵守上面的模式与权限要求。');
  return lines.join('\n');
}

export function buildHarnessSystemPrompt({ harness = '', chatMode = 'craft', permission = 'read-only', extraPrompt = '', skills = [] } = {}) {
  const parts = [buildSessionRules(chatMode, permission, harness)];
  if (extraPrompt) parts.push(String(extraPrompt));
  if (Array.isArray(skills) && skills.length) {
    parts.push(`本会话可用技能：\n${skills.map((s) => `- ${s.name}（文件：${s.file}，需要时先读取）`).join('\n')}`);
  }
  return parts.join('\n\n');
}

export function buildGlobalPrompt() {
  return [
    '你是通过 System8 接入的本机编码引擎。',
    '遵循 System8 会话中的工作模式（craft / plan / ask）与权限档（read-only / workspace）；只读与只聊一聊模式下不要修改任何文件。',
    'System8 同步的 MCP 工具可用于回传工作上下文和交付；不要输出任何账号密钥。',
  ].join('\n');
}

export function collectSyncSkills(person) {
  const out = [];
  let packs = [];
  try { packs = listCapabilities(person); } catch { return out; }
  for (const pack of packs) {
    for (const skill of pack.skills || []) {
      try {
        const cap = getCapability(person, pack.name, skill.name);
        const content = String(cap.skill?.content || '').trim();
        if (!content) continue;
        const name = String(skill.name || '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        if (!name || out.some((item) => item.name === name)) continue;
        out.push({ name, content: `${content}\n` });
      } catch { /* unreadable skill skipped */ }
    }
  }
  return out;
}

/* ---------- file helpers ---------- */

function atomicWriteUtf8(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.s8-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, String(text), 'utf8');
  fs.renameSync(tmp, file);
}

function copyRecursive(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function removePath(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* noop */ }
}

function isInside(parent, child) {
  const p = path.resolve(parent);
  const c = path.resolve(child);
  return c === p || c.startsWith(p + path.sep);
}

function normPathKey(target) {
  const resolved = path.resolve(String(target || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSafeSkillName(name) {
  const text = String(name || '');
  return Boolean(text) && text !== '.' && text !== '..' && !/[\\/\0]/.test(text);
}

function assertSyncWriteGate(paths, baseData) {
  if (!paths.fake) return;
  const resolvedData = path.resolve(baseData);
  const inHomeOrTemp = isInside(paths.home, resolvedData) || isInside(os.tmpdir(), resolvedData);
  if (!inHomeOrTemp || normPathKey(resolvedData) === normPathKey(paths.home)
    || normPathKey(resolvedData) === normPathKey(DATA_DIR) || isInside(DATA_DIR, resolvedData)) {
    throw new Error('隔离模式下同步数据目录越界，已拒绝执行');
  }
  for (const harness of SYNC_HARNESSES) {
    for (const kind of SYNC_KINDS) {
      const target = paths.targets[harness]?.[kind]?.path;
      if (!target) continue;
      const resolvedTarget = path.resolve(target);
      if (!isInside(paths.home, resolvedTarget) || normPathKey(resolvedTarget) === normPathKey(paths.home)) {
        throw new Error(`隔离模式下同步目标路径越界，已拒绝执行：${target}`);
      }
    }
  }
}

function ledgerFile(dataDir) {
  return path.join(dataDir || DATA_DIR, 'sync-ledger.json');
}

function readLedger(dataDir) {
  const file = ledgerFile(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return { version: 1, entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {}, backups: Array.isArray(parsed.backups) ? parsed.backups : [] };
    }
  } catch { /* missing or corrupt -> fresh */ }
  return { version: 1, entries: {}, backups: [] };
}

function writeLedger(dataDir, ledger) {
  atomicWriteUtf8(ledgerFile(dataDir), `${JSON.stringify(ledger, null, 2)}\n`);
}

function entryKey(harness, kind) { return `${harness}:${kind}`; }
function ledgerKeys(ledger, harness, kind) {
  const entry = ledger.entries[entryKey(harness, kind)];
  return new Set(Array.isArray(entry?.keys) ? entry.keys.map(String) : []);
}

function safeSlug(name) {
  return String(name || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'mcp';
}

function envObject(env) {
  if (!env || typeof env !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key) continue;
    out[String(key)] = String(value ?? '');
  }
  return out;
}

function normalizeMcp(row) {
  let args = [];
  let env = {};
  try { args = Array.isArray(row.args) ? row.args : JSON.parse(row.args_json || '[]'); } catch { args = []; }
  try {
    if (row.env && typeof row.env === 'object') env = envObject(row.env);
    else env = envObject(JSON.parse(row.env_json || '{}'));
  } catch { env = {}; }
  return {
    id: String(row.id || ''),
    name: String(row.name || 'mcp'),
    transport: row.transport === 'http' ? 'http' : 'stdio',
    command: String(row.command || ''),
    args: args.map(String),
    env,
    url: String(row.url || ''),
    enabled: row.enabled === undefined ? true : Boolean(row.enabled),
    is_builtin: Boolean(row.is_builtin),
  };
}

function claudeEntry(mcp) {
  if (mcp.transport === 'http') return { type: 'http', url: mcp.url, ...(mcp.env.Authorization ? { headers: { Authorization: mcp.env.Authorization } } : {}) };
  return { type: 'stdio', command: mcp.command, args: mcp.args, ...(Object.keys(mcp.env).length ? { env: mcp.env } : {}) };
}

function opencodeEntry(mcp) {
  if (mcp.transport === 'http') return { type: 'remote', url: mcp.url, enabled: true, ...(mcp.env.Authorization ? { headers: { Authorization: mcp.env.Authorization } } : {}) };
  return { type: 'local', command: [mcp.command, ...mcp.args], enabled: true, environment: mcp.env };
}

function openclawEntry(mcp) {
  if (mcp.transport === 'http') return { url: mcp.url, ...(Object.keys(mcp.env).length ? { headers: mcp.env } : {}) };
  return { command: mcp.command, args: mcp.args, env: mcp.env };
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''));
}

function yamlMcpBlock(mcp, indent = 2) {
  const pad = ' '.repeat(indent);
  const sub = ' '.repeat(indent + 2);
  const lines = [`${pad}${safeSlug(mcp.name)}:`];
  if (mcp.transport === 'http') {
    lines.push(`${sub}url: ${yamlScalar(mcp.url)}`);
    if (mcp.env.Authorization) lines.push(`${sub}headers:`, `${sub}  Authorization: ${yamlScalar(mcp.env.Authorization)}`);
  } else {
    lines.push(`${sub}command: ${yamlScalar(mcp.command)}`);
    if (mcp.args.length) {
      lines.push(`${sub}args:`);
      for (const arg of mcp.args) lines.push(`${sub}  - ${yamlScalar(arg)}`);
    }
    if (Object.keys(mcp.env).length) {
      lines.push(`${sub}env:`);
      for (const [key, value] of Object.entries(mcp.env)) lines.push(`${sub}  ${key}: ${yamlScalar(value)}`);
    }
  }
  return lines;
}

function tomlMcpSegments(mcp) {
  const key = safeSlug(mcp.name);
  if (mcp.transport === 'http') {
    const lines = [`[mcp_servers.${key}]`, `url = ${JSON.stringify(mcp.url)}`];
    if (mcp.env.Authorization) lines.push(`http_headers = { Authorization = ${JSON.stringify(mcp.env.Authorization)} }`);
    if (Object.keys(mcp.env).length) {
      lines.push('', `[mcp_servers.${key}.env]`);
      for (const [k, v] of Object.entries(mcp.env)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
    }
    return lines;
  }
  const lines = [`[mcp_servers.${key}]`, `command = ${JSON.stringify(mcp.command)}`, `args = [${mcp.args.map((a) => JSON.stringify(a)).join(', ')}]`];
  if (Object.keys(mcp.env).length) {
    lines.push('', `[mcp_servers.${key}.env]`);
    for (const [k, v] of Object.entries(mcp.env)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
  }
  return lines;
}

/* ---------- merge implementations ---------- */

function mergeJsonMcp({ file, parseRoot, applyRoot, entries, managedKeys, conflictMessage = '已存在同名 MCP，未覆盖' }) {
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, 'utf8') : '';
  let parsed = {};
  if (exists) {
    const json = safeJsonParse(original);
    if (!json.ok) throw new Error(`配置文件不是合法 JSON，未写入：${json.error}`);
    parsed = json.value && typeof json.value === 'object' ? json.value : {};
  }
  const container = parseRoot(parsed);
  if (!container || typeof container !== 'object' || Array.isArray(container)) throw new Error('配置文件结构不符合预期，未覆盖');
  const skipped = [];
  const written = [];
  for (const mcp of entries) {
    const key = safeSlug(mcp.name);
    if (Object.prototype.hasOwnProperty.call(container, key) && !managedKeys.has(key)) {
      skipped.push({ key, message: conflictMessage });
      continue;
    }
    container[key] = applyRoot(mcp, key);
    written.push(key);
  }
  const changed = JSON.stringify(parsed, null, 2) + '\n';
  if (!exists || changed !== original) atomicWriteUtf8(file, changed);
  return { written, skipped };
}

function removeJsonMcp({ file, parseRoot, keys }) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const json = safeJsonParse(raw);
  if (!json.ok || !json.value || typeof json.value !== 'object') throw new Error('配置文件无法解析，未移除');
  const container = parseRoot(json.value);
  const removed = [];
  if (container && typeof container === 'object') {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(container, key)) { delete container[key]; removed.push(key); }
    }
  }
  if (removed.length) atomicWriteUtf8(file, JSON.stringify(json.value, null, 2) + '\n');
  return removed;
}

function mergeToml({ file, entries, managedKeys }) {
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original ? original.split(/\r?\n/) : [];
  const segments = [];
  let preamble = [];
  let current = null;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      current = { header: line, lines: [line], key: '' };
      const m = line.match(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].\s]+))(?:\.[^\]]*)?\]/);
      if (m) current.key = m[1] || m[2] || '';
      segments.push(current);
    } else if (current) current.lines.push(line);
    else preamble.push(line);
  }
  const skipped = [];
  const written = [];
  const untouched = [];
  for (const seg of segments) {
    if (!seg.key) { untouched.push(seg); continue; }
    const managed = managedKeys.has(seg.key);
    if (managed) continue; // replaced below
    untouched.push(seg);
  }
  for (const mcp of entries) {
    const key = safeSlug(mcp.name);
    const conflict = segments.some((seg) => seg.key === key) && !managedKeys.has(key);
    if (conflict) { skipped.push({ key, message: '已存在同名 MCP，未覆盖' }); continue; }
    if (untouched.some((seg) => seg.key === key)) { skipped.push({ key, message: '已存在同名 MCP，未覆盖' }); continue; }
    untouched.push({ key, lines: tomlMcpSegments(mcp), managed: true });
    written.push(key);
  }
  // Preserve all untouched/user segments in original order; append new managed segments at the end
  const outLines = [...preamble];
  const chosen = [];
  for (const seg of segments) {
    if (!seg.key) { chosen.push(seg); continue; }
    if (managedKeys.has(seg.key)) continue;
    const replacement = untouched.find((item) => item.managed && item.key === seg.key && !written.includes(seg.key));
    chosen.push(seg);
  }
  // Simpler deterministic rebuild: all original non-managed segments in order, then newly written managed at end.
  const rebuilt = [...preamble];
  for (const seg of segments) {
    if (seg.key && managedKeys.has(seg.key)) continue;
    rebuilt.push(...seg.lines);
  }
  while (rebuilt.length && rebuilt[rebuilt.length - 1] === '' && written.length) rebuilt.pop();
  for (const mcp of entries) {
    const key = safeSlug(mcp.name);
    if (!written.includes(key)) continue;
    if (rebuilt.length && rebuilt[rebuilt.length - 1] !== '') rebuilt.push('');
    rebuilt.push(...tomlMcpSegments(mcp));
  }
  const text = rebuilt.join(eol) + (rebuilt.length ? eol : '');
  if (text !== original) atomicWriteUtf8(file, text);
  return { written, skipped };
}

function removeToml({ file, keys }) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let removing = false;
  const removed = [];
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      const m = line.match(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].\s]+))(?:\.[^\]]*)?\]/);
      const key = m ? (m[1] || m[2] || '') : '';
      removing = Boolean(key && keys.includes(key));
      if (removing) { if (!removed.includes(key)) removed.push(key); continue; }
    }
    if (!removing) out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  if (removed.length) atomicWriteUtf8(file, out.join(eol) + (out.length ? eol : ''));
  return removed;
}

function stripYamlComment(value) {
  const text = String(value || '');
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

function flowBraceBalance(text) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return depth;
}

function splitFlowTopLevel(inner) {
  const parts = [];
  let quote = '';
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && textChar(inner, i + 1) === "'") { i += 1; continue; }
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) { parts.push(inner.slice(start, i)); start = i + 1; }
  }
  parts.push(inner.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function textChar(text, idx) { return idx >= 0 && idx < text.length ? text[idx] : ''; }

function splitFlowPair(item) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < item.length; i += 1) {
    const ch = item[i];
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && textChar(item, i + 1) === "'") { i += 1; continue; }
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    else if (ch === ':' && depth === 0) return [item.slice(0, i).trim(), item.slice(i + 1).trim()];
  }
  return [item.trim(), '{}'];
}

function parseFlowMapLines(flowLines) {
  const joined = flowLines.join(' ');
  const clean = stripYamlComment(joined).trim();
  const open = clean.indexOf('{');
  const close = clean.lastIndexOf('}');
  if (open < 0 || close < open) return [];
  const inner = clean.slice(open + 1, close).trim();
  if (!inner) return [];
  const out = [];
  for (const part of splitFlowTopLevel(inner)) {
    const [rawKey, rawVal] = splitFlowPair(part);
    const unquoted = rawKey.replace(/^["']|["']$/g, '');
    if (!unquoted) continue;
    out.push(`${unquoted}: ${rawVal || '{}'}`);
  }
  return out;
}

function yamlSplitEntries(blockLines, headerIndent = 0) {
  const preamble = [];
  const entries = [];
  let entryIndent = -1;
  let current = null;
  for (const line of blockLines) {
    const m = line.match(/^( +)(?:"([^"]+)"|'([^']+)'|([^\s:#][^:]*?))\s*:(?:\s|$)/);
    const key = m ? (m[2] ?? m[3] ?? m[4] ?? '').trim() : '';
    const indent = m ? m[1].length : 0;
    if (m && key && indent > headerIndent && (entryIndent === -1 || indent === entryIndent)) {
      if (entryIndent === -1) entryIndent = indent;
      current = { key, lines: [line] };
      entries.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  return { preamble, entries, entryIndent: entryIndent === -1 ? headerIndent + 2 : entryIndent };
}

function findYamlBlock(lines) {
  const start = lines.findIndex((line) => /^\s*(?:["']?mcp_servers["']?)\s*:/.test(line));
  if (start < 0) return null;
  const headerMatch = lines[start].match(/^(\s*)(["']?)mcp_servers\2\s*:\s*(.*)$/);
  const headerIndent = headerMatch ? headerMatch[1].length : 0;
  let restRaw = headerMatch ? headerMatch[3] || '' : '';
  let lastFlowLine = start;
  if (restRaw.trim().startsWith('{')) {
    while (flowBraceBalance(restRaw) > 0 && lastFlowLine + 1 < lines.length) {
      lastFlowLine += 1;
      restRaw += ` ${lines[lastFlowLine]}`;
    }
    const flowLines = parseFlowMapLines([restRaw]);
    const entryIndent = headerIndent + 2;
    const flowBody = flowLines.map((l) => `${' '.repeat(entryIndent)}${l}`);
    return { start, end: lastFlowLine, headerIndent, headerComment: '', body: flowBody, ...yamlSplitEntries(flowBody, headerIndent) };
  }
  const restClean = stripYamlComment(restRaw).trim();
  const headerCommentMatch = restRaw.match(/#.*$/);
  const headerComment = headerCommentMatch ? headerCommentMatch[0] : '';
  if (restClean && restClean !== '{}' && restClean !== 'null' && restClean !== '~') {
    throw new Error('config.yaml 的 mcp_servers 不是可识别的映射结构，未写入');
  }
  let end = start + 1;
  let lastContent = start;
  while (end < lines.length) {
    const line = lines[end];
    if (!line.trim() || /^\s*#/.test(line)) { end += 1; continue; }
    const indent = (line.match(/^ */)?.[0] || '').length;
    if (indent <= headerIndent) break;
    lastContent = end;
    end += 1;
  }
  const body = restClean === '{}' ? [] : lines.slice(start + 1, lastContent + 1);
  return { start, end: Math.max(start, lastContent), headerIndent, headerComment, body, ...yamlSplitEntries(body, headerIndent) };
}

/** Pure, line-preserving Hermes mcp_servers merge/remove. UTF-8 without BOM on write. */
export function applyHermesYamlMerge(originalText, { entries = [], managedKeys = new Set(), removeKeys = null, emptyOnly = false } = {}) {
  const source = String(originalText || '').replace(/^\uFEFF/, '');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source ? source.split(/\r?\n/) : [];
  const hadTrailingEol = Boolean(source) && /\r?\n$/.test(source);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const found = findYamlBlock(lines);
  const headerIndent = found ? found.headerIndent : 0;
  const headerPad = ' '.repeat(headerIndent);
  const split = found ? yamlSplitEntries(found.body, headerIndent) : { preamble: [], entries: [], entryIndent: headerIndent + 2 };
  const entryIndent = split.entryIndent > headerIndent ? split.entryIndent : headerIndent + 2;
  const skipped = [];
  const written = [];
  const removed = [];
  let blockLines = [];

  if (removeKeys) {
    const removeSet = removeKeys instanceof Set ? removeKeys : new Set(removeKeys.map(String));
    for (const item of split.entries) {
      if (removeSet.has(item.key)) removed.push(item.key);
      else blockLines.push(...item.lines);
    }
    if (found && removed.length) {
      const header = blockLines.length ? `${headerPad}mcp_servers:${found.headerComment ? ` ${found.headerComment}` : ''}` : `${headerPad}mcp_servers: {}`;
      const replacement = blockLines.length ? [header, ...split.preamble, ...blockLines] : [header, ...split.preamble];
      const out = [...lines.slice(0, found.start), ...replacement, ...lines.slice(found.end + 1)];
      while (out.length > 1 && out[out.length - 1] === '' && out[out.length - 2] === '') out.pop();
      const text = out.join(eol) + (out.length && (hadTrailingEol || source) ? eol : '');
      return { text, written, skipped, removed };
    }
    return { text: source, written, skipped, removed };
  }

  const kept = [];
  for (const item of split.entries) {
    if (!emptyOnly && managedKeys.has(item.key)) continue;
    kept.push(item);
  }
  const seenNew = new Set();
  if (!emptyOnly) {
    for (const mcp of entries) {
      const key = safeSlug(mcp.name);
      if (seenNew.has(key)) continue;
      seenNew.add(key);
      if (split.entries.some((item) => item.key === key) && !managedKeys.has(key)) {
        skipped.push({ key, message: '已存在同名 MCP，未覆盖' });
        continue;
      }
      written.push({ key, mcp });
    }
  }

  if (kept.length || written.length) {
    blockLines.push(`${headerPad}mcp_servers:${found?.headerComment ? ` ${found.headerComment}` : ''}`);
    blockLines.push(...split.preamble);
    for (const item of kept) blockLines.push(...item.lines);
    for (const item of written) blockLines.push(...yamlMcpBlock(item.mcp, entryIndent));
  } else {
    blockLines.push(`${headerPad}mcp_servers: {}${found?.headerComment ? ` ${found.headerComment}` : ''}`);
    blockLines.push(...split.preamble);
  }

  let out;
  if (found) {
    out = [...lines.slice(0, found.start), ...blockLines, ...lines.slice(found.end + 1)];
  } else {
    out = [...lines];
    while (out.length && out[out.length - 1] === '') out.pop();
    if (out.length) out.push('');
    out.push(...blockLines);
  }
  while (out.length > 1 && out[out.length - 1] === '' && out[out.length - 2] === '') out.pop();
  const text = out.length ? out.join(eol) + eol : '';
  return { text, written: written.map((item) => item.key), skipped, removed };
}

function mergeYaml({ file, entries, managedKeys }) {
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, 'utf8') : '';
  const result = applyHermesYamlMerge(original, { entries, managedKeys });
  if (!exists || result.text !== original) atomicWriteUtf8(file, result.text);
  return { written: result.written, skipped: result.skipped };
}

function removeYaml({ file, keys }) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const result = applyHermesYamlMerge(raw, { removeKeys: keys });
  if (result.removed.length && result.text !== raw) atomicWriteUtf8(file, result.text);
  return result.removed;
}

function writeSkillDirs({ skillsDir, skills, managed, backup }) {
  const cleaned = [];
  fs.mkdirSync(skillsDir, { recursive: true });
  for (const skill of skills) {
    const name = String(skill.name || '').replace(/[^A-Za-z0-9._-]/g, '-');
    if (!name || name === '.' || name === '..') continue;
    const target = path.join(skillsDir, name);
    if (!isInside(skillsDir, target)) continue;
    const exists = fs.existsSync(target);
    if (exists && !managed.has(name)) {
      cleaned.push({ key: name, status: 'skipped', message: '同名技能已存在，未覆盖' });
      continue;
    }
    backup(target, true);
    fs.mkdirSync(target, { recursive: true });
    atomicWriteUtf8(path.join(target, 'SKILL.md'), skill.content || '');
    cleaned.push({ key: name, status: 'synced', message: '已写入 SKILL.md' });
  }
  return cleaned;
}

function syncPromptFile({ file, text, ledger, entry, backup }) {
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, 'utf8') : '';
  const begin = original.indexOf(PROMPT_BEGIN);
  const end = original.indexOf(PROMPT_END);
  if ((begin >= 0) !== (end >= 0)) throw new Error('提示词文件里的 System8 标记块不完整，未写入');
  let next;
  if (begin >= 0 && end > begin) {
    next = original.slice(0, begin) + `${PROMPT_BEGIN}\n${text}\n${PROMPT_END}` + original.slice(end + PROMPT_END.length);
  } else {
    const sep = original ? (original.endsWith('\n') ? '\n' : '\n\n') : '';
    entry.prompt_separator = sep;
    next = `${original}${sep}${PROMPT_BEGIN}\n${text}\n${PROMPT_END}\n`;
  }
  if (!exists) { backup(file, false); }
  else if (next !== original) backup(file, false);
  if (next !== original) atomicWriteUtf8(file, next);
  return { synced: true, path: file };
}

function removePromptFile({ file, entry, backup }) {
  if (!fs.existsSync(file)) return { removed: false, path: file };
  const original = fs.readFileSync(file, 'utf8');
  const begin = original.indexOf(PROMPT_BEGIN);
  const end = original.indexOf(PROMPT_END);
  if (begin < 0 || end < begin) return { removed: false, path: file };
  let before = original.slice(0, begin);
  let after = original.slice(end + PROMPT_END.length);
  if (after.startsWith('\r\n')) after = after.slice(2); else if (after.startsWith('\n')) after = after.slice(1);
  const sep = entry?.prompt_separator;
  if (typeof sep === 'string') {
    if (before.endsWith(sep)) before = before.slice(0, -sep.length);
  } else if (before.endsWith('\n\n')) before = before.slice(0, -2);
  else if (before.endsWith('\n')) before = before.slice(0, -1);
  const next = before + after;
  backup(file, false);
  if (!next.trim()) removePath(file);
  else atomicWriteUtf8(file, next);
  return { removed: true, path: file };
}

/* ---------- sync engine ---------- */

function createBatch(dataDir) {
  const base = path.join(dataDir || DATA_DIR, 'sync-backups');
  let id = new Date().toISOString().replace(/[:.]/g, '-');
  let dir = path.join(base, id);
  let n = 1;
  while (fs.existsSync(dir)) { id = `${id}-${n++}`; dir = path.join(base, id); }
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { batch_id: id, created_at: new Date().toISOString(), entries: [] };
  return { id, dir, manifest };
}

function saveManifest(batch) {
  atomicWriteUtf8(path.join(batch.dir, 'manifest.json'), `${JSON.stringify(batch.manifest, null, 2)}\n`);
}

function backupPath(batch, target, isDir = false) {
  const exists = fs.existsSync(target);
  if (batch.manifest.entries.some((item) => path.resolve(item.target_path) === path.resolve(target))) return;
  const idx = batch.manifest.entries.length + 1;
  if (!exists) {
    batch.manifest.entries.push({ target_path: target, kind: isDir ? 'dir' : 'file', absent: true, backup_path: '' });
    saveManifest(batch);
    return;
  }
  const saved = path.join(batch.dir, 'files', `${idx}-${path.basename(target) || 'item'}`);
  const stat = fs.statSync(target);
  if (stat.isDirectory()) copyRecursive(target, saved);
  else { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.copyFileSync(target, saved); }
  batch.manifest.entries.push({ target_path: target, kind: stat.isDirectory() ? 'dir' : 'file', absent: false, backup_path: saved });
  saveManifest(batch);
}

function targetEntry(ledger, harness, kind, targetPath, nextKeys, meta = {}) {
  const key = entryKey(harness, kind);
  const prev = ledger.entries[key] || {};
  ledger.entries[key] = {
    harness,
    kind,
    target_path: targetPath,
    keys: nextKeys,
    backup_batch_id: meta.backup_batch_id || prev.backup_batch_id || '',
    updated_at: new Date().toISOString(),
  };
  if (meta.prompt_separator !== undefined) ledger.entries[key].prompt_separator = meta.prompt_separator;
  else if (prev.prompt_separator !== undefined) ledger.entries[key].prompt_separator = prev.prompt_separator;
}

export function listSyncBackups({ dataDir } = {}) {
  const base = path.join(dataDir || DATA_DIR, 'sync-backups');
  let dirs = [];
  try { dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  return dirs.sort().reverse().slice(0, 20).map((id) => {
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(base, id, 'manifest.json'), 'utf8')); } catch { /* ignore */ }
    return {
      id,
      created_at: manifest?.created_at || id,
      files: Array.isArray(manifest?.entries) ? manifest.entries.filter((e) => !e.absent).length : 0,
      entries: Array.isArray(manifest?.entries) ? manifest.entries.map((e) => ({ target_path: e.target_path, absent: Boolean(e.absent) })) : [],
    };
  });
}

export function syncStatus({ runtime, home, dataDir, person } = {}) {
  const paths = resolveGlobalPaths({ home });
  const items = Array.isArray(runtime?.items) ? runtime.items : [];
  const engines = SYNC_HARNESSES.map((harness) => {
    const info = items.find((item) => item.harness === harness);
    const installed = info ? Boolean(info.installed) : false;
    const usable = info ? Boolean(info.usable) : false;
    const target = paths.targets[harness];
    return {
      harness,
      label: SYNC_LABELS[harness],
      installed,
      usable,
      status: info ? (usable ? '已就绪' : (installed ? '启动未就绪' : '未安装')) : '未安装',
      note: info?.note || (installed ? '' : '未检测到本机可执行文件'),
      targets: {
        mcp: { path: target.mcp.path, supported: target.mcp.supported, ...(target.mcp.note ? { note: target.mcp.note } : {}) },
        skills: { path: target.skills.path, supported: target.skills.supported },
        prompt: { path: target.prompt.path, supported: target.prompt.supported, ...(target.prompt.note ? { note: target.prompt.note } : {}) },
      },
    };
  });
  return {
    ok: true,
    home: paths.home,
    engines,
    backups: listSyncBackups({ dataDir }),
    default_items: { mcp: true, skills: true, prompt: false },
    ledger_file: ledgerFile(dataDir),
    ...(person ? {} : {}),
  };
}

export function syncRun({ action = 'sync', engines, items = {}, engineItems = {}, mcps = [], skills = [], home, dataDir, backupId = '', person } = {}) {
  const paths = resolveGlobalPaths({ home });
  const baseData = dataDir || (paths.fake ? paths.dataDir : DATA_DIR);
  assertSyncWriteGate(paths, baseData);
  const selected = (Array.isArray(engines) && engines.length ? engines : SYNC_HARNESSES).filter((h) => SYNC_HARNESSES.includes(h));
  const wantFor = (harness, kind) => {
    const perEngine = engineItems && typeof engineItems === 'object' ? engineItems[harness] : null;
    if (perEngine && typeof perEngine === 'object') return Boolean(perEngine[kind]);
    if (items && Object.keys(items).length) return Boolean(items[kind]);
    return true;
  };
  if (action === 'restore') {
    const targetId = String(backupId || listSyncBackups({ dataDir: baseData })[0]?.id || '');
    if (!targetId) return { ok: false, error: '还没有可恢复的同步备份', results: [] };
    if (targetId === '.' || targetId === '..' || /[\\/]/.test(targetId)) throw new Error('非法的备份批次编号，已拒绝恢复');
    const backupRoot = path.resolve(baseData, 'sync-backups');
    const manifestFile = path.resolve(backupRoot, targetId, 'manifest.json');
    if (!isInside(backupRoot, manifestFile) || !fs.existsSync(manifestFile)) return { ok: false, error: '找不到指定的备份批次', results: [] };
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const ledger = readLedger(baseData);
    const skillsRootMap = new Map();
    for (const h of SYNC_HARNESSES) {
      const sp = paths.targets[h]?.skills?.path;
      if (sp) skillsRootMap.set(normPathKey(sp), h);
    }
    const planned = [];
    const makePlanItem = (target, kind, absent, backupPathStr) => {
      const resolvedTarget = path.resolve(target);
      if (paths.fake && (!isInside(paths.home, resolvedTarget) || normPathKey(resolvedTarget) === normPathKey(paths.home))) {
        throw new Error(`隔离模式下恢复目标路径越界，已拒绝执行：${target}`);
      }
      if (isInside(resolvedTarget, path.resolve(baseData))) {
        throw new Error(`恢复目标不能覆盖同步备份数据目录，已拒绝执行：${target}`);
      }
      if (absent) return { target: resolvedTarget, absent: true, kind: kind || 'dir', backup_path: '' };
      if (!backupPathStr) throw new Error('备份清单缺少备份源路径，已拒绝恢复');
      const resolvedBackup = path.resolve(backupPathStr);
      if (!isInside(backupRoot, resolvedBackup) || (paths.fake && !isInside(path.resolve(baseData), resolvedBackup))) {
        throw new Error('备份源路径不在备份目录内，已拒绝恢复');
      }
      if (!fs.existsSync(resolvedBackup)) throw new Error('备份源文件不存在，已拒绝恢复');
      return { target: resolvedTarget, absent: false, kind: kind || 'file', backup_path: resolvedBackup };
    };
    for (const entry of manifest.entries || []) {
      if (!entry || typeof entry.target_path !== 'string' || !entry.target_path.trim()) {
        throw new Error('备份清单包含无效目标路径，已拒绝恢复');
      }
      const targetResolved = path.resolve(entry.target_path);
      const skillsHarness = skillsRootMap.get(normPathKey(targetResolved));
      if (skillsHarness) {
        // Legacy manifests may point at the skills root. Only expand to System8-managed
        // child skill directories recorded in the ledger, never touch the root or siblings.
        const rawKeys = ledger.entries[entryKey(skillsHarness, 'skills')]?.keys;
        const names = [...new Set((Array.isArray(rawKeys) ? rawKeys : []).map(String))];
        for (const name of names) {
          if (!isSafeSkillName(name)) throw new Error(`备份恢复包含非法技能目录名：${name}`);
          const childTarget = path.join(targetResolved, name);
          const childBackup = !entry.absent && entry.backup_path ? path.join(entry.backup_path, name) : '';
          if (!entry.absent && childBackup && fs.existsSync(childBackup)) {
            planned.push(makePlanItem(childTarget, 'dir', false, childBackup));
          } else {
            planned.push(makePlanItem(childTarget, 'dir', true, ''));
          }
        }
        continue;
      }
      planned.push(makePlanItem(targetResolved, entry.kind === 'dir' ? 'dir' : 'file', Boolean(entry.absent), entry.backup_path || ''));
    }
    // All prechecks passed above; only now may we write safety backups or touch targets.
    const safety = createBatch(baseData);
    const restored = [];
    for (const item of planned) {
      backupPath(safety, item.target, item.kind === 'dir');
      removePath(item.target);
      if (!item.absent) {
        if (item.kind === 'dir') copyRecursive(item.backup_path, item.target);
        else { fs.mkdirSync(path.dirname(item.target), { recursive: true }); fs.copyFileSync(item.backup_path, item.target); }
      }
      restored.push(item.target);
    }
    saveManifest(safety);
    return { ok: true, action: 'restore', backup_id: targetId, safety_backup_id: safety.id, restored_count: restored.length, restored, results: [] };
  }
  if (action === 'remove') {
    const ledger = readLedger(baseData);
    for (const harness of selected) {
      if (!wantFor(harness, 'skills')) continue;
      const keys = ledger.entries[entryKey(harness, 'skills')]?.keys;
      for (const name of (Array.isArray(keys) ? keys : [])) {
        if (!isSafeSkillName(name)) throw new Error(`同步记录包含非法技能目录名，已拒绝执行：${String(name)}`);
      }
    }
    const batch = createBatch(baseData);
    const results = [];
    for (const harness of selected) {
      const target = paths.targets[harness];
      const itemResults = [];
      for (const kind of SYNC_KINDS) {
        if (!wantFor(harness, kind)) continue;
        const entry = ledger.entries[entryKey(harness, kind)];
        if (!entry) { itemResults.push({ kind, status: 'skipped', message: '没有 System8 同步记录', target_path: '' }); continue; }
        const keys = Array.isArray(entry.keys) ? entry.keys.map(String) : [];
        try {
          if (!target[kind].supported) { itemResults.push({ kind, status: 'skipped', message: target[kind].note || '该引擎不支持此项全局同步' }); continue; }
          if (kind === 'mcp') {
            const file = target.mcp.path;
            let removed = [];
            backupPath(batch, file, false);
            if (harness === 'claude') removed = removeJsonMcp({ file, parseRoot: (root) => { if (!root.mcpServers || typeof root.mcpServers !== 'object') root.mcpServers = {}; return root.mcpServers; }, keys });
            else if (harness === 'codex') removed = removeToml({ file, keys });
            else if (harness === 'opencode') removed = removeJsonMcp({ file, parseRoot: (root) => { if (!root.mcp || typeof root.mcp !== 'object') root.mcp = {}; return root.mcp; }, keys });
            else if (harness === 'hermes') removed = removeYaml({ file, keys });
            else if (harness === 'openclaw') removed = removeJsonMcp({ file, parseRoot: (root) => { if (!root.mcp || typeof root.mcp !== 'object') root.mcp = {}; if (!root.mcp.servers || typeof root.mcp.servers !== 'object') root.mcp.servers = {}; return root.mcp.servers; }, keys });
            delete ledger.entries[entryKey(harness, kind)];
            itemResults.push({ kind, status: removed.length ? 'removed' : 'skipped', message: removed.length ? `已移除 ${removed.length} 项：${removed.join('、')}` : '目标文件中未找到 System8 条目', target_path: file, keys: removed });
          } else if (kind === 'skills') {
            const dir = target.skills.path;
            const removed = [];
            for (const name of keys) {
              if (!isSafeSkillName(name)) continue;
              const skillDir = path.join(dir, name);
              if (!isInside(dir, skillDir)) continue;
              if (fs.existsSync(skillDir)) { backupPath(batch, skillDir, true); removePath(skillDir); removed.push(name); }
            }
            delete ledger.entries[entryKey(harness, kind)];
            itemResults.push({ kind, status: removed.length ? 'removed' : 'skipped', message: removed.length ? `已移除 ${removed.length} 个技能目录` : '未找到 System8 同步的技能目录', target_path: dir, keys: removed });
          } else if (kind === 'prompt') {
            const out = removePromptFile({ file: target.prompt.path, entry, backup: (p, isDir) => backupPath(batch, p, isDir) });
            delete ledger.entries[entryKey(harness, kind)];
            itemResults.push({ kind, status: out.removed ? 'removed' : 'skipped', message: out.removed ? '已移除 System8 提示词标记块' : '提示词文件里没有 System8 标记块', target_path: target.prompt.path });
          }
        } catch (error) {
          itemResults.push({ kind, status: 'failed', message: String(error?.message || error), target_path: target[kind].path || '' });
        }
      }
      results.push({ harness, label: SYNC_LABELS[harness], items: itemResults });
    }
    saveManifest(batch);
    writeLedger(baseData, ledger);
    return { ok: true, action: 'remove', batch_id: batch.id, results };
  }

  // action === 'sync'
  const ledger = readLedger(baseData);
  const batch = createBatch(baseData);
  const enabledMcps = (Array.isArray(mcps) ? mcps : []).map(normalizeMcp).filter((m) => m.enabled);
  const skillList = Array.isArray(skills) ? skills : [];
  const results = [];
  for (const harness of selected) {
    const target = paths.targets[harness];
    const itemResults = [];
    for (const kind of SYNC_KINDS) {
      if (!wantFor(harness, kind)) continue;
      if (!target[kind].supported) {
        itemResults.push({ kind, status: 'skipped', message: target[kind].note || '该引擎不支持此项全局同步', target_path: target[kind].path || '' });
        continue;
      }
      const managed = ledgerKeys(ledger, harness, kind);
      try {
        const beforeEntry = ledger.entries[entryKey(harness, kind)];
        if (kind === 'mcp') {
          const file = target.mcp.path;
          let out = { written: [], skipped: [] };
          if (!enabledMcps.length) {
            itemResults.push({ kind, status: 'skipped', message: '没有已启用的 MCP，未写入', target_path: file });
            continue;
          }
          // 先备份原始文件，再合并写入（同批次同一路径只备份一次原始版本）
          backupPath(batch, file, false);
          if (harness === 'claude') {
            out = mergeJsonMcp({ file, parseRoot: (root) => { if (!root.mcpServers || typeof root.mcpServers !== 'object') root.mcpServers = {}; return root.mcpServers; }, applyRoot: (mcp) => claudeEntry(mcp), entries: enabledMcps, managedKeys: managed });
          } else if (harness === 'codex') {
            out = mergeToml({ file, entries: enabledMcps, managedKeys: managed });
          } else if (harness === 'opencode') {
            if (target.mcp.jsonc) throw new Error('检测到 opencode.jsonc（可能含注释），为避免写坏配置已跳过；会话隔离仍通过 session/new 生效');
            out = mergeJsonMcp({ file, parseRoot: (root) => { if (!root.mcp || typeof root.mcp !== 'object') root.mcp = {}; return root.mcp; }, applyRoot: (mcp, key) => opencodeEntry(mcp), entries: enabledMcps, managedKeys: managed });
          } else if (harness === 'hermes') {
            out = mergeYaml({ file, entries: enabledMcps, managedKeys: managed });
          } else if (harness === 'openclaw') {
            out = mergeJsonMcp({ file, parseRoot: (root) => { if (!root.mcp || typeof root.mcp !== 'object') root.mcp = {}; if (!root.mcp.servers || typeof root.mcp.servers !== 'object') root.mcp.servers = {}; return root.mcp.servers; }, applyRoot: (mcp) => openclawEntry(mcp), entries: enabledMcps, managedKeys: managed });
          }
          const nextKeys = [...new Set([...managed, ...out.written])];
          if (out.written.length || nextKeys.length) {
            backupPath(batch, file, false);
            targetEntry(ledger, harness, 'mcp', file, nextKeys, { backup_batch_id: batch.id });
          }
          const allSkipped = out.skipped.map((s) => `${s.key}：${s.message}`).join('；');
          itemResults.push({
            kind,
            status: out.written.length ? (out.skipped.length ? 'partial' : 'synced') : 'skipped',
            message: out.written.length ? `已写入 ${out.written.length} 个 MCP${allSkipped ? `；跳过 ${allSkipped}` : ''}` : (allSkipped || '没有可写入的 MCP'),
            target_path: file,
            keys: out.written,
            skipped: out.skipped,
          });
        } else if (kind === 'skills') {
          const dir = target.skills.path;
          if (!skillList.length) { itemResults.push({ kind, status: 'skipped', message: '没有可同步的技能', target_path: dir }); continue; }
          const cleaned = writeSkillDirs({ skillsDir: dir, skills: skillList, managed, backup: (p, isDir) => backupPath(batch, p, isDir) });
          const syncedKeys = cleaned.filter((c) => c.status === 'synced').map((c) => c.key);
          const skipped = cleaned.filter((c) => c.status === 'skipped');
          targetEntry(ledger, harness, 'skills', dir, [...new Set([...managed, ...syncedKeys])], { backup_batch_id: batch.id });
          itemResults.push({
            kind,
            status: syncedKeys.length ? (skipped.length ? 'partial' : 'synced') : 'skipped',
            message: syncedKeys.length ? `已写入 ${syncedKeys.length} 个技能${skipped.length ? `；跳过 ${skipped.map((s) => `${s.key}：${s.message}`).join('；')}` : ''}` : (skipped.map((s) => `${s.key}：${s.message}`).join('；') || '没有技能被写入'),
            target_path: dir,
            keys: syncedKeys,
            skipped,
          });
        } else if (kind === 'prompt') {
          const file = target.prompt.path;
          backupPath(batch, file, false);
          const entry = { ...(beforeEntry || {}) };
          const out = syncPromptFile({ file, text: buildGlobalPrompt(), ledger, entry, backup: (p, isDir) => backupPath(batch, p, isDir) });
          targetEntry(ledger, harness, 'prompt', file, ['system8'], { backup_batch_id: batch.id, prompt_separator: entry.prompt_separator });
          itemResults.push({ kind, status: 'synced', message: '已写入 SYSTEM8:BEGIN/END 标记块', target_path: file });
        }
      } catch (error) {
        itemResults.push({ kind, status: 'failed', message: String(error?.message || error), target_path: target[kind].path || '' });
      }
    }
    results.push({ harness, label: SYNC_LABELS[harness], items: itemResults });
  }
  saveManifest(batch);
  writeLedger(baseData, ledger);
  return { ok: true, action: 'sync', batch_id: batch.id, results };
}

/* ---------- MCP registry helpers ---------- */

export function maskMcpRow(row) {
  if (!row) return null;
  let env = {};
  try { env = envObject(typeof row.env_json === 'string' ? JSON.parse(row.env_json || '{}') : row.env_json); } catch { env = {}; }
  const masked = {};
  for (const key of Object.keys(env)) masked[key] = '•••';
  const { env_json: _omitEnv, ...rest } = row && typeof row === 'object' ? row : {};
  return { ...rest, env: masked, env_masked: true };
}

/** Copy user's Codex config/auth into an isolated CODEX_HOME and merge selected session MCP entries. */
export function prepareCodexHomeDir({ mcpServers = [] } = {}) {
  const paths = resolveGlobalPaths();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-codex-home-'));
  const userConfig = paths.targets.codex.mcp.path;
  let configText = '';
  if (fs.existsSync(userConfig)) {
    try { configText = fs.readFileSync(userConfig, 'utf8'); } catch { configText = ''; }
    try { atomicWriteUtf8(path.join(dir, 'config.toml'), configText); } catch { /* ignore */ }
  }
  const userAuth = path.join(path.dirname(userConfig), 'auth.json');
  if (fs.existsSync(userAuth)) {
    try { fs.copyFileSync(userAuth, path.join(dir, 'auth.json')); } catch { /* ignore */ }
  }
  const entries = (Array.isArray(mcpServers) ? mcpServers : []).map(normalizeMcp).filter((m) => m.enabled);
  if (entries.length) {
    const tempFile = path.join(dir, 'config.toml');
    if (!configText && !fs.existsSync(tempFile)) atomicWriteUtf8(tempFile, '');
    const managedKeys = new Set(entries.map((m) => safeSlug(m.name)));
    mergeToml({ file: tempFile, entries, managedKeys });
  }
  return { dir, cleanup: () => removePath(dir) };
}

export function normalizeMcpInput(input = {}, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) throw new Error('MCP 名称不能为空');
  if ([...name].length > 60) throw new Error('MCP 名称不能超过 60 个字');
  const transport = String(input.transport ?? existing?.transport ?? 'stdio').trim() === 'http' ? 'http' : 'stdio';
  const enabledRaw = input.enabled !== undefined ? input.enabled : existing?.enabled;
  const enabled = enabledRaw === undefined ? true : Boolean(enabledRaw);
  let oldArgs = [];
  let oldEnv = {};
  try { oldArgs = Array.isArray(existing?.args) ? existing.args : JSON.parse(existing?.args_json || '[]'); } catch { oldArgs = []; }
  try { oldEnv = existing?.env && typeof existing.env === 'object' ? envObject(existing.env) : envObject(JSON.parse(existing?.env_json || '{}')); } catch { oldEnv = {}; }
  let args = input.args !== undefined ? input.args : oldArgs;
  if (typeof args === 'string') {
    try { const parsed = JSON.parse(args); args = Array.isArray(parsed) ? parsed : []; } catch { args = args.split(/\r?\n/).filter(Boolean); }
  }
  args = Array.isArray(args) ? args.map(String) : [];
  let env = { ...oldEnv };
  if (input.env && typeof input.env === 'object' && !Array.isArray(input.env)) {
    for (const [key, value] of Object.entries(input.env)) {
      if (!key) continue;
      if (value === '•••') continue; // masked placeholder from UI: keep existing secret
      env[String(key)] = String(value ?? '');
    }
  }
  const command = String(input.command ?? existing?.command ?? '').trim();
  const url = String(input.url ?? existing?.url ?? '').trim();
  if (transport === 'stdio' && !command) throw new Error('stdio MCP 需要填写启动命令 command');
  if (transport === 'http' && !/^https?:\/\//i.test(url)) throw new Error('http MCP 需要填写合法的 http(s) URL');
  return { name, transport, command: transport === 'stdio' ? command : '', args: transport === 'stdio' ? args : [], env: transport === 'http' ? {} : env, url: transport === 'http' ? url : '', enabled };
}

export function mcpRowForRuntime(row) {
  const normalized = normalizeMcp(row);
  return normalized;
}