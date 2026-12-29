import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeHttp from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { demoToken } from './demo-people.mjs';
import { runAgentTurn } from '../src/agent-runtime.mjs';

/**
 * 会话原语统一专项测试（隔离库 + 串行）：
 * 覆盖统一运行时（CLI/模型成员按能力分派、单 Agent 免 @、队友 @ 接力及上限）、
 * SSE 断线不杀任务、显式停止、忙时追加消息、6 态会话状态、审批闭环、
 * 多会话 / fork / 动态加减成员 / 统一列表 / MCP 交付卡与退回反馈。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = process.env.CAPCLOUD_DATA_DIR;
const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-unify-allowed-'));
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-unify-outside-'));
const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-unify-bin-'));
const fakeLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's8-unify-log-')), 'fake-cli.log');
fs.writeFileSync(path.join(allowedDir, 'readme.txt'), '测试目录里的样例文件\n', 'utf8');

// ---------- 假 CLI：走真实 runAgentTurn spawn 链路 ----------
const fakeCliScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeCliScript, `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0-fake'); process.exit(0); }
if (args.includes('auth')) { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
async function readFakePrompt(args) {
  const sdkInput = args.includes('--input-format') && args.includes('stream-json');
  if (!sdkInput) {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk.toString();
    return raw;
  }
  // 实时授权通道：stdin 是 stream-json 输入帧，读到第一帧用户消息即返回，不当 EOF 等
  const first = await new Promise((resolve) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf('\\n');
      if (idx >= 0) { process.stdin.off('data', onData); resolve(buf.slice(0, idx)); }
    };
    process.stdin.on('data', onData);
  });
  try { process.stdin.pause(); } catch {}
  try {
    const frame = JSON.parse(first);
    const parts = Array.isArray(frame?.message?.content) ? frame.message.content : [];
    return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\\n') || first;
  } catch { return first; }
}
let input = await readFakePrompt(args);
const logFile = process.env.FAKE_CLI_LOG || '';
if (logFile) {
  try {
    fs.appendFileSync(logFile, JSON.stringify({
      at: Date.now(),
      hasRejectReason: input.includes('先不要动正式文件'),
      hasApproved: input.includes('用户已批准'),
      hasReturnReason: input.includes('第 3 行数字口径错了'),
      hasContract: input.includes('鳗鱼测试合同标记'),
      promptHead: input.slice(0, 200),
    }) + '\\n');
  } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (input.includes('SLOWSTOP')) await sleep(5000);
else if (input.includes('SLOW')) await sleep(1600);
const followup = input.includes('这一轮是队友');
let text = '假 CLI 完成：已处理当前消息。';
if (input.includes('LOOPMARK')) {
  text = followup ? '@写手 再复核 LOOPMARK 这一处' : '@审阅员 请复核 LOOPMARK 这一处';
} else if (input.includes('用户已批准')) {
  text = '已按批准范围继续完成，结果已整理。';
} else if (input.includes('拒绝了这项操作')) {
  text = '收到拒绝理由，已改用不越权的方式只读检查，没有修改任何文件。';
} else if (input.includes('B2')) {
  text = 'B2 已收到并处理完成。';
} else if (input.includes('RELAYMARK') && !followup) {
  text = '@审阅员 请复核这条结果';
}
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'fake-sess-1' });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'readme.txt' } }] } });
emit({ type: 'result', result: text, session_id: 'fake-sess-1', usage: { input_tokens: 10, output_tokens: 6 } });
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeCliScript}" %*\r\n`, 'utf8');

// ---------- 本地 mock 模型网关 ----------
const gatewayRequests = [];
let mockPort = 0;
const mockGateway = nodeHttp.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages.find((m) => m.role === 'system')?.content || '';
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  gatewayRequests.push({ model: body.model, system, lastUser, messages });
  const all = `${system}\n${lastUser}`;
  if (all.includes('FAILMODEL')) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '模拟上游模型故障' } }));
    return;
  }
  let reply = '模型完成：已处理当前问题。';
  if (all.includes('第 3 行数字口径错了') || all.includes('交付被退回')) {
    reply = '收到退回理由（第 3 行数字口径错了），已按新口径修改完毕，请重新验收。';
  } else if (system.includes('这一轮是队友')) {
    reply = '复核通过，没有问题。';
  } else if (all.includes('RELAYMARK') && system.includes('@审阅员')) {
    reply = '@审阅员 请复核这条结论';
  } else if (all.includes('SLOWMODEL')) {
    reply = '慢模型完成。';
  } else if (all.includes('CTXPROBE')) {
    reply = '已阅读引用的合同资料并回答。';
  }
  if (all.includes('SLOWMODEL')) await new Promise((resolve) => setTimeout(resolve, 900));
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  const send = (content) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  const mid = Math.ceil(reply.length / 2);
  send(reply.slice(0, mid));
  await new Promise((resolve) => setTimeout(resolve, 20));
  send(reply.slice(mid));
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});

function listenFree(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 找一个空闲端口
async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

// ---------- 进程内运行时安全底线 ----------
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
const disabledOutcome = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: '测试' });
check('未开启本机运行时：runAgentTurn 返回 LOCAL_RUNTIME_DISABLED 不谎称成功', disabledOutcome.ok === false && disabledOutcome.code === 'LOCAL_RUNTIME_DISABLED', disabledOutcome.code);
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = allowedDir;
const forbiddenOutcome = await runAgentTurn({ harness: 'claude', workdir: outsideDir, prompt: '测试' });
check('白名单外目录：runAgentTurn 返回 AGENT_WORKDIR_FORBIDDEN', forbiddenOutcome.ok === false && forbiddenOutcome.code === 'AGENT_WORKDIR_FORBIDDEN', forbiddenOutcome.code);
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;

mockPort = await listenFree(mockGateway);
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK_GATEWAY = `http://127.0.0.1:${mockPort}/chat/completions`;

const server = spawn(process.execPath, ['--max-old-space-size=384', 'src/server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    CAPCLOUD_PORT: String(PORT),
    CAPCLOUD_DATA_DIR: tmp,
    CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
    CAPCLOUD_AGENT_WORKDIR_ROOTS: allowedDir,
    CAPCLOUD_CHAT_GATEWAY_URL: MOCK_GATEWAY,
    CAPCLOUD_CHAT_MAX_FOLLOWUPS: '2',
    CAPCLOUD_CHAT_MAX_TURNS: '4',
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_CLI_LOG: fakeLog,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch { /* retry */ }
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
  return { status: r.status, json, raw: r };
}

/** 走 SSE 发消息并读完整段流（直到服务端 turn_done 关闭连接） */
async function postMessage(cookie, chatId, body) {
  const r = await fetch(`${BASE}/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream', cookie },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  const events = text.split('\n\n').map((block) => block.trim()).filter(Boolean).map((block) => {
    const type = block.match(/^event: (.+)$/m)?.[1] || '';
    const dataLine = block.match(/^data: (.+)$/m)?.[1] || '{}';
    let data = {};
    try { data = JSON.parse(dataLine); } catch { data = {}; }
    return { type, data };
  });
  return { status: r.status, events, headers: r.headers, text };
}

async function getConv(cookie, chatId) {
  const r = await http(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`);
  return r.json?.data || null;
}

async function waitIdle(cookie, chatId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    const data = await getConv(cookie, chatId);
    const streaming = (data?.messages ?? []).some((m) => m.status === 'streaming');
    if (data && !streaming && data.session_state !== 'working') {
      quiet += 1;
      if (quiet >= 2) return data;
    } else {
      quiet = 0;
    }
    await sleep(120);
  }
  return getConv(cookie, chatId);
}

function readFakeLog() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

async function withDb(fn) {
  let lastErr = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
      db.exec('PRAGMA busy_timeout = 8000');
      const out = fn(db);
      db.close();
      return out;
    } catch (err) {
      lastErr = err;
      try { db?.close(); } catch { /* ignore */ }
      if (!/locked|busy/i.test(String(err?.message || err))) throw err;
      await sleep(200);
    }
  }
  throw lastErr;
}

function textOf(result) {
  return (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}
async function mcpConnect(token, name) {
  const client = new Client({ name, version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: { token: async () => token } }));
  return client;
}
async function mcpCall(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  if (result.isError) { const err = new Error(`${name} failed: ${text}`); err.toolError = true; throw err; }
  try { return JSON.parse(text); } catch { return text; }
}

let aliceCookie = '';
let bobCookie = '';
try {
  await waitHealth();
  aliceCookie = await login(demoToken('alice'));
  bobCookie = await login(demoToken('bob'));

  // ---------- 供应商 + 模型 ----------
  const prov = await http(aliceCookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock', protocol: 'chat', base_url: 'http://127.0.0.1:1', api_key: 'sk-test-unify-123456',
    models: ['mock-a', 'mock-b'], key_policy: 'sticky',
  });
  const providerId = prov.json?.data?.id;
  check('测试供应商创建成功', prov.status === 201 && Boolean(providerId), `${prov.status}`);
  const modelsRes = await http(aliceCookie, 'GET', '/api/v1/chat/models');
  const modelItems = modelsRes.json?.data?.items ?? [];
  const modelA = modelItems.find((m) => m.provider_id === providerId && m.model === 'mock-a')?.key || '';
  const modelB = modelItems.find((m) => m.provider_id === providerId && m.model === 'mock-b')?.key || '';
  check('模型目录包含两个可用模型', Boolean(modelA && modelB), `${modelA} | ${modelB}`);

  // ---------- 本机 CLI bot ----------
  const bot1 = await http(aliceCookie, 'POST', '/api/v1/chat/agents', { name: '写手', harness: 'claude', workdir: allowedDir, permission: 'read-only', prompt: '负责写' });
  const bot2 = await http(aliceCookie, 'POST', '/api/v1/chat/agents', { name: '审阅员', harness: 'claude', workdir: allowedDir, permission: 'read-only', prompt: '负责复核' });
  const botWriter = bot1.json?.data?.id;
  const botReviewer = bot2.json?.data?.id;
  check('本机假 CLI 被探测为可用并登记成 Agent', bot1.status === 201 && bot2.status === 201 && Boolean(botWriter && botReviewer), `${bot1.status}/${bot2.status} ${bot1.json?.error?.code || ''}`);

  const catalog = await http(aliceCookie, 'GET', '/api/v1/chat/agent-catalog');
  const catalogItems = catalog.json?.data?.items ?? [];
  check('统一 Agent 目录一次返回 CLI bot 与模型两类', catalogItems.some((i) => i.catalog_id === `bot:${botWriter}` && i.kind === 'cli') && catalogItems.some((i) => i.catalog_id === `model:${modelA}` && i.kind === 'model'), catalogItems.length);
  check('目录里不重复列出已建 bot 的 CLI 引擎', !catalogItems.some((i) => i.catalog_id === 'harness:claude'), catalogItems.map((i) => i.catalog_id).join(','));

  // ---------- 1) 一个 Work 下多条会话 + 互不串消息 ----------
  const wsChatsRes = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: '多会话工作', goal: '验证一个工作多条会话', visibility: 'private' });
  const wsChatsId = wsChatsRes.json?.data?.id;
  check('创建工作成功', wsChatsRes.status === 201 && Boolean(wsChatsId));
  const cv1 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${wsChatsId}/chats`, { title: '会话甲', relation: 'branch', members: [{ model: modelA, name: '甲助手' }], message: '甲独有标记 ALPHA-1' });
  const cv2 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${wsChatsId}/chats`, { title: '会话乙', relation: 'branch', members: [{ model: modelB, name: '乙助手' }], message: '乙独有标记 BETA-2' });
  const cv3 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${wsChatsId}/chats`, { title: '会话丙', relation: 'branch', members: [{ model: modelA, name: '丙助手' }], message: '丙独有标记 GAMMA-3' });
  check('一个 Work 连建 3 条会话成功', [cv1, cv2, cv3].every((r) => r.status === 201 && r.json?.data?.chat_id), `${cv1.status}/${cv2.status}/${cv3.status}`);
  const chatA = cv1.json?.data?.chat_id;
  const chatB = cv2.json?.data?.chat_id;
  const chatC = cv3.json?.data?.chat_id;
  for (const cid of [chatA, chatB, chatC]) await waitIdle(aliceCookie, cid);
  const convA = await getConv(aliceCookie, chatA);
  const convB = await getConv(aliceCookie, chatB);
  const convC = await getConv(aliceCookie, chatC);
  const textA = (convA?.messages ?? []).map((m) => m.content).join('\n');
  const textB = (convB?.messages ?? []).map((m) => m.content).join('\n');
  const textC = (convC?.messages ?? []).map((m) => m.content).join('\n');
  check('多条会话各自消息互不串', textA.includes('ALPHA-1') && !textA.includes('BETA-2') && textB.includes('BETA-2') && !textB.includes('ALPHA-1') && textC.includes('GAMMA-3') && !textC.includes('ALPHA-1'), 'ok');
  check('首条消息自动触发模型成员干活并落库', (convA?.messages ?? []).some((m) => m.role === 'assistant' && m.status === 'done' && m.author_name === '甲助手'), (convA?.messages ?? []).length);
  const listChats = await http(aliceCookie, 'GET', `/api/v1/workspaces/${wsChatsId}/chats`);
  const linked = listChats.json?.data?.items ?? [];
  check('GET /workspaces/:id/chats 返回 ≥4 条（含原有主会话）', linked.length >= 4 && linked.some((i) => i.relation === 'main'), linked.map((i) => `${i.relation}:${i.title}`).join(','));
  const mainChatId = linked.find((i) => i.relation === 'main')?.chat_id || '';
  const metaByWs = await http(aliceCookie, 'GET', `/api/v1/threads/${wsChatsId}`);
  check('老 Work 打开默认解析到原主会话且不再硬编码 mode', metaByWs.json?.data?.conversation_id === mainChatId && Boolean(metaByWs.json?.data?.session_state), `${metaByWs.json?.data?.conversation_id} vs ${mainChatId}`);

  // ---------- 2) fork 会话 ----------
  const forkRes = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${chatA}/fork`, {});
  const forkId = forkRes.json?.data?.chat_id;
  const forkConv = forkRes.json?.data;
  const beforeForkLen = (convA?.messages ?? []).length;
  check('fork 生成新会话：chat_id 不同、成员与历史消息条数一致', forkRes.status === 201 && forkId && forkId !== chatA && (forkConv?.members ?? []).length === (convA?.members ?? []).length && (forkConv?.messages ?? []).length === beforeForkLen, `${forkId} members=${forkConv?.members?.length} msgs=${forkConv?.messages?.length}/${beforeForkLen}`);
  check('fork 标题可区分且带上分支关系', String(forkConv?.title || '').includes('分支') && forkConv?.parent_chat_id === chatA, forkConv?.title);
  await postMessage(aliceCookie, chatA, { content: '甲会话后来新增的消息 DELTA-4' });
  await waitIdle(aliceCookie, chatA);
  const forkAfter = await getConv(aliceCookie, forkId);
  check('原会话新增消息不影响分叉副本', (forkAfter?.messages ?? []).length === beforeForkLen && !(forkAfter?.messages ?? []).some((m) => m.content.includes('DELTA-4')), (forkAfter?.messages ?? []).length);

  // ---------- 3) 原单模型 mode='single' 会话中途加第 2 位成员 ----------
  const oldSingle = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { mode: 'single', model: modelA });
  const singleId = oldSingle.json?.data?.id;
  const singleInitMembers = oldSingle.json?.data?.members ?? [];
  check('新建单模型会话即带 1 位模型成员（mode 仍兼容 single）', oldSingle.status === 201 && singleInitMembers.length === 1 && oldSingle.json?.data?.mode === 'single', singleInitMembers.map((m) => m.name).join(','));
  const addMember = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${singleId}/members`, { model: modelB, name: '第二成员' });
  const singleAfter = await getConv(aliceCookie, singleId);
  check('原 mode=single 会话无需改 mode 即可加入第 2 位 Agent', addMember.status === 201 && singleAfter?.mode === 'single' && singleAfter?.members?.length === 2 && singleAfter.members.some((m) => m.name === '第二成员'), `${addMember.status} mode=${singleAfter?.mode} members=${singleAfter?.members?.length}`);
  const threadsAfterAdd = await http(aliceCookie, 'GET', '/api/v1/threads');
  const threadRow = (threadsAfterAdd.json?.data?.items ?? []).find((i) => i.chat_id === singleId);
  check('listThreads 里该会话 member_count=2 且成员名真实（不再因 mode 判 0）', threadRow?.member_count === 2 && (threadRow?.member_names ?? []).includes('第二成员'), JSON.stringify({ count: threadRow?.member_count, names: threadRow?.member_names }));
  check('listThreads counts 新增 needs_input / working，保留 total', typeof threadsAfterAdd.json?.data?.counts?.needs_input === 'number' && typeof threadsAfterAdd.json?.data?.counts?.working === 'number' && typeof threadsAfterAdd.json?.data?.counts?.total === 'number');
  const delMember = await http(aliceCookie, 'DELETE', `/api/v1/chat/conversations/${singleId}/members/${singleAfter.members.find((m) => m.name === '第二成员').id}`);
  const afterDel = await getConv(aliceCookie, singleId);
  check('DELETE 成员移出后只剩 1 位并返回明确结果', delMember.status === 200 && delMember.json?.data?.ok === true && afterDel?.members?.length === 1, afterDel?.members?.length);

  // ---------- 4) 模型成员：多成员 @ 唤醒 + 接力 + 不 @ 只落上下文 + 单 Agent 免 @ ----------
  const modelGroupConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', {
    title: '模型双人组', members: [{ model: modelA, name: '数据助手' }, { model: modelB, name: '审阅员' }], mode: 'group',
  });
  const groupChatId = modelGroupConv.json?.data?.id;
  check('创建双模型成员会话', modelGroupConv.status === 201 && groupChatId, `${modelGroupConv.status}`);
  const quietMsg = await postMessage(aliceCookie, groupChatId, { content: '这条不点名，只作讨论' });
  const afterQuiet = await getConv(aliceCookie, groupChatId);
  check('多成员会话不 @ 时只落用户消息不唤醒任何成员', quietMsg.status === 200 && (afterQuiet?.messages ?? []).filter((m) => m.role === 'assistant').length === 0 && (afterQuiet?.messages ?? []).some((m) => m.content.includes('这条不点名')), (afterQuiet?.messages ?? []).length);
  const relayMsg = await postMessage(aliceCookie, groupChatId, { content: '@数据助手 RELAYMARK 检查一下这份结论' });
  await waitIdle(aliceCookie, groupChatId);
  const afterRelay = await getConv(aliceCookie, groupChatId);
  const assistants = (afterRelay?.messages ?? []).filter((m) => m.role === 'assistant');
  check('模型成员被 @ 唤醒并自动 @ 队友接力', relayMsg.status === 200 && assistants.some((m) => m.author_name === '数据助手' && m.status === 'done') && assistants.some((m) => m.author_name === '审阅员' && m.stage === 'called' && m.status === 'done') && assistants.some((m) => m.content.includes('复核通过')), assistants.map((m) => `${m.author_name}:${m.stage}:${m.status}`).join('|'));
  check('接力成员的提示词解释了「被队友 @」并带上工作上下文', gatewayRequests.some((req) => req.system.includes('这一轮是队友「数据助手」') && req.system.includes('审阅员')));

  // 模型成员诚实原则：无本机工具说明
  check('模型成员提示词写明无本机工具、不得谎称执行', gatewayRequests.some((req) => req.system.includes('你没有本机工具，不能真的读写文件或执行命令')));

  // 模型单成员不 @ 直接唤醒
  const singleModel = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '单模型直聊', members: [{ model: modelA, name: '独苗' }] });
  const singleModelId = singleModel.json?.data?.id;
  await postMessage(aliceCookie, singleModelId, { content: '直接回答 1+1' });
  const afterSingleModel = await waitIdle(aliceCookie, singleModelId);
  check('单模型成员会话不 @ 也直接唤醒执行', (afterSingleModel?.messages ?? []).some((m) => m.role === 'assistant' && m.author_name === '独苗' && m.status === 'done'), (afterSingleModel?.messages ?? []).length);

  // 模型失败 → session_state failed
  const failConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '会出错的会话', members: [{ model: modelA, name: '会出错的' }] });
  const failChatId = failConv.json?.data?.id;
  await postMessage(aliceCookie, failChatId, { content: 'FAILMODEL 请回答' });
  const failDetail = await waitIdle(aliceCookie, failChatId);
  const failMsg = (failDetail?.messages ?? []).find((m) => m.role === 'assistant');
  check('模型调用失败：消息 status=error 且 session_state=failed', failMsg?.status === 'error' && failDetail?.session_state === 'failed', `${failMsg?.status}/${failDetail?.session_state}`);

  // ---------- 5) CLI 成员：单 Agent 免 @、工具活动、@ 接力、上限停止 ----------
  const cliSingle = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '单 CLI 会话', members: [{ bot_id: botWriter }] });
  const cliSingleId = cliSingle.json?.data?.id;
  const cliOut = await postMessage(aliceCookie, cliSingleId, { content: '你好，直接回答 1+1' });
  const afterCli = await waitIdle(aliceCookie, cliSingleId);
  const cliMsg = (afterCli?.messages ?? []).find((m) => m.role === 'assistant');
  check('单 CLI Agent 会话不 @ 直接触发真实 runAgentTurn 执行', cliOut.status === 200 && cliMsg?.status === 'done' && String(cliMsg?.content).includes('假 CLI 完成') && cliMsg?.harness === 'claude', `${cliMsg?.status} ${cliMsg?.error || ''}`);
  check('CLI 执行过程活动回调被记录为过程步骤', Array.isArray(cliMsg?.activities) && cliMsg.activities.length >= 1, JSON.stringify(cliMsg?.activities ?? []));
  check('SSE 流里收到 delta 与 message_done 事件', cliOut.events.some((e) => e.type === 'delta') && cliOut.events.some((e) => e.type === 'message_done') && cliOut.events.some((e) => e.type === 'user_message'), cliOut.events.map((e) => e.type).join(','));

  const cliGroup = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: 'CLI 双人组', members: [{ bot_id: botWriter }, { bot_id: botReviewer }] });
  const cliGroupId = cliGroup.json?.data?.id;
  await postMessage(aliceCookie, cliGroupId, { content: '@写手 RELAYMARK 检查' });
  const afterCliRelay = await waitIdle(aliceCookie, cliGroupId);
  const cliAssistants = (afterCliRelay?.messages ?? []).filter((m) => m.role === 'assistant');
  check('CLI 成员回复里 @队友 自动接力唤醒第二成员', cliAssistants.length === 2 && cliAssistants[0].author_name === '写手' && cliAssistants[1].author_name === '审阅员' && cliAssistants[1].stage === 'called', cliAssistants.map((m) => `${m.author_name}:${m.stage}`).join('|'));

  // 死循环上限：两个成员互相 @，MAX_FOLLOWUPS=2 → 最多 3 次运行后停
  const loopConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '防死循环', members: [{ bot_id: botWriter }, { bot_id: botReviewer }] });
  const loopChatId = loopConv.json?.data?.id;
  await postMessage(aliceCookie, loopChatId, { content: '@写手 LOOPMARK 开始' });
  const afterLoop = await waitIdle(aliceCookie, loopChatId);
  const loopAssistants = (afterLoop?.messages ?? []).filter((m) => m.role === 'assistant');
  check('互相 @ 的接力被 MAX_FOLLOWUPS 上限截停（不会死循环）', loopAssistants.length >= 2 && loopAssistants.length <= 3, `runs=${loopAssistants.length}`);

  // 越界目录白名单校验
  const badMember = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${cliSingleId}/members`, { name: '越界成员', harness: 'claude', workdir: outsideDir });
  check('白名单外目录加成员被拒并给人话中文原因', badMember.status === 403 && String(badMember.json?.error?.message || '').includes('白名单'), `${badMember.status} ${badMember.json?.error?.message || ''}`);

  // ---------- 6) SSE 断开不杀后台任务 + 显式停止 ----------
  const slowConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '断线任务', members: [{ bot_id: botWriter }] });
  const slowChatId = slowConv.json?.data?.id;
  const abortCtrl = new AbortController();
  const slowRes = await fetch(`${BASE}/api/v1/chat/conversations/${slowChatId}/messages`, {
    method: 'POST',
    headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream', cookie: aliceCookie },
    body: JSON.stringify({ content: 'SLOW 请慢慢做' }),
    signal: abortCtrl.signal,
  });
  const reader = slowRes.body.getReader();
  await reader.read(); // 收到首块（user_message）后立刻断开
  abortCtrl.abort();
  await sleep(250);
  const midState = await getConv(aliceCookie, slowChatId);
  check('SSE 断开后任务仍在后台运行（session_state=working）', midState?.session_state === 'working', midState?.session_state);
  await sleep(2300);
  const afterDisconnect = await getConv(aliceCookie, slowChatId);
  const slowAssistant = (afterDisconnect?.messages ?? []).find((m) => m.role === 'assistant');
  check('SSE 断开不杀后台任务：结果完整落库 status=done', slowAssistant?.status === 'done' && String(slowAssistant?.content).includes('假 CLI 完成'), `${slowAssistant?.status} ${slowAssistant?.error || ''}`);

  const stopConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '显式停止', members: [{ bot_id: botWriter }] });
  const stopChatId = stopConv.json?.data?.id;
  const stopPromise = postMessage(aliceCookie, stopChatId, { content: 'SLOWSTOP 请跑很久' });
  await sleep(500);
  const stopRes = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${stopChatId}/stop`, {});
  await stopPromise;
  const afterStop = await waitIdle(aliceCookie, stopChatId);
  const stoppedMsg = (afterStop?.messages ?? []).find((m) => m.role === 'assistant');
  check('显式 stop 把长任务停成 canceled（已停止）', stopRes.json?.data?.stopped === true && stoppedMsg?.status === 'canceled' && String(stoppedMsg?.error).includes('已停止'), `${stopRes.status} ${stoppedMsg?.status}/${stoppedMsg?.error}`);
  check('停止后 session_state=stopped', afterStop?.session_state === 'stopped', afterStop?.session_state);

  // ---------- 7) 忙时追加消息不报 409 且自动续跑 ----------
  const busyConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '忙时追加', members: [{ bot_id: botWriter }] });
  const busyChatId = busyConv.json?.data?.id;
  const firstPromise = postMessage(aliceCookie, busyChatId, { content: 'SLOW 第一条任务' });
  await sleep(300);
  const appendRes = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${busyChatId}/messages`, { content: '补充一句 B2 请一并处理' });
  check('会话忙时追加消息不再返回 409', appendRes.status !== 409 && appendRes.status === 200, `${appendRes.status}`);
  await firstPromise;
  const afterBusy = await waitIdle(aliceCookie, busyChatId, 20000);
  const busyAssistants = (afterBusy?.messages ?? []).filter((m) => m.role === 'assistant');
  check('上一轮结束后自动处理追加消息', busyAssistants.length >= 2 && busyAssistants.some((m) => String(m.content).includes('B2 已收到')), busyAssistants.map((m) => String(m.content).slice(0, 20)).join('|'));

  // ---------- 8) session_state：working → idle；审批 needs_input ----------
  const stateConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '状态迁移', members: [{ model: modelA, name: '状态助手' }] });
  const stateChatId = stateConv.json?.data?.id;
  const stateInit = await getConv(aliceCookie, stateChatId);
  check('新会话初始 session_state=idle', stateInit?.session_state === 'idle' && stateInit?.session_state_label === '闲着', `${stateInit?.session_state}/${stateInit?.session_state_label}`);
  const slowModelPromise = postMessage(aliceCookie, stateChatId, { content: 'SLOWMODEL 慢慢来' });
  await sleep(250);
  const stateWorking = await getConv(aliceCookie, stateChatId);
  check('执行中 session_state=working 且 live_members 有运行中成员', stateWorking?.session_state === 'working' && (stateWorking?.live_members ?? []).length >= 1, `${stateWorking?.session_state} live=${(stateWorking?.live_members ?? []).length}`);
  await slowModelPromise;
  const stateIdle = await waitIdle(aliceCookie, stateChatId);
  check('执行结束回到 idle', stateIdle?.session_state === 'idle', stateIdle?.session_state);

  // ---------- 9) 审批闭环：创建 → needs_input → 拒绝打回带理由继续 → 幂等 ----------
  const apprConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '审批会话', members: [{ bot_id: botWriter }] });
  const apprChatId = apprConv.json?.data?.id;
  const apprCreated = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${apprChatId}/approvals`, { summary: '需要修改正式文件 a.txt', member_id: apprConv.json?.data?.members?.[0]?.id, action_kind: 'write_file' });
  const apprId = apprCreated.json?.data?.approval?.id;
  const apprDetail = await getConv(aliceCookie, apprChatId);
  const apprMsg = (apprDetail?.messages ?? []).find((m) => m.meta?.kind === 'approval');
  check('创建审批：消息流出现 meta.kind=approval 的消息卡', apprCreated.status === 201 && apprMsg?.meta?.approval_id === apprId && apprMsg?.meta?.status === 'pending', apprMsg?.meta?.approval_id);
  check('有 pending 审批时 session_state=needs_input', apprDetail?.session_state === 'needs_input' && apprDetail?.session_state_label === '等你回', apprDetail?.session_state);
  const threadsNeeds = await http(aliceCookie, 'GET', '/api/v1/threads');
  check('listThreads 把等你回的会话排在前面且有 needs_input 计数', (threadsNeeds.json?.data?.items ?? []).some((i) => i.chat_id === apprChatId && i.session_state === 'needs_input') && threadsNeeds.json?.data?.counts?.needs_input >= 1, threadsNeeds.json?.data?.counts);
  const logBeforeReject = readFakeLog().length;
  const rejectRes = await http(aliceCookie, 'POST', `/api/v1/chat/approvals/${apprId}/decide`, { decision: 'reject', reason: '先不要动正式文件' });
  check('拒绝审批返回已裁决状态', rejectRes.status === 200 && rejectRes.json?.data?.approval?.status === 'rejected', rejectRes.json?.data?.approval?.status);
  const afterReject = await waitIdle(aliceCookie, apprChatId);
  const decidedMsg = (afterReject?.messages ?? []).find((m) => m.meta?.kind === 'approval');
  check('审批消息卡状态同步为已拒绝并带裁决人', decidedMsg?.meta?.status === 'rejected' && Boolean(decidedMsg?.meta?.decided_by_name) && decidedMsg?.meta?.decision_reason === '先不要动正式文件', JSON.stringify(decidedMsg?.meta));
  const rejectLog = readFakeLog();
  check('原 Agent 收到拒绝理由原文继续回应（Prompt 含「先不要动正式文件」）', rejectLog.length > logBeforeReject && rejectLog[rejectLog.length - 1].hasRejectReason === true, `log ${logBeforeReject}->${rejectLog.length}`);
  const rejectAssistant = [...(afterReject?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  check('Agent 给出不越权的替代回复', rejectAssistant?.status === 'done' && String(rejectAssistant?.content).includes('不越权'), String(rejectAssistant?.content || '').slice(0, 40));
  const countBeforeDup = (afterReject?.messages ?? []).length;
  const dupDecide = await http(aliceCookie, 'POST', `/api/v1/chat/approvals/${apprId}/decide`, { decision: 'reject', reason: '再点一次' });
  await sleep(400);
  const afterDup = await getConv(aliceCookie, apprChatId);
  check('重复 decide 幂等：返回 already=true 且不重复触发执行', dupDecide.status === 200 && dupDecide.json?.data?.already === true && (afterDup?.messages ?? []).length === countBeforeDup, `${dupDecide.json?.data?.already} ${countBeforeDup}->${(afterDup?.messages ?? []).length}`);

  // 批准路径（带临时权限提升不影响全局白名单）
  const appr2 = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${apprChatId}/approvals`, { summary: '需要写入 output.txt', member_id: apprConv.json?.data?.members?.[0]?.id, suggested_permission: 'workspace' });
  const appr2Id = appr2.json?.data?.approval?.id;
  await http(aliceCookie, 'POST', `/api/v1/chat/approvals/${appr2Id}/decide`, { decision: 'approve' });
  const afterApprove = await waitIdle(aliceCookie, apprChatId);
  const approveLog = readFakeLog();
  check('批准后自动唤醒原成员继续执行并收到批准说明', approveLog.some((entry) => entry.hasApproved === true) && (afterApprove?.messages ?? []).some((m) => m.role === 'assistant' && String(m.content).includes('按批准范围')), approveLog.length);

  // ---------- 10) input_refs 引用合同 + 工作上下文（含 thread_kind=chat） ----------
  const partyRes = await http(aliceCookie, 'POST', '/api/v1/parties', { name: '引用测试客户', party_type: 'customer' });
  const partyId = partyRes.json?.data?.id;
  const contractRes = await http(aliceCookie, 'POST', '/api/v1/contracts', { title: '鳗鱼测试合同标记', party_id: partyId, status: 'active', start_date: '2026-12-01', end_date: '2027-12-31', terms: '单价 3.27 元/瓶' });
  const contractId = contractRes.json?.data?.id || contractRes.json?.data?.contract?.id;
  const refWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: '引用资料聊天工作', goal: '验证引用与自动上下文', visibility: 'private' });
  const refWsId = refWork.json?.data?.id;
  const refChatRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${refWsId}/chats`, { title: '带引用的会话', members: [{ model: modelA, name: '引用助手' }] });
  const refChatId = refChatRes.json?.data?.chat_id;
  await postMessage(aliceCookie, refChatId, { content: 'CTXPROBE 请结合引用的合同回答', input_refs: [`contract:${contractId}`, `party:${partyId}`] });
  const afterRef = await waitIdle(aliceCookie, refChatId);
  const refMsg = (afterRef?.messages ?? []).find((m) => m.role === 'user' && m.meta?.refs);
  check('发消息的 input_refs 记录在消息 meta.refs（带中文标签）', refMsg?.meta?.refs?.some((r) => r.id === `contract:${contractId}` && String(r.label).includes('鳗鱼测试合同标记')), JSON.stringify(refMsg?.meta?.refs || []));
  const refGw = [...gatewayRequests].reverse().find((req) => req.lastUser ? req.lastUser.includes('CTXPROBE') || req.system.includes('CTXPROBE') : req.system.includes('CTXPROBE'));
  check('本轮提示词临时带上引用的合同/客户上下文（不要求手动挂资料）', Boolean(refGw) && refGw.system.includes('鳗鱼测试合同标记') && refGw.system.includes('引用测试客户'), refGw ? 'ok' : '无请求记录');
  const inputsNow = await http(aliceCookie, 'GET', `/api/v1/workspaces/${refWsId}`);
  check('input_refs 不强制永久写进 workspace_inputs', (inputsNow.json?.data?.inputs ?? []).every((i) => !String(i.ref || '').includes(contractId)), (inputsNow.json?.data?.inputs ?? []).length);

  // 工作已挂合同 + thread_kind=chat 的会话自动带业务上下文
  await http(aliceCookie, 'POST', `/api/v1/workspaces/${refWsId}/inputs`, { kind: 'data', ref: `contract:${contractId}` });
  await postMessage(aliceCookie, refChatId, { content: '再确认一下合同状态' });
  await waitIdle(aliceCookie, refChatId);
  const chatKindGw = [...gatewayRequests].reverse().find((req) => req.system.includes('再确认一下合同状态'));
  const refWsDetail = await http(aliceCookie, 'GET', `/api/v1/workspaces/${refWsId}`);
  check('thread_kind=chat 的会话同样自动注入 pack.business 合同上下文', Boolean(chatKindGw) && chatKindGw.system.includes('鳗鱼测试合同标记'), refWsDetail.json?.data?.context?.thread_kind || 'chat');

  // ---------- 11) 交付卡 / 验收 / 退回驱动修改 ----------
  // 11a) 会话内模型成员交付（通过 HTTP 提交）→ 卡片在消息流 → 非提交人通过 → completed
  const delWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: '交付闭环工作', goal: '验证交付卡与验收', visibility: 'team' });
  const delWsId = delWork.json?.data?.id;
  const delChatRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${delWsId}/chats`, { relation: 'main', title: '交付主会话', members: [{ model: modelA, name: '交付助手' }], message: '准备交一份东西' });
  const delChatId = delChatRes.json?.data?.chat_id;
  await waitIdle(aliceCookie, delChatId);
  const artRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${delWsId}/artifacts`, { name: 'report.md', kind: 'markdown', content: '# 报告\n第一行\n第二行\n第 3 行：42\n' });
  const artifactId = (artRes.json?.data?.artifacts ?? []).find((item) => item.name === 'report.md')?.id || artRes.json?.data?.artifact?.id || '';
  check('准备交付产物成功', (artRes.status === 200 || artRes.status === 201) && Boolean(artifactId), `${artRes.status}`);
  // 显式指定交付卡写回本条会话：主会话解析已修正为「最早的非单独聊会话」，不再把后建分支当主会话
  const submitRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${delWsId}/submit`, { artifact_ids: [artifactId], summary: '第一版交付', checklist: ['内容完整'], visibility: 'team', chat_id: delChatId });
  const delResultId = submitRes.json?.data?.result_id;
  const delCardAfterSubmit = await getConv(aliceCookie, delChatId);
  const deliveryCards = (delCardAfterSubmit?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery');
  check('HTTP 交付成功后在会话流里恰好写一条 meta.kind=delivery 的交付卡', submitRes.status === 201 && deliveryCards.length === 1 && deliveryCards[0].meta.delivery_id && deliveryCards[0].meta.created_by === 'alice' && Array.isArray(deliveryCards[0].meta.files) && deliveryCards[0].meta.files[0].name === 'report.md', JSON.stringify({ status: submitRes.status, cards: deliveryCards.length, meta: deliveryCards[0]?.meta }));
  const selfAccept = await http(aliceCookie, 'POST', `/api/v1/results/${encodeURIComponent(delResultId)}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('提交人自批仍被后端 403 拒绝', selfAccept.status === 403 && selfAccept.json?.error?.code === 'SELF_DECISION_FORBIDDEN', `${selfAccept.status} ${selfAccept.json?.error?.code || ''}`);

  // 11b) 退回：非提交人 Bob 驳回 → 卡片状态更新 + 退回消息 + 原 Agent 带理由继续改
  const logLenBeforeReturn = gatewayRequests.length;
  const rejectDelivery = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(delResultId)}/decision`, { decision: 'rejected', note: '第 3 行数字口径错了' });
  check('非提交人 Bob 驳回交付成功', rejectDelivery.status === 200 && rejectDelivery.json?.data?.decision === 'rejected', `${rejectDelivery.status} ${rejectDelivery.json?.error?.code || ''}`);
  const afterReturn = await waitIdle(aliceCookie, delChatId, 15000);
  const rejectMsg = (afterReturn?.messages ?? []).find((m) => m.role === 'user' && String(m.content).includes('交付被退回'));
  const returnedCard = (afterReturn?.messages ?? []).find((m) => m.role === 'notice' && m.meta?.kind === 'delivery');
  check('退回后会话流出现退回消息且卡片标记已退回', Boolean(rejectMsg) && String(rejectMsg.content).includes('第 3 行数字口径错了') && returnedCard?.meta?.status === 'rejected', JSON.stringify({ rejectMsg: rejectMsg?.content, card: returnedCard?.meta?.status }));
  const returnGws = gatewayRequests.slice(logLenBeforeReturn);
  const returnAssistant = [...(afterReturn?.messages ?? [])].reverse().find((m) => m.role === 'assistant');
  check('退回自动唤醒原 Agents 并让它收到退回理由后继续修改', returnGws.some((req) => req.system.includes('第 3 行数字口径错了') || req.lastUser.includes('第 3 行数字口径错了')) && returnAssistant?.status === 'done' && String(returnAssistant?.content).includes('退回理由') && String(returnAssistant?.content).includes('修改'), String(returnAssistant?.content || '').slice(0, 50));

  // 11c) 验收通过 → completed；验收后再发新消息回到非 completed
  const submit2 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${delWsId}/submit`, { artifact_ids: [artifactId], summary: '按退回理由修改后的第二版', checklist: ['内容完整'], visibility: 'team', chat_id: delChatId });
  const delResult2 = submit2.json?.data?.result_id;
  const accept2 = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(delResult2)}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('非提交人 Bob 验收通过成功', accept2.status === 200 && accept2.json?.data?.decision === 'accepted', `${accept2.status} ${accept2.json?.error?.code || ''}`);
  const completedDetail = await getConv(aliceCookie, delChatId);
  check('验收通过后会话 session_state=completed（做完了）', completedDetail?.session_state === 'completed' && completedDetail?.session_state_label === '做完了', completedDetail?.session_state);
  await postMessage(aliceCookie, delChatId, { content: '验收后我再补充一句新问题' });
  const afterNewMsg = await waitIdle(aliceCookie, delChatId);
  check('验收后用户再发新消息，会话不再停留在 completed', afterNewMsg?.session_state !== 'completed', afterNewMsg?.session_state);

  // 11d) MCP 外部客户端领上下文/交活回到同一条会话 + feedback
  const aliceMcp = await mcpConnect(demoToken('alice'), 'alice-unify');
  const bobMcp = await mcpConnect(demoToken('bob'), 'bob-unify');
  const mcpWs = await http(aliceCookie, 'POST', '/api/v1/workspaces', {
    title: 'MCP 交付会话工作', goal: '外部客户端领活交活验证', visibility: 'team', capability_key: 'solo-to-team',
  });
  const mcpWsId = mcpWs.json?.data?.id;
  const mcpCtx = await mcpCall(aliceMcp, 'work_context', { workspace_id: mcpWsId, client: 'WorkBuddy' });
  check('MCP work_context 返回 chat_id 供交活回流原会话', typeof mcpCtx.chat_id === 'string' && mcpCtx.chat_id.length > 3, mcpCtx.chat_id);
  const mcpClaimConv = await getConv(aliceCookie, mcpCtx.chat_id);
  const claimMsg = (mcpClaimConv?.messages ?? []).find((m) => m.meta?.kind === 'context_claim');
  check('领上下文通知是客观短句（无 📥 emoji 与「正在电脑上干活」猜测话术）', Boolean(claimMsg) && claimMsg.author_name === 'WorkBuddy' && !String(claimMsg.content).includes('📥') && !String(claimMsg.content).includes('电脑上干活') && String(claimMsg.content).includes('领取了工作上下文'), claimMsg?.content);
  const mcpSubmit = await mcpCall(aliceMcp, 'work_submit', {
    workspace_id: mcpWsId, chat_id: mcpCtx.chat_id, client: 'WorkBuddy', summary: '合同单价与箱数核对完成',
    files: [{ name: '核对摘要.md', content: '# 核对摘要\n单价 3.27 元/瓶，首批 5200 箱。\n' }],
  });
  const mcpAfterSubmit = await getConv(aliceCookie, mcpCtx.chat_id);
  const mcpCards = (mcpAfterSubmit?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery');
  check('MCP work_submit 后该会话恰好一条交付卡（真实 delivery_id + 外部客户端名）', mcpCards.length === 1 && mcpCards[0].meta.delivery_id === mcpSubmit.delivery_id && mcpCards[0].meta.author_label === 'WorkBuddy' && String(mcpCards[0].meta.summary).includes('合同单价'), JSON.stringify(mcpCards.map((c) => c.meta)));
  const selfM = await http(aliceCookie, 'POST', `/api/v1/results/${encodeURIComponent(mcpSubmit.result_id)}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('MCP 交付提交人本人验收仍 403', selfM.status === 403, selfM.status);
  const bobRejectMcp = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(mcpSubmit.result_id)}/decision`, { decision: 'rejected', note: '缺少履约周期说明' });
  check('Bob 退回 MCP 交付成功', bobRejectMcp.status === 200, bobRejectMcp.status);
  const ctxAfterReject = await mcpCall(aliceMcp, 'work_context', { workspace_id: mcpWsId, client: 'WorkBuddy', record_activity: false });
  check('外部交付被退回后 work_context 的 feedback 含退回原因', (ctxAfterReject.feedback ?? []).some((f) => String(f.content).includes('缺少履约周期说明') || String(f.reason || '').includes('缺少履约周期说明')), JSON.stringify(ctxAfterReject.feedback ?? []).slice(0, 160));

  // ---------- 12) 权限与隐私 ----------
  const privConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: 'Alice 私有会话', members: [{ model: modelA, name: '私密助手' }] });
  const privChatId = privConv.json?.data?.id;
  const bobGetPriv = await http(bobCookie, 'GET', `/api/v1/chat/conversations/${privChatId}`);
  const bobThreads = await http(bobCookie, 'GET', '/api/v1/threads');
  check('私有会话不能被 Bob 读取（404）也不出现在他的线程列表', bobGetPriv.status === 404 && !(bobThreads.json?.data?.items ?? []).some((i) => i.chat_id === privChatId), `${bobGetPriv.status}`);
  const bobWritePriv = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${privChatId}/messages`, { content: '越权写入' });
  check('对他人私有会话发消息被拒（404）', bobWritePriv.status === 404, bobWritePriv.status);

  // listThreads 也能列出无 Work 绑定的会话
  const unboundId = 'chat_unbound_test1';
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at) VALUES (?, 'alice', '无 Work 独立会话', 'single', '', 'round', '', '', ?, ?)").run(unboundId, now, now);
    db.prepare("INSERT INTO chat_messages(id, conversation_id, role, author_name, content, status, created_at) VALUES ('cmsg_unbound_1', ?, 'user', 'Alice', '独立会话里的消息', 'done', ?)").run(unboundId, now);
  });
  const aliceThreads = await http(aliceCookie, 'GET', '/api/v1/threads');
  const unboundRow = (aliceThreads.json?.data?.items ?? []).find((i) => i.chat_id === unboundId);
  check('listThreads 一并列出没有绑定 Work 的独立会话', Boolean(unboundRow) && unboundRow.workspace_id === '' && unboundRow.last_message_preview.includes('独立会话里的消息'), JSON.stringify(unboundRow || null).slice(0, 120));
  const bobUnbound = (await http(bobCookie, 'GET', '/api/v1/threads')).json?.data?.items ?? [];
  check('无 Work 独立会话不会泄漏给其他用户', !bobUnbound.some((i) => i.chat_id === unboundId));

  await aliceMcp.close();
  await bobMcp.close();
} catch (error) {
  console.error('SESSION PRIMITIVES TEST ERROR:', error);
  console.error(serverLog.slice(-3000));
  process.exitCode = 1;
} finally {
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([once(server, 'exit'), sleep(8000)]);
    if (server.exitCode === null) { try { server.kill('SIGKILL'); } catch { /* ignore */ } }
  }
  await new Promise((resolve) => mockGateway.close(resolve));
  try { fs.rmSync(allowedDir, { recursive: true, force: true }); fs.rmSync(outsideDir, { recursive: true, force: true }); fs.rmSync(fakeBinDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((item) => !item.pass);
console.log(`\nSUMMARY session-primitives-unify: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => item.name).join(' | '));
  process.exitCode = 1;
}
