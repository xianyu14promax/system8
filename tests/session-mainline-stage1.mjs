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
 * 第一阶段「会话主干与可信交付闭环」专项隔离测试（串行）。
 * 覆盖 WP1 权限/私有记忆、WP2 列表字段、WP3 接力/fork/精准打回、WP4 CLI 自动交付与退回 v2 / 模型存交付 / 私有共享桥 / closed 重开。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = process.env.CAPCLOUD_DATA_DIR;
const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-s1-allowed-'));
const managedRoot = path.join(allowedDir, 'managed');
fs.mkdirSync(managedRoot, { recursive: true });
const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-s1-bin-'));
const fakeLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's8-s1-log-')), 'fake-cli.log');
fs.writeFileSync(path.join(allowedDir, 'readme.txt'), '测试目录里的样例文件\n', 'utf8');

// ---------- 假 CLI ----------
const fakeCliScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeCliScript, `
import fs from 'node:fs';
import path from 'node:path';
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
if (process.env.FAKE_CLI_LOG) {
  try { fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({ at: Date.now(), cwd: process.cwd(), prompt: input }) + '\\n'); } catch {}
}
const writeReport = (content) => { try { fs.writeFileSync(path.join(process.cwd(), '报告.md'), content, 'utf8'); } catch {} };
const reject = input.includes('交付被退回') || input.includes('数字口径错了') || input.includes('改成新口径');
let text = '假 CLI 完成：本轮没有文件变更。';
if (input.includes('V3需')) { writeReport('V3-CONTENT 第三版口径\\n'); text = 'V3 已写好。'; }
else if (reject) { writeReport('V2-CONTENT 按退回意见修正\\n'); text = '已按退回意见修改文件并保存为 V2。'; }
else if (input.includes('WRITE_V1')) { writeReport('V1-CONTENT 第一版口径\\n'); text = 'V1 已写好。'; }
else if (input.includes('NOCHANGE')) { text = '本轮只做说明，没有改动任何文件。'; }
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'fake-s1' });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Write', input: { file_path: '报告.md' } }] } });
emit({ type: 'result', result: text, session_id: 'fake-s1', usage: { input_tokens: 10, output_tokens: 6 } });
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeCliScript}" %*\r\n`, 'utf8');

// ---------- mock 模型网关 ----------
const gatewayRequests = [];
let mockPort = 0;
const mockGateway = nodeHttp.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages.find((m) => m.role === 'system')?.content || '';
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  gatewayRequests.push({ model: body.model, system, lastUser });
  let reply = `模型完成：${String(lastUser).replace(/\s+/g, ' ').slice(0, 20)}`;
  if (system.includes('ROUNDROBIN')) {
    if (system.includes('这一轮是队友「乙模型」')) reply = 'ROUNDROBIN 三轮完成：已确认。';
    else if (system.includes('这一轮是队友「甲模型」')) reply = '@甲模型 回头确认一下 ROUNDROBIN';
    else reply = '@乙模型 请复核 ROUNDROBIN';
  } else if (system.includes('方案模型') || String(lastUser).includes('写一段方案')) {
    reply = 'MODEL-REPLY-UNIQUE-2026 第一行\n第二行：可直接交付';
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  const send = (content) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  send(reply);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});

async function listenFree(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(id, name, condition, detail = '') {
  results.push({ id, name, pass: Boolean(condition), detail: String(detail ?? '').slice(0, 600) });
  console.log(`${condition ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? `: ${String(detail).slice(0, 220)}` : ''}`);
}

// 进程内安全默认值：不设 env 时 runAgentTurn 仍拒绝
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
const disabledOutcome = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: '测试' });
check('23a', '未设置 CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME=1 时 runAgentTurn 返回 LOCAL_RUNTIME_DISABLED（不产生子进程）', disabledOutcome.ok === false && disabledOutcome.code === 'LOCAL_RUNTIME_DISABLED', disabledOutcome.code);
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = managedRoot;
const forbiddenOutcome = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: '测试' });
check('23b', '工作目录不在 CAPCLOUD_AGENT_WORKDIR_ROOTS 内仍被 AGENT_WORKDIR_FORBIDDEN 拒绝', forbiddenOutcome.ok === false && forbiddenOutcome.code === 'AGENT_WORKDIR_FORBIDDEN', forbiddenOutcome.code);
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
    CAPCLOUD_CHAT_WORKDIR_ROOT: managedRoot,
    CAPCLOUD_CHAT_GATEWAY_URL: MOCK_GATEWAY,
    CAPCLOUD_CHAT_MAX_FOLLOWUPS: '6',
    CAPCLOUD_CHAT_MAX_TURNS: '10',
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_CLI_LOG: fakeLog,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

async function waitHealth() {
  for (let i = 0; i < 120; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('server not healthy');
}
async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' }, body: JSON.stringify({ token }) });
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
async function postMessage(cookie, chatId, body) {
  const r = await fetch(`${BASE}/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST', headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream', cookie }, body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text };
}
async function getConv(cookie, chatId) {
  const r = await http(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`);
  return r.json?.data || null;
}
async function waitConv(cookie, chatId, predicate = (d) => d && d.session_state !== 'working' && !(d.messages ?? []).some((m) => m.status === 'streaming'), timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await getConv(cookie, chatId);
    if (last && predicate(last)) return last;
    await sleep(150);
  }
  return last;
}
async function waitFor(fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = await fn();
    if (out) return out;
    await sleep(150);
  }
  return null;
}
function readFakeLog() {
  try { return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
async function withDb(fn) {
  let lastErr = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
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
function deliveryCardsOf(conv) {
  return (conv?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery' && m.meta?.copied !== true);
}
function userRejectMessages(conv) {
  return (conv?.messages ?? []).filter((m) => m.role === 'user' && m.meta?.kind === 'delivery_rejected');
}
async function getArtifactText(cookie, resultId, index = 0) {
  const r = await fetch(`${BASE}/api/v1/results/${encodeURIComponent(resultId)}/artifacts/${index}`, { headers: { cookie, 'x-system8-request': '1' } });
  return { status: r.status, text: await r.text() };
}

let aliceCookie = '';
let bobCookie = '';
let carolCookie = '';
let modelA = '';
let modelB = '';
let providerId = '';

try {
  await waitHealth();
  aliceCookie = await login(demoToken('alice'));
  bobCookie = await login(demoToken('bob'));
  carolCookie = await login(demoToken('carol'));

  const prov = await http(aliceCookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock', protocol: 'chat', base_url: 'http://127.0.0.1:1', api_key: 'sk-s1-test-123456', models: ['mock-a', 'mock-b'], key_policy: 'sticky',
  });
  providerId = prov.json?.data?.id;
  const modelsRes = await http(aliceCookie, 'GET', '/api/v1/chat/models');
  modelA = (modelsRes.json?.data?.items ?? []).find((m) => m.provider_id === providerId && m.model === 'mock-a')?.key || '';
  modelB = (modelsRes.json?.data?.items ?? []).find((m) => m.provider_id === providerId && m.model === 'mock-b')?.key || '';
  check('E0', '隔离服务与测试模型就绪', Boolean(modelA && modelB), `${modelA} ${modelB}`);
  await http(aliceCookie, 'PUT', '/api/v1/memory/alice_secret_s1', { value: 'PRIVATE-MEMORY-MARKER-S1-9988' });

  // ================= A 组：权限与私有记忆 =================
  const teamWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'A组团队共享工作', goal: '权限验证', visibility: 'team' });
  const teamWsId = teamWork.json?.data?.id;
  const directRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${teamWsId}/chats`, { title: '与助手单独聊A', relation: 'agent_direct', members: [{ model: modelA, name: '私聊助手' }] });
  const directChatId = directRes.json?.data?.chat_id;
  const directDetail = directRes.json?.data || {};
  check('A1a', 'Alice 在团队工作下创建 agent_direct 单独聊并写入 participant_only=1', boolAll(directRes.status === 201, directChatId, directDetail.participant_only === 1, (directDetail.participants ?? []).some((p) => p.person_id === 'alice')), `status=${directRes.status} flag=${directDetail.participant_only}`);
  const aliceReadDirect = await getConv(aliceCookie, directChatId);
  const aliceSendDirect = await postMessage(aliceCookie, directChatId, { content: '@私聊助手 只有我俩能看到' });
  check('A1b', 'Alice 能正常读写自己的单独聊', Boolean(aliceReadDirect) && aliceSendDirect.status === 200, `read=${Boolean(aliceReadDirect)} send=${aliceSendDirect.status}`);
  await waitConv(aliceCookie, directChatId);

  const bobThreads = await http(bobCookie, 'GET', '/api/v1/threads');
  const bobWorkspaceChats = await http(bobCookie, 'GET', `/api/v1/workspaces/${teamWsId}/chats`);
  const bobWsMeta = await http(bobCookie, 'GET', `/api/v1/threads/${teamWsId}`);
  const bobGetDirect = await http(bobCookie, 'GET', `/api/v1/chat/conversations/${directChatId}`);
  const msgCountBefore = await withDb((db) => Number(db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE conversation_id = ?').get(directChatId).c));
  const bobPostDirect = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/messages`, { content: 'Bob 越界发言' });
  const msgCountAfter = await withDb((db) => Number(db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE conversation_id = ?').get(directChatId).c));
  const bobForkDirect = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/fork`, {});
  const bobAddDirect = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/members`, { model: modelA, name: '外部' });
  check('A2a', 'Bob 的 GET /threads 不含 Alice 的单独聊', !(bobThreads.json?.data?.items ?? []).some((i) => i.chat_id === directChatId), (bobThreads.json?.data?.items ?? []).length);
  check('A2b', 'Bob 的 GET /workspaces/:id/chats 不含这条单独聊（也不泄漏标题/预览）', !(bobWorkspaceChats.json?.data?.items ?? []).some((i) => i.chat_id === directChatId) && !JSON.stringify(bobWorkspaceChats.json).includes('与助手单独聊A'), (bobWorkspaceChats.json?.data?.items ?? []).length);
  check('A2c', 'Bob 的 GET /threads/:wsId meta.chats[] 不含这条单独聊', !(bobWsMeta.json?.data?.chats ?? []).some((c) => c.chat_id === directChatId), (bobWsMeta.json?.data?.chats ?? []).length);
  check('A2d', 'Bob 直接 GET 这条单独聊详情返回 404 且不泄漏', bobGetDirect.status === 404, bobGetDirect.status);
  check('A2e', 'Bob 直接往单独聊发消息返回 404 且消息表没有新增', bobPostDirect.status === 404 && msgCountAfter === msgCountBefore && !JSON.stringify(bobPostDirect.json ?? {}).includes('与你'), `${bobPostDirect.status} ${msgCountBefore}->${msgCountAfter}`);
  check('A2f', 'Bob 对单独聊调 fork / 加成员接口均返回 404', bobForkDirect.status === 404 && bobAddDirect.status === 404, `${bobForkDirect.status}/${bobAddDirect.status}`);
  check('A2g', 'Carol（非同团队、无工作角色）访问单独聊 404 且列表不可见', (await http(carolCookie, 'GET', `/api/v1/chat/conversations/${directChatId}`)).status === 404 && !((await http(carolCookie, 'GET', '/api/v1/threads')).json?.data?.items ?? []).some((i) => i.chat_id === directChatId));

  const addBobPart = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/participants`, { person_id: 'bob' });
  const bobReadAfterAdd = await http(bobCookie, 'GET', `/api/v1/chat/conversations/${directChatId}`);
  const bobSendAfterAdd = await postMessage(bobCookie, directChatId, { content: 'Bob 成为参与者后可以发言' });
  check('A3a', 'Alice 把 Bob 加入参与者后 Bob 能读到并发言', addBobPart.status === 201 && bobReadAfterAdd.status === 200 && bobSendAfterAdd.status === 200, `${addBobPart.status}/${bobReadAfterAdd.status}/${bobSendAfterAdd.status}`);
  await waitConv(aliceCookie, directChatId);
  const removeBob = await http(aliceCookie, 'DELETE', `/api/v1/chat/conversations/${directChatId}/participants/bob`);
  const bobReadAfterRemove = await http(bobCookie, 'GET', `/api/v1/chat/conversations/${directChatId}`);
  check('A3b', '移除 Bob 后 Bob 再次 404', removeBob.status === 200 && bobReadAfterRemove.status === 404, `${removeBob.status}/${bobReadAfterRemove.status}`);
  const removeCreator = await http(aliceCookie, 'DELETE', `/api/v1/chat/conversations/${directChatId}/participants/alice`);
  check('A3c', '不能移除会话创建者本人导致无主', removeCreator.status === 400, removeCreator.status);
  const bobForkOk = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/fork`, {});
  check('A3d', '非参与者 Bob 在移除后 fork 仍 404', bobForkOk.status === 404, bobForkOk.status);

  // 无 Work 独立会话
  const pureChatId = 'chat_independent_s1';
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at) VALUES (?, 'alice', '无归属独立会话S1', 'single', '', 'round', '', '', ?, ?, ?)").run(pureChatId, now, now, now);
    db.prepare("INSERT OR IGNORE INTO chat_messages(id, conversation_id, role, author_name, content, status, created_at) VALUES ('cmsg_indep_s1', ?, 'user', 'Alice', '独立会话内容', 'done', ?)").run(pureChatId, now);
  });
  const aliceThreadsA = await http(aliceCookie, 'GET', '/api/v1/threads');
  const bobThreadsA = await http(bobCookie, 'GET', '/api/v1/threads');
  const pureMeta = await http(aliceCookie, 'GET', `/api/v1/threads/${pureChatId}`);
  check('A4a', '无 Work 独立会话只在 Alice 的 /threads 里可见（Bob 列表不含、详情 404）', (aliceThreadsA.json?.data?.items ?? []).some((i) => i.chat_id === pureChatId) && !(bobThreadsA.json?.data?.items ?? []).some((i) => i.chat_id === pureChatId) && (await http(bobCookie, 'GET', `/api/v1/chat/conversations/${pureChatId}`)).status === 404);
  check('B7a', 'getThreadMeta(纯会话 chat_id) 返回 workspace_id 为空、chat_id/title/session_state 正确', pureMeta.status === 200 && pureMeta.json?.data?.workspace_id === '' && pureMeta.json?.data?.chat_id === pureChatId && pureMeta.json?.data?.title === '无归属独立会话S1' && Boolean(pureMeta.json?.data?.session_state), JSON.stringify(pureMeta.json?.data));
  const teamThreadRow = (aliceThreadsA.json?.data?.items ?? []).find((i) => i.workspace_id === teamWsId && i.relation === 'main');
  const bobTeamThreadRow = ((await http(bobCookie, 'GET', '/api/v1/threads')).json?.data?.items ?? []).find((i) => i.workspace_id === teamWsId && i.relation === 'main');
  check('B7b', 'listThreads 返回真实 owner_name / is_mine（Alice 是主人、Bob 不是）', teamThreadRow?.owner_name === 'Alice' && teamThreadRow?.is_mine === true && bobTeamThreadRow?.owner_name === 'Alice' && bobTeamThreadRow?.is_mine === false, JSON.stringify({ a: teamThreadRow?.owner_name, am: teamThreadRow?.is_mine, b: bobTeamThreadRow?.owner_name, bm: bobTeamThreadRow?.is_mine }));

  // 私有记忆
  const privateConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '私有记忆会话', members: [{ model: modelA, name: '记忆模型' }] });
  const privateChatId = privateConv.json?.data?.id;
  const privateWsId = privateConv.json?.data?.workspace_id;
  await postMessage(aliceCookie, privateChatId, { content: 'MEMTEST1 你还记得我的偏好吗' });
  await waitConv(aliceCookie, privateChatId);
  const memReq1 = [...gatewayRequests].reverse().find((r) => r.system.includes('MEMTEST1') || r.lastUser.includes('MEMTEST1'));
  check('A5a', '私有工作 + 唯一人类参与者（Alice）+ 模型成员：prompt 包含 Alice 私有记忆标记', Boolean(memReq1) && memReq1.system.includes('PRIVATE-MEMORY-MARKER-S1-9988'));
  await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${privateChatId}/participants`, { person_id: 'bob' });
  await postMessage(aliceCookie, privateChatId, { content: 'MEMTEST2 再加入 Bob 后还注入吗' });
  await waitConv(aliceCookie, privateChatId);
  const memReq2 = [...gatewayRequests].reverse().find((r) => r.system.includes('MEMTEST2') || r.lastUser.includes('MEMTEST2'));
  check('A5b', '把 Bob 加为同一会话人类参与者后：无论谁触发，prompt 都不再包含 Alice 私有记忆标记', Boolean(memReq2) && !memReq2.system.includes('PRIVATE-MEMORY-MARKER-S1-9988') && !memReq2.lastUser.includes('PRIVATE-MEMORY-MARKER-S1-9988'));
  // 团队可见工作同样不注入
  const teamMemConv = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: '团队记忆验证', goal: 'mem', visibility: 'team' });
  const teamMemWs = teamMemConv.json?.data?.id;
  const tmChat = await http(aliceCookie, 'POST', `/api/v1/workspaces/${teamMemWs}/chats`, { members: [{ model: modelA, name: '团队模型' }] });
  await postMessage(aliceCookie, tmChat.json?.data?.chat_id, { content: 'MEMTEST3 团队工作还会注入吗' });
  await waitConv(aliceCookie, tmChat.json?.data?.chat_id);
  const memReq3 = [...gatewayRequests].reverse().find((r) => r.system.includes('MEMTEST3') || r.lastUser.includes('MEMTEST3'));
  check('A5c', 'team 共享工作会话：prompt 不包含私有记忆标记', Boolean(memReq3) && !memReq3.system.includes('PRIVATE-MEMORY-MARKER-S1-9988'));
  const preview = await http(aliceCookie, 'GET', `/api/v1/workspaces/${privateWsId}/context-preview`);
  check('A5d', 'context-preview 响应不含 prompt_preview 字段与私有记忆值', preview.status === 200 && !JSON.stringify(preview.json ?? {}).includes('prompt_preview') && !JSON.stringify(preview.json ?? {}).includes('PRIVATE-MEMORY-MARKER-S1-9988'), JSON.stringify({ memory: preview.json?.data?.memory }));
  check('A6', 'Carol（无角色第三方）访问私有会话与工作详情全部 404', (await http(carolCookie, 'GET', `/api/v1/chat/conversations/${privateChatId}`)).status === 404 && (await http(carolCookie, 'GET', `/api/v1/workspaces/${privateWsId}`)).status === 404);

  // ================= B 组：列表字段 / 多会话 =================
  const teamMainChat = (aliceThreadsA.json?.data?.items ?? []).find((i) => i.workspace_id === teamWsId && i.relation === 'main')?.chat_id;
  const c2 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${teamWsId}/chats`, { title: 'B8 分支二', relation: 'branch', members: [{ model: modelA, name: 'B8助手' }] });
  const c3 = await http(aliceCookie, 'POST', `/api/v1/workspaces/${teamWsId}/chats`, { title: 'B8 分支三', relation: 'branch', members: [{ model: modelA, name: 'B8助手2' }] });
  const chatsT = await http(aliceCookie, 'GET', `/api/v1/workspaces/${teamWsId}/chats`);
  const visibleIds = (chatsT.json?.data?.items ?? []).map((i) => i.chat_id);
  check('B8a', '同一 Work 关联 3+ 条共享会话（main + 2 分支 + agent_direct 仅 Alice 可见）列表各返回不同 chat_id', visibleIds.includes(teamMainChat) && visibleIds.includes(c2.json?.data?.chat_id) && visibleIds.includes(c3.json?.data?.chat_id) && visibleIds.includes(directChatId) && new Set(visibleIds).size === visibleIds.length, visibleIds.join(','));
  const aliceThreadsB = await http(aliceCookie, 'GET', '/api/v1/threads');
  const boxRows = (aliceThreadsB.json?.data?.items ?? []).filter((i) => [teamMainChat, c2.json?.data?.chat_id, c3.json?.data?.chat_id].includes(i.chat_id));
  check('B8b', 'listThreads 对同一 Work 的多条会话逐条返回（主讨论 + 2 分支共 3 行）', boxRows.length === 3 && new Set(boxRows.map((r) => r.chat_id)).size === 3, boxRows.map((r) => `${r.relation}:${r.chat_id}`).join(','));
  const metaWithChat = await http(aliceCookie, 'GET', `/api/v1/threads/${teamWsId}?chat_id=${c2.json?.data?.chat_id}`);
  const metaNoChat = await http(aliceCookie, 'GET', `/api/v1/threads/${teamWsId}`);
  check('B8c', 'getThreadMeta 传 chat_id 返回目标分会话、不传返回主会话', metaWithChat.json?.data?.conversation_id === c2.json?.data?.chat_id && metaNoChat.json?.data?.conversation_id === teamMainChat, `${metaWithChat.json?.data?.conversation_id} / ${metaNoChat.json?.data?.conversation_id}`);

  // ================= C 组：执行循环 / fork / 打回 =================
  const rrConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: 'A-B-A接力', members: [{ model: modelA, name: '甲模型' }, { model: modelB, name: '乙模型' }] });
  const rrChatId = rrConv.json?.data?.id;
  const gwBeforeRR = gatewayRequests.length;
  await postMessage(aliceCookie, rrChatId, { content: '@甲模型 ROUNDROBIN 开始检查' });
  const rrAfter = await waitConv(aliceCookie, rrChatId);
  const rrCalls = gatewayRequests.slice(gwBeforeRR).filter((r) => r.system.includes('ROUNDROBIN'));
  const rrAssistants = (rrAfter?.messages ?? []).filter((m) => m.role === 'assistant');
  const aCalls = rrCalls.filter((r) => r.system.includes('甲模型') && !r.system.includes('这一轮是队友「甲模型」')).length;
  const bCalls = rrCalls.filter((r) => r.system.includes('这一轮是队友「甲模型」')).length;
  check('C10a', 'A→B→A 回头接力：甲模型被真实调用 2 次、乙模型 1 次（不再被 queuedIds 粗暴丢弃）', aCalls === 2 && bCalls === 1 && rrCalls.length === 3, `a=${aCalls} b=${bCalls} total=${rrCalls.length}`);
  check('C10b', '回复顺序落库：甲 → 乙（队友@接力）→ 甲收尾，且未突破轮次上限', rrAssistants.length === 3 && rrAssistants[0].author_name === '甲模型' && rrAssistants[1].author_name === '乙模型' && rrAssistants[1].stage === 'called' && rrAssistants[2].author_name === '甲模型' && String(rrAssistants[2].content).includes('三轮完成'), rrAssistants.map((m) => `${m.author_name}:${m.stage}`).join('|'));

  // fork 审批隔离
  const apConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: 'fork审批源', members: [{ model: modelA, name: '审批模型' }] });
  const apChatId = apConv.json?.data?.id;
  const apMemberId = apConv.json?.data?.members?.[0]?.id;
  const apCreated = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${apChatId}/approvals`, { summary: '需要写正式文件', member_id: apMemberId });
  const apId = apCreated.json?.data?.approval?.id;
  const apFork = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${apChatId}/fork`, {});
  const apForkId = apFork.json?.data?.chat_id;
  const apForkMsg = (apFork.json?.data?.messages ?? []).find((m) => m.meta?.kind === 'approval');
  check('C11a', 'fork 复制出的审批卡 meta.copied=true 且原 pending 状态被归档为 archived（不可操作）', apForkMsg?.meta?.copied === true && apForkMsg?.meta?.status === 'archived' && apForkMsg?.meta?.original_status === 'pending' && apForkMsg?.meta?.copied_from_chat === apChatId, JSON.stringify(apForkMsg?.meta));
  const decideAp = await http(aliceCookie, 'POST', `/api/v1/chat/approvals/${apId}/decide`, { decision: 'approve' });
  const apAfter = await getConv(aliceCookie, apChatId);
  const apForkAfter = await getConv(aliceCookie, apForkId);
  const origApMsgAfter = (apAfter?.messages ?? []).find((m) => m.meta?.kind === 'approval');
  const forkApMsgAfter = (apForkAfter?.messages ?? []).find((m) => m.meta?.kind === 'approval');
  check('C11b', '裁决原审批只影响原会话；fork 副本里的审批卡状态不被连带修改', decideAp.status === 200 && origApMsgAfter?.meta?.status === 'approved' && forkApMsgAfter?.meta?.status === 'archived' && forkApMsgAfter?.meta?.copied === true, `${origApMsgAfter?.meta?.status}/${forkApMsgAfter?.meta?.status}`);

  // fork 交付隔离 + 私密性
  const fdWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'fork交付源工作', goal: 'x', visibility: 'team' });
  const fdWs = fdWork.json?.data?.id;
  const fdChatRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${fdWs}/chats`, { relation: 'branch', title: 'fork交付源会话', members: [{ model: modelA, name: '交付源模型' }] });
  const fdChatId = fdChatRes.json?.data?.chat_id;
  const fdArt = await http(aliceCookie, 'POST', `/api/v1/workspaces/${fdWs}/artifacts`, { name: 'src.md', kind: 'markdown', content: '# 源交付\n第一版\n' });
  const fdArtId = (fdArt.json?.data?.artifacts ?? []).find((a) => a.name === 'src.md')?.id;
  const fdSubmit = await http(aliceCookie, 'POST', `/api/v1/workspaces/${fdWs}/submit`, { artifact_ids: [fdArtId], summary: 'fork源交付', checklist: ['清单1'], visibility: 'team', chat_id: fdChatId });
  const fdResult = fdSubmit.json?.data?.result_id;
  const fdFork = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${fdChatId}/fork`, {});
  const fdForkId = fdFork.json?.data?.chat_id;
  const forkCard0 = (fdFork.json?.data?.messages ?? []).find((m) => m.meta?.kind === 'delivery');
  check('C12a', 'fork 复制出的交付卡 meta.copied=true 且带 copied_from_chat', forkCard0?.meta?.copied === true && forkCard0?.meta?.copied_from_chat === fdChatId, JSON.stringify({ copied: forkCard0?.meta?.copied, from: forkCard0?.meta?.copied_from_chat }));
  const rejSrc = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(fdResult)}/decision`, { decision: 'rejected', note: '源会话退回测试' });
  await waitConv(aliceCookie, fdChatId);
  const fdForkAfter = await getConv(aliceCookie, fdForkId);
  const forkCardAfter = (fdForkAfter?.messages ?? []).find((m) => m.meta?.kind === 'delivery');
  check('C12b', '对源会话交付打回后：fork 副本里的 copied 交付卡状态保持原值不被连带改成 rejected', rejSrc.status === 200 && forkCardAfter?.meta?.copied === true && forkCardAfter?.meta?.status !== 'rejected', `forkStatus=${forkCardAfter?.meta?.status}`);
  // 私密 fork 仍私密
  const directFork = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${directChatId}/fork`, {});
  const directForkId = directFork.json?.data?.chat_id;
  const bobDirectFork = await http(bobCookie, 'GET', `/api/v1/chat/conversations/${directForkId}`);
  const bobDirectForkList = await http(bobCookie, 'GET', `/api/v1/threads`);
  check('C12c', 'agent_direct 单独聊 fork 出的副本仍 participant_only=1，Bob 仍 404 且列表不可见', directFork.status === 201 && directFork.json?.data?.participant_only === 1 && bobDirectFork.status === 404 && !(bobDirectForkList.json?.data?.items ?? []).some((i) => i.chat_id === directForkId), `${directFork.status} flag=${directFork.json?.data?.participant_only} bob=${bobDirectFork.status}`);

  // 打回精准唤醒成员 ID + 单条退回消息 + 重复打回幂等
  const mixWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'C组打回精准', goal: 'x', visibility: 'team' });
  const mixWs = mixWork.json?.data?.id;
  const mixChatRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${mixWs}/chats`, { relation: 'branch', title: '双执行者会话', members: [{ harness: 'claude', name: '甲CLI' }, { model: modelA, name: '乙模型' }] });
  const mixChatId = mixChatRes.json?.data?.chat_id;
  await postMessage(aliceCookie, mixChatId, { content: '@甲CLI WRITE_V1 请写出初版报告' });
  const mixAfterV1 = await waitConv(aliceCookie, mixChatId, (d) => deliveryCardsOf(d).length >= 1 && d.session_state !== 'working', 25000);
  const mixV1Card = deliveryCardsOf(mixAfterV1)[0];
  const mixCliId = (mixAfterV1?.members ?? []).find((m) => m.name === '甲CLI')?.id;
  check('C13a', '双执行者会话中 CLI 甲真实写文件并自动交付，卡带 agent_member_id=甲CLI', Boolean(mixV1Card) && mixV1Card.meta.agent_member_id === mixCliId && String(mixV1Card.meta.author_label).includes('甲CLI'), JSON.stringify({ agent: mixV1Card?.meta?.agent_member_id, cli: mixCliId }));
  const gwBeforeReject = gatewayRequests.length;
  const logBeforeReject = readFakeLog().length;
  const reject1 = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(mixV1Card.meta.result_id)}/decision`, { decision: 'rejected', note: '数字口径错了' });
  const mixAfterReject = await waitConv(aliceCookie, mixChatId, (d) => userRejectMessages(d).length >= 1 && deliveryCardsOf(d).length >= 2 && d.session_state !== 'working', 30000);
  const gwAfterReject = gatewayRequests.length;
  const logAfterReject = readFakeLog();
  const rejectNotices = (mixAfterReject?.messages ?? []).filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery_rejected');
  check('C13b', 'Bob 打回后：只唤醒甲CLI（假 CLI 收到含退回理由的 prompt，文件被改成 V2），模型乙未被调用', reject1.status === 200 && logAfterReject.length === logBeforeReject + 1 && logAfterReject[logAfterReject.length - 1].prompt.includes('数字口径错了') && gwAfterReject === gwBeforeReject, `fakeLog ${logBeforeReject}->${logAfterReject.length} gw ${gwBeforeReject}->${gwAfterReject}`);
  const v2Card13 = deliveryCardsOf(mixAfterReject).find((c) => c.meta.delivery_id !== mixV1Card.meta.delivery_id);
  const v2Art13 = v2Card13?.meta?.result_id ? await getArtifactText(aliceCookie, v2Card13.meta.result_id, 0) : { text: '' };
  check('C13c', '甲CLI 改稿后自动交出 V2 新交付（新 delivery_id、正文含 V2-CONTENT）', Boolean(v2Card13) && String(v2Art13.text).includes('V2-CONTENT'), String(v2Art13.text).slice(0, 40));
  check('C13d', '会话流只新增一条退回来源消息（user delivery_rejected），没有第二条 notice 双写', userRejectMessages(mixAfterReject).length === 1 && rejectNotices.length === 0, `user=${userRejectMessages(mixAfterReject).length} notice=${rejectNotices.length}`);
  const v1CardAfter = deliveryCardsOf(mixAfterReject).find((c) => c.meta.delivery_id === mixV1Card.meta.delivery_id);
  check('C13e', '被打回的 V1 卡片 meta.status=rejected 且写入了验收人 decided_by_name', v1CardAfter?.meta?.status === 'rejected' && Boolean(v1CardAfter?.meta?.decided_by_name), JSON.stringify({ status: v1CardAfter?.meta?.status, by: v1CardAfter?.meta?.decided_by_name }));
  // C14 重复打回同 result 幂等
  const logBeforeDup = readFakeLog().length;
  const rejectDup = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(mixV1Card.meta.result_id)}/decision`, { decision: 'rejected', note: '数字口径错了' });
  await sleep(1200);
  const mixAfterDup = await getConv(aliceCookie, mixChatId);
  check('C14', '同一 result 同版本重复 rejected：返回 idempotent/already，不再唤醒 Agent、不再新增退回消息', rejectDup.status === 200 && (rejectDup.json?.data?.idempotent === true || rejectDup.json?.data?.already === true) && readFakeLog().length === logBeforeDup && userRejectMessages(mixAfterDup).length === 1, `idem=${rejectDup.json?.data?.idempotent} logs=${logBeforeDup}->${readFakeLog().length}`);

  // ================= D 组：CLI 自动交付 / v2 / closed 重开 / 模型存交付 / 安全 =================
  const flowWork = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'D组交付主流程', goal: '交付闭环', visibility: 'team' });
  const flowWs = flowWork.json?.data?.id;
  const flowChatRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${flowWs}/chats`, { relation: 'branch', title: '交付主会话', members: [{ harness: 'claude', name: '交付CLI' }] });
  const flowChatId = flowChatRes.json?.data?.chat_id;
  const flowCliId = flowChatRes.json?.data?.members?.find((m) => m.name === '交付CLI')?.id;
  // C22 安全种子：在托管目录里放不该被收集的文件
  const managedDir = path.join(managedRoot, flowChatId);
  fs.mkdirSync(path.join(managedDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(managedDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(managedDir, '.git', 'config'), 'secret git config\n');
  fs.writeFileSync(path.join(managedDir, 'node_modules', 'a.md'), '依赖里的文档不该被收\n');
  fs.writeFileSync(path.join(managedDir, '.hidden.md'), '隐藏文件不该被收\n');
  fs.writeFileSync(path.join(managedDir, 'huge.txt'), 'X'.repeat(1_100_000));
  fs.writeFileSync(path.join(managedDir, 'note.tmp'), '临时文件不该被收\n');
  try { fs.symlinkSync(path.join(allowedDir, 'readme.txt'), path.join(managedDir, 'link.md')); } catch { /* Windows 无权限时跳过创建符号链接，后面按存在性验证 */ }

  await postMessage(aliceCookie, flowChatId, { content: 'WRITE_V1 请写一份报告文件' });
  const flowAfter1 = await waitConv(aliceCookie, flowChatId, (d) => deliveryCardsOf(d).length >= 1 && d.session_state !== 'working', 30000);
  const flowCards1 = deliveryCardsOf(flowAfter1);
  const flowDeliveries1 = await withDb((db) => db.prepare('SELECT * FROM workspace_deliveries WHERE workspace_id = ?').all(flowWs));
  const flowCard1 = flowCards1[0];
  check('D15a', 'CLI 真写文件后自动产生恰好 1 条交付记录 + 1 张非 copied 交付卡（meta.kind=delivery）', flowDeliveries1.length === 1 && flowCards1.length === 1 && flowCard1?.meta?.kind === 'delivery', `deliveries=${flowDeliveries1.length} cards=${flowCards1.length}`);
  check('D15b', '卡 meta 带齐 agent_member_id / chat_id / 非空 checklist / files', flowCard1?.meta?.agent_member_id === flowCliId && flowCard1?.meta?.chat_id === flowChatId && Array.isArray(flowCard1?.meta?.checklist) && flowCard1.meta.checklist.length >= 1 && flowCard1?.meta?.files?.some((f) => f.name.includes('报告')), JSON.stringify(flowCard1?.meta));
  const res1 = await http(aliceCookie, 'GET', `/api/v1/results/${encodeURIComponent(flowCard1?.meta?.result_id || '')}`);
  const art1 = await getArtifactText(aliceCookie, flowCard1?.meta?.result_id || '', 0);
  const payloadArt1 = res1.json?.data?.payload?.artifacts?.[0] || {};
  const shaOk1 = /^[a-f0-9]{64}$/i.test(String(payloadArt1.sha256 || ''));
  const crypto = await import('node:crypto');
  const actualSha1 = crypto.createHash('sha256').update(String(art1.text)).digest('hex');
  check('D15c', '交付提交人是真实发起的 Alice（不是 agent 占位），产物含报告.md 且 sha256 与实际正文一致、正文含 V1-CONTENT', res1.json?.data?.person_id === 'alice' && shaOk1 && payloadArt1.sha256 === actualSha1 && String(art1.text).includes('V1-CONTENT'), `person=${res1.json?.data?.person_id} shaMatch=${payloadArt1.sha256 === actualSha1}`);
  const artNames = (flowCard1?.meta?.files ?? []).map((f) => f.name).join(',');
  check('D22a', '托管目录里的 .git / node_modules / 隐藏文件 / .tmp / 超 1MB 文件 / 符号链接都不会被收集进交付', (flowCard1?.meta?.files ?? []).length === 1 && !/config|node_modules|a\.md|\.hidden|huge|note\.tmp|link\.md/i.test(artNames), artNames);

  // D16 无文件变更不交空气
  const deliveriesBeforeNoChange = flowDeliveries1.length;
  const cardsBeforeNoChange = flowCards1.length;
  await postMessage(aliceCookie, flowChatId, { content: 'NOCHANGE 这一轮只说明，不改文件' });
  const flowAfter2 = await waitConv(aliceCookie, flowChatId, (d) => (d.messages ?? []).filter((m) => m.role === 'assistant').length >= 2 && d.session_state !== 'working', 25000);
  const flowDeliveries2 = await withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM workspace_deliveries WHERE workspace_id = ?').get(flowWs).c);
  check('D16', 'CLI 第二轮只回文字不改文件：不新增交付记录、不新增交付卡（绝不造空气交付）', Number(flowDeliveries2) === deliveriesBeforeNoChange && deliveryCardsOf(flowAfter2).length === cardsBeforeNoChange, `deliveries=${flowDeliveries2} cards=${deliveryCardsOf(flowAfter2).length}`);

  // D17 退回 → 自动改文件 → v2 新卡
  const rejectFlow = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(flowCard1?.meta?.result_id || '')}/decision`, { decision: 'rejected', note: '改成新口径' });
  const flowAfter3 = await waitConv(aliceCookie, flowChatId, (d) => deliveryCardsOf(d).length >= 2 && d.session_state !== 'working', 30000);
  const flowCards3 = deliveryCardsOf(flowAfter3);
  const cardV2 = flowCards3.find((c) => c.meta.delivery_id !== flowCard1.meta.delivery_id);
  const artV2 = cardV2 ? await getArtifactText(aliceCookie, cardV2.meta.result_id, 0) : { text: '' };
  const flowDeliveries3 = await withDb((db) => db.prepare('SELECT * FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at ASC').all(flowWs));
  const oldCardStill = flowCards3.find((c) => c.meta.delivery_id === flowCard1.meta.delivery_id);
  check('D17a', '退回后假 CLI 按理由改文件，系统自动交出第 2 张新交付卡（新 delivery_id / result_id / run_id 第 2 次）', rejectFlow.status === 200 && Boolean(cardV2) && cardV2.meta.delivery_id !== flowCard1.meta.delivery_id && cardV2.meta.result_id !== flowCard1.meta.result_id && String(flowDeliveries3[1]?.run_id || '').endsWith('-2'), `cards=${flowCards3.length} run=${flowDeliveries3[1]?.run_id}`);
  check('D17b', 'v2 文件正文含 V2-CONTENT 且哈希与 v1 不同；旧 v1 卡仍保持 rejected', String(artV2.text).includes('V2-CONTENT') && actualSha1 !== crypto.createHash('sha256').update(String(artV2.text)).digest('hex') && oldCardStill?.meta?.status === 'rejected', `v2sha=${crypto.createHash('sha256').update(String(artV2.text)).digest('hex').slice(0, 8)}`);
  check('D17c', '退回流程仍只留一条退回来源消息', userRejectMessages(flowAfter3).length === 1, userRejectMessages(flowAfter3).length);

  // D18 自批 403 / 清单 409 / Bob 通过 → closed + completed
  const selfAccept = await http(aliceCookie, 'POST', `/api/v1/results/${encodeURIComponent(cardV2.meta.result_id)}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('D18a', 'Alice（提交人本人）验收 v2 返回 403 SELF_DECISION_FORBIDDEN，交付状态不变', selfAccept.status === 403 && selfAccept.json?.error?.code === 'SELF_DECISION_FORBIDDEN', `${selfAccept.status} ${selfAccept.json?.error?.code || ''}`);
  const bobNoCheck = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(cardV2.meta.result_id)}/decision`, { decision: 'accepted' });
  check('D18b', 'Bob 验收时不传 checklist_confirmed 返回 409 CHECKLIST_NOT_CONFIRMED', bobNoCheck.status === 409 && bobNoCheck.json?.error?.code === 'CHECKLIST_NOT_CONFIRMED', `${bobNoCheck.status} ${bobNoCheck.json?.error?.code || ''}`);
  const bobAccept = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(cardV2.meta.result_id)}/decision`, { decision: 'accepted', checklist_confirmed: true, note: '可以' });
  const flowAfterAccept = await waitConv(aliceCookie, flowChatId, (d) => d.session_state !== 'working', 15000);
  const wsAfterAccept = await withDb((db) => db.prepare('SELECT status FROM workspaces WHERE id = ?').get(flowWs));
  const cardV2After = deliveryCardsOf(flowAfterAccept).find((c) => c.meta.delivery_id === cardV2.meta.delivery_id);
  check('D18c', 'Bob 带清单确认通过后：workspace closed、会话状态=completed、v2 卡 meta.status=accepted', bobAccept.status === 200 && wsAfterAccept?.status === 'closed' && flowAfterAccept?.session_state === 'completed' && cardV2After?.meta?.status === 'accepted', `ws=${wsAfterAccept?.status} state=${flowAfterAccept?.session_state} card=${cardV2After?.meta?.status}`);

  // D19 私有交付不偷改可见性 + 显式共享后可验收
  const privFromConv = await http(aliceCookie, 'POST', '/api/v1/chat/conversations', { title: '私有模型交付', members: [{ model: modelA, name: '方案模型' }] });
  const privFromChatId = privFromConv.json?.data?.id;
  const privFromWsId = privFromConv.json?.data?.workspace_id;
  await postMessage(aliceCookie, privFromChatId, { content: '写一段方案给我' });
  const privAfterMsg = await waitConv(aliceCookie, privFromChatId);
  const privAssistant = (privAfterMsg?.messages ?? []).find((m) => m.role === 'assistant' && m.status === 'done');
  check('D21a', '模型成员正常回复（含唯一标记文本）', Boolean(privAssistant) && String(privAssistant.content).includes('MODEL-REPLY-UNIQUE-2026'), String(privAssistant?.content || '').slice(0, 40));
  const saveFromMsg = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${privFromChatId}/deliveries/from-message`, { message_id: privAssistant.id });
  const privArtText = saveFromMsg.json?.data?.result_id ? await getArtifactText(aliceCookie, saveFromMsg.json.data.result_id, 0) : { text: '' };
  const privCard = deliveryCardsOf(await waitConv(aliceCookie, privFromChatId)).find((c) => c.meta.delivery_id === saveFromMsg.json?.data?.delivery_id);
  check('D21b', '模型回复「存为交付」：201 返回真实 delivery_id/result_id，产物正文与回复一字不差', saveFromMsg.status === 201 && Boolean(saveFromMsg.json?.data?.delivery_id) && String(privArtText.text) === String(privAssistant.content), `status=${saveFromMsg.status}`);
  check('D21c', '存为交付写回原会话 chat_id 且卡带 checklist（供勾选）', privCard?.meta?.chat_id === privFromChatId && privFromChatId === saveFromMsg.json?.data?.chat_id && Array.isArray(privCard?.meta?.checklist) && privCard.meta.checklist.length >= 1, JSON.stringify({ chat: saveFromMsg.json?.data?.chat_id, checklist: privCard?.meta?.checklist?.length }));
  const bobSaveFromMsg = await http(bobCookie, 'POST', `/api/v1/chat/conversations/${privFromChatId}/deliveries/from-message`, { message_id: privAssistant.id });
  check('D21d', 'Bob（对私有会话无权限）调 from-message 被拒（404）', bobSaveFromMsg.status === 404, bobSaveFromMsg.status);
  const visibleNow = await withDb((db) => ({ ws: db.prepare('SELECT visibility FROM workspaces WHERE id = ?').get(privFromWsId)?.visibility, res: db.prepare('SELECT visibility FROM results WHERE id = ?').get(saveFromMsg.json?.data?.result_id)?.visibility }));
  check('D19a', '新建私有会话产出的交付保持 private（未偷改可见性）', visibleNow.ws === 'private' && visibleNow.res === 'private', JSON.stringify(visibleNow));
  const bobAcceptPriv = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(saveFromMsg.json?.data?.result_id || '')}/decision`, { decision: 'accepted', checklist_confirmed: true });
  const afterPrivTry = await withDb((db) => db.prepare('SELECT visibility FROM workspaces WHERE id = ?').get(privFromWsId)?.visibility);
  check('D19b', 'Bob 直接验收私有交付被明确拒绝（403 DECISION_NOT_ALLOWED / 404 RESULT_NOT_FOUND 不泄漏）且工作可见性仍为 private', [403, 404].includes(bobAcceptPriv.status) && afterPrivTry === 'private' && bobAcceptPriv.json?.error?.code, `${bobAcceptPriv.status} ${bobAcceptPriv.json?.error?.code || ''} vis=${afterPrivTry}`);
  const shareTeam = await http(aliceCookie, 'PUT', `/api/v1/workspaces/${privFromWsId}`, { visibility: 'team' });
  const visibleAfter = await withDb((db) => ({ ws: db.prepare('SELECT visibility FROM workspaces WHERE id = ?').get(privFromWsId)?.visibility, res: db.prepare('SELECT visibility FROM results WHERE id = ?').get(saveFromMsg.json?.data?.result_id)?.visibility }));
  const bobAcceptShared = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(saveFromMsg.json?.data?.result_id || '')}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('D19c', 'Alice 显式共享给团队后：workspace 与 results 都变 team，Bob 再验收成功', shareTeam.status === 200 && visibleAfter.ws === 'team' && visibleAfter.res === 'team' && bobAcceptShared.status === 200, `${shareTeam.status} ws=${visibleAfter.ws} res=${visibleAfter.res} accept=${bobAcceptShared.status}`);

  // D20 closed 后原会话再干活能合法重开并交 v3
  await postMessage(aliceCookie, flowChatId, { content: 'V3需 请再改成第三版口径' });
  const flowAfterV3 = await waitConv(aliceCookie, flowChatId, (d) => deliveryCardsOf(d).length >= 3 && d.session_state !== 'working', 30000);
  const flowCardsV3 = deliveryCardsOf(flowAfterV3);
  const cardV3 = flowCardsV3.find((c) => c.meta.delivery_id !== flowCard1.meta.delivery_id && c.meta.delivery_id !== cardV2.meta.delivery_id);
  const artV3 = cardV3 ? await getArtifactText(aliceCookie, cardV3.meta.result_id, 0) : { text: '' };
  const flowDeliveries4 = await withDb((db) => db.prepare('SELECT * FROM workspace_deliveries WHERE workspace_id = ? ORDER BY created_at ASC').all(flowWs));
  const wsAfterV3 = await withDb((db) => db.prepare('SELECT status FROM workspaces WHERE id = ?').get(flowWs)?.status);
  const eventsAfter = await http(aliceCookie, 'GET', `/api/v1/workspaces/${flowWs}/events`);
  const eventTypes = (eventsAfter.json?.data?.items ?? eventsAfter.json?.data?.events ?? []).map((e) => e.event_type || e.eventType || e.type);
  const noDeliveryError = !(flowAfterV3?.messages ?? []).some((m) => m.meta?.kind === 'delivery_error');
  check('D20a', '已 closed 的原会话再发消息让 CLI 改稿：合法重开并产生第 3 次交付（不报 WORKSPACE_CLOSED）', flowDeliveries4.length === 3 && Boolean(cardV3) && String(artV3.text).includes('V3-CONTENT') && noDeliveryError, `deliveries=${flowDeliveries4.length} card=${Boolean(cardV3)} err=${!noDeliveryError}`);
  check('D20b', 'workspace.reopened 事件有记录且工作状态进入新一轮待验收', eventTypes.includes('workspace.reopened') && wsAfterV3 === 'submitted', `status=${wsAfterV3} events=${eventTypes.slice(-4).join(',')}`);

  // closed 保护仍有效（外部 submitWorkspace 对 closed 仍抛 WORKSPACE_CLOSED）
  const closedWs = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'closed保护验证', goal: 'x', visibility: 'team' });
  const closedWsId = closedWs.json?.data?.id;
  const cArt = await http(aliceCookie, 'POST', `/api/v1/workspaces/${closedWsId}/artifacts`, { name: 'c.md', kind: 'markdown', content: '# 内容\n正文\n' });
  const cArtId = (cArt.json?.data?.artifacts ?? []).find((a) => a.name === 'c.md')?.id;
  const cSubmit = await http(aliceCookie, 'POST', `/api/v1/workspaces/${closedWsId}/submit`, { artifact_ids: [cArtId], summary: '关闭前交付', checklist: ['完整'], visibility: 'team' });
  const cAccept = await http(bobCookie, 'POST', `/api/v1/results/${encodeURIComponent(cSubmit.json?.data?.result_id || '')}/decision`, { decision: 'accepted', checklist_confirmed: true });
  const submitAfterClosed = await http(aliceCookie, 'POST', `/api/v1/workspaces/${closedWsId}/submit`, { artifact_ids: [cArtId], summary: '关闭后再交', checklist: ['完整'], visibility: 'team' });
  check('D20c', 'submitWorkspace 自身对 closed 工作的检查未被削弱：普通提交仍 409 WORKSPACE_CLOSED', cAccept.status === 200 && submitAfterClosed.status === 409 && submitAfterClosed.json?.error?.code === 'WORKSPACE_CLOSED', `${submitAfterClosed.status} ${submitAfterClosed.json?.error?.code || ''}`);

  // D21e 纯无 Work 会话 from-message 自动绑定轻量私有工作并把卡写回原会话
  const pureId2 = 'chat_pure_store_s1';
  const sourceText = 'PURE-SESSION-REPLY 正文：一行到底\n第二段';
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at) VALUES (?, 'alice', '纯会话存交付', 'single', '', 'round', '', '', ?, ?, ?)").run(pureId2, now, now, now);
    db.prepare("INSERT OR IGNORE INTO chat_messages(id, conversation_id, role, author_name, content, status, created_at) VALUES ('cmsg_pure_assist_s1', ?, 'assistant', '模型助手', ?, 'done', ?)").run(pureId2, sourceText, now);
  });
  const pureSave = await http(aliceCookie, 'POST', `/api/v1/chat/conversations/${pureId2}/deliveries/from-message`, { message_id: 'cmsg_pure_assist_s1', file_name: '../evil.md' });
  const pureConvAfter = await getConv(aliceCookie, pureId2);
  const pureCard = deliveryCardsOf(pureConvAfter)[0];
  const pureWs = await withDb((db) => db.prepare('SELECT id, visibility FROM workspaces WHERE id = ?').get(pureConvAfter?.workspace_id));
  check('D21e', '无 Work 纯会话存交付：自动绑定轻量私有工作容器，交付卡写回原 chat_id（chat.id 不变）', pureSave.status === 201 && Boolean(pureConvAfter?.workspace_id) && pureWs?.visibility === 'private' && pureCard?.meta?.chat_id === pureId2 && pureSave.json?.data?.chat_id === pureId2, `status=${pureSave.status} ws=${pureWs?.id} vis=${pureWs?.visibility}`);
  const pureFiles = pureSave.json?.data?.files ?? [];
  const pureArtText = pureSave.json?.data?.result_id ? await getArtifactText(aliceCookie, pureSave.json.data.result_id, 0) : { text: '' };
  check('D22b', '危险文件名 ../evil.md 被安全扁平化（不含 / 或 ..），且正文与源回复一字不差', pureFiles.length === 1 && !/[\\/]/.test(pureFiles[0].name) && !pureFiles[0].name.includes('..') && String(pureArtText.text) === sourceText, `name=${pureFiles[0]?.name}`);

  // MCP work_submit 仍然通过共享函数工作（回归）
  const aliceMcp = await new Client({ name: 'alice-s1', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await aliceMcp.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: { token: async () => demoToken('alice') } }));
  const mcpWs = await http(aliceCookie, 'POST', '/api/v1/workspaces', { title: 'MCP共享函数回归', goal: '回归', visibility: 'team' });
  const mcpWsId = mcpWs.json?.data?.id;
  const ctxMcp = await aliceMcp.callTool({ name: 'work_context', arguments: { workspace_id: mcpWsId, client: 'WorkBuddy' } });
  const ctxMcpJson = JSON.parse((ctxMcp.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  const submitMcp = await aliceMcp.callTool({ name: 'work_submit', arguments: { workspace_id: mcpWsId, chat_id: ctxMcpJson.chat_id, client: 'WorkBuddy', summary: '共享交付函数回归', files: [{ name: '回归.md', content: '# 回归\n共享函数路径可用\n' }] } });
  const submitMcpJson = JSON.parse((submitMcp.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  await aliceMcp.close();
  const mcpConv = await getConv(aliceCookie, ctxMcpJson.chat_id);
  const mcpCards = deliveryCardsOf(mcpConv);
  check('E1', 'MCP work_submit 经共享 submitFilesAsDelivery 正常返回 delivery_id / result_id 且会话里恰好一张卡', Boolean(submitMcpJson.delivery_id) && Boolean(submitMcpJson.result_id) && mcpCards.length === 1 && mcpCards[0].meta.delivery_id === submitMcpJson.delivery_id, `${submitMcpJson.delivery_id}`);
} catch (error) {
  console.error('STAGE1 TEST ERROR:', error);
  console.error(serverLog.slice(-3000));
  process.exitCode = 1;
} finally {
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([once(server, 'exit'), sleep(8000)]);
    if (server.exitCode === null) { try { server.kill('SIGKILL'); } catch { /* ignore */ } }
  }
  await new Promise((resolve) => mockGateway.close(resolve));
  try { fs.rmSync(allowedDir, { recursive: true, force: true }); fs.rmSync(fakeBinDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function boolAll(...args) { return args.every(Boolean); }

const failed = results.filter((item) => !item.pass);
console.log(`\nSUMMARY session-mainline-stage1: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => `[${item.id}] ${item.name}`).join(' | '));
  process.exitCode = 1;
}
