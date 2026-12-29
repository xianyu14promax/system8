import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

/**
 * WorkBuddy 对标收口 · 隔离 E2E（临时数据目录 + 假 Claude CLI + Playwright/msedge）
 * 覆盖 10 个验收场景：来源行 / 交付卡摘要 / 右栏提级 / 新会话 / 左栏 / 不整页刷新 /
 * chat_mode / 斜杠技能 / 实时权限审批 / 多成员权限与模型诚实呈现。
 */
const ROOT = 'D:\\Users\\xianyu\\Desktop\\系统8\\capcloud';
const PROD_DB = path.join(ROOT, 'data', 'capcloud.db');
const OUT_DIR = 'D:\\Users\\xianyu\\Desktop\\系统8\\WorkBuddy收口补丁验收-20261228';
const SHOT_DIR = path.join(OUT_DIR, '截图');
const LOG_DIR = path.join(OUT_DIR, '日志');
fs.mkdirSync(SHOT_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

const require = createRequire(path.join(ROOT, 'web', 'package.json'));
const { chromium } = require('playwright');
const { demoToken } = await import(pathToFileURL(path.join(ROOT, 'tests', 'demo-people.mjs')).href);

const results = [];
function check(id, name, cond, detail = '') {
  results.push({ id, name, pass: Boolean(cond), detail: String(detail ?? '').slice(0, 800) });
  console.log(`${cond ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? `: ${String(detail).slice(0, 240)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function copyTree(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
async function freePort() {
  for (let port = 18950; port <= 18990; port += 1) {
    const srv = net.createServer();
    const ok = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) { await new Promise((r) => srv.close(r)); return port; }
  }
  throw new Error('no free port in 18950-18990');
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wb-e2e-'));
const tmpData = path.join(tmpRoot, 'data');
const tmpCaps = path.join(tmpRoot, 'capabilities');
const tmpHome = path.join(tmpRoot, 'home');
const allowedDir = path.join(tmpRoot, 'allowed');
const managedRoot = path.join(allowedDir, 'managed');
const fakeBinDir = path.join(tmpRoot, 'bin');
const fakeLog = path.join(tmpRoot, 'fake-cli.log');
for (const d of [tmpData, path.join(tmpHome, '.claude'), path.join(tmpHome, '.codex'), managedRoot, fakeBinDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(tmpHome, '.claude.json'), '{"mcpServers":{}}');
fs.writeFileSync(path.join(tmpHome, '.codex', 'config.toml'), '');

const prodHashBefore = sha256File(PROD_DB);
const prodW = new DatabaseSync(PROD_DB, { readOnly: true });
prodW.exec(`VACUUM INTO '${path.join(tmpData, 'capcloud.db').replace(/'/g, "''")}'`);
prodW.close();
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(tmpData, 'people.json'));
copyTree(path.join(ROOT, 'data', 'knowledge'), path.join(tmpData, 'knowledge'));
copyTree(path.join(ROOT, 'capabilities'), tmpCaps);

// ---------- 假 Claude CLI（支持双向 stream-json 审批） ----------
const fakeScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeScript, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0-fake'); process.exit(0); }
if (args.includes('auth')) { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const logFile = process.env.FAKE_CLI_LOG || '';
if (logFile) { try { fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), args }) + '\\n'); } catch {} }

let buf = '';
const lines = [];
const waiters = [];
const controlResponses = new Map();
process.stdin.on('data', (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let isControl = false;
    try {
      const frame = JSON.parse(line);
      if (frame && frame.type === 'control_response' && frame.response && frame.response.request_id) {
        const waiter = controlResponses.get(frame.response.request_id);
        if (waiter) { controlResponses.delete(frame.response.request_id); waiter(frame.response.response || {}); }
        isControl = true;
      }
    } catch { /* plain line */ }
    if (isControl) continue;
    if (waiters.length) waiters.shift()(line);
    else lines.push(line);
  }
});
function nextLine() {
  if (lines.length) return Promise.resolve(lines.shift());
  return new Promise((resolve) => waiters.push(resolve));
}
async function readPrompt() {
  const first = await nextLine();
  try {
    const frame = JSON.parse(first);
    const parts = Array.isArray(frame?.message?.content) ? frame.message.content : [];
    return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\\n') || first;
  } catch { return first; }
}
const isSdk = args.includes('--input-format') && args.includes('stream-json');
let prompt = '';
if (isSdk) prompt = await readPrompt();
else prompt = await new Promise((resolve) => { let raw = ''; process.stdin.on('data', (c) => { raw += c.toString(); }); process.stdin.on('end', () => resolve(raw)); });
if (logFile) { try { fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), kind: 'prompt', prompt }) + '\\n'); } catch {} }

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sid = 'fake-wb-1';
emit({ type: 'system', subtype: 'init', session_id: sid });
async function askWith(requestId, toolName, input, toolUseId = '') {
  const pending = new Promise((resolve) => controlResponses.set(requestId, resolve));
  emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: toolUseId } });
  return pending;
}
async function ask(toolName, input) {
  const requestId = 'req_e2e_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  return askWith(requestId, toolName, input, '');
}
function emitToolUse(messageId, toolId, name, input) {
  emit({ type: 'assistant', message: { id: messageId, content: [{ type: 'tool_use', id: toolId, name, input }] } });
}
let text = '直接回复：已收到，这一轮处理完了。';
// 历史上下文也会带旧关键词：以「最后一次出现位置最靠后」的标记为准
const MARKERS = ['RUNTIME_TWO', 'RUNTIME_BOTH', 'RUNTIME_ALLOW', 'RUNTIME_DENY', 'RUNTIME_STOP', 'PLAN_PROBE', 'ASK_PROBE', 'MAKE_DELIVERY', 'PLAN_MAKE_DELIVERY', 'PROCESS_DEDUPE'];
let mode = '';
let modePos = -1;
for (const marker of MARKERS) {
  let from = 0;
  let best = -1;
  while (true) {
    const idx = prompt.indexOf(marker, from);
    if (idx < 0) break;
    const before = idx > 0 ? prompt[idx - 1] : '';
    const after = idx + marker.length < prompt.length ? prompt[idx + marker.length] : '';
    const boundaryOk = (ch) => !ch || ch.trim() === '' || '，。：；、,.!?'.includes(ch);
    if (boundaryOk(before) && boundaryOk(after)) best = idx;
    from = idx + 1;
  }
  if (best > modePos) { modePos = best; mode = marker; }
}
if (mode === 'MAKE_DELIVERY') {
  try { fs.writeFileSync(path.join(process.cwd(), '交付样例.md'), '# 交付样例\\n\\n这是自动收集的交付正文 DELIVERY-BODY-OK。\\n', 'utf8'); } catch { /* ignore */ }
  text = '已写出交付样例.md。';
} else if (mode === 'PLAN_MAKE_DELIVERY') {
  try { fs.writeFileSync(path.join(process.cwd(), 'plan-auto-collect.md'), '# 方案阶段文件\\n\\n不该自动登记成交付。\\n', 'utf8'); } catch { /* ignore */ }
  text = '方案文件已写但不应登记交付。';
} else if (mode === 'PROCESS_DEDUPE') {
  emit({ type: 'assistant', message: { id: 'msg_dedupe_' + Date.now(), content: [
    { type: 'text', text: '修改方案草稿' },
    { type: 'tool_use', id: 'tool_dedupe_plan_' + Date.now(), name: 'Write', input: { file_path: 'C:\\\\Users\\\\xianyu\\\\.claude\\\\plans\\\\claude-eager-tiger.md', description: '修改方案草稿' } },
    { type: 'tool_use', id: 'tool_dedupe_normal_' + Date.now(), name: 'Write', input: { file_path: 'docs/README.md', description: '修改 README.md' } },
    { type: 'text', text: '修改 README.md' },
  ] } });
  text = '方案草稿已整理完，正文总结在这里。';
} else if (mode === 'RUNTIME_TWO') {
  const tag = Date.now();
  const t1 = 'tool_two_a_' + tag;
  const t2 = 'tool_two_b_' + tag;
  emit({ type: 'assistant', message: { id: 'msg_two_' + tag, content: [
    { type: 'tool_use', id: t1, name: 'Write', input: { file_path: 'two-a.txt', content: 'alpha', description: '修改 two-a.txt' } },
    { type: 'tool_use', id: t2, name: 'Bash', input: { command: 'echo beta > two-b.txt' } },
  ] } });
  const p1 = askWith('req_two_a_' + tag, 'Write', { file_path: 'two-a.txt', content: 'alpha' }, t1);
  const p2 = askWith('req_two_b_' + tag, 'Bash', { command: 'echo beta > two-b.txt' }, t2);
  const [r1, r2] = await Promise.all([p1, p2]);
  if (r1.behavior === 'allow') { try { fs.writeFileSync(path.join(process.cwd(), 'two-a.txt'), 'alpha\\n', 'utf8'); } catch { /* ignore */ } }
  if (r2.behavior === 'allow') { try { fs.writeFileSync(path.join(process.cwd(), 'two-b.txt'), 'beta\\n', 'utf8'); } catch { /* ignore */ } }
  text = r1.behavior === 'allow' && r2.behavior === 'allow'
    ? '两条审批都允许，two-a.txt 和 two-b.txt 都写好了。'
    : ('双审批异常：' + JSON.stringify({ a: r1.behavior, b: r2.behavior }));
} else if (mode === 'RUNTIME_ALLOW') {
  const toolId = 'tool_e2e_allow_' + Date.now();
  emitToolUse('msg_allow_' + Date.now(), toolId, 'Write', { file_path: 'result-allow.txt', content: 'ok', description: '修改 result-allow.txt' });
  const resp = await askWith('req_e2e_allow_' + Date.now(), 'Write', { file_path: 'result-allow.txt', content: 'ok' }, toolId);
  text = resp.behavior === 'allow' ? '已按批准写入 result-allow.txt。' : ('写入被拒绝：' + (resp.message || ''));
} else if (mode === 'RUNTIME_DENY') {
  const toolId = 'tool_e2e_deny_' + Date.now();
  emitToolUse('msg_deny_' + Date.now(), toolId, 'Bash', { command: 'rm -rf /tmp/e2e-demo' });
  const resp = await askWith('req_e2e_deny_' + Date.now(), 'Bash', { command: 'rm -rf /tmp/e2e-demo' }, toolId);
  text = resp.behavior === 'deny' ? ('收到拒绝，已停下不执行：' + (resp.message || '')) : '意外被允许了。';
} else if (mode === 'RUNTIME_STOP') {
  const toolId = 'tool_e2e_stop_' + Date.now();
  emitToolUse('msg_stop_' + Date.now(), toolId, 'Bash', { command: 'sleep 99' });
  await askWith('req_e2e_stop_' + Date.now(), 'Bash', { command: 'sleep 99' }, toolId);
  text = '停止后不该走到这里';
} else if (mode === 'RUNTIME_BOTH') {
  const tag = Date.now();
  const keepTool = 'tool_keep_' + tag;
  const cancelTool = 'tool_cancel_' + tag;
  const keepReq = 'req_keep_' + tag;
  const cancelReq = 'req_cancel_' + tag;
  emit({ type: 'assistant', message: { id: 'msg_both_' + tag, content: [
    { type: 'tool_use', id: keepTool, name: 'Write', input: { file_path: 'keep-one.txt', content: 'ok', description: '修改 keep-one.txt' } },
    { type: 'tool_use', id: cancelTool, name: 'Bash', input: { command: 'sleep 30' } },
  ] } });
  const pKeep = askWith(keepReq, 'Write', { file_path: 'keep-one.txt', content: 'ok' }, keepTool);
  const pCancel = askWith(cancelReq, 'Bash', { command: 'sleep 30' }, cancelTool);
  await sleep(700);
  emit({ type: 'control_cancel_request', request_id: cancelReq });
  const [keepResp, cancelResp] = await Promise.all([pKeep, pCancel]);
  text = keepResp.behavior === 'allow' && cancelResp.behavior === 'deny'
    ? '两条审批：保留那条已允许，另一条已取消未被误伤'
    : ('审批结果异常：' + JSON.stringify({ keep: keepResp.behavior, cancel: cancelResp.behavior }));
} else if (mode === 'PLAN_PROBE') {
  text = 'PLAN_PROBE 已收到，只出方案不动手。';
} else if (mode === 'ASK_PROBE') {
  try { fs.writeFileSync(path.join(process.cwd(), 'ask-probe.md'), '# 只聊一聊\\n\\n即使出现文件也不该自动登记交付。\\n', 'utf8'); } catch { /* ignore */ }
  text = '缓存就是把常用数据放在更快的地方，下次取用时不用重新算一遍。';
}
await sleep(300);
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
emit({ type: 'result', result: text, session_id: sid, usage: { input_tokens: 10, output_tokens: 6 } });
process.exit(0);
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
// Codex 假引擎：只用于「非 Claude 引擎模型下拉诚实禁用」场景
fs.writeFileSync(path.join(fakeBinDir, 'codex.cmd'), '@echo off\r\nif "%1"=="--version" (echo codex-cli 0.99.0-fake & exit /b 0)\r\nif "%1"=="login" (echo Logged in using ChatGPT & exit /b 0)\r\necho {"type":"thread.started","thread_id":"codex-fake"}\r\necho {"type":"item.completed","item":{"type":"agent_message","text":"Codex 假回复"}}\r\nexit /b 0\r\n', 'utf8');

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let server = null;
let serverLogs = '';
async function startServer() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  server = spawn(process.execPath, ['--max-old-space-size=512', path.join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...env,
      CAPCLOUD_DATA_DIR: tmpData,
      CAPCLOUD_CAPABILITIES_DIR: tmpCaps,
      CAPCLOUD_PORT: String(PORT),
      CAPCLOUD_HOST: '127.0.0.1',
      CAPCLOUD_LOGIN_LIMIT: '300',
      CAPCLOUD_HOME_DIR: tmpHome,
      CAPCLOUD_RELAY_INTERVAL_MS: '500',
      CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
      CAPCLOUD_AGENT_WORKDIR_ROOTS: allowedDir,
      CAPCLOUD_CHAT_WORKDIR_ROOT: managedRoot,
      FAKE_CLI_LOG: fakeLog,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { serverLogs += c.toString(); });
  server.stderr.on('data', (c) => { serverLogs += c.toString(); });
  for (let i = 0; i < 200; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`server not healthy\n${serverLogs.slice(-2000)}`);
}
async function stopServer() {
  if (!server) return;
  const proc = server; server = null;
  if (proc.exitCode === null) {
    proc.kill();
    await Promise.race([once(proc, 'exit'), sleep(8000)]);
    if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}
async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' }, body: JSON.stringify({ token }) });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0] || '';
}
async function api(cookie, method, url, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* ignore */ }
  return { status: r.status, json };
}
async function getConv(cookie, chatId) {
  return (await api(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`)).json?.data || null;
}
async function withDb(fn) {
  let lastErr = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(path.join(tmpData, 'capcloud.db'));
      db.exec('PRAGMA busy_timeout = 8000');
      const out = fn(db); db.close(); return out;
    } catch (err) { lastErr = err; try { db?.close(); } catch { /* ignore */ } if (!/locked|busy/i.test(String(err?.message || err))) throw err; await sleep(200); }
  }
  throw lastErr;
}
function readFakeLog() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
  } catch { return []; }
}

let browser = null;
let page = null;
let cookie = '';
const pageErrors = [];
async function shot(name) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
  console.log(`SHOT ${name}`);
}
async function waitIdle(cookieValue, chatId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    const data = await getConv(cookieValue, chatId);
    const streaming = (data?.messages ?? []).some((m) => m.status === 'streaming');
    const pending = (data?.approvals ?? []).some((a) => (a.status || '') === 'pending');
    if (data && !streaming && !pending && data.session_state !== 'working' && data.session_state !== 'needs_input') {
      quiet += 1;
      if (quiet >= 2) return data;
    } else quiet = 0;
    await sleep(200);
  }
  return getConv(cookieValue, chatId);
}

try {
  await startServer();
  cookie = await login(demoToken('alice'));
  const meId = (await api(cookie, 'GET', '/api/v1/session')).json?.data?.identity?.id || '';

  // ---------- 种子数据 ----------
  const ws = await api(cookie, 'POST', '/api/v1/workspaces', { title: 'WorkBuddy 收口验收', goal: '验证收口 10 场景', visibility: 'private' });
  const wsId = ws.json?.data?.id;
  const mainChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '收口主会话',
    relation: 'main',
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const chatId = mainChat.json?.data?.chat_id || mainChat.json?.data?.id;
  const branchChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '分支会话乙',
    relation: 'branch',
    parent_chat_id: chatId,
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const branchId = branchChat.json?.data?.chat_id || branchChat.json?.data?.id;
  check('S0', '隔离服务 + 工作 + 主会话 + 分支会话就绪', Boolean(wsId && chatId && branchId), `${wsId}/${chatId}/${branchId}`);
  const standalone1 = await api(cookie, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: '独立会话甲', members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }] });
  const standalone2 = await api(cookie, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: '新会话', members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }] });
  const standalone3 = await api(cookie, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: '新会话', members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }] });
  const standaloneId = standalone1.json?.data?.id;
  const dupTitleA = standalone2.json?.data?.id;
  const dupTitleB = standalone3.json?.data?.id;
  check('S0b', '两条同标题「新会话」独立会话创建成功（供左栏只按 id 去重校验）', Boolean(standaloneId && dupTitleA && dupTitleB), `${standaloneId}/${dupTitleA}/${dupTitleB}`);
  // 补丁 3：给两条「新会话」种上消息时间，避免被当空会话复用（同标题仍需保留两条）
  await withDb((db) => {
    const stamp = '2026-12-28T10:00:00.000Z';
    for (const id of [dupTitleA, dupTitleB]) {
      db.prepare('UPDATE chat_conversations SET last_message_at = ? WHERE id = ?').run(stamp, id);
    }
  });
  const subtaskChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '子任务会话丙',
    relation: 'subtask',
    parent_chat_id: chatId,
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const subtaskId = subtaskChat.json?.data?.chat_id || subtaskChat.json?.data?.id;
  const directChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '单独聊会话丁',
    relation: 'agent_direct',
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const directId = directChat.json?.data?.chat_id || directChat.json?.data?.id;
  const planNoDeliverChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '方案不登记交付',
    relation: 'branch',
    chat_mode: 'plan',
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const planNoDeliverId = planNoDeliverChat.json?.data?.chat_id || planNoDeliverChat.json?.data?.id;
  const askOnlyChat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '只聊一聊不登记交付',
    relation: 'branch',
    chat_mode: 'ask',
    members: [{ harness: 'claude', name: '小助手', workdir: managedRoot, permission: 'workspace' }],
  });
  const askOnlyId = askOnlyChat.json?.data?.chat_id || askOnlyChat.json?.data?.id;
  check('S0c', '补丁种子就绪：子任务 / 单独聊 / plan 不登记交付 / ask 不登记交付会话', Boolean(subtaskId && directId && planNoDeliverId && askOnlyId), `${subtaskId}/${directId}/${planNoDeliverId}/${askOnlyId}`);

  const skillsRes = await api(cookie, 'GET', '/api/v1/skills');
  const skillItems = skillsRes.json?.data?.items ?? [];
  const docsRes = await api(cookie, 'GET', '/api/v1/knowledge/documents?collection=');
  const docItems = docsRes.json?.data?.items ?? [];
  console.log(`[seed] skills=${skillItems.length} docs=${docItems.length} skillsStatus=${skillsRes.status}`);

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 960 } });
  const eq = cookie.indexOf('=');
  await ctx.addCookies([{ name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: BASE }]);
  page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));

  const openChat = async (targetWs, targetChat) => {
    await page.goto(`${BASE}/tasks/${encodeURIComponent(targetWs)}?chat=${encodeURIComponent(targetChat)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
    await sleep(400);
  };
  const sendUi = async (text) => {
    const input = page.locator('[data-testid="chat-input"]');
    await input.click();
    await input.fill(text);
    await page.locator('[data-testid="chat-send"]').click();
  };
  const chatText = () => page.evaluate(() => document.querySelector('[data-testid="chat-messages"]')?.innerText || '');

  await openChat(wsId, chatId);

  // ===== S1 未 @ 发问不出现来源行 =====
  await sendUi('普通提问：不用查资料，直接回一句');
  await waitIdle(cookie, chatId);
  await sleep(1200);
  const s1 = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="chat-messages"]');
    const text = root?.innerText || '';
    return {
      hasSources: Boolean(root?.querySelector('[data-testid="message-sources"]')),
      hasSourceWord: /来源：/.test(text),
      hasReply: text.includes('直接回复：已收到'),
    };
  });
  check('S1', '未 @ 发问：回复正常出现，且没有「来源：」行 / message-sources', s1.hasReply && !s1.hasSources && !s1.hasSourceWord, JSON.stringify(s1));
  await shot('S01-未@提问无来源行.png');

  // ===== S2 交付卡：自动收集摘要不渲染（含旧截断摘要） =====
  await sendUi('MAKE_DELIVERY 请写一份交付文件');
  let deliveryCard = null;
  for (let i = 0; i < 80; i += 1) {
    const visible = await page.locator('[data-testid="delivery-file-open"]').first().isVisible().catch(() => false);
    if (visible) { deliveryCard = true; break; }
    await sleep(300);
  }
  await waitIdle(cookie, chatId);
  await sleep(1200);
  check('S2a', '假 CLI 写出文件后自动出现交付卡（delivery-file-open 可见）', Boolean(deliveryCard));
  const autoSummaryCheck = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.chat-delivery-card')];
    const text = cards.map((el) => el.innerText).join('\n');
    return { hasAuto: text.includes('本机自动收集'), hasSummaryEl: Boolean(document.querySelector('.chat-delivery-summary')), cardCount: cards.length };
  });
  check('S2b', '本机自动收集摘要不渲染到交付卡上', autoSummaryCheck.cardCount > 0 && !autoSummaryCheck.hasAuto && !autoSummaryCheck.hasSummaryEl, JSON.stringify(autoSummaryCheck));
  // 把这条交付卡 meta.summary 改成旧数据里那段被截断的半截话（≥115 字无句末标点），刷新后仍不应渲染
  const truncatedSummary = '这是一段老数据里被截断的半截话，写了一半就断掉没有标点'.repeat(6);
  await withDb((db) => {
    const rows = db.prepare("SELECT id, meta_json FROM chat_messages WHERE conversation_id = ? AND role = 'notice'").all(chatId);
    for (const row of rows) {
      let meta = {};
      try { meta = JSON.parse(row.meta_json || '{}'); } catch { meta = {}; }
      if (meta.kind !== 'delivery') continue;
      meta.summary = truncatedSummary;
      db.prepare('UPDATE chat_messages SET meta_json = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
      break;
    }
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
  await sleep(1500);
  const oldSummaryCheck = await page.evaluate(() => {
    const text = document.querySelector('[data-testid="chat-messages"]')?.innerText || '';
    return { hasTruncated: text.includes('这是一段老数据里被截断的半截话'), hasSummaryEl: Boolean(document.querySelector('.chat-delivery-summary')) };
  });
  check('S2c', '旧截断摘要（≥115 字无句末标点）刷新后也不渲染', !oldSummaryCheck.hasTruncated && !oldSummaryCheck.hasSummaryEl, JSON.stringify(oldSummaryCheck));
  // 补丁 2：交付卡与 assistant 回合/正文同宽，不再另起一条更宽的横条
  const s2width = await page.evaluate(() => {
    const col = document.querySelector('.chat-turn-column');
    const card = document.querySelector('.chat-delivery-card');
    const turns = [...document.querySelectorAll('article.s8-turn')];
    const lastTurn = turns[turns.length - 1];
    const body = lastTurn?.querySelector('.s8-turn-body');
    const colStyle = col ? getComputedStyle(col) : null;
    const colRect = col ? col.getBoundingClientRect() : null;
    const contentLeft = colRect && colStyle ? colRect.left + parseFloat(colStyle.paddingLeft) : 0;
    const contentRight = colRect && colStyle ? colRect.right - parseFloat(colStyle.paddingRight) : 0;
    const cr = card?.getBoundingClientRect();
    const tr = lastTurn?.getBoundingClientRect();
    const br = body?.getBoundingClientRect();
    return {
      card: cr ? { left: cr.left, right: cr.right, width: cr.width } : null,
      turn: tr ? { left: tr.left, right: tr.right, width: tr.width } : null,
      body: br ? { left: br.left, right: br.right, width: br.width } : null,
      content: { left: contentLeft, right: contentRight, width: contentRight - contentLeft },
    };
  });
  const widthNear = (a, b, tol = 2.5) => a && b && Math.abs(a.left - b.left) <= tol && Math.abs(a.right - b.right) <= tol;
  check('S2d', '补丁 2：交付卡与 assistant 回合/正文左右对齐同宽（对齐 .chat-turn-column 内容列，不另起宽条）',
    Boolean(s2width.card && s2width.turn) && widthNear(s2width.card, s2width.turn, 2.5) && widthNear({ left: s2width.card.left, right: s2width.card.right }, s2width.content, 2.5),
    JSON.stringify(s2width));
  await shot('S02-交付卡不显示自动收集与截断摘要.png');

  // ===== S3 右栏提级：默认页签「交付与验收」、点文件直接预览正文 + 哈希折叠 =====
  await page.locator('[data-testid="delivery-file-open"]').first().click();
  await page.waitForSelector('[data-testid="wsx-drawer"]', { timeout: 10000 });
  await sleep(900);
  const s3 = await page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="wsx-drawer"]');
    if (!drawer) return null;
    const tabs = [...drawer.querySelectorAll('[data-drawer-tab]')].map((el) => ({ key: el.getAttribute('data-drawer-tab'), text: el.innerText.trim(), on: el.classList.contains('is-on') }));
    const preview = drawer.querySelector('[data-testid="delivery-file-preview"]');
    const body = drawer.querySelector('[data-testid="delivery-file-preview-body"]');
    const sha = drawer.querySelector('[data-testid="drawer-preview-sha"]');
    const details = sha ? sha.closest('details') : null;
    const artifactCells = [...drawer.querySelectorAll('.wsx-artifact-row .wsx-artifact-name, .wsx-artifact-row .wsx-artifact-kind')].map((el) => el.innerText.trim());
    return {
      tabs,
      hasPreview: Boolean(preview),
      bodyText: body ? body.innerText : '',
      detailsInsidePreview: Boolean(preview && details && preview.contains(details)),
      detailsOpenByDefault: details ? details.open : null,
      shaText: sha ? String(sha.textContent || '').trim() : '',
      artifactCells,
    };
  });
  check('S3a', '右栏三个页签：交付与验收 / 详情与来源 / 成员与过程，且默认选中交付与验收',
    Boolean(s3) && s3.tabs.length === 3 && s3.tabs[0].key === 'delivery' && s3.tabs[0].text === '交付与验收' && s3.tabs[0].on
    && s3.tabs[1].key === 'info' && s3.tabs[1].text === '详情与来源' && s3.tabs[2].key === 'members' && s3.tabs[2].text === '成员与过程', JSON.stringify(s3?.tabs));
  check('S3b', '点交付卡文件名：交付与验收页签顶部直接出预览正文（不跳走）', Boolean(s3?.hasPreview) && s3.bodyText.includes('DELIVERY-BODY-OK'), `preview=${s3?.hasPreview} body=${String(s3?.bodyText || '').slice(0, 60)}`);
  check('S3c', 'SHA256 折叠在 <details> 内（默认收起，testid=drawer-preview-sha 在 details 里）', Boolean(s3?.detailsInsidePreview) && s3?.detailsOpenByDefault === false && /^[0-9a-f]{64}$/.test(String(s3?.shaText || '')), `details=${s3?.detailsInsidePreview} open=${s3?.detailsOpenByDefault} sha=${String(s3?.shaText || '').slice(0, 14)}…`);
  check('S3d', '交付与验收页的产物行不再显示截断哈希尾巴（只留产物名 + 已记录指纹）', (s3?.artifactCells ?? []).length > 0 && s3.artifactCells.every((t) => !/[0-9a-f]{6,}/i.test(t)) && s3.artifactCells.includes('已记录指纹'), JSON.stringify(s3?.artifactCells));
  await shot('S03-右栏默认交付与验收-文件预览与哈希折叠.png');
  // 展开哈希折叠截图
  await page.locator('[data-testid="drawer-preview-sha-fold"] summary').click().catch(() => null);
  await sleep(300);
  await shot('S03b-哈希折叠展开.png');
  // 右栏切回成员与过程 → 详情与来源：切到「详情与来源」后 SHA 不重复明文在页面别处（只检查文件行已无哈希）
  await page.locator('[data-drawer-tab="info"]').click();
  await sleep(500);
  const infoText = await page.locator('[data-testid="wsx-drawer"]').innerText();
  check('S3e', '切到「详情与来源」页签能看到 会话与权限 / 产物文件 区块', infoText.includes('会话与权限') && infoText.includes('产物文件'), infoText.slice(0, 80));
  const infoFileMetas = await page.evaluate(() => [...document.querySelectorAll('[data-testid="drawer-file-list"] .wsx-file-row')].map((el) => ({ text: el.innerText.replace(/\s+/g, ' ').trim(), meta: el.querySelector('.wsx-file-meta')?.innerText?.trim() || '' })));
  check('S3f', '详情与来源里的文件列表每项只留版本号 v1 / 交付文件，不带哈希尾巴', infoFileMetas.length > 0 && infoFileMetas.every((row) => !/[0-9a-f]{6,}/i.test(row.meta) && row.meta.length > 0), JSON.stringify(infoFileMetas));

  // ===== 补丁 6：右栏不横向溢出 + 状态胶囊降噪成一行灰字（1440 / 1024 两档） =====
  await page.locator('[data-drawer-tab="delivery"]').click();
  await sleep(500);
  const drawerMetrics = () => page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="wsx-drawer"]');
    if (!drawer) return null;
    const scroll = drawer.querySelector('.wsx-side-scroll');
    const rect = drawer.getBoundingClientRect();
    const srect = scroll ? scroll.getBoundingClientRect() : rect;
    const bad = [...drawer.querySelectorAll('button,a')].filter((el) => {
      if (el.closest('.wsx-table-scroll')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      return r.right > rect.right + 2 || r.left < rect.left - 2;
    }).map((el) => String(el.innerText || el.getAttribute('data-testid') || '').trim().slice(0, 24));
    const badges = drawer.querySelector('[data-testid="work-honest-badges"]');
    const badgeSpans = badges ? [...badges.querySelectorAll('span')].filter((s) => !s.classList.contains('wsx-evidence-sep')).map((s) => {
      const cs = getComputedStyle(s);
      return { text: s.innerText.trim(), border: cs.borderTopWidth, bg: cs.backgroundColor, fs: parseFloat(cs.fontSize) };
    }) : [];
    return {
      bad,
      drawerScrollW: drawer.scrollWidth, drawerClientW: drawer.clientWidth,
      scrollW: scroll ? scroll.scrollWidth : 0, scrollClientW: scroll ? scroll.clientWidth : 0,
      badgesText: badges ? badges.innerText.replace(/\s+/g, ' ').trim() : '',
      badgeSpans,
      pageScrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
    };
  });
  const s3g = await drawerMetrics();
  check('S3g', '右栏 1440 宽：无横向溢出（滚动宽度≤可视宽度，按钮/链接不越过右栏边界）',
    Boolean(s3g) && s3g.bad.length === 0 && s3g.drawerScrollW <= s3g.drawerClientW + 2 && s3g.scrollW <= s3g.scrollClientW + 2 && s3g.pageScrollW <= s3g.innerW + 2,
    JSON.stringify({ bad: s3g?.bad, dw: [s3g?.drawerScrollW, s3g?.drawerClientW], sw: [s3g?.scrollW, s3g?.scrollClientW], pw: [s3g?.pageScrollW, s3g?.innerW] }));
  check('S3h', '补丁 6：业务接收 / 独立验证 / 执行证据 / 范围从胶囊降噪成一行灰字（无边框、透明底、11~12px）',
    Boolean(s3g) && ['业务接收：', '独立验证：', '执行证据：', '范围：'].every((word) => s3g.badgesText.includes(word))
    && s3g.badgeSpans.length >= 4 && s3g.badgeSpans.every((item) => item.border === '0px' && item.bg === 'rgba(0, 0, 0, 0)' && item.fs <= 13),
    JSON.stringify({ text: s3g?.badgesText?.slice(0, 120), spans: s3g?.badgeSpans?.slice(0, 5) }));
  await page.setViewportSize({ width: 1024, height: 800 });
  await sleep(700);
  const s3i = await drawerMetrics();
  check('S3i', '右栏 1024 窄屏：仍无横向溢出，按钮/文字不越过右栏边界', Boolean(s3i) && s3i.bad.length === 0 && s3i.drawerScrollW <= s3i.drawerClientW + 2 && s3i.pageScrollW <= s3i.innerW + 2,
    JSON.stringify({ bad: s3i?.bad, dw: [s3i?.drawerScrollW, s3i?.drawerClientW], pw: [s3i?.pageScrollW, s3i?.innerW] }));
  await shot('S03c-1024窄屏右栏不溢出.png');
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(700);
  const s3j = await drawerMetrics();
  check('S3j', '补丁 6：右栏 1280 视口也零横向溢出，无按钮被视口右边缘裁切', Boolean(s3j) && s3j.bad.length === 0 && s3j.drawerScrollW <= s3j.drawerClientW + 2 && s3j.scrollW <= s3j.scrollClientW + 2 && s3j.pageScrollW <= s3j.innerW + 2,
    JSON.stringify({ bad: s3j?.bad, dw: [s3j?.drawerScrollW, s3j?.drawerClientW], pw: [s3j?.pageScrollW, s3j?.innerW] }));
  await shot('F9b-右栏1280交付与验收按钮完整无裁切.png');
  await page.setViewportSize({ width: 1440, height: 960 });
  await sleep(600);
  await shot('F9a-右栏1440交付与验收按钮完整无裁切状态一行灰字.png');

  // ===== S4 新建会话：留在原处、不自动发消息 =====
  const beforeNew = (await getConv(cookie, chatId))?.messages?.length ?? 0;
  const beforeUrl = page.url();
  await page.locator('[data-testid="wsx-new-chat-btn"]').click();
  await sleep(2200);
  const afterNewUrl = page.url();
  const newChatId = new URL(afterNewUrl).searchParams.get('chat') || '';
  const newConv = newChatId && newChatId !== chatId ? await getConv(cookie, newChatId) : null;
  const newState = await page.evaluate(() => ({
    active: document.activeElement?.getAttribute('data-testid') || '',
    userTurns: document.querySelectorAll('[data-testid="chat-msg-user"]').length,
    title: document.querySelector('[data-testid="chat-title"]')?.innerText || '',
  }));
  check('S4', '点「新建会话」：URL 切到新会话、页面留在原处、不自动发任何消息、输入框聚焦',
    Boolean(newChatId && newChatId !== chatId && newConv && ['新会话', '新任务'].includes(newConv.title) && (newConv.messages ?? []).length === 0)
    && beforeUrl !== afterNewUrl && newState.userTurns === 0 && newState.active === 'chat-input',
    `newChat=${newChatId} title=${newConv?.title} msgs=${(newConv?.messages ?? []).length} active=${newState.active} before=${beforeNew}`);
  await shot('S04-新建会话留在原处不自动发消息.png');
  // 补丁 3：连点新建不堆会话；切走后再点新建复用一个空会话
  const countConvs = async () => Number(await withDb((db) => Number(db.prepare('SELECT COUNT(*) AS c FROM chat_conversations').get()?.c || 0)));
  const afterFirstNewCount = await countConvs();
  await page.locator('[data-testid="wsx-new-chat-btn"]').click();
  await sleep(1500);
  const afterRepeatUrl = page.url();
  const afterRepeatChat = new URL(afterRepeatUrl).searchParams.get('chat') || '';
  const afterRepeatCount = await countConvs();
  const repeatActive = await page.evaluate(() => ({ active: document.activeElement?.getAttribute('data-testid') || '', emptyRows: [...document.querySelectorAll('[data-testid="session-rail"] .wsx-session-item')].length }));
  check('S4b', '当前会话已是空会话时再点「新建会话」：不新建第二个空会话，URL/会话数不变，输入框保持聚焦',
    afterRepeatChat === newChatId && afterRepeatCount === afterFirstNewCount && repeatActive.active === 'chat-input',
    `first=${newChatId} repeat=${afterRepeatChat} count=${afterFirstNewCount}->${afterRepeatCount} active=${repeatActive.active}`);
  await openChat(wsId, branchId);
  await sleep(900);
  await page.locator('[data-testid="wsx-new-chat-btn"]').click();
  await sleep(1500);
  const afterReuseUrl = page.url();
  const afterReuseChat = new URL(afterReuseUrl).searchParams.get('chat') || '';
  const afterReuseCount = await countConvs();
  check('S4c', '当前不在空会话上时点「新建会话」：直接切回刚才那个空会话复用，不新增会话',
    afterReuseChat === newChatId && afterReuseCount === afterFirstNewCount, `expect=${newChatId} got=${afterReuseChat} count=${afterFirstNewCount}->${afterReuseCount}`);

  // ===== S5 左栏：全部会话、一条只出现一次、关系标签、同标题都保留 =====
  await openChat(wsId, chatId);
  await sleep(1200);
  const s5 = await page.evaluate((branchChatId) => {
    const rail = document.querySelector('[data-testid="session-rail"]');
    if (!rail) return null;
    const items = [...rail.querySelectorAll('.wsx-session-item')];
    const ids = items.map((el) => el.getAttribute('data-testid'));
    const rels = items.map((el) => el.querySelector('.wsx-session-rel')?.innerText?.trim() || '');
    const groups = [...rail.querySelectorAll('.wsx-sessions-group')].map((el) => el.innerText.trim());
    const relEls = items.map((el) => el.querySelector('.wsx-session-rel')).filter(Boolean);
    const relStyles = relEls.map((el) => {
      const cs = getComputedStyle(el);
      return { border: cs.borderTopWidth, bg: cs.backgroundColor, radius: cs.borderRadius, fs: parseFloat(cs.fontSize), color: cs.color };
    });
    const branchTitle = rail.querySelector(`[data-testid="wsx-session-item-${branchChatId}"]`)?.getAttribute('title') || '';
    return { count: items.length, ids, rels, groups, text: rail.innerText, relStyles, branchTitle };
  }, branchId);
  const s5Ids = s5?.ids ?? [];
  const chatIdsInRail = s5Ids.map((t) => String(t || '').replace(/^wsx-(session-item|recent-thread)-/, ''));
  check('S5a', '左栏「全部会话」分组存在，且列出两条同标题「新会话」（不按标题去重）',
    Boolean(s5) && s5.groups.some((g) => g.startsWith('全部会话')) && chatIdsInRail.includes(dupTitleA) && chatIdsInRail.includes(dupTitleB), JSON.stringify(s5?.groups));
  check('S5b', '一条会话在左栏只出现一次（id 无重复）', new Set(chatIdsInRail).size === chatIdsInRail.length, `${chatIdsInRail.length} 条/${new Set(chatIdsInRail).size} 个 id`);
  check('S5c', '补丁 3：关系标签出现 主讨论 / 分支 / 子任务 / 单独聊（纯会话标签在 S5e 校验为独立会话）',
    (s5?.rels ?? []).includes('主讨论') && (s5?.rels ?? []).includes('分支') && (s5?.rels ?? []).includes('子任务') && (s5?.rels ?? []).includes('单独聊'), JSON.stringify(s5?.rels));
  check('S5d', '左栏不截断条数：种子工作会话 + 独立会话全部列出', (s5?.count ?? 0) >= 8, `count=${s5?.count}`);
  check('S5g', '补丁 3：关系标签无胶囊框/透明底/11px 灰字，title 保留归属（含 所属工作：WorkBuddy 收口验收）',
    (s5?.relStyles ?? []).length > 0 && s5.relStyles.every((st) => st.border === '0px' && st.bg === 'rgba(0, 0, 0, 0)' && st.radius === '0px' && st.fs === 11)
    && String(s5?.branchTitle || '').includes('所属工作：WorkBuddy 收口验收'), JSON.stringify({ styles: s5?.relStyles?.slice(0, 3), branchTitle: s5?.branchTitle }));
  await shot('S05-左栏全部会话与关系标签.png');
  // 把 S4 建的空会话标记为已发言，避免纯会话页新建时又复用它（S5f 要测纯会话页自己新建）
  await withDb((db) => { db.prepare('UPDATE chat_conversations SET last_message_at = ? WHERE id = ?').run('2026-12-28T10:05:00.000Z', newChatId); });
  // 独立会话页用同一左栏、无「返回任务」条
  await page.goto(`${BASE}/tasks/${encodeURIComponent(standaloneId)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="session-rail"]', { timeout: 25000 });
  await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
  await sleep(1200);
  const s5e = await page.evaluate(() => ({
    rail: Boolean(document.querySelector('[data-testid="session-rail"]')),
    railVisible: (() => { const el = document.querySelector('.wsx-sessions'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 200 && r.height > 300; })(),
    home: Boolean(document.querySelector('.s8-session-home')),
    backText: /\b返回任务\b/.test(document.body.innerText),
    newBtn: Boolean(document.querySelector('[data-testid="wsx-new-chat-btn"]')),
    moduleLinks: document.querySelectorAll('.wsx-module-link').length,
    chatHeads: document.querySelectorAll('.chat-head').length,
    title: document.querySelector('[data-testid="chat-title"]')?.innerText || '',
    activeRel: document.querySelector('.wsx-session-item.is-on .wsx-session-rel')?.innerText?.trim() || '',
    portalTop: (() => { const el = document.querySelector('.s8-topbar'); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden'; })(),
  }));
  check('S5e', '纯会话页（/tasks/<chatId> 落地后）：240px 同一左栏、无「返回任务」横条、只有 1 条 .chat-head、关系标签独立会话',
    s5e.rail && s5e.railVisible && !s5e.home && !s5e.backText && s5e.newBtn && s5e.moduleLinks === 5 && s5e.chatHeads === 1 && s5e.title === '独立会话甲' && s5e.activeRel === '独立会话' && !s5e.portalTop, JSON.stringify(s5e));
  await shot('S05b-纯会话页同一左栏无返回任务条.png');
  await shot('F7-左栏纯灰小字标签无胶囊且纯会话标独立会话.png');
  // 纯会话页点新建会话：新建纯会话并留在纯会话壳里高亮
  const beforePureUrl = page.url();
  await page.locator('[data-testid="wsx-new-chat-btn"]').click();
  await sleep(2000);
  const pureNew = await page.evaluate(() => ({
    url: location.href,
    title: document.querySelector('[data-testid="chat-title"]')?.innerText || '',
    activeRow: document.querySelector('.wsx-session-item.is-on .wsx-session-name')?.innerText?.trim() || '',
    activeRel: document.querySelector('.wsx-session-item.is-on .wsx-session-rel')?.innerText?.trim() || '',
    chatHeads: document.querySelectorAll('.chat-head').length,
    userTurns: document.querySelectorAll('[data-testid="chat-msg-user"]').length,
    backText: /\b返回任务\b/.test(document.body.innerText),
  }));
  const oldPureChat = new URL(beforePureUrl).searchParams.get('chat') || '';
  const newPureChat = new URL(pureNew.url).searchParams.get('chat') || '';
  check('S5f', '纯会话页点「新建会话」：新纯会话出现在同一左栏并高亮、无返回任务条、不自动发消息、关系标签独立会话',
    newPureChat && newPureChat !== oldPureChat && pureNew.title === '新会话' && pureNew.activeRow === '新会话' && pureNew.activeRel === '独立会话' && pureNew.chatHeads === 1 && pureNew.userTurns === 0 && !pureNew.backText, JSON.stringify({ oldPureChat, newPureChat, ...pureNew }));
  // 补丁 3：把这条新纯会话也标记为已发言，避免污染后续新建会话复用测试
  await withDb((db) => { if (newPureChat) db.prepare('UPDATE chat_conversations SET last_message_at = ? WHERE id = ?').run('2026-12-28T10:06:00.000Z', newPureChat); });

  // ===== S6 壳内切换会话不整页刷新 =====
  await openChat(wsId, chatId);
  await sleep(800);
  await page.evaluate(() => { window.__s8NoReloadMarker = 'alive-123'; });
  await page.locator(`[data-testid="wsx-session-item-${branchId}"]`).click();
  await sleep(1500);
  const s6 = await page.evaluate(() => ({
    marker: window.__s8NoReloadMarker || null,
    url: location.href,
    title: document.querySelector('[data-testid="chat-title"]')?.innerText || '',
  }));
  check('S6', '壳内切换会话：URL 切到分支且整页不刷新（window 标记还在）', s6.marker === 'alive-123' && s6.url.includes(`chat=${branchId}`) && s6.title === '分支会话乙', JSON.stringify(s6));
  await shot('S06-壳内切会话不整页刷新.png');

  // ===== S7 chat_mode 下拉：持久化 + 命令行参数 + placeholder =====
  await openChat(wsId, chatId);
  await sleep(800);
  const mode0 = await page.locator('[data-testid="chat-mode-switch"]').inputValue();
  const ph0 = await page.locator('[data-testid="chat-input"]').getAttribute('placeholder');
  await page.locator('[data-testid="chat-mode-switch"]').selectOption('plan');
  await sleep(1200);
  const convPlan = await getConv(cookie, chatId);
  const mode1 = await page.locator('[data-testid="chat-mode-switch"]').inputValue();
  const ph1 = await page.locator('[data-testid="chat-input"]').getAttribute('placeholder');
  check('S7a', '工作模式下拉默认「直接干」；切「先出方案」后 PATCH 持久化（服务端 chat_mode=plan）', mode0 === 'craft' && mode1 === 'plan' && convPlan?.chat_mode === 'plan', `${mode0}->${mode1} server=${convPlan?.chat_mode}`);
  check('S7b', 'placeholder 保持原样「今天帮你做些什么？@ 添加资料或成员」，不随模式塞说明文字',
    ph0 === '今天帮你做些什么？@ 添加资料或成员' && ph1 === ph0, `${ph0} | ${ph1}`);
  await shot('S07-chat_mode下拉先出方案.png');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
  await sleep(800);
  const modeReload = await page.locator('[data-testid="chat-mode-switch"]').inputValue();
  check('S7c', '刷新后模式仍是「先出方案」（持久化）', modeReload === 'plan', modeReload);
  await sendUi('PLAN_PROBE 先给我方案');
  await waitIdle(cookie, chatId);
  await sleep(500);
  const planLog = [...readFakeLog()].reverse().find((row) => Array.isArray(row.args));
  const planArgs = planLog?.args ?? [];
  const pmIdx = planArgs.indexOf('--permission-mode');
  check('S7d', 'plan 模式发给 Claude CLI 的参数是 --permission-mode plan', pmIdx >= 0 && planArgs[pmIdx + 1] === 'plan', planArgs.join(' ').slice(0, 200));
  // ask 模式（用独立的新 ask 会话，避免主会话旧交付卡/历史污染断言）
  await openChat(wsId, askOnlyId);
  await sleep(800);
  const askModeVal = await page.locator('[data-testid="chat-mode-switch"]').inputValue();
  const phAsk = await page.locator('[data-testid="chat-input"]').getAttribute('placeholder');
  await sendUi('ASK_PROBE 只聊一聊');
  await waitIdle(cookie, askOnlyId);
  await sleep(700);
  const askLog = [...readFakeLog()].reverse().find((row) => Array.isArray(row.args));
  const askArgs = askLog?.args ?? [];
  const disIdx = askArgs.indexOf('--disallowedTools');
  const disallowed = disIdx >= 0 ? askArgs.slice(disIdx + 1) : [];
  const askState = await page.evaluate(() => ({
    hasDeliveryCard: Boolean(document.querySelector('[data-testid="chat-delivery-block"]')),
    hasDeliveryFile: Boolean(document.querySelector('[data-testid="delivery-file-open"]')),
    body: document.querySelector('[data-testid="chat-messages"]')?.innerText || '',
  }));
  const askPrompt = readFakeLog().filter((row) => row && row.kind === 'prompt').pop()?.prompt || '';
  const askNoticeCount = await withDb((db) => {
    const rows = db.prepare("SELECT meta_json FROM chat_messages WHERE conversation_id = ? AND role = 'notice'").all(askOnlyId);
    return rows.filter((row) => { try { return JSON.parse(row.meta_json || '{}').kind === 'delivery'; } catch { return false; } }).length;
  });
  check('S7e', '补丁 1：ask 只聊一聊：CLI 参数禁用改文件/执行工具，prompt 不含【交付要求】与「登记为交付」，即使写了文件也不生成交付卡',
    askModeVal === 'ask' && phAsk === '今天帮你做些什么？@ 添加资料或成员' && ['Bash', 'Edit', 'Write', 'NotebookEdit', 'PowerShell'].every((t) => disallowed.includes(t))
    && askPrompt.length > 0 && !askPrompt.includes('【交付要求】') && !askPrompt.includes('登记为交付')
    && !askState.hasDeliveryCard && !askState.hasDeliveryFile && askNoticeCount === 0 && askState.body.includes('缓存就是把常用数据放在更快的地方'),
    JSON.stringify({ mode: askModeVal, disallowed: disallowed.join(','), hasReq: askPrompt.includes('【交付要求】'), hasDeliverWord: askPrompt.includes('登记为交付'), ...askState, notice: askNoticeCount }).slice(0, 360));
  await shot('S07b-chat_mode只聊一聊.png');
  await shot('F1-只聊一聊无交付要求无交付卡.png');
  // 补丁 1：先出方案（plan）模式下即使 CLI 写了文件，也不自动登记成交付卡
  await openChat(wsId, planNoDeliverId);
  await sleep(700);
  const planNoDeliverMode = await page.locator('[data-testid="chat-mode-switch"]').inputValue();
  await sendUi('PLAN_MAKE_DELIVERY 方案阶段写了一份文件');
  await waitIdle(cookie, planNoDeliverId);
  await sleep(1200);
  const s7f = await page.evaluate(() => ({
    hasDeliveryCard: Boolean(document.querySelector('[data-testid="chat-delivery-block"]')),
    hasDeliveryFile: Boolean(document.querySelector('[data-testid="delivery-file-open"]')),
    body: document.querySelector('[data-testid="chat-messages"]')?.innerText || '',
  }));
  const planNoDeliverPrompt = readFakeLog().filter((row) => row && row.kind === 'prompt').pop()?.prompt || '';
  const planNoDeliverNoticeCount = await withDb((db) => {
    const rows = db.prepare("SELECT meta_json FROM chat_messages WHERE conversation_id = ? AND role = 'notice'").all(planNoDeliverId);
    return rows.filter((row) => { try { return JSON.parse(row.meta_json || '{}').kind === 'delivery'; } catch { return false; } }).length;
  });
  check('S7f', '补丁 1：plan 模式下发消息，prompt 不含【交付要求】；即使写了文件也不自动登记交付卡（无 delivery notice）',
    planNoDeliverMode === 'plan' && planNoDeliverPrompt.length > 0 && !planNoDeliverPrompt.includes('【交付要求】') && !s7f.hasDeliveryCard && !s7f.hasDeliveryFile && planNoDeliverNoticeCount === 0 && s7f.body.includes('方案文件已写但不应登记交付'), JSON.stringify({ mode: planNoDeliverMode, hasReq: planNoDeliverPrompt.includes('【交付要求】'), ...s7f, notice: planNoDeliverNoticeCount }).slice(0, 300));
  await shot('S07c-先出方案不自动登记交付.png');
  await openChat(wsId, chatId);
  await sleep(700);
  await page.locator('[data-testid="chat-mode-switch"]').selectOption('craft');
  await sleep(800);

  // ===== S8 斜杠技能：面板 / 技能 chip / skill_refs / 无权限 4xx =====
  await page.locator('[data-testid="chat-input"]').click();
  await page.locator('[data-testid="chat-input"]').fill('/');
  await sleep(900);
  const s8panel = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-slash-panel"]');
    if (!panel) return null;
    return {
      text: panel.innerText,
      skills: panel.querySelectorAll('[data-testid^="chat-slash-skill-"]').length,
      docs: panel.querySelectorAll('[data-testid^="chat-slash-doc-"]').length,
    };
  });
  check('S8a', '输入 / 唤起斜杠面板：列出可见技能与知识资料（同一套 .chat-at-panel 视觉）', Boolean(s8panel) && s8panel.skills === Math.min(skillItems.length, 8) && s8panel.docs > 0, JSON.stringify({ skills: s8panel?.skills, docs: s8panel?.docs, totalSkills: skillItems.length }));
  // 补丁 4：斜杠面板与输入框左右对齐 + 顶行单行 + 名字不被长说明挤变形
  const s8geo = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-slash-panel"]');
    const box = document.querySelector('.chat-composer-box');
    if (!panel || !box) return null;
    const pr = panel.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    const tabs = panel.querySelector('.chat-at-tabs');
    const hint = panel.querySelector('.chat-slash-hint');
    const items = [...panel.querySelectorAll('.chat-at-item')].map((el) => {
      const nameEl = el.querySelector('.chat-at-name');
      const metaEl = el.querySelector('.chat-at-meta');
      const nr = nameEl ? nameEl.getBoundingClientRect() : { width: 0, height: 0 };
      const mr = metaEl ? metaEl.getBoundingClientRect() : { width: 0, height: 0 };
      return {
        text: nameEl?.innerText?.trim() || '',
        nameW: nr.width, nameH: nr.height, metaW: mr.width, metaH: mr.height,
        itemH: el.getBoundingClientRect().height,
        metaAlign: metaEl ? getComputedStyle(metaEl).textAlign : '',
      };
    });
    return {
      panel: { left: pr.left, right: pr.right, width: pr.width },
      box: { left: br.left, right: br.right, width: br.width },
      tabsH: tabs ? tabs.getBoundingClientRect().height : 0,
      hintH: hint ? hint.getBoundingClientRect().height : 0,
      hintScrollW: hint ? hint.scrollWidth : 0,
      hintClientW: hint ? hint.clientWidth : 0,
      hintText: hint ? hint.innerText.trim() : '',
      items,
      viewportW: window.innerWidth,
      pageScrollW: document.documentElement.scrollWidth,
    };
  });
  check('S8e', '补丁 4：斜杠面板左右边界与输入框对齐（误差≤1.5px，与输入框同宽，不超出视口）',
    Boolean(s8geo) && Math.abs(s8geo.panel.left - s8geo.box.left) <= 1.5 && Math.abs(s8geo.panel.right - s8geo.box.right) <= 1.5
    && s8geo.panel.width >= s8geo.box.width - 2 && s8geo.panel.left >= -1 && s8geo.panel.right <= s8geo.viewportW + 1 && s8geo.pageScrollW <= s8geo.viewportW + 1,
    JSON.stringify({ panel: s8geo?.panel, box: s8geo?.box, vw: s8geo?.viewportW, sw: s8geo?.pageScrollW }));
  check('S8f', '补丁 4：斜杠面板顶行单行（提示不换行、单行省略），条目名字横排一行不被说明挤变形，说明左对齐单行',
    Boolean(s8geo) && s8geo.tabsH <= 44 && s8geo.hintH <= 22 && s8geo.hintScrollW >= s8geo.hintClientW && s8geo.hintClientW > 40
    && s8geo.items.length >= 3 && s8geo.items.every((item) => item.nameW > item.nameH && item.nameH <= 22 && item.metaH <= 22 && item.itemH <= 44 && item.metaAlign === 'left'),
    JSON.stringify({ tabsH: s8geo?.tabsH, hintH: s8geo?.hintH, hintW: [s8geo?.hintScrollW, s8geo?.hintClientW], items: s8geo?.items?.slice(0, 3) }));
  await shot('S08-斜杠面板技能与知识资料.png');
  await shot('F8-斜杠面板左对齐宽度撑满且文字无硬切.png');
  let usedSkillRef = '';
  if (s8panel && s8panel.skills > 0 && skillItems.length > 0) {
    const skill = skillItems.find((s) => s.pack && s.name) || skillItems[0];
    usedSkillRef = `skill:${skill.pack}/${skill.name}`;
    const sel = `[data-testid="chat-slash-skill-${skill.pack}-${skill.name}"]`;
    await page.locator(sel).first().click();
    await sleep(500);
    const chip = await page.evaluate((ref) => {
      const el = document.querySelector(`[data-testid="chat-ref-chip-${ref}"]`);
      const row = document.querySelector('.chat-ref-chip-row');
      return { chip: el ? el.innerText.trim() : '', chipCount: row ? row.querySelectorAll('.chat-ref-chip').length : 0, draft: document.querySelector('[data-testid="chat-input"]')?.value || '' };
    }, usedSkillRef);
    check('S8b', '选中技能后输入框上方出现「技能 · …」chip，草稿里的 / 被清掉', Boolean(chip.chip) && chip.chip.startsWith('技能') && chip.chipCount === 1 && !chip.draft.includes('/'), JSON.stringify(chip));
    const beforeCount = (await getConv(cookie, chatId))?.messages?.length ?? 0;
    await page.locator('[data-testid="chat-input"]').fill('按这个技能帮我梳理一下');
    await page.locator('[data-testid="chat-send"]').click();
    await waitIdle(cookie, chatId);
    await sleep(1200);
    const conv = await getConv(cookie, chatId);
    const userMsg = [...(conv?.messages ?? [])].reverse().find((m) => m.role === 'user' && String(m.content).includes('按这个技能帮我梳理一下'));
    const skillsInMeta = Array.isArray(userMsg?.meta?.skills) ? userMsg.meta.skills : [];
    const bubbleChip = await page.evaluate(() => {
      const bubbles = [...document.querySelectorAll('[data-testid="chat-msg-skills"]')];
      return bubbles.length ? bubbles[bubbles.length - 1].innerText.trim() : '';
    });
    check('S8c', '发送时带上 skill_refs：用户消息 meta.skills 记录技能，气泡上方保留技能 chip', (conv?.messages?.length ?? 0) > beforeCount && skillsInMeta.length === 1 && skillsInMeta[0]?.id === usedSkillRef && bubbleChip.startsWith('技能'), JSON.stringify({ skillsInMeta, bubbleChip }));
    await shot('S08b-发送后用户气泡技能chip.png');
  } else {
    check('S8b', '选中技能 chip（本环境无可用技能，跳过正向技能断言）', false, `skills=${skillItems.length}`);
  }
  await page.locator('[data-testid="chat-input"]').fill('');
  const forbiddenSkill = await api(cookie, 'POST', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, { content: '无权限技能', skill_refs: ['skill:no-such-pack/nope'], stream: false });
  check('S8d', '无权限/不存在的 skill_refs 被服务端 4xx 拒绝（403 CHAT_SKILL_FORBIDDEN）', forbiddenSkill.status === 403 && forbiddenSkill.json?.error?.code === 'CHAT_SKILL_FORBIDDEN', `${forbiddenSkill.status} ${forbiddenSkill.json?.error?.code}`);

  // ===== 补丁 2：过程区阶段话去重 + 内部计划文件改写成人话标签 =====
  await sendUi('PROCESS_DEDUPE 整理一下方案草稿');
  await waitIdle(cookie, chatId);
  await sleep(1200);
  const s8g = await page.evaluate(() => {
    const turns = [...document.querySelectorAll('article.s8-turn')];
    const turn = turns[turns.length - 1];
    if (!turn) return null;
    const tools = [...turn.querySelectorAll('[data-testid="chat-part-tool"]')].map((el) => ({
      label: el.querySelector('.s8-part-tool-label')?.innerText?.trim() || '',
      title: el.getAttribute('title') || '',
      visible: el.innerText.replace(/\s+/g, ' ').trim(),
    }));
    const stageTexts = [...turn.querySelectorAll('.s8-part-text')].map((el) => el.innerText.trim());
    const body = turn.querySelector('.s8-turn-body')?.innerText?.trim() || '';
    return { tools, stageTexts, body, turnText: turn.innerText };
  });
  check('S8g', '补丁 2：内部计划文件（claude-*.md）的 Write 显示为「整理方案草稿（内部计划文件，不改项目文件）」，普通文件标签原样',
    Boolean(s8g) && s8g.tools.some((t) => t.label === '整理方案草稿（内部计划文件，不改项目文件）' && /claude-eager-tiger\.md/.test(t.title))
    && s8g.tools.some((t) => t.label === '修改 README.md') && !s8g.turnText.includes('claude-eager-tiger.md'),
    JSON.stringify(s8g?.tools));
  check('S8h', '补丁 2：紧邻工具的重复阶段话从过程区隐藏（修改方案草稿 / 修改 README.md 不再以 text 重复出现），正文完整保留',
    Boolean(s8g) && !s8g.stageTexts.includes('修改方案草稿') && !s8g.stageTexts.includes('修改 README.md')
    && s8g.body.includes('方案草稿已整理完，正文总结在这里。'), JSON.stringify({ stageTexts: s8g?.stageTexts, body: s8g?.body?.slice(0, 60) }));
  await shot('S08c-过程阶段话去重与内部计划文件改写.png');
  await shot('F10-过程区工具描述与阶段话不重复.png');

  // ===== S9 运行中 Claude 实时权限审批：允许 / 拒绝 / 停止 =====
  await sendUi('RUNTIME_ALLOW 请写一份结果文件');
  let allowCard = null;
  for (let i = 0; i < 60; i += 1) {
    const card = await page.evaluate(() => {
      const el = document.querySelector('.chat-approval-card[data-origin="runtime"].is-pending');
      if (!el) return null;
      const state = document.querySelector('[data-testid="chat-session-state"]')?.innerText || '';
      return { text: el.innerText.replace(/\s+/g, ' ').trim(), state };
    });
    if (card) { allowCard = card; break; }
    await sleep(250);
  }
  check('S9a', '运行中 Claude 请求 Write → 对话流出现实时审批卡（文案「请求修改文件：…」，无人话术语）', Boolean(allowCard) && allowCard.text.includes('请求修改文件：result-allow.txt') && !/can_use_tool|ExitPlanMode|runtime_edit/.test(allowCard.text), JSON.stringify(allowCard));
  check('S9b', '待拍板时顶栏状态是「等你回」', String(allowCard?.state || '').includes('等你回'), allowCard?.state);
  // 补丁 2：审批卡嵌在正在改文件的 assistant 回合里（过程折叠条正下方、正文上方），不另起独立宽条
  const s9embedPending = await page.evaluate(() => {
    const card = document.querySelector('.chat-approval-card[data-origin="runtime"].is-pending');
    const block = card?.closest('[data-testid="chat-approval-block"]');
    const article = block?.closest('article.s8-turn');
    const col = document.querySelector('.chat-turn-column');
    const timeline = article?.querySelector('[data-testid="chat-turn-timeline"]');
    const cr = block?.getBoundingClientRect();
    const ar = article?.getBoundingClientRect();
    const arStyle = article ? getComputedStyle(article) : null;
    const articleContentLeft = ar && arStyle ? ar.left + parseFloat(arStyle.paddingLeft || '0') : 0;
    const articleContentRight = ar && arStyle ? ar.right - parseFloat(arStyle.paddingRight || '0') : 0;
    return {
      inArticle: Boolean(article),
      directChildOfColumn: Boolean(col && block && block.parentElement === col),
      widthDiff: cr && ar ? Math.max(Math.abs(cr.width - (articleContentRight - articleContentLeft)), Math.abs(cr.left - articleContentLeft)) : 999,
      timelineBeforeApproval: Boolean(timeline && (timeline.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)),
      approvalBlocks: document.querySelectorAll('[data-testid="chat-approval-block"]').length,
      articleApprovalBlocks: article ? article.querySelectorAll('[data-testid="chat-approval-block"]').length : 0,
      blockClass: block?.className || '',
    };
  });
  check('S9g', '补丁 2：挂起审批卡嵌在正在改文件的 assistant 回合内（过程折叠条正下方、左侧与正文对齐同宽，不另起独立横条）',
    s9embedPending.inArticle && !s9embedPending.directChildOfColumn && s9embedPending.widthDiff <= 2.5
    && s9embedPending.timelineBeforeApproval && s9embedPending.approvalBlocks === 1 && s9embedPending.articleApprovalBlocks === 1,
    JSON.stringify(s9embedPending));
  await shot('S09a-运行中审批卡等待允许.png');
  await shot('F2-审批中卡片内嵌回合常显等你回.png');
  const allowBtnText = (await page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first().innerText()).trim();
  await page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first().click();
  await waitIdle(cookie, chatId);
  await sleep(1200);
  const s9afterAllow = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.chat-approval-card')];
    const last = cards[cards.length - 1];
    const text = document.querySelector('[data-testid="chat-messages"]')?.innerText || '';
    return { cardText: last ? last.innerText.replace(/\s+/g, ' ').trim() : '', state: document.querySelector('[data-testid="chat-session-state"]')?.innerText || '', hasDone: text.includes('已按批准写入 result-allow.txt'), hasPendingCard: Boolean(document.querySelector('.chat-approval-card.is-pending')) };
  });
  check('S9c', '点「允许」→ 卡片变已允许、CLI 继续完成，顶栏离开等你回', allowBtnText === '允许' && s9afterAllow.cardText.includes('已允许') && s9afterAllow.hasDone && !s9afterAllow.hasPendingCard && !s9afterAllow.state.includes('等你回'), JSON.stringify(s9afterAllow).slice(0, 260));
  const s9afterEmbed = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.chat-approval-card')];
    const card = cards.find((el) => el.innerText.includes('已允许')) || null;
    const block = card?.closest('[data-testid="chat-approval-block"]');
    const article = block?.closest('article.s8-turn');
    const timeline = article?.querySelector('[data-testid="chat-turn-timeline"]');
    const toolLabel = article?.querySelector('.s8-part-tool .s8-part-tool-label')?.innerText?.trim() || '';
    return {
      hasAllowedCard: Boolean(card),
      inArticle: Boolean(article),
      inlineClass: Boolean(block && block.classList.contains('s8-turn-inline-approval')),
      insideTimeline: Boolean(block && timeline && timeline.contains(block)),
      topLevelCount: document.querySelectorAll('.chat-turn-column > [data-testid="chat-approval-block"]').length,
      blockCount: document.querySelectorAll('[data-testid="chat-approval-block"]').length,
      toolLabel,
    };
  });
  check('S9h', '补丁 2：已允许的审批卡留在该回合过程折叠区（紧跟对应改文件工具行，不再单独占一条消息，无顶层残留卡）',
    s9afterEmbed.hasAllowedCard && s9afterEmbed.inArticle && s9afterEmbed.inlineClass && s9afterEmbed.insideTimeline
    && s9afterEmbed.topLevelCount === 0 && s9afterEmbed.blockCount === 1 && s9afterEmbed.toolLabel.includes('result-allow.txt'),
    JSON.stringify(s9afterEmbed));
  await shot('S09b-允许后CLI继续完成.png');

  // 拒绝
  await sendUi('RUNTIME_DENY 请跑一个删除命令');
  let denyPending = false;
  for (let i = 0; i < 60; i += 1) {
    denyPending = await page.locator('.chat-approval-card[data-origin="runtime"].is-pending').first().isVisible().catch(() => false);
    if (denyPending) break;
    await sleep(250);
  }
  check('S9d', '运行中请求 Bash → 出现「请求运行命令：…」实时审批卡', denyPending && (await page.locator('.chat-approval-card.is-pending').first().innerText()).includes('请求运行命令：rm -rf /tmp/e2e-demo'));
  await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-btn"]').first().click();
  await sleep(400);
  await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-reason"]').first().fill('这次不要删目录');
  await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-submit"]').first().click();
  await waitIdle(cookie, chatId);
  await sleep(1200);
  const s9deny = await page.evaluate(() => {
    const text = document.querySelector('[data-testid="chat-messages"]')?.innerText || '';
    return { text: text.slice(-600), hasStop: text.includes('收到拒绝，已停下不执行'), hasReason: text.includes('这次不要删目录') };
  });
  check('S9e', '点「拒绝」并填理由 → 模型收住不执行，拒绝理由回给模型', s9deny.hasStop && s9deny.hasReason, s9deny.text.replace(/\n/g, ' ').slice(-160));
  await shot('S09c-拒绝后模型收住.png');

  // 停止
  await sendUi('RUNTIME_STOP 跑一个长命令');
  let stopPending = false;
  for (let i = 0; i < 60; i += 1) {
    stopPending = await page.locator('.chat-approval-card[data-origin="runtime"].is-pending').first().isVisible().catch(() => false);
    if (stopPending) break;
    await sleep(250);
  }
  await page.locator('[data-testid="chat-stop"]').click();
  await sleep(2500);
  const s9stop = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.chat-approval-card')];
    const last = cards[cards.length - 1];
    return { text: last ? last.innerText.replace(/\s+/g, ' ').trim() : '', hasPending: Boolean(document.querySelector('.chat-approval-card.is-pending')), state: document.querySelector('[data-testid="chat-session-state"]')?.innerText || '' };
  });
  check('S9f', '审批挂起时点停止 → 卡片变「已取消」，不残留等待卡片、不卡「等你回」', stopPending && s9stop.text.includes('已取消') && !s9stop.hasPending && !s9stop.state.includes('等你回'), JSON.stringify(s9stop).slice(0, 240));
  await shot('S09d-停止后审批卡已取消.png');

  // ===== 补丁 7：CLI 主动撤回同一回合里的一张审批卡，只取消那一张，另一张继续等你回 =====
  await sendUi('RUNTIME_BOTH 同时发两个权限请求');
  let bothTwoPending = false;
  for (let i = 0; i < 90; i += 1) {
    const pendingCount = await page.locator('.chat-approval-card[data-origin="runtime"].is-pending').count().catch(() => 0);
    if (pendingCount >= 2) { bothTwoPending = true; break; }
    await sleep(200);
  }
  let s9cancel = null;
  for (let i = 0; i < 60; i += 1) {
    s9cancel = await page.evaluate(() => {
      const lastArticle = [...document.querySelectorAll('article.s8-turn')].pop();
      const cards = lastArticle ? [...lastArticle.querySelectorAll('.chat-approval-card[data-origin="runtime"]')] : [];
      const pending = cards.filter((el) => el.classList.contains('is-pending'));
      const canceled = cards.filter((el) => el.innerText.includes('已取消'));
      return {
        pendingCount: pending.length,
        canceledCount: canceled.length,
        pendingText: pending[0]?.innerText.replace(/\s+/g, ' ').trim() || '',
        canceledText: canceled[0]?.innerText.replace(/\s+/g, ' ').trim() || '',
        state: document.querySelector('[data-testid="chat-session-state"]')?.innerText || '',
        articleBlocks: lastArticle ? lastArticle.querySelectorAll('[data-testid="chat-approval-block"]').length : 0,
        toolLabels: lastArticle ? [...lastArticle.querySelectorAll('.s8-part-tool-label')].map((el) => el.innerText.trim()) : [],
      };
    }).catch(() => null);
    if (s9cancel && s9cancel.pendingCount === 1 && s9cancel.canceledCount >= 1) break;
    await sleep(250);
  }
  check('S9i', '补丁 7：收到 CLI control_cancel_request 后只把被撤回那张卡改「已取消」并写明原因，另一张仍 pending、顶栏仍「等你回」',
    bothTwoPending && Boolean(s9cancel) && s9cancel.pendingCount === 1 && s9cancel.canceledCount === 1
    && s9cancel.canceledText.includes('已取消') && s9cancel.canceledText.includes('本次工具请求已被取消')
    && s9cancel.pendingText.includes('请求修改文件：keep-one.txt') && s9cancel.state.includes('等你回')
    && s9cancel.articleBlocks === 2 && s9cancel.toolLabels.some((t) => t.includes('keep-one.txt')),
    JSON.stringify({ bothTwoPending, ...s9cancel }).slice(0, 320));
  await shot('S09e-同一回合单张撤回另一张仍待确认.png');
  await page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first().click();
  await waitIdle(cookie, chatId);
  await sleep(1200);
  const s9bothDone = await page.evaluate(() => {
    const lastArticle = [...document.querySelectorAll('article.s8-turn')].pop();
    const cards = lastArticle ? [...lastArticle.querySelectorAll('.chat-approval-card')] : [];
    const text = document.querySelector('[data-testid="chat-messages"]')?.innerText || '';
    return {
      bodyHasDone: text.includes('两条审批：保留那条已允许，另一条已取消未被误伤'),
      pendingCount: document.querySelectorAll('.chat-approval-card.is-pending').length,
      state: document.querySelector('[data-testid="chat-session-state"]')?.innerText || '',
      articleCards: cards.length,
      approvedInArticle: cards.some((el) => el.innerText.includes('已允许')),
      canceledInArticle: cards.some((el) => el.innerText.includes('已取消')),
      inlineInsideTimeline: lastArticle ? Boolean(lastArticle.querySelector('[data-testid="chat-turn-timeline"] .s8-turn-inline-approval')) : false,
    };
  });
  check('S9j', '补丁 7：允许剩下的那张后同一轮收尾完成；两张裁决卡都留在同一回合过程区（一已允许一已取消），无 pending 残留',
    s9bothDone.bodyHasDone && s9bothDone.pendingCount === 0 && !s9bothDone.state.includes('等你回') && s9bothDone.articleCards === 2
    && s9bothDone.approvedInArticle && s9bothDone.canceledInArticle && s9bothDone.inlineInsideTimeline, JSON.stringify(s9bothDone));
  await shot('S09f-单张撤回后允许剩余卡并完成.png');

  // ===== 补丁 2：假 CLI 同一轮两次审批都允许 → 主消息流干净（正文/交付卡之间无漂浮审批卡），展开过程可见两张批准记录挂在各自工具下 =====
  await sendUi('RUNTIME_TWO 同一轮两次审批都允许');
  let twoPendingSeen = false;
  for (let i = 0; i < 90; i += 1) {
    const pendingCount = await page.locator('.chat-approval-card[data-origin="runtime"].is-pending').count().catch(() => 0);
    if (pendingCount >= 2) { twoPendingSeen = true; break; }
    await sleep(200);
  }
  for (let step = 0; step < 2; step += 1) {
    const pendingBtn = page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first();
    if (await pendingBtn.count()) await pendingBtn.click();
    await sleep(700);
  }
  await waitIdle(cookie, chatId);
  await sleep(1600);
  const s9two = await page.evaluate(() => {
    const turns = [...document.querySelectorAll('article.s8-turn')];
    const turn = turns[turns.length - 1];
    const col = document.querySelector('.chat-turn-column');
    const deliveryCards = [...document.querySelectorAll('[data-testid="chat-delivery-block"]')];
    const delivery = deliveryCards[deliveryCards.length - 1];
    const toggle = turn?.querySelector('.codex-ui-activity-timeline__toggle');
    if (toggle && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    const inlineBlocks = turn ? [...turn.querySelectorAll('.s8-turn-inline-approval')] : [];
    const timeline = turn?.querySelector('[data-testid="chat-turn-timeline"]');
    return {
      hasFinalText: Boolean(turn && (turn.querySelector('.s8-turn-body')?.innerText || '').includes('两条审批都允许，two-a.txt 和 two-b.txt 都写好了。')),
      turnInlineBlocks: inlineBlocks.length,
      inlineInsideTimeline: timeline ? inlineBlocks.filter((el) => timeline.contains(el)).length : 0,
      inlineTexts: inlineBlocks.map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
      previousToolLabels: inlineBlocks.map((el) => el.previousElementSibling?.querySelector?.('.s8-part-tool-label')?.innerText?.trim() || el.previousElementSibling?.innerText?.replace(/\s+/g, ' ').trim() || ''),
      topLevelApprovalBlocks: document.querySelectorAll('.chat-turn-column > [data-testid="chat-approval-block"]').length,
      pendingCount: document.querySelectorAll('.chat-approval-card.is-pending').length,
      headState: document.querySelector('[data-testid="chat-session-state"]')?.innerText || '',
      deliveryAfterTurn: Boolean(delivery && turn && (turn.compareDocumentPosition(delivery) & Node.DOCUMENT_POSITION_FOLLOWING)),
      hasDeliveryCard: Boolean(delivery),
      turnApprovalCards: turn ? turn.querySelectorAll('[data-testid="chat-approval-block"]').length : 0,
    };
  });
  check('S9k', '补丁 2：同一轮两次审批都允许 → 最终正文正常，主消息流无漂浮独立审批卡（顶层为 0），两张裁决卡只在该回合过程区内',
    twoPendingSeen && s9two.hasFinalText && s9two.turnInlineBlocks === 2 && s9two.inlineInsideTimeline === 2 && s9two.turnApprovalCards === 2
    && s9two.topLevelApprovalBlocks === 0 && s9two.pendingCount === 0 && !s9two.headState.includes('等你回')
    && s9two.inlineTexts.every((t) => t.includes('已允许')) && s9two.hasDeliveryCard && s9two.deliveryAfterTurn, JSON.stringify(s9two).slice(0, 360));
  check('S9l', '补丁 2：展开过程，两张「已允许」分别紧跟各自工具行下方（Write two-a.txt / Bash echo beta > two-b.txt）',
    s9two.turnInlineBlocks === 2
    && s9two.previousToolLabels.some((t) => t.includes('修改 two-a.txt'))
    && s9two.previousToolLabels.some((t) => t.includes('two-b.txt')), JSON.stringify(s9two.previousToolLabels));
  await shot('F3-审批完成后主消息流只有干净正文与交付卡.png');
  await shot('F4-展开过程可见两张批准记录分别挂在对应命令下方.png');

  // ===== S10 多成员权限下拉 + 非 Claude 引擎模型下拉诚实禁用 =====
  const multi = await api(cookie, 'POST', '/api/v1/chat/conversations', {
    title: '多成员权限会话',
    mode: 'group',
    members: [
      { harness: 'claude', name: '写手', workdir: managedRoot, permission: 'workspace' },
      { harness: 'claude', name: '复核员', workdir: managedRoot, permission: 'read-only' },
    ],
  });
  const multiId = multi.json?.data?.id;
  await page.goto(`${BASE}/tasks/${encodeURIComponent(multiId)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
  await sleep(1200);
  const permSwitches = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="chat-permission-switch"]')].map((el) => ({ id: el.getAttribute('data-testid'), value: el.value, disabled: el.disabled })));
  check('S10a', '多 Claude 成员会话：输入条铺开列出每位 CLI 成员各自的权限下拉（≥2 个）', Boolean(multiId) && permSwitches.length >= 2 && permSwitches.some((s) => s.id === 'chat-permission-switch-写手') && permSwitches.some((s) => s.id === 'chat-permission-switch-复核员'), JSON.stringify(permSwitches));
  await shot('S10a-多成员权限下拉铺开.png');
  await page.locator('[data-testid="chat-permission-switch-复核员"]').selectOption('workspace');
  await sleep(1200);
  const multiAfter = await getConv(cookie, multiId);
  const permMap = Object.fromEntries((multiAfter?.members ?? []).map((m) => [m.name, m.permission]));
  const permAfterUi = await page.evaluate(() => ({ a: document.querySelector('[data-testid="chat-permission-switch-写手"]')?.value, b: document.querySelector('[data-testid="chat-permission-switch-复核员"]')?.value }));
  check('S10b', '改其中一位成员的权限档位只更新那一位（另一位不受影响）', permMap['复核员'] === 'workspace' && permMap['写手'] === 'workspace' && permAfterUi.a === 'workspace' && permAfterUi.b === 'workspace', JSON.stringify({ permMap, permAfterUi }));
  await page.locator('[data-testid="chat-permission-switch-写手"]').selectOption('read-only');
  await sleep(1000);
  const multiAfter2 = await getConv(cookie, multiId);
  const permMap2 = Object.fromEntries((multiAfter2?.members ?? []).map((m) => [m.name, m.permission]));
  check('S10c', '再把写手改回只读，复核员保持可改工作区', permMap2['写手'] === 'read-only' && permMap2['复核员'] === 'workspace', JSON.stringify(permMap2));
  // 抽屉里「成员与过程」也有每人权限下拉（inspector-perm-<name>）
  await page.locator('[data-testid="work-detail-toggle"]').click();
  await page.waitForSelector('[data-testid="wsx-drawer"]', { timeout: 10000 });
  await page.locator('[data-drawer-tab="members"]').click();
  await sleep(900);
  const inspPerms = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="inspector-perm-"]')].map((el) => el.getAttribute('data-testid')));
  check('S10d', '右栏「成员与过程」同样给每位 CLI 成员独立的 inspector-perm 下拉', inspPerms.includes('inspector-perm-写手') && inspPerms.includes('inspector-perm-复核员'), JSON.stringify(inspPerms));
  await shot('S10b-右栏成员与过程每人权限下拉.png');

  // 非 Claude 引擎：Codex 成员
  const codexBot = await api(cookie, 'POST', '/api/v1/chat/agents', { name: 'Codex助手', harness: 'codex', workdir: managedRoot, permission: 'read-only', prompt: '负责 codex' });
  let codexChatId = '';
  if (codexBot.status === 201 && codexBot.json?.data?.id) {
    const codexConv = await api(cookie, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: 'Codex 单成员会话', members: [{ bot_id: codexBot.json.data.id }] });
    codexChatId = codexConv.json?.data?.id || '';
  }
  if (codexChatId) {
    await page.goto(`${BASE}/tasks/${encodeURIComponent(codexChatId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="chat-input"]', { timeout: 25000 });
    await sleep(1000);
    const codexModel = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-model-switch"]');
      if (!el) return null;
      const label = el.closest('label');
      return { disabled: el.disabled, text: el.innerText.trim(), title: (label?.getAttribute('title') || el.getAttribute('aria-label') || ''), option: el.options?.[0]?.textContent || '' };
    });
    check('S10e', '非 Claude 引擎（Codex）同位置显示禁用的模型下拉，并如实说明原因（含 Claude / 本机配置）', Boolean(codexModel) && codexModel.disabled === true && /Codex/i.test(codexModel.option) && /Claude|本机/.test(codexModel.title), JSON.stringify(codexModel));
    await shot('S10c-非Claude引擎模型下拉诚实禁用.png');
  } else {
    check('S10e', '非 Claude 引擎（Codex）成员会话创建（隔离环境缺 codex 假引擎时失败，见日志）', false, `agentStatus=${codexBot.status} ${codexBot.json?.error?.code || ''}`);
  }

  check('Z1', '正式库未被写入（SHA256 与开工一致）', sha256File(PROD_DB) === prodHashBefore, prodHashBefore);
  check('Z2', '全流程 pageerror 为 0', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
} catch (err) {
  console.error('EXCEPTION:', err?.stack || err);
  console.error('SERVER LOG TAIL:', serverLogs.slice(-2500));
  results.push({ id: 'EX', name: '脚本异常', pass: false, detail: String(err?.stack || err?.message || err).slice(0, 800) });
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  await stopServer();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

const passed = results.filter((r) => r.pass).length;
fs.writeFileSync(path.join(LOG_DIR, 'e2e-workbuddy-closure.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2), 'utf8');
console.log(`\nworkbuddy-closure-e2e: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exitCode = 1;