import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';
import { runAgentTurn } from '../src/agent-runtime.mjs';

/**
 * 第一阶段收尾补丁专项测试：
 * Claude 子进程安全隔离（--strict-mcp-config + 临时 --settings 禁钩子）、
 * 模型名安全注入与临时配置清理、原生 session_id 记录/--resume 续接/过期回退一次、
 * fork 重置原生会话、以及原有运行时安全默认值不破。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = process.env.CAPCLOUD_DATA_DIR;
const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wrapup-allowed-'));
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wrapup-outside-'));
const managedRoot = path.join(allowedDir, 'chat-workdirs');
const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wrapup-bin-'));
const fakeLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's8-wrapup-log-')), 'fake-cli.log');
fs.mkdirSync(managedRoot, { recursive: true });
fs.writeFileSync(path.join(allowedDir, 'readme.txt'), '收尾补丁测试目录\n', 'utf8');

process.on('exit', () => {
  for (const dir of [allowedDir, outsideDir, fakeBinDir, path.dirname(fakeLog)]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---------- 假 CLI：健壮解析带值 flag，记录完整 argv 与临时 settings 内容 ----------
const fakeCliScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeCliScript, `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0-fake-wrapup'); process.exit(0); }
if (args.includes('auth')) { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const valueFlags = new Set(['settings', 'resume', 'model', 'output-format', 'permission-mode', 'permission-prompts', 'mcp-config']);
const flags = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a.startsWith('--')) {
    const name = a.slice(2);
    if (valueFlags.has(name)) { flags[name] = args[i + 1] ?? ''; i += 1; }
    else flags[name] = true;
  }
}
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
let settingsExists = false;
let settingsJson = null;
if (flags.settings) {
  try { settingsExists = fs.existsSync(flags.settings); settingsJson = JSON.parse(fs.readFileSync(flags.settings, 'utf8')); } catch { settingsJson = null; }
}
const logFile = process.env.FAKE_CLI_LOG || '';
if (logFile) {
  try {
    fs.appendFileSync(logFile, JSON.stringify({
      at: Date.now(),
      argv: args,
      flags,
      settingsExists,
      settingsJson,
      promptHead: input.slice(0, 240),
      promptHasContextNote: input.includes('原运行上下文已过期'),
    }) + '\\n');
  } catch { /* ignore */ }
}
const triggerAt = input.lastIndexOf('用户这一轮对你说：');
const subject = triggerAt >= 0 ? input.slice(triggerAt) : input;
if (subject.includes('RESUMEFAIL') && flags.resume) {
  process.stderr.write('No conversation found with session ID: ' + flags.resume);
  process.exit(1);
}
if (subject.includes('RATELIMIT') && flags.resume) {
  process.stderr.write('API Error: rate limit 429');
  process.exit(1);
}
const sid = flags.resume
  || (subject.includes('RESUMEFAIL') ? 'native-sess-new2222'
    : subject.includes('SESSION-A') ? 'native-sess-aaaa1111'
    : subject.includes('SESSION-B') ? 'native-sess-bbbb3333'
    : subject.includes('SESSION-C') ? 'native-sess-cccc4444'
    : subject.includes('DIRECT') ? 'native-sess-direct1'
    : 'native-sess-default0');
const text = subject.includes('RESUMEFAIL') ? '重试成功：已重新开启新上下文。' : '假 CLI 本轮完成。';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: sid });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'result', result: text, session_id: sid, usage: { input_tokens: 10, output_tokens: 6 } });
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeCliScript}" %*\r\n`, 'utf8');
process.env.PATH = `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`;

const results = [];
function check(id, name, condition, detail = '') {
  results.push({ id, name, pass: Boolean(condition), detail: String(detail ?? '').slice(0, 300) });
  console.log(`${condition ? 'PASS' : 'FAIL'} [${id}] ${name}${detail !== '' ? `: ${String(detail).slice(0, 200)}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readFakeLog() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

// ---------- 1) 原有运行时安全默认值不破 ----------
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
delete process.env.CAPCLOUD_CLAUDE_MODEL;
const disabledOutcome = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: '安全默认值' });
check('W1', '未设置 CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME=1 时 runAgentTurn 拒绝执行不 spawn', disabledOutcome.ok === false && disabledOutcome.code === 'LOCAL_RUNTIME_DISABLED' && readFakeLog().length === 0, disabledOutcome.code);
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = allowedDir;
const forbiddenOutcome = await runAgentTurn({ harness: 'claude', workdir: outsideDir, prompt: '白名单外目录' });
check('W2', '工作目录在白名单外仍返回 AGENT_WORKDIR_FORBIDDEN 不触发 CLI', forbiddenOutcome.ok === false && forbiddenOutcome.code === 'AGENT_WORKDIR_FORBIDDEN' && readFakeLog().length === 0, forbiddenOutcome.code);

// ---------- 2) 直接调 runAgentTurn：安全参数、模型注入、清理与返回 native_session_id ----------
process.env.FAKE_CLI_LOG = fakeLog;
const beforeDirect = readFakeLog().length;
const direct1 = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT 只回复收到' });
const log1 = readFakeLog();
const entry1 = log1[log1.length - 1];
const settingsPath1 = entry1?.flags?.settings || '';
check('T1', 'Claude 子进程收到 --strict-mcp-config', log1.length === beforeDirect + 1 && entry1.flags['strict-mcp-config'] === true && entry1.argv.includes('--strict-mcp-config'), entry1?.argv?.join(' '));
check('T2', '--settings 后紧跟的临时配置文件在 CLI 执行时真实存在且含 disableAllHooks=true', entry1?.settingsExists === true && entry1?.settingsJson?.disableAllHooks === true, JSON.stringify(entry1?.settingsJson));
check('T3', '本轮结束后临时 settings 文件与临时目录已被删除', direct1.ok === true && settingsPath1 !== '' && !fs.existsSync(settingsPath1) && !fs.existsSync(path.dirname(settingsPath1)), `${direct1.ok} ${settingsPath1}`);
check('T4', 'runAgentTurn 返回对象新增 native_session_id 且原有 session_id 保留', direct1.native_session_id === 'native-sess-direct1' && direct1.session_id === 'native-sess-direct1', `${direct1.native_session_id}/${direct1.session_id}`);
check('T5', '未配置模型时不加 --model，临时 settings 不写 env', entry1.flags.model === undefined && !Object.prototype.hasOwnProperty.call(entry1.settingsJson || {}, 'env'), JSON.stringify(entry1?.settingsJson));

delete process.env.CAPCLOUD_CLAUDE_MODEL;
const direct2 = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT with arg model', claudeModel: 'test-model-x' });
const entry2 = readFakeLog().slice(-1)[0];
check('T6', '入参 claudeModel 合法时传 --model test-model-x 且 settings.env.ANTHROPIC_MODEL 同步覆盖', direct2.ok === true && entry2.flags.model === 'test-model-x' && entry2.settingsJson?.env?.ANTHROPIC_MODEL === 'test-model-x', `${entry2.flags.model} ${entry2.settingsJson?.env?.ANTHROPIC_MODEL}`);
check('T7', '同时覆盖三个默认别名模型键防止内部路由回到旧模型', entry2.settingsJson?.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'test-model-x' && entry2.settingsJson?.env?.ANTHROPIC_DEFAULT_SONNET_MODEL === 'test-model-x' && entry2.settingsJson?.env?.ANTHROPIC_DEFAULT_OPUS_MODEL === 'test-model-x', JSON.stringify(entry2.settingsJson?.env));
check('T8', '模型 settings 临时文件已清理', !fs.existsSync(entry2.flags.settings) && !fs.existsSync(path.dirname(entry2.flags.settings)), entry2.flags.settings);

process.env.CAPCLOUD_CLAUDE_MODEL = 'env-model-y';
const direct3 = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT env model' });
const entry3 = readFakeLog().slice(-1)[0];
check('T9', '环境变量 CAPCLOUD_CLAUDE_MODEL 合法时也传 --model 并覆盖 settings.env', direct3.ok === true && entry3.flags.model === 'env-model-y' && entry3.settingsJson?.env?.ANTHROPIC_MODEL === 'env-model-y', `${entry3.flags.model}/${entry3.settingsJson?.env?.ANTHROPIC_MODEL}`);
const direct4 = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT arg priority', claudeModel: 'arg-model-z' });
const entry4 = readFakeLog().slice(-1)[0];
check('T10', '入参模型优先级高于环境变量', direct4.ok === true && entry4.flags.model === 'arg-model-z' && entry4.settingsJson?.env?.ANTHROPIC_MODEL === 'arg-model-z', `${entry4.flags.model}/${entry4.settingsJson?.env?.ANTHROPIC_MODEL}`);

const beforeInvalid = readFakeLog().length;
process.env.CAPCLOUD_CLAUDE_MODEL = 'bad model; "evil"';
const invalidOutcome = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT invalid model' });
check('T11', '模型名含空格/分号/引号等非法字符被正则拒绝且不拼入命令行', invalidOutcome.ok === false && invalidOutcome.code === 'CLAUDE_MODEL_INVALID' && readFakeLog().length === beforeInvalid, `${invalidOutcome.code} spawned=${readFakeLog().length - beforeInvalid}`);
delete process.env.CAPCLOUD_CLAUDE_MODEL;

const direct5 = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: 'DIRECT invalid resume ignored', resumeSessionId: 'bad resume !' });
const entry5 = readFakeLog().slice(-1)[0];
check('T12', '非法 resumeSessionId 不匹配白名单时不追加 --resume，正常执行', direct5.ok === true && entry5.flags.resume === undefined, entry5?.flags?.resume);

// ---------- 3) 隔离 HTTP 服务：原生会话写入、--resume、回退重试、fork 重置 ----------
async function freePort() {
  for (let port = 18450; port <= 18499; port += 1) {
    const ok = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port in 18450-18499');
}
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
    CAPCLOUD_CHAT_WORKDIR_ROOT: managedRoot,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_CLI_LOG: fakeLog,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });
async function stopServer() {
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([once(server, 'exit'), sleep(8000)]);
    if (server.exitCode === null) { try { server.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}

async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' }, body: JSON.stringify({ token }) });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0] || '';
}
async function http(cookie, method, p, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* ignore */ }
  return { status: r.status, json };
}
async function postMessage(cookie, chatId, content) {
  const r = await fetch(`${BASE}/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'x-system8-request': '1', 'content-type': 'application/json', accept: 'text/event-stream', cookie },
    body: JSON.stringify({ content }),
  });
  return { status: r.status, text: await r.text() };
}
async function getConv(cookie, chatId) {
  return (await http(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`)).json?.data || null;
}
async function waitIdle(cookie, chatId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    const data = await getConv(cookie, chatId);
    const streaming = (data?.messages ?? []).some((m) => m.status === 'streaming');
    if (data && !streaming && data.session_state !== 'working') {
      quiet += 1;
      if (quiet >= 2) return data;
    } else quiet = 0;
    await sleep(120);
  }
  return getConv(cookie, chatId);
}
function withDb(fn) {
  const db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  db.exec('PRAGMA busy_timeout = 8000');
  try { return fn(db); } finally { db.close(); }
}
function memberNative(chatId, name) {
  return withDb((db) => db.prepare('SELECT native_session_id FROM chat_members WHERE conversation_id = ? AND name = ?').get(chatId, name)?.native_session_id ?? '');
}

try {
  for (let i = 0; i < 100; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch { /* retry */ }
    await sleep(200);
    if (i === 99) throw new Error(`server not healthy: ${serverLog.slice(-1000)}`);
  }
  const alice = await login(demoToken('alice'));

  // --- 会话 A：两成员，只唤醒写手；验证 native_session_id 写入、不串成员、第二次 --resume ---
  const convA = await http(alice, 'POST', '/api/v1/chat/conversations', {
    title: '原生会话续接A',
    members: [
      { harness: 'claude', name: '写手', permission: 'read-only' },
      { harness: 'claude', name: '复核', permission: 'read-only' },
    ],
  });
  const chatA = convA.json?.data?.chat_id || convA.json?.data?.id || '';
  check('H1', '创建含两个本机 CLI 成员的原生续接测试会话', convA.status === 201 && Boolean(chatA), `${convA.status} ${chatA} ${convA.json?.error?.code || ''}`);
  const beforeA1 = readFakeLog().length;
  const sendA1 = await postMessage(alice, chatA, '@写手 SESSION-A 请开始本轮');
  const convA1 = await waitIdle(alice, chatA);
  const logA1 = readFakeLog().slice(beforeA1);
  const eA1 = logA1[logA1.length - 1] || {};
  check('H2', '唤醒写手一轮：只调用 1 次假 CLI，带 --strict-mcp-config 与存在的临时 settings', sendA1.status === 200 && logA1.length === 1 && eA1.flags?.['strict-mcp-config'] === true && eA1.settingsExists === true && eA1.settingsJson?.disableAllHooks === true, `${logA1.length} ${eA1.flags?.['strict-mcp-config']} ${eA1.settingsExists}`);
  check('H3', '本轮结束后 HTTP 链路下临时 settings 目录也已清理', eA1.flags?.settings && !fs.existsSync(eA1.flags.settings) && !fs.existsSync(path.dirname(eA1.flags.settings)), eA1.flags?.settings || '');
  check('H4', '假 CLI 输出的 session_id 写入写手成员 native_session_id，复核成员不被串入', memberNative(chatA, '写手') === 'native-sess-aaaa1111' && memberNative(chatA, '复核') === '', `${memberNative(chatA, '写手')} / ${memberNative(chatA, '复核')}`);
  check('H5', '助手回复落库为 done 且会话回到空闲', (convA1?.messages ?? []).some((m) => m.role === 'assistant' && m.status === 'done' && m.author_name === '写手') && convA1?.session_state !== 'working', convA1?.session_state);

  const beforeA2 = readFakeLog().length;
  await postMessage(alice, chatA, '@写手 SESSION-A 第二轮请复核');
  await waitIdle(alice, chatA);
  const logA2 = readFakeLog().slice(beforeA2);
  const eA2 = logA2[logA2.length - 1] || {};
  check('H6', '第二次唤醒同一成员自动带 --resume 与已存 native_session_id', logA2.length === 1 && eA2.flags?.resume === 'native-sess-aaaa1111' && eA2.argv?.includes('--resume'), JSON.stringify(eA2.flags));
  check('H7', '第二次唤醒仍带安全参数且清理临时 settings', eA2.flags?.['strict-mcp-config'] === true && !fs.existsSync(eA2.flags?.settings || ''), eA2.flags?.settings || '');
  check('H8', '续接成功后 native_session_id 保持有效会话值', memberNative(chatA, '写手') === 'native-sess-aaaa1111', memberNative(chatA, '写手'));

  // --- fork 后成员 native_session_id 必须重置为空 ---
  const forkRes = await http(alice, 'POST', `/api/v1/chat/conversations/${encodeURIComponent(chatA)}/fork`, {});
  const forkChatId = forkRes.json?.data?.chat_id || '';
  const forkMembers = forkRes.json?.data?.members ?? [];
  const forkNative = withDb((db) => db.prepare('SELECT name, native_session_id FROM chat_members WHERE conversation_id = ? ORDER BY sort_order ASC').all(forkChatId));
  check('H9', 'fork 分支复制成员但 native_session_id 全部重置为空', forkRes.status === 201 && forkMembers.length === 2 && forkNative.length === 2 && forkNative.every((m) => m.native_session_id === ''), JSON.stringify(forkNative));
  check('H10', 'fork 不影响源会话成员的 native_session_id', memberNative(chatA, '写手') === 'native-sess-aaaa1111', memberNative(chatA, '写手'));

  // --- 会话 B：resume 过期回退重试一次 ---
  const convB = await http(alice, 'POST', '/api/v1/chat/conversations', { title: 'resume过期回退B', members: [{ harness: 'claude', name: '回退测试', permission: 'read-only' }] });
  const chatB = convB.json?.data?.chat_id || convB.json?.data?.id || '';
  await postMessage(alice, chatB, 'SESSION-B 先建立会话');
  await waitIdle(alice, chatB);
  check('H11', '会话 B 首轮写入 native-sess-bbbb3333', memberNative(chatB, '回退测试') === 'native-sess-bbbb3333', memberNative(chatB, '回退测试'));
  const beforeB2 = readFakeLog().length;
  await postMessage(alice, chatB, 'RESUMEFAIL 上下文已过期');
  const convBAfter = await waitIdle(alice, chatB);
  const logB2 = readFakeLog().slice(beforeB2);
  check('H12', 'resume 过期时本轮共调用 2 次：先带 --resume 失败，再不带 --resume 重试成功', logB2.length === 2 && logB2[0]?.flags?.resume === 'native-sess-bbbb3333' && logB2[1]?.flags?.resume === undefined, logB2.map((e) => e.flags?.resume || 'NO_RESUME').join(' -> '));
  check('H13', '回退成功后 native_session_id 更新为重试返回的新会话 id', memberNative(chatB, '回退测试') === 'native-sess-new2222', memberNative(chatB, '回退测试'));
  const noticeB = (convBAfter?.messages ?? []).find((m) => m.role === 'notice' && m.meta?.kind === 'context_note');
  check('H14', '回退成功写入一条 context_note 灰字说明，且助手最终 done', Boolean(noticeB) && String(noticeB.content).includes('原运行上下文已过期') && (convBAfter?.messages ?? []).some((m) => m.role === 'assistant' && m.status === 'done' && String(m.content).includes('重试成功')), noticeB ? noticeB.content : 'no notice');
  const beforeB3 = readFakeLog().length;
  const sendB3 = await postMessage(alice, chatB, 'AFTERNOTE 下一轮正常对话');
  await waitIdle(alice, chatB);
  const eB3 = readFakeLog().slice(beforeB3).slice(-1)[0] || {};
  check('H15', 'context_note 不进入后续模型/CLI 历史提示词', eB3.flags?.resume === 'native-sess-new2222' && eB3.promptHasContextNote === false, `${eB3.flags?.resume} noteInPrompt=${eB3.promptHasContextNote}`);

  // --- 会话 C：resume 遇到普通错误（429）不重试 ---
  const convC = await http(alice, 'POST', '/api/v1/chat/conversations', { title: '429不重试C', members: [{ harness: 'claude', name: '限流测试', permission: 'read-only' }] });
  const chatC = convC.json?.data?.chat_id || convC.json?.data?.id || '';
  await postMessage(alice, chatC, 'SESSION-C 建立会话');
  await waitIdle(alice, chatC);
  check('H16', '会话 C 首轮写入 native-sess-cccc4444', memberNative(chatC, '限流测试') === 'native-sess-cccc4444', memberNative(chatC, '限流测试'));
  const beforeC2 = readFakeLog().length;
  await postMessage(alice, chatC, 'RATELIMIT 触发普通限流错误');
  const convCAfter = await waitIdle(alice, chatC);
  const logC2 = readFakeLog().slice(beforeC2);
  check('H17', '带 --resume 遇到普通错误 rate limit 429 只调用 1 次不重试', logC2.length === 1 && logC2[0]?.flags?.resume === 'native-sess-cccc4444', `${logC2.length} times`);
  check('H18', '普通错误不覆盖 native_session_id，会话状态正确落为 failed', memberNative(chatC, '限流测试') === 'native-sess-cccc4444' && convCAfter?.session_state === 'failed' && (convCAfter?.messages ?? []).some((m) => m.role === 'assistant' && m.status === 'error'), `${memberNative(chatC, '限流测试')} state=${convCAfter?.session_state}`);
} finally {
  await stopServer();
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nSTAGE1-WRAPUP SUMMARY: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exitCode = 1;
