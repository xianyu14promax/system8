import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';
import { runAgentTurn } from '../src/agent-runtime.mjs';

/**
 * WorkBuddy 对标收口 · 后端专项（隔离库 + 串行）：
 * - chat_mode 三态持久化 / 非法值 400 / workspace chat 创建带 chat_mode
 * - skill_refs 严格校验（格式错 400 / 不存在或无权限 403）
 * - 未 @ 提问不注入隐式知识库、不产生来源
 * - 本机 Claude CLI 实时权限审批：允许 / 拒绝 / plan ExitPlanMode / 停止 / 进程异常退出 / 超时 / 迟到点击不幽灵执行
 * - 多成员权限档逐个 PATCH
 * - runAgentTurn 各 chat_mode × 权限档的 claude argv 断言（permission-mode / disallowedTools / 实时审批参数）
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = process.env.CAPCLOUD_DATA_DIR;
const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wb-allowed-'));
const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wb-bin-'));
const fakeLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's8-wb-log-')), 'fake-cli.log');

fs.writeFileSync(path.join(allowedDir, 'readme.txt'), '收口测试目录\n', 'utf8');

const fakeCliScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeCliScript, `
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
if (isSdk) {
  prompt = await readPrompt();
} else {
  // 非实时审批通道：stdin 是一次性纯文本，读到 EOF 为止（不按行等换行符）
  prompt = await new Promise((resolve) => {
    let raw = '';
    process.stdin.on('data', (chunk) => { raw += chunk.toString(); });
    process.stdin.on('end', () => resolve(raw));
  });
}
if (logFile) { try { fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), kind: 'prompt', prompt }) + '\\n'); } catch {} }
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
emit({ type: 'system', subtype: 'init', session_id: 'fake-rt-1' });

async function askWith(requestId, toolName, input, toolUseId = '') {
  const pending = new Promise((resolve) => controlResponses.set(requestId, resolve));
  emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: toolUseId } });
  return pending;
}
async function ask(toolName, input) {
  const suffix = Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  return askWith('req_fake_' + suffix, toolName, input, 'tool_fake_' + suffix);
}

let text = '假 CLI 完成：已处理当前消息。';
if (prompt.includes('CRAFT_AUTO_DELIVER') || prompt.includes('ASK_AUTO_DELIVER') || prompt.includes('PLAN_AUTO_DELIVER')) {
  const fname = prompt.includes('ASK_AUTO_DELIVER') ? 'ask-auto.txt' : (prompt.includes('PLAN_AUTO_DELIVER') ? 'plan-auto.txt' : 'craft-auto.txt');
  try {
    const abs = path.join(process.cwd(), fname);
    fs.writeFileSync(abs, 'probe\\n', 'utf8');
    if (logFile) fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), kind: 'file', name: fname, path: abs }) + '\\n');
  } catch { /* ignore */ }
  text = '写了一个探针文件 ' + fname;
} else if (prompt.includes('RUNTIME_ALLOW')) {
  const resp = await ask('Write', { file_path: 'result-allow.txt', content: 'ok' });
  text = resp.behavior === 'allow' ? '已按批准写入 result-allow.txt。' : ('写入被拒绝：' + (resp.message || ''));
} else if (prompt.includes('RUNTIME_DENY')) {
  const resp = await ask('Bash', { command: 'rm -rf /tmp/demo-only' });
  text = resp.behavior === 'deny' ? ('收到拒绝，已停下不执行：' + (resp.message || '')) : '意外被允许了。';
} else if (prompt.includes('RUNTIME_STOP')) {
  await ask('Bash', { command: 'sleep 99' });
  text = '停止后不该走到这里';
} else if (prompt.includes('RUNTIME_EXIT')) {
  emit({ type: 'control_request', request_id: 'req_fake_exit', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'x.txt', content: 'x' } } });
  await sleep(200);
  process.exit(2);
} else if (prompt.includes('RUNTIME_TIMEOUT')) {
  const resp = await ask('Bash', { command: 'echo timeout-demo' });
  text = resp.behavior === 'deny' ? ('收到超时取消，未执行该命令：' + (resp.message || '')) : '意外被允许了。';
} else if (prompt.includes('RUNTIME_BOTH')) {
  const tag = Date.now();
  const keepReq = 'req_keep_' + tag;
  const cancelReq = 'req_cancel_' + tag;
  const pKeep = askWith(keepReq, 'Write', { file_path: 'keep-one.txt', content: 'ok' }, 'tool_keep_' + tag);
  const pCancel = askWith(cancelReq, 'Bash', { command: 'sleep 30' }, 'tool_cancel_' + tag);
  await sleep(600);
  emit({ type: 'control_cancel_request', request_id: cancelReq });
  const [keepResp, cancelResp] = await Promise.all([pKeep, pCancel]);
  text = keepResp.behavior === 'allow' && cancelResp.behavior === 'deny'
    ? '两条审批：保留那条已允许，另一条已取消未被误伤'
    : ('审批结果异常：' + JSON.stringify({ keep: keepResp.behavior, cancel: cancelResp.behavior }));
} else if (prompt.includes('PLAN_MODE_EXIT')) {
  const resp = await ask('ExitPlanMode', { plan: '先盘点再修改' });
  text = resp.behavior === 'allow' ? '已按方案开始执行。' : ('方案未获批准：' + (resp.message || ''));
}
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
emit({ type: 'result', result: text, session_id: 'fake-rt-1', usage: { input_tokens: 10, output_tokens: 6 } });
process.exit(0);
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeCliScript}" %*\r\n`, 'utf8');
// 非 Claude 引擎探针：只记录 argv，stdout 输出空结果即可
fs.writeFileSync(path.join(fakeBinDir, 'codex.cmd'), `@echo off\r\necho %* >> "${fakeLog.replace(/\\/g, '\\\\')}"\r\necho {}\r\n`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'opencode.cmd'), `@echo off\r\necho %* >> "${fakeLog.replace(/\\/g, '\\\\')}"\r\necho {}\r\n`, 'utf8');

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${String(detail).slice(0, 220)}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function readArgsLog() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split('\n').filter((line) => line.trim().startsWith('{')).map((line) => JSON.parse(line));
  } catch { return []; }
}
function readPromptLog() {
  return readArgsLog().filter((row) => row && row.kind === 'prompt').map((row) => String(row.prompt || ''));
}
function clearArgsLog() { try { fs.writeFileSync(fakeLog, ''); } catch { /* ignore */ } }

// ---------- A. 进程内 argv 断言（claude 各 chat_mode × 权限档） ----------
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = allowedDir;
const basePath = process.env.PATH || '';
process.env.PATH = `${fakeBinDir}${path.delimiter}${basePath}`;
process.env.FAKE_CLI_LOG = fakeLog;

async function argvOf(opts) {
  clearArgsLog();
  await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'ARGV_PROBE', ...opts });
  const rows = readArgsLog().filter((row) => Array.isArray(row.args));
  const row = rows[rows.length - 1];
  return row ? row.args : [];
}
const hasPair = (args, a, b) => { const i = args.indexOf(a); return i >= 0 && args[i + 1] === b; };

const argvCraftWs = await argvOf({ permission: 'workspace', chatMode: 'craft', onPermissionRequest: async () => ({ behavior: 'allow' }) });
check('craft + workspace → --permission-mode acceptEdits 且不禁写入工具', hasPair(argvCraftWs, '--permission-mode', 'acceptEdits') && !argvCraftWs.includes('--disallowedTools'), argvCraftWs.join(' '));
check('实时审批参数齐全：stream-json 输入 + host + stdio', argvCraftWs.includes('--input-format') && argvCraftWs.includes('stream-json') && hasPair(argvCraftWs, '--permission-prompts', 'host') && hasPair(argvCraftWs, '--permission-prompt-tool', 'stdio'), argvCraftWs.join(' '));

const argvCraftRo = await argvOf({ permission: 'read-only', chatMode: 'craft', onPermissionRequest: async () => ({ behavior: 'allow' }) });
{
  const i = argvCraftRo.indexOf('--disallowedTools');
  const after = i >= 0 ? argvCraftRo.slice(i + 1, argvCraftRo.findIndex((a, idx) => idx > i && a.startsWith('--'))) : [];
  check('craft + read-only → manual（不借用 plan）+ 禁 Edit/Write/NotebookEdit/PowerShell，不禁 Bash', hasPair(argvCraftRo, '--permission-mode', 'manual') && after.includes('Edit') && after.includes('Write') && after.includes('NotebookEdit') && after.includes('PowerShell') && !after.includes('Bash'), after.join(','));
}
const argvAsk = await argvOf({ permission: 'workspace', chatMode: 'ask', onPermissionRequest: async () => ({ behavior: 'allow' }) });
{
  const i = argvAsk.indexOf('--disallowedTools');
  const tail = i >= 0 ? argvAsk.slice(i + 1) : [];
  check('ask → manual + 禁 Bash/Edit/Write/NotebookEdit/PowerShell', hasPair(argvAsk, '--permission-mode', 'manual') && ['Bash', 'Edit', 'Write', 'NotebookEdit', 'PowerShell'].every((t) => tail.includes(t)), tail.join(','));
}
const argvPlan = await argvOf({ permission: 'workspace', chatMode: 'plan', onPermissionRequest: async () => ({ behavior: 'allow' }), prompt: 'PLAN_MODE_EXIT 出方案' });
check('plan → --permission-mode plan（走 CLI 原生规划，ExitPlanMode 回来问人）', hasPair(argvPlan, '--permission-mode', 'plan'), argvPlan.join(' '));
const argvNoPerm = await argvOf({ permission: 'read-only', chatMode: 'craft' });
check('未传 onPermissionRequest 时保留 --permission-prompts none 且不挂 stream-json', hasPair(argvNoPerm, '--permission-prompts', 'none') && !argvNoPerm.includes('--permission-prompt-tool'), argvNoPerm.join(' '));

delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;

// ---------- B. 起隔离服务跑 HTTP 流程 ----------
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ['--max-old-space-size=384', 'src/server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    CAPCLOUD_PORT: String(PORT),
    CAPCLOUD_DATA_DIR: tmp,
    CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
    CAPCLOUD_AGENT_WORKDIR_ROOTS: allowedDir,
    CAPCLOUD_CHAT_WORKDIR_ROOT: allowedDir,
    CAPCLOUD_PERMISSION_TIMEOUT_MS: '6000',
    PATH: `${fakeBinDir}${path.delimiter}${basePath}`,
    FAKE_CLI_LOG: fakeLog,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('server did not become healthy');
}
async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0];
}
async function http(cookie, method, p, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, json };
}
function startStream(cookie, chatId, body) {
  return fetch(`${BASE}/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream', cookie },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, textPromise: r.text() }));
}
async function getConv(cookie, chatId) {
  const r = await http(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`);
  return r.json?.data || null;
}
async function waitApproval(cookie, chatId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const conv = await getConv(cookie, chatId);
    const msg = (conv?.messages ?? []).find((m) => m.role === 'notice' && m.meta?.kind === 'approval' && m.meta?.status === 'pending');
    if (msg) return { conv, msg };
    await sleep(120);
  }
  return { conv: await getConv(cookie, chatId), msg: null };
}
async function waitIdle(cookie, chatId, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    const data = await getConv(cookie, chatId);
    const streaming = (data?.messages ?? []).some((m) => m.status === 'streaming');
    const pendingApproval = (data?.approvals ?? []).some((a) => (a.status || '') === 'pending');
    if (data && !streaming && !pendingApproval && data.session_state !== 'working' && data.session_state !== 'needs_input') {
      quiet += 1;
      if (quiet >= 2) return data;
    } else quiet = 0;
    await sleep(150);
  }
  return getConv(cookie, chatId);
}
function approvalMessage(conv, approvalId) {
  return (conv?.messages ?? []).find((m) => m.role === 'notice' && m.meta?.kind === 'approval' && m.meta?.approval_id === approvalId) || null;
}

try {
  await waitHealth();
  const alice = await login(demoToken('alice'));

  const bot1 = await http(alice, 'POST', '/api/v1/chat/agents', { name: '运行时写手', harness: 'claude', workdir: allowedDir, permission: 'workspace', prompt: '负责执行' });
  const bot2 = await http(alice, 'POST', '/api/v1/chat/agents', { name: '运行时复核', harness: 'claude', workdir: allowedDir, permission: 'read-only', prompt: '负责复核' });
  const botWriter = bot1.json?.data?.id;
  const botReviewer = bot2.json?.data?.id;
  check('假 Claude CLI 被探测并登记成两个 Agent', bot1.status === 201 && bot2.status === 201 && Boolean(botWriter && botReviewer), `${bot1.status}/${bot2.status} ${bot1.json?.error?.code || ''}`);

  // ---------- chat_mode ----------
  const convRes = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '模式与技能', mode: 'single', members: [{ bot_id: botWriter }] });
  const chatId = convRes.json?.data?.id;
  check('新建会话默认 chat_mode=craft', convRes.status === 201 && convRes.json?.data?.chat_mode === 'craft', `${convRes.status} ${convRes.json?.data?.chat_mode}`);
  const patchPlan = await http(alice, 'PATCH', `/api/v1/chat/conversations/${chatId}`, { chat_mode: 'plan' });
  check('PATCH chat_mode=plan 成功并返回中文标签', patchPlan.status === 200 && patchPlan.json?.data?.chat_mode === 'plan' && Boolean(patchPlan.json?.data?.chat_mode_label), `${patchPlan.status} ${patchPlan.json?.data?.chat_mode_label}`);
  const patchAsk = await http(alice, 'PATCH', `/api/v1/chat/conversations/${chatId}`, { chat_mode: 'ask' });
  const afterAsk = await getConv(alice, chatId);
  check('PATCH chat_mode=ask 持久化到详情', patchAsk.status === 200 && afterAsk?.chat_mode === 'ask', `${afterAsk?.chat_mode}`);
  const patchBad = await http(alice, 'PATCH', `/api/v1/chat/conversations/${chatId}`, { chat_mode: 'yolo' });
  check('非法 chat_mode 返回 400 CHAT_MODE_INVALID', patchBad.status === 400 && patchBad.json?.error?.code === 'CHAT_MODE_INVALID', `${patchBad.status} ${patchBad.json?.error?.code}`);
  await http(alice, 'PATCH', `/api/v1/chat/conversations/${chatId}`, { chat_mode: 'craft' });

  const wsRes = await http(alice, 'POST', '/api/v1/workspaces', { title: '收口工作', goal: '验证 workspace chat_mode', visibility: 'private' });
  const wsId = wsRes.json?.data?.id;
  const wsChatRes = await http(alice, 'POST', `/api/v1/workspaces/${wsId}/chats`, { title: '方案会话', relation: 'branch', chat_mode: 'plan', members: [{ bot_id: botWriter }] });
  const wsChatId = wsChatRes.json?.data?.chat_id;
  const wsChatDetail = wsChatId ? await getConv(alice, wsChatId) : null;
  check('workspace 下新建会话可带 chat_mode=plan 并落库', wsChatRes.status === 201 && wsChatDetail?.chat_mode === 'plan', `${wsChatRes.status} ${wsChatDetail?.chat_mode}`);
  // 补丁 1：工作会话只在 craft 模式注入【交付要求】，plan 模式绝不注入
  clearArgsLog();
  const planProbeStream = await startStream(alice, wsChatId, { content: 'PROMPT_PROBE 方案模式探针' });
  await planProbeStream.textPromise;
  await waitIdle(alice, wsChatId);
  const planProbePrompt = readPromptLog().pop() || '';
  check('工作会话 plan 模式：prompt 不含【交付要求】（不诱导写文件）', planProbePrompt.length > 0 && !planProbePrompt.includes('【交付要求】'), planProbePrompt.slice(-160));
  await http(alice, 'PATCH', `/api/v1/chat/conversations/${wsChatId}`, { chat_mode: 'craft' });
  clearArgsLog();
  const craftProbeStream = await startStream(alice, wsChatId, { content: 'PROMPT_PROBE 干活模式探针' });
  await craftProbeStream.textPromise;
  await waitIdle(alice, wsChatId);
  const craftProbePrompt = readPromptLog().pop() || '';
  check('工作会话 craft 模式：prompt 正常带【交付要求】', craftProbePrompt.includes('【交付要求】'), craftProbePrompt.slice(-160));
  await http(alice, 'PATCH', `/api/v1/chat/conversations/${wsChatId}`, { chat_mode: 'plan' });

  // 补丁 1 完整验收：假 CLI 真写文件 diff，craft 自动登记交付；ask / plan 绝不自动登记
  const autoProbe = async (chatMode) => {
    const conv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: `自动交付-${chatMode}`, mode: 'single', members: [{ bot_id: botWriter }] });
    const cid = conv.json?.data?.id;
    if (chatMode !== 'craft') await http(alice, 'PATCH', `/api/v1/chat/conversations/${cid}`, { chat_mode: chatMode });
    clearArgsLog();
    const marker = chatMode === 'ask' ? 'ASK_AUTO_DELIVER' : (chatMode === 'plan' ? 'PLAN_AUTO_DELIVER' : 'CRAFT_AUTO_DELIVER');
    const st = await startStream(alice, cid, { content: `${marker} 写一个探针文件` });
    await st.textPromise;
    const after = await waitIdle(alice, cid);
    const promptText = readPromptLog().pop() || '';
    const notices = (after?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery');
    const wrote = readArgsLog().filter((row) => row && row.kind === 'file');
    return { cid, promptText, notices, wrote };
  };
  const craftAuto = await autoProbe('craft');
  check('补丁 1：craft 写文件 → prompt 含【交付要求】，且自动产生 kind=delivery 交付消息（旧行为回归保护）',
    craftAuto.promptText.includes('【交付要求】') && craftAuto.wrote.length > 0 && craftAuto.notices.length >= 1,
    `promptReq=${craftAuto.promptText.includes('【交付要求】')} wrote=${craftAuto.wrote.length} notice=${craftAuto.notices.length}`);
  const askAuto = await autoProbe('ask');
  check('补丁 1：ask 只聊一聊 → prompt 不含【交付要求】/「登记为交付」；假 CLI 真写了文件也没有 delivery 交付消息',
    askAuto.wrote.length > 0 && !askAuto.promptText.includes('【交付要求】') && !askAuto.promptText.includes('登记为交付') && askAuto.notices.length === 0,
    `wrote=${askAuto.wrote.length} req=${askAuto.promptText.includes('【交付要求】')} word=${askAuto.promptText.includes('登记为交付')} notice=${askAuto.notices.length}`);
  const planAuto = await autoProbe('plan');
  check('补丁 1：plan 先出方案 → prompt 不含【交付要求】；假 CLI 真写了文件也没有 delivery 交付消息',
    planAuto.wrote.length > 0 && !planAuto.promptText.includes('【交付要求】') && planAuto.notices.length === 0,
    `wrote=${planAuto.wrote.length} req=${planAuto.promptText.includes('【交付要求】')} notice=${planAuto.notices.length}`);

  // ---------- skill_refs 严格校验 ----------
  const skillBadFormat = await http(alice, 'POST', `/api/v1/chat/conversations/${chatId}/messages`, { content: '技能测试', skill_refs: ['随便写一个'], stream: false });
  check('skill_refs 格式不对 → 400 CHAT_SKILL_REF_INVALID', skillBadFormat.status === 400 && skillBadFormat.json?.error?.code === 'CHAT_SKILL_REF_INVALID', `${skillBadFormat.status} ${skillBadFormat.json?.error?.code}`);
  const skillMissingName = await http(alice, 'POST', `/api/v1/chat/conversations/${chatId}/messages`, { content: '技能测试', skill_refs: ['skill:only-capability'], stream: false });
  check('skill:<cap> 缺技能名 → 400 CHAT_SKILL_REF_INVALID', skillMissingName.status === 400 && skillMissingName.json?.error?.code === 'CHAT_SKILL_REF_INVALID', `${skillMissingName.status} ${skillMissingName.json?.error?.code}`);
  const skillForbidden = await http(alice, 'POST', `/api/v1/chat/conversations/${chatId}/messages`, { content: '技能测试', skill_refs: ['skill:no-such-capability/whatever'], stream: false });
  check('不存在 / 无权限的技能 → 403 CHAT_SKILL_FORBIDDEN', skillForbidden.status === 403 && skillForbidden.json?.error?.code === 'CHAT_SKILL_FORBIDDEN', `${skillForbidden.status} ${skillForbidden.json?.error?.code}`);

  // ---------- 未 @ 提问不产生来源行 ----------
  const plainSend = await startStream(alice, chatId, { content: '普通提问：不用查资料，直接回一句' });
  await plainSend.textPromise;
  const plainConv = await waitIdle(alice, chatId);
  const plainAssistant = [...(plainConv?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  check('未 @ 提问：assistant 消息不带 sources.knowledge_doc_ids（界面不会出现来源行）', plainSend.status === 200 && plainAssistant?.status === 'done' && !(plainAssistant?.meta?.sources), JSON.stringify(plainAssistant?.meta ?? {}).slice(0, 160));
  check('普通回合会话状态回到 idle（不残留等你回 / 正在干）', plainConv?.session_state === 'idle', plainConv?.session_state);

  // ---------- 实时权限审批：允许 ----------
  const allowConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-允许', mode: 'single', members: [{ bot_id: botWriter }] });
  const allowChatId = allowConv.json?.data?.id;
  const allowStream = await startStream(alice, allowChatId, { content: 'RUNTIME_ALLOW 请写文件' });
  const allowPending = await waitApproval(alice, allowChatId);
  check('运行中 Claude 请求 Write → 出现待确认审批卡（origin=runtime）', allowPending.msg?.meta?.origin === 'runtime' && allowPending.msg?.meta?.status === 'pending', JSON.stringify(allowPending.msg?.meta ?? {}).slice(0, 180));
  check('审批卡文案是人话「请求修改文件：…」，不出现工具内部名', String(allowPending.msg?.content || '').includes('请求修改文件：') && !/can_use_tool|ExitPlanMode|Write/.test(String(allowPending.msg?.content || '')), allowPending.msg?.content);
  check('等待拍板时顶栏状态是 needs_input（等你回），不是 working', allowPending.conv?.session_state === 'needs_input', allowPending.conv?.session_state);
  const allowId = allowPending.msg?.meta?.approval_id || '';
  const allowDecide = await http(alice, 'POST', `/api/v1/chat/approvals/${allowId}/decide`, { decision: 'approve' });
  await allowStream.textPromise;
  const allowAfter = await waitIdle(alice, allowChatId);
  const allowAssistant = [...(allowAfter?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
  check('允许后同一个 CLI 继续执行完成（没有另起一轮、没有伪造用户发言）', allowDecide.status === 200 && allowAssistant?.status === 'done' && String(allowAssistant?.content || '').includes('已按批准写入'), `${allowAssistant?.status} ${allowAssistant?.content}`);
  check('允许后审批卡变「已允许」，会话退出 needs_input', approvalMessage(allowAfter, allowId)?.meta?.status === 'approved' && allowAfter.session_state !== 'needs_input', `${approvalMessage(allowAfter, allowId)?.meta?.status}/${allowAfter.session_state}`);
  const allowUserMsgs = (allowAfter?.messages ?? []).filter((m) => m.role === 'user');
  check('允许流程只保留 1 条用户消息（未伪造裁决发言）', allowUserMsgs.length === 1, allowUserMsgs.length);

  // ---------- 实时权限审批：拒绝 ----------
  const denyConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-拒绝', mode: 'single', members: [{ bot_id: botWriter }] });
  const denyChatId = denyConv.json?.data?.id;
  const denyStream = await startStream(alice, denyChatId, { content: 'RUNTIME_DENY 请跑命令' });
  const denyPending = await waitApproval(alice, denyChatId);
  check('运行中 Claude 请求 Bash → 文案「请求运行命令：rm -rf /tmp/demo-only」', String(denyPending.msg?.content || '') === '请求运行命令：rm -rf /tmp/demo-only', denyPending.msg?.content);
  const denyId = denyPending.msg?.meta?.approval_id || '';
  await http(alice, 'POST', `/api/v1/chat/approvals/${denyId}/decide`, { decision: 'reject', reason: '这次不要删目录' });
  await denyStream.textPromise;
  const denyAfter = await waitIdle(alice, denyChatId);
  const denyAssistant = [...(denyAfter?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
  check('拒绝后模型收住不执行，且把拒绝理由回给模型', denyAssistant?.status === 'done' && String(denyAssistant?.content || '').includes('收到拒绝，已停下不执行') && String(denyAssistant?.content || '').includes('这次不要删目录'), denyAssistant?.content);
  check('拒绝后审批卡变「已拒绝」并记录理由', approvalMessage(denyAfter, denyId)?.meta?.status === 'rejected' && String(approvalMessage(denyAfter, denyId)?.meta?.decision_reason || '').includes('这次不要删目录'), approvalMessage(denyAfter, denyId)?.meta?.status);

  // ---------- 实时权限审批：plan 模式 ExitPlanMode ----------
  const planConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-方案', mode: 'single', members: [{ bot_id: botWriter }] });
  const planChatId = planConv.json?.data?.id;
  await http(alice, 'PATCH', `/api/v1/chat/conversations/${planChatId}`, { chat_mode: 'plan' });
  const planStream = await startStream(alice, planChatId, { content: 'PLAN_MODE_EXIT 先出方案' });
  const planPending = await waitApproval(alice, planChatId);
  check('plan 模式 ExitPlanMode → 文案「方案已写好，请求开始执行（通过后将继续干活）」', String(planPending.msg?.content || '').includes('方案已写好，请求开始执行') && planPending.msg?.meta?.action_kind === 'runtime_exit_plan', `${planPending.msg?.content} | ${planPending.msg?.meta?.action_kind}`);
  const planApprId = planPending.msg?.meta?.approval_id || '';
  await http(alice, 'POST', `/api/v1/chat/approvals/${planApprId}/decide`, { decision: 'approve' });
  await planStream.textPromise;
  const planAfter = await waitIdle(alice, planChatId);
  const planAssistant = [...(planAfter?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
  check('方案审批通过后 CLI 继续执行', planAssistant?.status === 'done' && String(planAssistant?.content || '').includes('已按方案开始执行'), planAssistant?.content);

  // ---------- 停止：挂起审批变已取消，不卡等你回 ----------
  const stopConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-停止', mode: 'single', members: [{ bot_id: botWriter }] });
  const stopChatId = stopConv.json?.data?.id;
  const stopStream = await startStream(alice, stopChatId, { content: 'RUNTIME_STOP 跑个长命令' });
  const stopPending = await waitApproval(alice, stopChatId);
  const stopId = stopPending.msg?.meta?.approval_id || '';
  await http(alice, 'POST', `/api/v1/chat/conversations/${stopChatId}/stop`, {});
  await stopStream.textPromise.catch(() => '');
  const stopAfter = await waitIdle(alice, stopChatId);
  const stopAppr = approvalMessage(stopAfter, stopId);
  check('停止后审批卡变「已取消」并写明原因，session_state 不再 needs_input', stopAppr?.meta?.status === 'canceled' && String(stopAppr?.meta?.decision_reason || '').includes('用户已停止本轮任务') && stopAfter.session_state !== 'needs_input', `${stopAppr?.meta?.status}/${stopAppr?.meta?.decision_reason}/${stopAfter.session_state}`);

  // ---------- 进程异常退出 ----------
  const exitConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-退出', mode: 'single', members: [{ bot_id: botWriter }] });
  const exitChatId = exitConv.json?.data?.id;
  const exitStream = await startStream(alice, exitChatId, { content: 'RUNTIME_EXIT 中途崩掉' });
  const exitPending = await waitApproval(alice, exitChatId);
  const exitId = exitPending.msg?.meta?.approval_id || '';
  await exitStream.textPromise.catch(() => '');
  const exitAfter = await waitIdle(alice, exitChatId);
  const exitAppr = approvalMessage(exitAfter, exitId);
  check('CLI 进程中途退出 → 审批卡被释放为「已取消」，不永久卡等你回', Boolean(exitId) && exitAppr?.meta?.status === 'canceled' && exitAfter.session_state !== 'needs_input', `${exitAppr?.meta?.status} | ${exitAppr?.meta?.decision_reason} | ${exitAfter.session_state}`);

  // ---------- 超时 + 迟到点击不幽灵执行 ----------
  const toConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '实时审批-超时', mode: 'single', members: [{ bot_id: botWriter }] });
  const toChatId = toConv.json?.data?.id;
  const toStream = await startStream(alice, toChatId, { content: 'RUNTIME_TIMEOUT 没人理就超时' });
  const toPending = await waitApproval(alice, toChatId);
  const toId = toPending.msg?.meta?.approval_id || '';
  let toAfter = null;
  for (let i = 0; i < 80; i += 1) {
    toAfter = await getConv(alice, toChatId);
    const a = approvalMessage(toAfter, toId);
    if (a?.meta?.status === 'expired') break;
    await sleep(200);
  }
  const toAppr = approvalMessage(toAfter, toId);
  check('等待超时 → 审批卡变「已过期」且写明安全取消', toAppr?.meta?.status === 'expired' && String(toAppr?.meta?.decision_reason || '').includes('等待确认超时'), `${toAppr?.meta?.status} | ${toAppr?.meta?.decision_reason}`);
  await toStream.textPromise.catch(() => '');
  const toIdle = await waitIdle(alice, toChatId);
  const beforeLate = (toIdle?.messages ?? []).length;
  const lateClick = await http(alice, 'POST', `/api/v1/chat/approvals/${toId}/decide`, { decision: 'approve' });
  await sleep(900);
  const afterLate = await getConv(alice, toChatId);
  const lateAssistant = [...(afterLate?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
  check('超时后迟到点击不触发幽灵执行：消息数不变、审批仍是已过期、模型收到的是安全取消', lateClick.status === 200 && lateClick.json?.data?.already === true && (afterLate?.messages ?? []).length === beforeLate && approvalMessage(afterLate, toId)?.meta?.status === 'expired' && !String(lateAssistant?.content || '').includes('意外被允许') && String(lateAssistant?.content || '').includes('收到超时取消'), `already=${lateClick.json?.data?.already} len=${beforeLate}->${(afterLate?.messages ?? []).length} state=${afterLate?.session_state} content=${String(lateAssistant?.content || '').slice(0, 40)}`);
  check('超时后会话不卡等你回', afterLate?.session_state !== 'needs_input', afterLate?.session_state);

  // ---------- 补丁 7：CLI 主动撤回单张审批卡，只取消那一张，不误伤另一张 ----------
  const bothConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '并发审批-单张撤回', mode: 'single', members: [{ bot_id: botWriter }] });
  const bothChatId = bothConv.json?.data?.id;
  const bothStream = await startStream(alice, bothChatId, { content: 'RUNTIME_BOTH 同时要两个权限' });
  let bothConvState = null;
  let bothPendingMsgs = [];
  for (let i = 0; i < 80; i += 1) {
    bothConvState = await getConv(alice, bothChatId);
    bothPendingMsgs = (bothConvState?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'approval' && m.meta?.status === 'pending');
    if (bothPendingMsgs.length >= 2) break;
    await sleep(100);
  }
  check('两张并发审批卡都出现，且各自带 tool_use_id', bothPendingMsgs.length === 2 && bothPendingMsgs.every((m) => String(m.meta?.tool_use_id || '').startsWith('tool_')), bothPendingMsgs.map((m) => m.meta?.tool_use_id).join(','));
  const cancelMsg = bothPendingMsgs.find((m) => String(m.meta?.tool_use_id || '').startsWith('tool_cancel_')) || null;
  const keepMsg = bothPendingMsgs.find((m) => String(m.meta?.tool_use_id || '').startsWith('tool_keep_')) || null;
  const cancelId = cancelMsg?.meta?.approval_id || '';
  const keepId = keepMsg?.meta?.approval_id || '';
  let canceledCard = null;
  for (let i = 0; i < 80; i += 1) {
    const snapshot = await getConv(alice, bothChatId);
    canceledCard = approvalMessage(snapshot, cancelId);
    if (canceledCard?.meta?.status === 'canceled') break;
    await sleep(100);
  }
  const afterCancel = await getConv(alice, bothChatId);
  const keepAfterCancel = approvalMessage(afterCancel, keepId);
  check('CLI control_cancel_request 只把被撤回那张卡改「已取消」并写原因', canceledCard?.meta?.status === 'canceled' && String(canceledCard?.meta?.decision_reason || '').includes('取消') && String(canceledCard?.meta?.decided_by_name || '').includes('系统'), `${canceledCard?.meta?.status}/${canceledCard?.meta?.decision_reason}`);
  check('另一张仍正常挂起（未被误伤），会话继续 needs_input', keepAfterCancel?.meta?.status === 'pending' && afterCancel?.session_state === 'needs_input', `${keepAfterCancel?.meta?.status}/${afterCancel?.session_state}`);
  const keepDecide = await http(alice, 'POST', `/api/v1/chat/approvals/${keepId}/decide`, { decision: 'approve' });
  await bothStream.textPromise.catch(() => '');
  const bothAfter = await waitIdle(alice, bothChatId);
  const bothAssistant = [...(bothAfter?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
  check('允许保留的那张后，CLI 拿到「一允许一拒绝」并完成收尾，不卡等你回', keepDecide.status === 200 && bothAssistant?.status === 'done' && String(bothAssistant?.content || '').includes('保留那条已允许，另一条已取消') && approvalMessage(bothAfter, keepId)?.meta?.status === 'approved' && bothAfter?.session_state === 'idle', `${bothAssistant?.status} ${bothAssistant?.content} | ${bothAfter?.session_state}`);
  const bothPendingAfter = (bothAfter?.approvals ?? []).filter((a) => String(a.status || '') === 'pending');
  check('结束后无残留 pending 审批', bothPendingAfter.length === 0, bothPendingAfter.length);

  // ---------- 多 AI 成员权限档逐个 PATCH ----------
  const multiConv = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '多成员权限', mode: 'group', members: [{ bot_id: botWriter }, { bot_id: botReviewer }] });
  const multi = multiConv.json?.data;
  const multiId = multi?.id;
  const m1 = (multi?.members ?? []).find((m) => m.name === '运行时写手');
  const m2 = (multi?.members ?? []).find((m) => m.name === '运行时复核');
  const p1 = await http(alice, 'PATCH', `/api/v1/chat/conversations/${multiId}/members/${m1?.id}`, { permission: 'read-only' });
  const p2 = await http(alice, 'PATCH', `/api/v1/chat/conversations/${multiId}/members/${m2?.id}`, { permission: 'workspace' });
  const multiAfter = await getConv(alice, multiId);
  const m1After = (multiAfter?.members ?? []).find((m) => m.name === '运行时写手');
  const m2After = (multiAfter?.members ?? []).find((m) => m.name === '运行时复核');
  check('两个 Claude 成员各自权限档都能单独 PATCH（不互相覆盖）', p1.status === 200 && p2.status === 200 && m1After?.permission === 'read-only' && m2After?.permission === 'workspace', `${m1After?.permission}/${m2After?.permission}`);
  const pBad = await http(alice, 'PATCH', `/api/v1/chat/conversations/${multiId}/members/${m1?.id}`, { permission: 'root' });
  check('非法权限档返回 400 CHAT_PERMISSION_INVALID', pBad.status === 400 && pBad.json?.error?.code === 'CHAT_PERMISSION_INVALID', `${pBad.status} ${pBad.json?.error?.code}`);
} catch (error) {
  check('测试执行未抛异常', false, error?.stack || error?.message || String(error));
} finally {
  try { server.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(allowedDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(fakeBinDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(path.dirname(fakeLog), { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.pass);
console.log(`\n[workbuddy-closure-backend] ${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  if (serverLog) console.log(serverLog.slice(-3000));
  process.exit(1);
}
process.exit(0);