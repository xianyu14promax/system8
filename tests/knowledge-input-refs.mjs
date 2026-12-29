import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

/**
 * 显式 @ 引用知识库文档（knowledge:<docId>）端到端后端测试：
 * 1) 关联工作的会话 + 假 CLI：prompt 里拿到文档真实正文，不再是「本轮消息引用了资料」占位句；
 * 2) 无 workspace_id 的纯会话：只注入显式引用文档，不注入个人私有记忆；不带引用时行为不变；
 * 3) 无权限用户 Bob 引用 Alice 私有文档：prompt 里不出现正文暗号；
 * 4) assistant 消息 meta.sources.knowledge_doc_ids 记录来源 ID，且不含 prompt 全文 / prompt_preview。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = process.env.CAPCLOUD_DATA_DIR;
const dbFile = path.join(tmp, 'capcloud.db');

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${String(detail).slice(0, 300)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  for (let port = 18530; port <= 18560; port += 1) {
    const srv = net.createServer();
    const ok = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) { await new Promise((r) => srv.close(r)); return port; }
  }
  throw new Error('no free port in 18530-18560');
}

async function withDb(fn, { readOnly = false } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(dbFile, { readOnly });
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

// ---------- 隔离环境：假 CLI + 预置知识文档 ----------
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const fakeBinDir = path.join(tmp, 'fake-bin');
const fakeLog = path.join(tmp, 'fake-cli.log');
const allowedDir = path.join(tmp, 'allowed');
const managedRoot = path.join(allowedDir, 'managed');
const fakeHome = path.join(tmp, 'home');
for (const d of [fakeBinDir, managedRoot, fakeHome, path.join(fakeHome, '.claude'), path.join(fakeHome, '.codex')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(fakeHome, '.claude.json'), '{"mcpServers":{}}');
fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), '');

const fakeScript = path.join(fakeBinDir, 'fake-cli.mjs');
fs.writeFileSync(fakeScript, `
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
if (process.env.FAKE_CLI_LOG) { try { fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({ at: Date.now(), cwd: process.cwd(), prompt: input }) + '\\n'); } catch {} }
const text = '假 CLI 已收到本轮任务。';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'fake-kref' });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
emit({ type: 'result', result: text, session_id: 'fake-kref', usage: { input_tokens: 10, output_tokens: 6 } });
`, 'utf8');
fs.writeFileSync(path.join(fakeBinDir, 'claude.cmd'), `@"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');

const knowledgeDir = path.join(tmp, 'knowledge', 'company');
fs.mkdirSync(knowledgeDir, { recursive: true });
fs.writeFileSync(path.join(knowledgeDir, 'kref-public-规范.md'), [
  '---', 'title: 交付引用公开规范', 'visibility: company', 'collection: company', 'updated_at: 2026-12-27', '---',
  '# 交付引用公开规范', '', '显式引用公开规范时正文暗号为 KB-REF-TOKEN-7788，必须逐条核对后交付。', '',
].join('\n'), 'utf8');
fs.writeFileSync(path.join(knowledgeDir, 'kref-alice-private.md'), [
  '---', 'title: 仅Alice可见引用笔记', 'visibility: person', 'owner: alice', 'collection: company', 'updated_at: 2026-12-27', '---',
  '# 仅Alice可见引用笔记', '', 'Alice 私有引用正文暗号 KB-REF-ALICE-SECRET-4455。', '',
].join('\n'), 'utf8');

let server = null;
let logs = '';
async function startServer() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  server = spawn(process.execPath, ['--max-old-space-size=512', 'src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...env,
      CAPCLOUD_DATA_DIR: tmp,
      CAPCLOUD_PORT: String(PORT),
      CAPCLOUD_HOST: '127.0.0.1',
      CAPCLOUD_LOGIN_LIMIT: '200',
      CAPCLOUD_HOME_DIR: fakeHome,
      CAPCLOUD_RELAY_INTERVAL_MS: '500',
      CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
      CAPCLOUD_AGENT_WORKDIR_ROOTS: allowedDir,
      CAPCLOUD_CHAT_WORKDIR_ROOT: managedRoot,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
      FAKE_CLI_LOG: fakeLog,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { logs += c.toString(); });
  server.stderr.on('data', (c) => { logs += c.toString(); });
  for (let i = 0; i < 150; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`server not healthy\n${logs.slice(-2000)}`);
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
async function readSse(cookie, url, body) {
  const r = await fetch(`${BASE}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1', cookie },
    body: JSON.stringify(body),
  });
  const raw = await r.text();
  const events = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = 'message'; const datas = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) datas.push(line.slice(5).trim());
    }
    if (datas.length) { try { events.push({ event, data: JSON.parse(datas.join('\n')) }); } catch { /* ignore */ } }
  }
  return { status: r.status, events, raw };
}
function fakeEntries() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
async function sendAndGetPrompt(cookie, chatId, content, inputRefs) {
  const before = fakeEntries().length;
  const payload = { content };
  if (inputRefs !== undefined) payload.input_refs = inputRefs;
  const res = await readSse(cookie, `/api/v1/chat/conversations/${encodeURIComponent(chatId)}/messages`, payload);
  let entry = null;
  for (let i = 0; i < 80; i += 1) {
    const entries = fakeEntries();
    if (entries.length > before) { entry = entries[entries.length - 1]; break; }
    await sleep(150);
  }
  let conv = null;
  for (let i = 0; i < 40; i += 1) {
    const c = await api(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`);
    conv = c.json?.data || null;
    const last = [...(conv?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.status !== 'streaming');
    if (res.status >= 400 || (last && conv.session_state !== 'working')) break;
    await sleep(200);
  }
  const assistants = (conv?.messages ?? []).filter((m) => m.role === 'assistant');
  return { res, prompt: entry?.prompt || '', conv, lastAssistant: assistants[assistants.length - 1] || null, delta: fakeEntries().length - before };
}

let failed = false;
try {
  await startServer();
  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));
  await api(alice, 'PUT', '/api/v1/memory/alice_secret_kref', { value: 'PRIVATE-MEMORY-MARK-9931' });

  // 解析知识文档 id
  const aliceDocs = await api(alice, 'GET', '/api/v1/knowledge/documents?collection=company');
  const docList = aliceDocs.json?.data?.items ?? [];
  const publicDoc = docList.find((d) => d.title === '交付引用公开规范');
  const privateDoc = docList.find((d) => d.title === '仅Alice可见引用笔记');
  check('预置知识文档可被 Alice 读取（公开 + 私有）', Boolean(publicDoc?.doc_id && privateDoc?.doc_id), `${publicDoc?.doc_id} / ${privateDoc?.doc_id}`);
  const bobDocs = await api(bob, 'GET', '/api/v1/knowledge/documents?collection=company');
  const bobHasPrivate = (bobDocs.json?.data?.items ?? []).some((d) => d.title === '仅Alice可见引用笔记');
  check('Bob 的文档列表里读不到 Alice 私有文档（ACL 生效）', !bobHasPrivate);

  // ===== A) 关联工作的会话：显式引用公开规范 → 假 CLI prompt 含正文 =====
  const wsRes = await api(alice, 'POST', '/api/v1/workspaces', { title: '引用知识测试工作', goal: '验证显式引用资料真注入', visibility: 'team' });
  const wsId = wsRes.json?.data?.id;
  const chatRes = await api(alice, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    relation: 'branch', title: '引用测试会话', members: [{ harness: 'claude', name: '假CLI' }],
  });
  const chatId = chatRes.json?.data?.chat_id;
  check('创建工作 + 会话（含假 CLI 成员）成功', Boolean(wsId && chatId), `${wsRes.status}/${chatRes.status}`);

  const a = await sendAndGetPrompt(alice, chatId, '请严格按引用的公开规范处理这批货', [`knowledge:${publicDoc.doc_id}`]);
  check('A1 工作会话 prompt 含引用文档真实正文暗号 KB-REF-TOKEN-7788', a.res.status === 200 && a.prompt.includes('KB-REF-TOKEN-7788') && a.prompt.includes('交付引用公开规范'), `status=${a.res.status} delta=${a.delta}`);
  check('A2 prompt 不再出现「本轮消息引用了资料」占位句', !a.prompt.includes('本轮消息引用了资料'));
  check('A3 团队工作 prompt 不注入 Alice 私有记忆', !a.prompt.includes('PRIVATE-MEMORY-MARK-9931'));
  const aMeta = a.lastAssistant?.meta ?? {};
  const aSrcIds = aMeta?.sources?.knowledge_doc_ids ?? aMeta?._context_provenance?.knowledge_doc_ids ?? [];
  check('A4 assistant meta.sources.knowledge_doc_ids 记录来源文档 ID', Array.isArray(aSrcIds) && aSrcIds.includes(publicDoc.doc_id), JSON.stringify(aSrcIds));
  const aMetaStr = JSON.stringify(aMeta);
  check('A5 meta 不含 prompt 全文/prompt_preview，也不泄漏正文暗号', !('prompt' in aMeta) && !('prompt_preview' in aMeta) && !aMetaStr.includes('KB-REF-TOKEN-7788'));

  // ===== B) 纯会话（无 workspace_id）显式引用 =====
  const now = new Date().toISOString();
  await withDb((db) => {
    db.prepare(
      "INSERT OR IGNORE INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at) VALUES ('chat_pure_kref', 'alice', '纯会话引用测试', 'single', '', 'round', '', '', ?, ?, ?)",
    ).run(now, now, now);
  });
  const addPureMember = await api(alice, 'POST', '/api/v1/chat/conversations/chat_pure_kref/members', { harness: 'claude', name: '纯会话CLI', workdir: managedRoot, permission: 'read-only' });
  check('纯会话加入假 CLI 成员成功', addPureMember.status === 201 || addPureMember.status === 200, String(addPureMember.status));

  const b1 = await sendAndGetPrompt(alice, 'chat_pure_kref', '纯会话里引用公开规范', [`knowledge:${publicDoc.doc_id}`]);
  check('B1 纯会话带引用：假 CLI prompt 含 KB-REF-TOKEN-7788', b1.res.status === 200 && b1.prompt.includes('KB-REF-TOKEN-7788'), `status=${b1.res.status} delta=${b1.delta}`);
  check('B2 纯会话 prompt 不注入 Alice 私有记忆', !b1.prompt.includes('PRIVATE-MEMORY-MARK-9931'));
  const b1Meta = b1.lastAssistant?.meta ?? {};
  const b1Src = b1Meta?.sources?.knowledge_doc_ids ?? b1Meta?._context_provenance?.knowledge_doc_ids ?? [];
  check('B3 纯会话 assistant meta.sources.knowledge_doc_ids 含来源文档 ID', b1Src.includes(publicDoc.doc_id) && !JSON.stringify(b1Meta).includes('KB-REF-TOKEN-7788'), JSON.stringify(b1Src));

  const b2 = await sendAndGetPrompt(alice, 'chat_pure_kref', '纯会话普通消息不带引用', undefined);
  check('B4 纯会话不带引用：prompt 不含知识正文也不附加参考资料段', b2.res.status === 200 && !b2.prompt.includes('KB-REF-TOKEN-7788') && !b2.prompt.includes('【参考资料') && !b2.prompt.includes('【工作目标与要求'), `status=${b2.res.status}`);
  const b2Meta = b2.lastAssistant?.meta ?? {};
  const b2Prov = b2.lastAssistant?.usage?._context_provenance;
  check('B5 纯会话不带引用：assistant meta 无 sources，usage 无 _context_provenance', !b2Meta.sources && !b2Prov, JSON.stringify({ meta: Object.keys(b2Meta), hasProv: Boolean(b2Prov) }));

  const b3 = await sendAndGetPrompt(alice, 'chat_pure_kref', '纯会话引用仅 Alice 可见笔记', [`knowledge:${privateDoc.doc_id}`]);
  check('B6 Alice 在纯会话引用自己的私有文档：prompt 含私有正文暗号', b3.res.status === 200 && b3.prompt.includes('KB-REF-ALICE-SECRET-4455'), `delta=${b3.delta}`);

  // ===== C) 无权限用户 Bob 引用 Alice 私有文档 =====
  await withDb((db) => {
    db.prepare(
      "INSERT OR IGNORE INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, workspace_id, created_at, updated_at, last_message_at) VALUES ('chat_pure_bob_kref', 'bob', 'Bob纯会话引用测试', 'single', '', 'round', '', '', ?, ?, ?)",
    ).run(now, now, now);
  });
  const addBobMember = await api(bob, 'POST', '/api/v1/chat/conversations/chat_pure_bob_kref/members', { harness: 'claude', name: 'Bob侧CLI', workdir: managedRoot, permission: 'read-only' });
  check('Bob 的纯会话加入假 CLI 成员成功', addBobMember.status === 201 || addBobMember.status === 200, String(addBobMember.status));
  const c1 = await sendAndGetPrompt(bob, 'chat_pure_bob_kref', '我引用 Alice 的私有笔记', [`knowledge:${privateDoc.doc_id}`]);
  check('C1 无权限 Bob 传私有文档引用：prompt 不出现 KB-REF-ALICE-SECRET-4455', c1.res.status === 200 && !c1.prompt.includes('KB-REF-ALICE-SECRET-4455'), `status=${c1.res.status} delta=${c1.delta}`);
  const cMeta = c1.lastAssistant?.meta ?? {};
  check('C2 无权限引用被丢弃后 assistant meta 无 sources', !cMeta.sources, JSON.stringify(cMeta.sources ?? null));
  const c2 = await sendAndGetPrompt(bob, 'chat_pure_bob_kref', '引用公开规范应该可以', [`knowledge:${publicDoc.doc_id}`]);
  check('C3 Bob 引用 company 公开文档：prompt 正常含 KB-REF-TOKEN-7788', c2.res.status === 200 && c2.prompt.includes('KB-REF-TOKEN-7788'), `delta=${c2.delta}`);

  failed = results.some((r) => !r.pass);
} catch (err) {
  failed = true;
  console.error('TEST EXCEPTION:', err?.stack || err);
  console.error('SERVER LOG TAIL:', logs.slice(-2000));
} finally {
  await stopServer();
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nknowledge-input-refs: ${passed}/${results.length} passed`);
if (failed) process.exitCode = 1;
