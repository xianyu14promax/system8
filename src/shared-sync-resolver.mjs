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
  const hermesEnv = String(process.env.HERMES_HOME || '').trim();
  const hermesCandidates = [
    hermesEnv ? path.join(path.resolve(hermesEnv), 'config.yaml') : '',
    path.join(appDataLocal, 'hermes', 'config.yaml'),
    path.join(baseHome, '.hermes', 'config.yaml'),
  ].filter(Boolean);
  let hermesConfig = hermesCandidates.find((file) => fs.existsSync(file)) || hermesCandidates[1] || hermesCandidates[2];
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
  return { home: baseHome, dataDir: path.join(baseHome, '.s8-sync'), targets };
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

function yamlSplitEntries(blockLines, headerIndent = 0) {
  const preamble = [];
  const entries = [];
  let entryIndent = -1;
  let current = null;
  for (const line of blockLines) {
    const m = line.match(/^(\s+)(["']?)([A-Za-z0-9_.-]+)\2\s*:/);
    if (m && (entryIndent === -1 || m[1].length === entryIndent)) {
      if (entryIndent === -1) entryIndent = m[1].length;
      if (m[1].length === entryIndent) {
        current = { key: m[3], lines: [line] };
        entries.push(current);
        continue;
      }
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  return { preamble, entries, entryIndent: entryIndent === -1 ? headerIndent + 2 : entryIndent };
}

function findYamlBlock(lines) {
  const start = lines.findIndex((line) => /^mcp_servers\s*:/.test(line));
  if (start < 0) return null;
  if (!/^mcp_servers\s*:\s*(?:#.*)?$/.test(lines[start])) return { invalid: true, start };
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() && !/^\s/.test(line) && !line.startsWith('#')) break;
    end += 1;
  }
  return { start, end: end - 1, block: lines.slice(start + 1, end) };
}

function mergeYaml({ file, entries, managedKeys }) {
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original ? original.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const found = findYamlBlock(lines);
  if (found?.invalid) throw new Error('config.yaml 的 mcp_servers 不是标准块结构，未写入');
  const blockLines = found ? found.block : [];
  const split = yamlSplitEntries(blockLines);
  const skipped = [];
  const written = [];
  const kept = [];
  for (const entry of split.entries) {
    if (!managedKeys.has(entry.key)) kept.push(entry);
  }
  for (const mcp of entries) {
    const key = safeSlug(mcp.name);
    if (split.entries.some((item) => item.key === key) && !managedKeys.has(key)) {
      skipped.push({ key, message: '已存在同名 MCP，未覆盖' });
      continue;
    }
    written.push({ key, mcp });
  }
  const newBlock = [`mcp_servers:`, ...split.preamble];
  for (const entry of kept) newBlock.push(...entry.lines);
  for (const item of written) newBlock.push(...yamlMcpBlock(item.mcp, 2));
  const out = found ? [...lines.slice(0, found.start), ...newBlock, ...lines.slice(found.end + 1)] : [...lines];
  if (!found && newBlock.length) {
    if (out.length && out[out.length - 1] !== '') out.push('');
    out.push(...newBlock);
  }
  const text = out.join(eol) + (out.length ? eol : '');
  if (text !== original) atomicWriteUtf8(file, text);
  return { written: written.map((item) => item.key), skipped };
}

function removeYaml({ file, keys }) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const found = findYamlBlock(lines);
  if (!found || found.invalid) return [];
  const split = yamlSplitEntries(found.block);
  const kept = [];
  const removed = [];
  for (const entry of split.entries) {
    if (keys.includes(entry.key)) removed.push(entry.key);
    else kept.push(entry);
  }
  if (!removed.length) return [];
  const replacement = kept.length ? [`mcp_servers:`, ...split.preamble, ...kept.flatMap((e) => e.lines)] : [];
  const out = [...lines.slice(0, found.start), ...replacement, ...lines.slice(found.end + 1)];
  while (out.length && out[out.length - 1] === '') out.pop();
  atomicWriteUtf8(file, out.join(eol) + (out.length ? eol : ''));
  return removed;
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
    if (exists) backup(target, true);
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
  const baseData = dataDir || DATA_DIR;
  const selected = (Array.isArray(engines) && engines.length ? engines : SYNC_HARNESSES).filter((h) => SYNC_HARNESSES.includes(h));
  const wantFor = (harness, kind) => {
    const perEngine = engineItems && typeof engineItems === 'object' ? engineItems[harness] : null;
    if (perEngine && typeof perEngine === 'object') return Boolean(perEngine[kind]);
    if (items && Object.keys(items).length) return Boolean(items[kind]);
    return true;
  };
  if (action === 'restore') {
    const backups = listSyncBackups({ dataDir: baseData });
    const targetId = String(backupId || backups[0]?.id || '');
    if (!targetId) return { ok: false, error: '还没有可恢复的同步备份', results: [] };
    const manifestFile = path.join(baseData, 'sync-backups', targetId, 'manifest.json');
    if (!fs.existsSync(manifestFile)) return { ok: false, error: '找不到指定的备份批次', results: [] };
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const safety = createBatch(baseData);
    const restored = [];
    for (const entry of manifest.entries || []) {
      backupPath(safety, entry.target_path, entry.kind === 'dir');
      if (entry.absent) {
        removePath(entry.target_path);
      } else if (entry.backup_path && fs.existsSync(entry.backup_path)) {
        removePath(entry.target_path);
        if (entry.kind === 'dir') copyRecursive(entry.backup_path, entry.target_path);
        else { fs.mkdirSync(path.dirname(entry.target_path), { recursive: true }); fs.copyFileSync(entry.backup_path, entry.target_path); }
      }
      restored.push(entry.target_path);
    }
    saveManifest(safety);
    return { ok: true, action: 'restore', backup_id: targetId, safety_backup_id: safety.id, restored_count: restored.length, restored, results: [] };
  }
  if (action === 'remove') {
    const ledger = readLedger(baseData);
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
          backupPath(batch, dir, true);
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