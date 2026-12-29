import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { getDb } from './store.mjs';
import { emitEvent } from './events.mjs';
import { getWorkspace } from './workspaces.mjs';

/**
 * 外部 Hermes 会话同步。
 *
 * 不自己发明协议，直接读客户端原生的会话文件：
 * - Claude Code：~/.claude/projects/<project>/<session-id>.jsonl
 * - Codex CLI / Desktop / Codex++：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *   以及归档的 ~/.codex/archived_sessions/rollout-*.jsonl（Codex++ 的会话页读的是同一套记录）
 * - WorkBuddy：~/.workbuddy/projects/<project>/<session-id>.jsonl
 * - OpenClaw：~/.openclaw/agents/<agent>/sessions/<session-id>.jsonl
 * - Hermes Agent：本机 state.db
 * - OpenCode：本机 opencode.db
 * 只认这些固定目录里的会话，不接受前端传任意路径。
 */

const CLIENTS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  hermes: 'Hermes Agent',
  opencode: 'OpenCode',
  workbuddy: 'WorkBuddy',
  openclaw: 'OpenClaw',
};

const FILE_CLIENTS = new Set(['claude-code', 'codex', 'workbuddy', 'openclaw']);
const HISTORY_LIMIT = 60;
const MAX_MESSAGE_CHARS = 4000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

let initialized = false;

function init() {
  if (initialized) return;
  initialized = true;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspace_hermes_links (
      workspace_id TEXT PRIMARY KEY,
      client TEXT NOT NULL,
      session_id TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      auto_sync INTEGER NOT NULL DEFAULT 1,
      synced_at TEXT NOT NULL
    );
  `);
  const columns = getDb().prepare('PRAGMA table_info(workspace_hermes_links)').all();
  if (!columns.some((column) => column.name === 'auto_sync')) {
    getDb().exec('ALTER TABLE workspace_hermes_links ADD COLUMN auto_sync INTEGER NOT NULL DEFAULT 1');
  }
}

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function homeDir() {
  return process.env.CAPCLOUD_HOME_DIR ? path.resolve(process.env.CAPCLOUD_HOME_DIR) : os.homedir();
}

function claudeRoot() {
  return path.join(homeDir(), '.claude', 'projects');
}

function codexRoot() {
  return path.join(homeDir(), '.codex', 'sessions');
}

function codexArchivedRoot() {
  return path.join(homeDir(), '.codex', 'archived_sessions');
}

function codexStateDbFile() {
  return path.join(homeDir(), '.codex', 'state_5.sqlite');
}

function cleanLocalPath(value) {
  return String(value ?? '').trim().replace(/^\\\\\?\\/, '');
}

function workbuddyRoot() {
  if (process.env.CAPCLOUD_WORKBUDDY_ROOT) return path.resolve(process.env.CAPCLOUD_WORKBUDDY_ROOT);
  return path.join(homeDir(), '.workbuddy');
}

function workbuddyProjectsRoot() {
  return path.join(workbuddyRoot(), 'projects');
}

function workbuddyDbFile() {
  return path.join(workbuddyRoot(), 'workbuddy.db');
}

function openclawRoot() {
  if (process.env.CAPCLOUD_OPENCLAW_ROOT) return path.resolve(process.env.CAPCLOUD_OPENCLAW_ROOT);
  return path.join(homeDir(), '.openclaw', 'agents');
}

function hermesStateDbFile() {
  if (process.env.CAPCLOUD_HERMES_STATE_DB) return path.resolve(process.env.CAPCLOUD_HERMES_STATE_DB);
  const candidates = [
    path.join(homeDir(), 'AppData', 'Local', 'hermes', 'state.db'),
    path.join(homeDir(), '.local', 'share', 'hermes', 'state.db'),
    path.join(homeDir(), '.hermes', 'state.db'),
  ];
  return candidates.find((file) => fs.existsSync(file)) || '';
}

function opencodeDbFile() {
  if (process.env.CAPCLOUD_OPENCODE_DB) return path.resolve(process.env.CAPCLOUD_OPENCODE_DB);
  const candidates = [
    path.join(homeDir(), '.local', 'share', 'opencode', 'opencode.db'),
    path.join(homeDir(), 'AppData', 'Local', 'opencode', 'opencode.db'),
  ];
  return candidates.find((file) => fs.existsSync(file)) || '';
}

function secondsToIso(value) {
  const sec = Number(value);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  return new Date(sec * 1000).toISOString();
}

function readHead(file, bytes = 96 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function walkJsonl(dir, depth = 0, out = []) {
  if (depth > 5) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, depth + 1, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function recentFiles(client) {
  const files = [];
  if (client === 'claude-code') {
    const root = claudeRoot();
    let projects = [];
    try {
      projects = fs.readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory());
    } catch {
      return files;
    }
    for (const project of projects) {
      const dir = path.join(root, project.name);
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.jsonl')) continue;
          const full = path.join(dir, name);
          try {
            const stat = fs.statSync(full);
            if (stat.isFile()) files.push({ full, stat });
          } catch { /* 文件刚被删 */ }
        }
      } catch { /* 项目目录不可读 */ }
    }
  } else {
    const roots = client === 'codex' ? [codexRoot(), codexArchivedRoot()]
      : client === 'workbuddy' ? [workbuddyProjectsRoot()]
        : [openclawRoot()];
    for (const root of roots) {
      for (const full of walkJsonl(root)) {
        try {
          const stat = fs.statSync(full);
          if (stat.isFile()) files.push({ full, stat });
        } catch { /* 文件刚被删 */ }
      }
    }
  }
  files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return files;
}

function firstLine(text, max = 60) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isWrapperText(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  return t.startsWith('<environment_context')
    || t.startsWith('<user_instructions')
    || t.startsWith('<permissions')
    || t.startsWith('<command-')
    || t.startsWith('<local-command')
    || t.startsWith('<task-notification')
    || t.startsWith('<teammate-message')
    || t.startsWith('<system-reminder')
    || t.startsWith('# AGENTS.md')
    || t.startsWith('[Request interrupted by user')
    || t.startsWith('This session is being continued from a previous conversation');
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(parseInt(code, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function textFromBlocks(content) {
  if (typeof content === 'string') return decodeEntities(content);
  if (!Array.isArray(content)) return '';
  return decodeEntities(content
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string'
      && ['text', 'input_text', 'output_text'].includes(block.type))
    .map((block) => block.text)
    .join('\n'));
}

function inspectClaude(file, stat) {
  const head = readHead(file);
  let title = '';
  let cwd = '';
  let model = '';
  let sessionId = path.basename(file).replace(/\.jsonl$/i, '');
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (o.sessionId) sessionId = o.sessionId;
    if (!model && o.type === 'assistant' && typeof o.message?.model === 'string') model = o.message.model;
    if (!title && o.type === 'user' && !o.isMeta && !o.isSidechain) {
      const text = textFromBlocks(o.message?.content).trim();
      if (!isWrapperText(text)) title = firstLine(text);
    }
    if (title && cwd && model) break;
  }
  return {
    client: 'claude-code',
    client_name: CLIENTS['claude-code'],
    session_id: sessionId,
    title: title || '未命名会话',
    cwd,
    model,
    updated_at: stat.mtime.toISOString(),
    size: stat.size,
  };
}

function inspectCodex(file, stat) {
  const head = readHead(file);
  let title = '';
  let cwd = '';
  let sessionId = path.basename(file).replace(/^rollout-[^-]+-\d{2}-\d{2}-\d{2}-/i, '').replace(/^rollout-/, '').replace(/\.jsonl$/i, '');
  let model = '';
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'session_meta' && o.payload) {
      if (typeof o.payload.cwd === 'string') cwd = o.payload.cwd;
      if (typeof o.payload.id === 'string') sessionId = o.payload.id;
      if (typeof o.payload.model === 'string') model = o.payload.model;
      continue;
    }
    if (!title && o.type === 'response_item' && o.payload?.type === 'message' && o.payload.role === 'user') {
      const text = textFromBlocks(o.payload.content).trim();
      if (!isWrapperText(text)) title = firstLine(text);
    }
    if (title && cwd) break;
  }
  return {
    client: 'codex',
    client_name: CLIENTS.codex,
    session_id: sessionId,
    title: title || '未命名会话',
    cwd,
    model,
    updated_at: stat.mtime.toISOString(),
    size: stat.size,
  };
}

function workbuddyUserText(o) {
  const rawBlocks = typeof o.content === 'string'
    ? [o.content]
    : (Array.isArray(o.content) ? o.content.filter((block) => block && typeof block.text === 'string').map((block) => block.text) : []);
  const queries = [];
  for (const text of rawBlocks) {
    const re = /<user_query>([\s\S]*?)<\/user_query>/g;
    let match;
    while ((match = re.exec(text))) {
      const query = match[1].trim();
      if (query) queries.push(query);
    }
  }
  if (queries.length) return decodeEntities(queries.join('\n\n')).trim();
  const stripped = rawBlocks.join('\n').replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim();
  return stripped && !isWrapperText(stripped) ? decodeEntities(stripped).trim() : '';
}

function inspectWorkbuddy(file, stat) {
  const head = readHead(file, 384 * 1024);
  let title = '';
  let cwd = '';
  let model = '';
  let sessionId = path.basename(file).replace(/\.jsonl$/i, '');
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle.trim()) title = firstLine(o.aiTitle, 60);
    if (o.type === 'message') {
      if (!model && typeof o.providerData?.requestModelName === 'string') model = o.providerData.requestModelName;
      if (!model && typeof o.providerData?.model === 'string') model = o.providerData.model;
      if (!title && o.role === 'user') {
        const query = workbuddyUserText(o);
        if (query) title = firstLine(query, 60);
      }
    }
  }
  return {
    client: 'workbuddy',
    client_name: CLIENTS.workbuddy,
    session_id: sessionId,
    title: title || '未命名会话',
    cwd,
    model,
    updated_at: stat.mtime.toISOString(),
    size: stat.size,
  };
}

function inspectOpenclaw(file, stat) {
  const head = readHead(file, 384 * 1024);
  let title = '';
  let assistantTitle = '';
  let cwd = '';
  let model = '';
  let sessionId = path.basename(file).replace(/\.jsonl$/i, '');
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'session') {
      if (typeof o.id === 'string' && o.id) sessionId = o.id;
      if (typeof o.cwd === 'string') cwd = o.cwd;
      continue;
    }
    if (o.type !== 'message' || !o.message) continue;
    const message = o.message;
    if (!model && typeof message.model === 'string') model = message.model;
    const body = textFromBlocks(message.content).trim();
    if (!body) continue;
    if (message.role === 'user' && !isWrapperText(body) && !title) title = firstLine(body, 60);
    if (message.role === 'assistant' && !isWrapperText(body) && !assistantTitle) assistantTitle = firstLine(body, 60);
    if (title && assistantTitle) break;
  }
  return {
    client: 'openclaw',
    client_name: CLIENTS.openclaw,
    session_id: sessionId,
    title: title || assistantTitle || '未命名会话',
    cwd,
    model,
    updated_at: stat.mtime.toISOString(),
    size: stat.size,
  };
}

function hermesTitle(db, session) {
  if (session.title && String(session.title).trim()) return firstLine(String(session.title), 60);
  try {
    const rows = db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id ASC LIMIT 30").all(session.id);
    for (const row of rows) {
      const text = decodeEntities(row.content || '').trim();
      if (text && !isWrapperText(text)) return firstLine(text, 60);
    }
  } catch { /* 没有 messages 表 */ }
  return '未命名会话';
}

function listHermesDbSessions() {
  const file = hermesStateDbFile();
  if (!file) return [];
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); } catch { return []; }
  try {
    const rows = db.prepare(`
      SELECT s.id, s.title, s.model, s.cwd, s.started_at, s.last_activity_at,
             (SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id) AS last_msg
      FROM sessions s
    `).all();
    const items = rows.map((session) => {
      const updatedSec = Math.max(
        Number(session.last_activity_at) || 0,
        Number(session.last_msg) || 0,
        Number(session.started_at) || 0,
      );
      return {
        client: 'hermes',
        client_name: CLIENTS.hermes,
        session_id: session.id,
        title: hermesTitle(db, session),
        cwd: session.cwd || '',
        model: session.model || '',
        updated_at: secondsToIso(updatedSec) || nowIso(),
        size: 0,
      };
    });
    items.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    return items.slice(0, 12);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function listOpencodeDbSessions() {
  const file = opencodeDbFile();
  if (!file) return [];
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); } catch { return []; }
  try {
    const rows = db.prepare('SELECT id, title, directory, time_updated FROM session ORDER BY time_updated DESC LIMIT 12').all();
    return rows.map((session) => ({
      client: 'opencode',
      client_name: CLIENTS.opencode,
      session_id: session.id,
      title: firstLine(session.title || '未命名会话', 60),
      cwd: session.directory || '',
      model: '',
      updated_at: new Date(Number(session.time_updated) || Date.now()).toISOString(),
      size: 0,
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function listWorkbuddySessions() {
  const files = recentFiles('workbuddy');
  if (!files.length) return [];
  const byId = new Map();
  for (const file of files) {
    const id = path.basename(file.full).replace(/\.jsonl$/i, '').toLowerCase();
    if (!byId.has(id)) byId.set(id, file);
  }
  const items = [];
  const seen = new Set();
  let db = null;
  try {
    db = new DatabaseSync(workbuddyDbFile(), { readOnly: true });
    const rows = db.prepare(`
      SELECT id, title, custom_title, cwd, model, updated_at
      FROM sessions
      WHERE deleted_at IS NULL AND (is_background_automation IS NULL OR is_background_automation = 0)
      ORDER BY updated_at DESC
      LIMIT 80
    `).all();
    for (const row of rows) {
      const id = String(row.id || '');
      const file = byId.get(id.toLowerCase());
      if (!file) continue;
      const info = inspectWorkbuddy(file.full, file.stat);
      items.push({
        ...info,
        session_id: id,
        title: firstLine(String(row.custom_title || row.title || '').trim(), 60) || info.title,
        cwd: row.cwd || info.cwd,
        model: row.model || info.model,
        updated_at: new Date(Number(row.updated_at) || file.stat.mtimeMs).toISOString(),
      });
      seen.add(id.toLowerCase());
      if (items.length >= 8) break;
    }
  } catch { /* 数据库不可读时退回文件扫描 */ } finally {
    if (db) { try { db.close(); } catch { /* 忽略 */ } }
  }
  if (!items.length) {
    for (const file of files.slice(0, 24)) {
      const id = path.basename(file.full).replace(/\.jsonl$/i, '').toLowerCase();
      if (seen.has(id)) continue;
      items.push(inspectWorkbuddy(file.full, file.stat));
      if (items.length >= 8) break;
    }
  }
  return items;
}

function listOpenclawSessions() {
  return recentFiles('openclaw').slice(0, 8).map(({ full, stat }) => inspectOpenclaw(full, stat));
}

function listCodexSessions() {
  const active = [];
  const archived = [];
  let db = null;
  try {
    db = new DatabaseSync(codexStateDbFile(), { readOnly: true });
    const rows = db.prepare(`
      SELECT id, rollout_path, title, cwd, model, updated_at, archived
      FROM threads
      WHERE rollout_path IS NOT NULL AND rollout_path <> ''
        AND (source IS NULL OR source NOT LIKE '{"subagent"%')
      ORDER BY updated_at DESC, id DESC
    `).all();
    for (const row of rows) {
      if (active.length >= 8 && archived.length >= 8) break;
      const full = cleanLocalPath(row.rollout_path);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      const info = inspectCodex(full, stat);
      const isArchived = Number(row.archived) === 1 || full.toLowerCase().includes(`${path.sep}archived_sessions${path.sep}`);
      const item = {
        ...info,
        session_id: String(row.id || info.session_id),
        title: firstLine(String(row.title || '').trim(), 60) || info.title,
        cwd: cleanLocalPath(row.cwd) || info.cwd,
        model: String(row.model || '').trim() || info.model,
        updated_at: secondsToIso(row.updated_at) || info.updated_at,
      };
      if (isArchived) {
        if (archived.length < 8) archived.push({ ...item, archived: true });
      } else if (active.length < 8) {
        active.push(item);
      }
    }
  } catch { /* state 库不可读时退回文件扫描 */ } finally {
    if (db) { try { db.close(); } catch { /* 忽略 */ } }
  }
  if (!active.length && !archived.length) {
    for (const { full, stat } of recentFiles('codex')) {
      if (stat.size > MAX_FILE_BYTES) continue;
      const info = inspectCodex(full, stat);
      const isArchived = full.toLowerCase().includes(`${path.sep}archived_sessions${path.sep}`);
      if (isArchived) {
        if (archived.length < 8) archived.push({ ...info, archived: true });
      } else if (active.length < 8) {
        active.push(info);
      }
      if (active.length >= 8 && archived.length >= 8) break;
    }
  }
  return [...active, ...archived];
}

export function listHermesSessions() {
  init();
  const merged = [];
  for (const client of Object.keys(CLIENTS)) {
    let items = [];
    if (FILE_CLIENTS.has(client)) {
      if (client === 'codex') {
        items = listCodexSessions();
      } else if (client === 'workbuddy' || client === 'openclaw') {
        items = client === 'workbuddy' ? listWorkbuddySessions() : listOpenclawSessions();
      } else {
        const files = recentFiles(client).slice(0, 12);
        for (const { full, stat } of files) {
          if (stat.size > MAX_FILE_BYTES) continue;
          const info = inspectClaude(full, stat);
          items.push(info);
        }
      }
    } else if (client === 'hermes') {
      items = listHermesDbSessions();
    } else if (client === 'opencode') {
      items = listOpencodeDbSessions();
    }
    merged.push(...items.slice(0, client === 'codex' ? 16 : 8));
  }
  merged.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  return merged.slice(0, 48);
}

export function getHermesLink(workspaceId) {
  init();
  const row = getDb().prepare('SELECT * FROM workspace_hermes_links WHERE workspace_id = ?').get(workspaceId);
  if (!row) return { linked: false };
  return {
    linked: true,
    client: row.client,
    client_name: CLIENTS[row.client] ?? row.client,
    session_id: row.session_id,
    byte_offset: row.byte_offset,
    auto_sync: row.auto_sync !== 0,
    synced_at: row.synced_at,
  };
}

export function setHermesAutoSync(personId, workspaceId, input = {}) {
  init();
  const ws = getWorkspace(personId, workspaceId);
  if (!ws.is_owner) throw fail(403, 'HERMES_SYNC_FORBIDDEN', '只有这件工作的负责人能改同步设置。');
  if (typeof input.auto_sync !== 'boolean') throw fail(400, 'HERMES_AUTO_SYNC_INVALID', '保持同步需要是开或关。');
  const db = getDb();
  const link = db.prepare('SELECT workspace_id FROM workspace_hermes_links WHERE workspace_id = ?').get(workspaceId);
  if (!link) throw fail(409, 'HERMES_NOT_LINKED', '这件工作还没同步过 Hermes 会话。');
  db.prepare('UPDATE workspace_hermes_links SET auto_sync = ? WHERE workspace_id = ?').run(input.auto_sync ? 1 : 0, workspaceId);
  return getHermesLink(workspaceId);
}

const DEFAULT_WORKSPACE_TITLES = new Set(['', '新任务', '未命名']);

function titleFromEntries(entries) {
  const user = entries.find((entry) => entry.kind === 'user' && String(entry.content ?? '').trim());
  const agent = entries.find((entry) => entry.kind === 'agent' && String(entry.content ?? '').trim());
  const text = String(user?.content || agent?.content || '').trim();
  return text ? firstLine(text, 60) : '';
}

function sessionTitleFor(client, sessionId, entries) {
  try {
    if (client === 'hermes') {
      const file = hermesStateDbFile();
      if (file) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const row = db.prepare('SELECT id, title FROM sessions WHERE id = ?').get(sessionId);
          if (row) {
            const title = hermesTitle(db, row);
            if (title && title !== '未命名会话') return title;
          }
        } finally {
          db.close();
        }
      }
    } else if (client === 'opencode') {
      const file = opencodeDbFile();
      if (file) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const row = db.prepare('SELECT title FROM session WHERE id = ?').get(sessionId);
          if (row?.title) return firstLine(String(row.title), 60);
        } finally {
          db.close();
        }
      }
    } else if (client === 'workbuddy') {
      const db = new DatabaseSync(workbuddyDbFile(), { readOnly: true });
      try {
        const row = db.prepare('SELECT title, custom_title FROM sessions WHERE id = ?').get(sessionId);
        const title = firstLine(String(row?.custom_title || row?.title || '').trim(), 60);
        if (title) return title;
      } finally {
        db.close();
      }
    } else if (client === 'codex') {
      const db = new DatabaseSync(codexStateDbFile(), { readOnly: true });
      try {
        const row = db.prepare('SELECT title FROM threads WHERE id = ?').get(sessionId);
        const title = firstLine(String(row?.title || '').trim(), 60);
        if (title) return title;
      } finally {
        db.close();
      }
    }
  } catch { /* 退回用消息内容取标题 */ }
  return titleFromEntries(entries);
}

function findSessionFile(client, sessionId) {
  const raw = String(sessionId ?? '').trim();
  if (!raw || !/^[A-Za-z0-9._-]{1,120}$/.test(raw)) throw fail(400, 'HERMES_SESSION_INVALID', '会话标识不合法。');
  const needle = raw.toLowerCase();
  for (const { full } of recentFiles(client)) {
    const base = path.basename(full).toLowerCase();
    if (client === 'claude-code' ? base === `${needle}.jsonl` : base.includes(needle)) return full;
  }
  throw fail(404, 'HERMES_SESSION_NOT_FOUND', '本机没有找到这个会话文件。');
}

function isoAt(value, fallback) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function bumpTimes(entries) {
  let prev = 0;
  for (const entry of entries) {
    let t = new Date(entry.at).getTime();
    if (!Number.isFinite(t)) t = prev;
    if (t <= prev) t = prev + 1;
    prev = t;
    entry.at = new Date(t).toISOString();
  }
  return entries;
}

function keyOf(client, sessionId, seed) {
  return `${client}:${sessionId}:${seed}`;
}

function summarizeToolInput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return firstLine(input, 120);
  if (typeof input === 'object') {
    const keys = Object.keys(input);
    if (keys.length === 0) return '';
    if (typeof input.name === 'string' && input.name.trim()) {
      return firstLine(`${input.name.trim()}${typeof input.version === 'string' && input.version.trim() ? `@${input.version.trim()}` : ''}`, 100);
    }
    const preferred = input.command ?? input.file_path ?? input.file ?? input.path ?? input.query ?? input.description ?? input.pattern ?? input.run_id ?? input.task;
    if (typeof preferred === 'string' && preferred.trim()) return firstLine(preferred, 120);
    if (Array.isArray(input.names) && input.names.length) {
      const names = input.names.filter((name) => typeof name === 'string').map((name) => name.replace(/^mcp__[^_]+__/, '').replace(/^mcp__/, ''));
      if (names.length) return firstLine(`${names.length} 个工具：${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}`, 120);
    }
    if (Array.isArray(input.questions) && input.questions[0]?.question) {
      return firstLine(input.questions[0].question, 120);
    }
    try {
      return firstLine(JSON.stringify(input), 120);
    } catch {
      return '';
    }
  }
  return firstLine(String(input), 120);
}

function parseClaude(text, fallbackIso, sessionId) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain || o.isMeta) continue;
    const at = isoAt(o.timestamp, fallbackIso);
    const lineKey = typeof o.uuid === 'string' && o.uuid ? o.uuid : crypto.createHash('sha1').update(line).digest('hex').slice(0, 16);
    if (o.type === 'user') {
      const content = o.message?.content;
      if (typeof content === 'string') {
        if (!isWrapperText(content)) {
          entries.push({ kind: 'user', content: content.trim(), at, key: keyOf('claude-code', sessionId, `${lineKey}:u`) });
        }
      } else if (Array.isArray(content)) {
        const body = textFromBlocks(content).trim();
        if (body && !isWrapperText(body) && !content.some((b) => b?.type === 'tool_result')) {
          entries.push({ kind: 'user', content: body, at, key: keyOf('claude-code', sessionId, `${lineKey}:u`) });
        }
      }
      continue;
    }
    if (o.type !== 'assistant') continue;
    const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
    let textIndex = 0;
    let pendingTexts = [];
    const flushTexts = () => {
      if (!pendingTexts.length) return;
      entries.push({
        kind: 'agent',
        content: pendingTexts.join('\n\n'),
        at,
        key: keyOf('claude-code', sessionId, `${lineKey}:a:${textIndex}`),
      });
      textIndex += 1;
      pendingTexts = [];
    };
    blocks.forEach((block, index) => {
      if (!block || typeof block !== 'object') return;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        pendingTexts.push(block.text.trim());
      } else if (block.type === 'tool_use') {
        flushTexts();
        entries.push({
          kind: 'tool',
          tool: String(block.name || 'tool'),
          summary: summarizeToolInput(block.input),
          at,
          key: keyOf('claude-code', sessionId, `${lineKey}:t:${index}`),
        });
      }
    });
    flushTexts();
  }
  return bumpTimes(entries);
}

function codexToolSummary(body) {
  const text = String(body || '').trim();
  if (!text) return '';
  if (text.startsWith('input:')) {
    const raw = text.slice(6).trim();
    try { return summarizeToolInput(JSON.parse(raw)); } catch { return firstLine(raw, 120); }
  }
  const field = (name) => {
    const match = text.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'));
    return match ? match[1].trim() : '';
  };
  const desc = field('description');
  const file = field('file');
  const cmd = field('command');
  if (desc) return firstLine(desc, 120);
  if (file) return firstLine(file, 120);
  if (cmd) return firstLine(cmd, 120);
  return firstLine(text.split('\n')[0].replace(/^[a-z_]+:\s*/i, ''), 120);
}

function parseCodex(text, fallbackIso, sessionId) {
  const entries = [];
  const pendingTools = [];
  const takePending = (callId) => {
    if (callId) {
      const index = pendingTools.findIndex((entry) => entry.callId === callId);
      if (index >= 0) return pendingTools.splice(index, 1)[0];
    }
    return pendingTools.shift() ?? null;
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'response_item' || !o.payload) continue;
    const p = o.payload;
    const at = isoAt(o.timestamp, fallbackIso);
    const seed = typeof p.id === 'string' && p.id ? p.id : crypto.createHash('sha1').update(line).digest('hex').slice(0, 16);
    if (p.type === 'message') {
      const role = p.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const body = textFromBlocks(p.content).trim();
      if (!body || isWrapperText(body)) continue;
      const resultMatch = body.match(/^\[external_agent_tool_result(?::\s*([^\]]*))?\]\s*([\s\S]*?)(?:\s*\[\/external_agent_tool_result\])?\s*$/);
      if (resultMatch) {
        const target = takePending(null);
        if (target) {
          const label = resultMatch[1]?.trim();
          const out = resultMatch[2].trim();
          target.result = `${label ? `[${label}]\n` : ''}${out.length > 1200 ? `${out.slice(0, 1200)}…` : out}`;
        }
        continue;
      }
      const toolMatch = body.match(/^\[external_agent_tool_call:\s*([^\]]+)\]\s*([\s\S]*?)(?:\s*\[\/external_agent_tool_call\])?\s*$/);
      if (toolMatch) {
        const entry = {
          kind: 'tool',
          tool: toolMatch[1].trim(),
          summary: codexToolSummary(toolMatch[2]),
          at,
          key: keyOf('codex', sessionId, `${seed}:t`),
        };
        entries.push(entry);
        pendingTools.push(entry);
        continue;
      }
      entries.push({ kind: role === 'user' ? 'user' : 'agent', content: body, at, key: keyOf('codex', sessionId, `${seed}:${role}`) });
      continue;
    }
    if (['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(p.type)) {
      const target = takePending(typeof p.call_id === 'string' ? p.call_id : null);
      if (target) {
        const out = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
        target.result = out.length > 1200 ? `${out.slice(0, 1200)}…` : out;
      }
      continue;
    }
    if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'].includes(p.type)) {
      const tool = String(p.name || (p.type === 'local_shell_call' ? 'shell' : p.type));
      const raw = p.arguments ?? p.action ?? p.input ?? p.query ?? '';
      let args = raw;
      if (typeof raw === 'string') {
        try { args = JSON.parse(raw); } catch { /* 保留原字符串 */ }
      }
      const entry = {
        kind: 'tool',
        tool,
        summary: summarizeToolInput(args),
        at,
        key: keyOf('codex', sessionId, `${p.call_id || seed}:t`),
        callId: typeof p.call_id === 'string' ? p.call_id : undefined,
      };
      entries.push(entry);
      pendingTools.push(entry);
    }
  }
  return bumpTimes(entries);
}

function workbuddyResultText(output) {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  if (typeof output === 'object') {
    if (typeof output.text === 'string') return output.text;
    if (typeof output.output === 'string') return output.output;
    try { return JSON.stringify(output); } catch { return String(output); }
  }
  return String(output);
}

function parseWorkbuddy(text, fallbackIso, sessionId) {
  const entries = [];
  const pending = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const at = isoAt(o.timestamp, fallbackIso);
    const lineId = typeof o.id === 'string' && o.id ? o.id : crypto.createHash('sha1').update(line).digest('hex').slice(0, 16);
    if (o.type === 'message') {
      if (o.role === 'user') {
        const body = workbuddyUserText(o);
        if (body) entries.push({ kind: 'user', content: body, at, key: keyOf('workbuddy', sessionId, `${lineId}:u`) });
        continue;
      }
      if (o.role === 'assistant') {
        const body = textFromBlocks(o.content).trim();
        if (body && !isWrapperText(body)) {
          entries.push({ kind: 'agent', content: body, at, key: keyOf('workbuddy', sessionId, `${lineId}:a`) });
        }
        continue;
      }
    }
    if (o.type === 'function_call') {
      let args = o.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* 保留原字符串 */ }
      }
      const tool = String(o.name || 'tool');
      const desc = args && typeof args === 'object' && typeof args.description === 'string'
        ? args.description.trim()
        : args && typeof args === 'object' && typeof args.explanation === 'string' ? args.explanation.trim() : '';
      const summary = desc ? firstLine(desc, 120) : summarizeToolInput(args);
      const callId = String(o.callId || `${lineId}:c`);
      const entry = { kind: 'tool', tool, summary, at, key: keyOf('workbuddy', sessionId, `c:${callId}`) };
      entries.push(entry);
      pending.set(callId, entry);
      continue;
    }
    if (o.type === 'function_call_result') {
      const result = cleanToolResultText(workbuddyResultText(o.output));
      const callId = String(o.callId || '');
      const target = callId ? pending.get(callId) : null;
      if (target) {
        if (result) target.result = result;
        pending.delete(callId);
      } else if (result) {
        entries.push({
          kind: 'tool',
          tool: String(o.name || 'tool'),
          summary: '',
          result,
          at,
          key: keyOf('workbuddy', sessionId, `r:${callId || lineId}`),
        });
      }
    }
  }
  return bumpTimes(entries);
}

function parseOpenclaw(text, fallbackIso, sessionId) {
  const entries = [];
  const pending = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'message' || !o.message) continue;
    const message = o.message;
    const at = isoAt(o.timestamp ?? message.timestamp, fallbackIso);
    const seed = typeof o.id === 'string' && o.id ? o.id : crypto.createHash('sha1').update(line).digest('hex').slice(0, 16);
    const role = String(message.role || '');
    if (role === 'user' || role === 'assistant') {
      const body = textFromBlocks(message.content).trim();
      if (body && !isWrapperText(body)) {
        entries.push({ kind: role === 'user' ? 'user' : 'agent', content: body, at, key: keyOf('openclaw', sessionId, `${seed}:${role}`) });
      }
      const blocks = Array.isArray(message.content) ? message.content : [];
      blocks.forEach((block, index) => {
        if (!block || typeof block !== 'object') return;
        if (['toolCall', 'tool_use', 'tool_call', 'function_call'].includes(block.type)) {
          let args = block.arguments ?? block.input ?? block.args ?? {};
          if (typeof args === 'string') args = parseJsonMaybe(args, args);
          const callId = String(block.id || block.callId || block.toolCallId || `${seed}:${index}`);
          const entry = { kind: 'tool', tool: String(block.name || block.toolName || 'tool'), summary: summarizeToolInput(args), at, key: keyOf('openclaw', sessionId, `c:${callId}`) };
          entries.push(entry);
          pending.set(callId, entry);
        } else if (block.type === 'toolResult' || block.type === 'tool_result') {
          const result = cleanToolResultText(textFromBlocks([block.content ?? block]).trim() || (typeof block.text === 'string' ? block.text : ''));
          const callId = String(block.toolCallId || block.tool_call_id || block.id || '');
          const target = callId ? pending.get(callId) : null;
          if (target) { if (result) target.result = result; pending.delete(callId); }
        }
      });
      continue;
    }
    if (['toolResult', 'tool_result', 'tool'].includes(role)) {
      const result = cleanToolResultText(textFromBlocks(message.content));
      const callId = String(message.toolCallId || message.tool_call_id || o.toolCallId || '');
      const target = callId ? pending.get(callId) : null;
      if (target) {
        if (result) target.result = result;
        pending.delete(callId);
      } else if (result) {
        entries.push({ kind: 'tool', tool: String(message.toolName || message.name || 'tool'), summary: '', result, at, key: keyOf('openclaw', sessionId, `r:${seed}`) });
      }
    }
  }
  return bumpTimes(entries);
}

function cleanToolResultText(raw) {
  let text = decodeEntities(raw || '').trim();
  if (!text) return '';
  const untrusted = text.match(/^<untrusted_tool_result[^>]*>([\s\S]*?)(?:<\/untrusted_tool_result>\s*)?$/);
  if (untrusted) {
    text = untrusted[1].trim();
    const split = text.indexOf('\n\n');
    if (split >= 0) text = text.slice(split + 2).trim();
  }
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.some((item) => item?.type === 'image_blob_ref')) {
      const images = parsed.filter((item) => item?.type === 'image_blob_ref');
      text = images.map((image) => `[图片${image.mime ? ` ${image.mime}` : ''}${image.size ? ` · ${Math.max(1, Math.round(Number(image.size) / 1024))} KB` : ''}]`).join('\n');
    } else if (typeof parsed === 'string') {
      text = parsed;
    } else if (parsed && typeof parsed === 'object') {
      if (typeof parsed.result === 'string') text = parsed.result;
      else if (typeof parsed.output === 'string') text = parsed.output;
      else if (parsed.output !== undefined) text = JSON.stringify(parsed.output, null, 2);
      else text = JSON.stringify(parsed, null, 2);
      if (typeof parsed.exit_code === 'number' && parsed.exit_code !== 0 && !text.includes(`exit ${parsed.exit_code}`)) {
        text = `${text}\n[exit ${parsed.exit_code}]`;
      }
    }
  } catch { /* 保持纯文本结果 */ }
  return text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
}

function parseHermesRows(rows, sessionId) {
  const entries = [];
  const pending = new Map();
  for (const row of rows) {
    const at = secondsToIso(row.timestamp) || nowIso();
    if (row.role === 'user') {
      const text = decodeEntities(row.content || '').trim();
      if (text && !isWrapperText(text)) {
        entries.push({ kind: 'user', content: text, at, key: keyOf('hermes', sessionId, `m:${row.id}`) });
      }
      continue;
    }
    if (row.role === 'assistant') {
      const text = decodeEntities(row.content || '').trim();
      if (text && !isWrapperText(text)) {
        entries.push({ kind: 'agent', content: text, at, key: keyOf('hermes', sessionId, `m:${row.id}`) });
      }
      if (row.tool_calls) {
        let blocks = [];
        try { blocks = JSON.parse(row.tool_calls); } catch { blocks = []; }
        if (!Array.isArray(blocks)) blocks = [];
        blocks.forEach((block, index) => {
          const fn = block?.function ?? {};
          const fnName = String(fn.name || block?.name || 'tool');
          let args = fn.arguments ?? block?.arguments ?? {};
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { /* 保留字符串 */ }
          }
          const callId = String(block?.call_id || block?.id || `row:${row.id}:${index}`);
          let tool = fnName;
          let summary = summarizeToolInput(args);
          if (fnName === 'tool_call' && args && Array.isArray(args.calls) && args.calls.length) {
            const nested = args.calls[0] || {};
            tool = String(nested.name || fnName);
            summary = summarizeToolInput(nested.arguments ?? args);
          }
          const entry = { kind: 'tool', tool, summary, at, key: keyOf('hermes', sessionId, `tc:${callId}`) };
          entries.push(entry);
          pending.set(callId, entry);
        });
      }
      continue;
    }
    if (row.role === 'tool') {
      const result = cleanToolResultText(row.content || '');
      const callId = row.tool_call_id ? String(row.tool_call_id) : '';
      const target = callId ? pending.get(callId) : null;
      if (target) {
        target.result = result;
        pending.delete(callId);
      } else if (result) {
        entries.push({
          kind: 'tool',
          tool: row.tool_name || 'tool',
          summary: '',
          result,
          at,
          key: keyOf('hermes', sessionId, `tr:${row.id}`),
        });
      }
    }
  }
  return bumpTimes(entries);
}

function readHermesSession(sessionId, { initial, cursor }) {
  const file = hermesStateDbFile();
  if (!file) throw fail(404, 'HERMES_SESSION_NOT_FOUND', '本机没有找到 Hermes Agent 的会话库。');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw fail(503, 'HERMES_DB_BUSY', '本机 Hermes Agent 会话库暂时打不开，稍后再试。');
  }
  try {
    const session = db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId);
    if (!session) throw fail(404, 'HERMES_SESSION_NOT_FOUND', '本机没有找到这个 Hermes Agent 会话。');
    const columns = 'SELECT id, role, content, tool_calls, tool_name, tool_call_id, timestamp FROM messages WHERE session_id = ?';
    const rows = initial
      ? db.prepare(`${columns} ORDER BY id ASC`).all(sessionId)
      : db.prepare(`${columns} AND id > ? ORDER BY id ASC`).all(sessionId, Number(cursor) || 0);
    let nextCursor = Number(cursor) || 0;
    if (initial) {
      const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE session_id = ?').get(sessionId);
      nextCursor = Number(maxRow?.max_id) || 0;
    } else {
      for (const row of rows) nextCursor = Math.max(nextCursor, Number(row.id) || 0);
    }
    return { entries: parseHermesRows(rows, sessionId), nextCursor };
  } finally {
    db.close();
  }
}

function parseJsonMaybe(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function readOpencodeSession(sessionId, { initial, cursor }) {
  const file = opencodeDbFile();
  if (!file) throw fail(404, 'HERMES_SESSION_NOT_FOUND', '本机没有找到 OpenCode 的会话库。');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw fail(503, 'HERMES_DB_BUSY', '本机 OpenCode 会话库暂时打不开，稍后再试。');
  }
  try {
    const session = db.prepare('SELECT id FROM session WHERE id = ?').get(sessionId);
    if (!session) throw fail(404, 'HERMES_SESSION_NOT_FOUND', '本机没有找到这个 OpenCode 会话。');
    const params = [sessionId];
    let where = 'm.session_id = ?';
    if (!initial) {
      where += ' AND (m.time_updated > ? OR p.time_updated > ?)';
      params.push(Number(cursor) || 0, Number(cursor) || 0);
    }
    const rows = db.prepare(`
      SELECT m.id AS message_id, m.time_created AS message_time, m.time_updated AS message_updated, m.data AS message_data,
             p.id AS part_id, p.time_created AS part_time, p.time_updated AS part_updated, p.data AS part_data
      FROM message m
      LEFT JOIN part p ON p.message_id = m.id
      WHERE ${where}
      ORDER BY m.time_created ASC, p.time_created ASC
    `).all(...params);
    const grouped = new Map();
    let nextCursor = Number(cursor) || 0;
    for (const row of rows) {
      nextCursor = Math.max(nextCursor, Number(row.message_updated) || 0, Number(row.part_updated) || 0);
      if (!grouped.has(row.message_id)) {
        grouped.set(row.message_id, {
          time: Number(row.message_time) || 0,
          data: parseJsonMaybe(row.message_data, {}),
          parts: [],
        });
      }
      if (row.part_id) {
        grouped.get(row.message_id).parts.push({
          id: row.part_id,
          time: Number(row.part_time) || 0,
          data: parseJsonMaybe(row.part_data, {}),
        });
      }
    }
    const entries = [];
    for (const [messageId, msg] of grouped) {
      const at = new Date(msg.time || Date.now()).toISOString();
      const role = msg.data?.role;
      const texts = [];
      const tools = [];
      for (const part of msg.parts) {
        const data = part.data || {};
        if (data.type === 'text' && typeof data.text === 'string' && data.text.trim()) {
          texts.push(decodeEntities(data.text).trim());
        } else if (data.type === 'tool') {
          const state = data.state || {};
          const output = state.output ?? state.result ?? state.error ?? data.output ?? '';
          tools.push({
            id: part.id,
            time: part.time || msg.time || Date.now(),
            tool: String(data.tool || data.name || state.tool || 'tool'),
            summary: state.title || summarizeToolInput(state.input ?? data.input ?? {}),
            result: output ? cleanToolResultText(typeof output === 'string' ? output : JSON.stringify(output)) : '',
          });
        }
      }
      const body = texts.join('\n\n').trim();
      if (role === 'user') {
        if (body && !isWrapperText(body)) {
          entries.push({ kind: 'user', content: body, at, key: keyOf('opencode', sessionId, `m:${messageId}`) });
        }
        continue;
      }
      if (role === 'assistant') {
        if (body && !isWrapperText(body)) {
          entries.push({ kind: 'agent', content: body, at, key: keyOf('opencode', sessionId, `m:${messageId}`) });
        }
        for (const tool of tools) {
          entries.push({
            kind: 'tool',
            tool: tool.tool,
            summary: tool.summary,
            ...(tool.result ? { result: tool.result } : {}),
            at: new Date(tool.time).toISOString(),
            key: keyOf('opencode', sessionId, `p:${tool.id}`),
          });
        }
      }
    }
    return { entries: bumpTimes(entries), nextCursor };
  } finally {
    db.close();
  }
}

function selectHistory(entries) {
  if (entries.length <= HISTORY_LIMIT) return entries;
  let lastUser = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].kind === 'user') { lastUser = i; break; }
  }
  if (lastUser < 0) return entries.slice(-HISTORY_LIMIT);
  const span = entries.length - lastUser;
  if (span <= 140) return entries.slice(lastUser);
  return [entries[lastUser], ...entries.slice(-(HISTORY_LIMIT - 1))];
}

function trimContent(content) {
  if (content.length <= MAX_MESSAGE_CHARS) return content;
  return `${content.slice(0, MAX_MESSAGE_CHARS)}…（已截断）`;
}

export function syncHermesSession(personId, workspaceId, input = {}) {
  init();
  const ws = getWorkspace(personId, workspaceId);
  if (!ws.is_owner) throw fail(403, 'HERMES_SYNC_FORBIDDEN', '只有这件工作的负责人能同步 Hermes 会话。');

  const link = getDb().prepare('SELECT * FROM workspace_hermes_links WHERE workspace_id = ?').get(workspaceId) ?? null;
  const client = String(input.client ?? link?.client ?? '').trim();
  const sessionId = String(input.session_id ?? link?.session_id ?? '').trim();
  if (!client || !sessionId) throw fail(400, 'HERMES_SESSION_REQUIRED', '先选一个 Hermes 会话。');
  if (!CLIENTS[client]) throw fail(400, 'HERMES_CLIENT_INVALID', '目前支持同步 Claude Code、Codex、Hermes Agent、OpenCode、WorkBuddy、OpenClaw 的会话。');
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(sessionId)) throw fail(400, 'HERMES_SESSION_INVALID', '会话编号不合法。');
  const autoSync = typeof input.auto_sync === 'boolean' ? input.auto_sync : (link ? link.auto_sync !== 0 : true);

  const switching = !link || link.client !== client || link.session_id !== sessionId;
  let entries = [];
  let nextOffset = switching ? 0 : Math.max(0, Number(link?.byte_offset || 0));

  if (FILE_CLIENTS.has(client)) {
    const file = findSessionFile(client, sessionId);
    const stat = fs.statSync(file);
    if (stat.size > MAX_FILE_BYTES) throw fail(413, 'HERMES_FILE_TOO_LARGE', '会话文件太大，暂不同步。');
    let offset = 0;
    if (!switching && stat.size >= Number(link.byte_offset || 0)) offset = Math.max(0, Number(link.byte_offset || 0));

    const buf = fs.readFileSync(file);
    let text = buf.subarray(offset).toString('utf8');
    let consumedBytes = stat.size - offset;
    if (!text.endsWith('\n')) {
      const lastNl = text.lastIndexOf('\n');
      if (lastNl >= 0) {
        text = text.slice(0, lastNl + 1);
        consumedBytes = Buffer.byteLength(text, 'utf8');
      }
    }
    const fallbackIso = stat.mtime.toISOString();
    entries = client === 'claude-code'
      ? parseClaude(text, fallbackIso, sessionId)
      : client === 'codex'
        ? parseCodex(text, fallbackIso, sessionId)
        : client === 'workbuddy'
          ? parseWorkbuddy(text, fallbackIso, sessionId)
          : parseOpenclaw(text, fallbackIso, sessionId);
    nextOffset = offset + consumedBytes;
  } else {
    const parsed = client === 'hermes'
      ? readHermesSession(sessionId, { initial: switching, cursor: nextOffset })
      : readOpencodeSession(sessionId, { initial: switching, cursor: nextOffset });
    entries = parsed.entries;
    nextOffset = parsed.nextCursor;
  }

  const sessionTitle = sessionTitleFor(client, sessionId, entries) || sessionId.slice(0, 24);
  if (switching) entries = selectHistory(entries);
  else if (entries.length > 300) entries = entries.slice(-300);

  const db = getDb();
  const seenMessages = new Set();
  for (const row of db.prepare('SELECT meta_json FROM workspace_messages WHERE workspace_id = ?').all(workspaceId)) {
    try {
      const meta = JSON.parse(row.meta_json || '{}');
      if (meta?.hermes?.key) seenMessages.add(meta.hermes.key);
    } catch { /* 忽略旧脏数据 */ }
  }
  const seenEvents = new Set();
  for (const row of db.prepare("SELECT payload_json FROM workspace_events WHERE workspace_id = ? AND event_type LIKE 'hermes.%'").all(workspaceId)) {
    try {
      const payload = JSON.parse(row.payload_json || '{}');
      if (payload?.hermes?.key) seenEvents.add(payload.hermes.key);
    } catch { /* 忽略旧脏数据 */ }
  }

  const added = { user: 0, agent: 0, tool: 0, total: 0 };
  const clientName = CLIENTS[client];
  for (const entry of entries) {
    const hermesMeta = { client, session_id: sessionId, key: entry.key };
    if (entry.kind === 'tool') {
      if (seenEvents.has(entry.key)) continue;
      emitEvent({
        eventType: 'hermes.tool',
        workspaceId,
        sender: { type: 'agent', id: client, name: clientName },
        payload: {
          tool: entry.tool,
          summary: entry.summary,
          ...(entry.result ? { result: entry.result } : {}),
          hermes: hermesMeta,
        },
        createdAt: entry.at,
      });
      seenEvents.add(entry.key);
      added.tool += 1;
      continue;
    }
    if (seenMessages.has(entry.key)) continue;
    const role = entry.kind === 'user' ? 'user' : 'agent';
    const content = trimContent(entry.content);
    db.prepare(
      'INSERT INTO workspace_messages(id, workspace_id, role, kind, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(newId('msg'), workspaceId, role, 'note', content, JSON.stringify({ hermes: hermesMeta }), entry.at);
    seenMessages.add(entry.key);
    if (role === 'user') added.user += 1;
    else added.agent += 1;
  }
  added.total = added.user + added.agent + added.tool;

  const syncedAt = nowIso();
  db.prepare(`
    INSERT INTO workspace_hermes_links(workspace_id, client, session_id, byte_offset, auto_sync, synced_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      client = excluded.client,
      session_id = excluded.session_id,
      byte_offset = excluded.byte_offset,
      auto_sync = excluded.auto_sync,
      synced_at = excluded.synced_at
  `).run(workspaceId, client, sessionId, nextOffset, autoSync ? 1 : 0, syncedAt);
  if (added.total > 0) {
    const workspaceTitle = String(ws.title ?? '').trim();
    if (DEFAULT_WORKSPACE_TITLES.has(workspaceTitle) && sessionTitle) {
      db.prepare('UPDATE workspaces SET title = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
        .run(sessionTitle, syncedAt, syncedAt, workspaceId);
    } else {
      db.prepare('UPDATE workspaces SET updated_at = ?, last_opened_at = ? WHERE id = ?').run(syncedAt, syncedAt, workspaceId);
    }
  }

  return {
    client,
    client_name: clientName,
    session_id: sessionId,
    session_title: sessionTitle,
    added,
    auto_sync: autoSync,
    synced_at: syncedAt,
    linked: getHermesLink(workspaceId),
  };
}