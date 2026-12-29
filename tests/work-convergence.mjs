import './test-bootstrap.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
const dbFile = path.join(tmp, 'capcloud.db');

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function withDb(fn, { readOnly = false } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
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
      if (!String(err?.message || err).includes('locked') && !String(err?.message || err).includes('busy')) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw lastErr;
}

// 本地 mock OpenAI 兼容模型：验证真实 SSE 调用与上下文落库
const mockPrompts = [];
const mockServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.includes('/chat/completions')) {
    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', () => {
      try { mockPrompts.push(JSON.parse(body)); } catch { mockPrompts.push(body); }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '收到：' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '这是一条真实模型回复' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
});

await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockServer.address().port;

let server = null;
let logs = '';
async function startServer() {
  const beforeLen = logs.length;
  server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, CAPCLOUD_DATA_DIR: tmp, CAPCLOUD_PORT: String(PORT), CAPCLOUD_HOST: '127.0.0.1', CAPCLOUD_RELAY_INTERVAL_MS: '500', NODE_OPTIONS: '--max-old-space-size=512' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { logs += c.toString(); });
  server.stderr.on('data', (c) => { logs += c.toString(); });
  for (let i = 0; i < 120; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
    if (i === 119) throw new Error(`server not healthy\n${logs}`);
  }
  return logs.slice(beforeLen);
}
async function stopServer() {
  if (!server) return;
  const proc = server;
  server = null;
  if (proc.exitCode === null) {
    proc.kill();
    await Promise.race([once(proc, 'exit'), new Promise((r) => setTimeout(r, 8000))]);
    if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}
function lastConvergenceStats(chunk) {
  const lines = chunk.split(/\r?\n/).filter((l) => l.includes('[capcloud] work-conversation convergence:'));
  if (!lines.length) return null;
  const last = lines[lines.length - 1];
  try { return JSON.parse(last.split('convergence:')[1].trim()); } catch { return null; }
}

async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' }, body: JSON.stringify({ token }) });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0];
}
async function call(cookie, method, url, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* sse or empty */ }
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
    if (datas.length) {
      try { events.push({ event, data: JSON.parse(datas.join('\n')) }); } catch { /* ignore */ }
    }
  }
  return { status: r.status, events, raw };
}

let failed = false;
try {
  const firstBootLog = await startServer();
  const s1 = lastConvergenceStats(firstBootLog);
  check('首次启动执行收敛迁移器且空库无异常', s1 !== null && s1.created_works === 0 && s1.created_chats === 0, JSON.stringify(s1));

  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));

  // 预置 mock 模型源（下一轮重启后在新进程生效）
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO gateway_providers(id, name, protocol, base_url, keys_json, models_json, enabled, created_by, created_at, updated_at)
       VALUES ('prov_mock', 'Mock模型源', 'chat', ?, '[{"id":"key_mock1","key":"sk-mock-test"}]', '["mock-model"]', 1, 'alice', ?, ?)`,
    ).run(`http://127.0.0.1:${mockPort}/v1`, now, now);
  });

  // 1) createWorkspace 自动 1:1 建会话，且不污染 chat_messages
  const wsRes = await call(alice, 'POST', '/api/v1/workspaces', { title: '原子双表测试工作', goal: '验证Work与chat同事务1:1', visibility: 'private' });
  const wsData = wsRes.json?.data;
  check('createWorkspace 创建成功且返回非空 conversation_id', wsRes.status === 201 && Boolean(wsData?.conversation_id), `${wsRes.status} conv=${wsData?.conversation_id}`);
  const wsDetailRes = await call(alice, 'GET', `/api/v1/workspaces/${wsData.id}`);
  check('新建 Work 默认 thread_kind=task 且 conversation_id 稳定一致', wsDetailRes.json?.data?.thread_kind === 'task' && wsDetailRes.json?.data?.conversation_id === wsData.conversation_id);
  const boundChatRes = await call(alice, 'GET', `/api/v1/chat/conversations/${wsData.conversation_id}`);
  check('绑定会话详情 workspace_id 指向 Work 且 messages 不含 system 批注', boundChatRes.status === 200 && boundChatRes.json?.data?.workspace_id === wsData.id && boundChatRes.json?.data?.messages.length === 0 && boundChatRes.json?.data?.messages.every((m) => m.role !== 'system'));

  // 2) createChatConversation 不强制 model，自动建 thread_kind=chat 的 Work
  const chatNoModel = await call(alice, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: '先聊后选模型' });
  const chatNoModelData = chatNoModel.json?.data;
  check('createChatConversation 不传 model 可创建并返回 workspace_id', chatNoModel.status === 201 && Boolean(chatNoModelData?.workspace_id) && chatNoModelData.id.startsWith('chat_'), `${chatNoModel.status} ws=${chatNoModelData?.workspace_id}`);
  const chatWorkRes = await call(alice, 'GET', `/api/v1/workspaces/${chatNoModelData.workspace_id}`);
  check('对话自动建的 Work 为 thread_kind=chat、plan=[] 且回链同一 conversation_id', chatWorkRes.json?.data?.thread_kind === 'chat' && Array.isArray(chatWorkRes.json?.data?.plan) && chatWorkRes.json?.data?.plan.length === 0 && chatWorkRes.json?.data?.conversation_id === chatNoModelData.id);

  // 3) 空 model 发单聊消息：400 CHAT_MODEL_REQUIRED 且不落孤立 user 消息
  const emptyModelSend = await call(alice, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/messages`, { content: '这条不该落库' });
  const afterEmptyDetail = await call(alice, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  check('空 model 发单聊返回 400 CHAT_MODEL_REQUIRED 且不残留孤立 user 消息', emptyModelSend.status === 400 && emptyModelSend.json?.error?.code === 'CHAT_MODEL_REQUIRED' && afterEmptyDetail.json?.data?.messages.length === 0, `${emptyModelSend.status} ${emptyModelSend.json?.error?.code}`);

  // 4) 权限统一：私有不可见、team 可见可写、observer 只读禁写、非 owner 禁删
  const bobPrivateGet = await call(bob, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  const bobPrivateSend = await call(bob, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/messages`, { content: '越权' });
  check('私有对话他人 GET 与 POST messages 均 404', bobPrivateGet.status === 404 && bobPrivateSend.status === 404, `${bobPrivateGet.status}/${bobPrivateSend.status}`);

  const bobListBefore = await call(bob, 'GET', '/api/v1/chat/conversations');
  check('Bob 会话列表不含 Alice 私有会话', !(bobListBefore.json?.data?.items ?? []).some((it) => it.id === chatNoModelData.id));

  await call(alice, 'PUT', `/api/v1/workspaces/${chatNoModelData.workspace_id}`, { visibility: 'team' });
  const bobTeamGet = await call(bob, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  const bobListAfter = await call(bob, 'GET', '/api/v1/chat/conversations');
  check('Work 共享 team 后同团队 Bob 可 GET 且列表可见同一 1:1 会话', bobTeamGet.status === 200 && (bobListAfter.json?.data?.items ?? []).some((it) => it.id === chatNoModelData.id));

  const addObserver = await call(alice, 'POST', `/api/v1/workspaces/${chatNoModelData.workspace_id}/members`, { person_id: 'bob', role: 'observer' });
  const bobObserverGet = await call(bob, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  const bobObserverSend = await call(bob, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/messages`, { content: 'observer尝试发言' });
  check('observer 可读会话但发消息被 403 CHAT_WRITE_FORBIDDEN 拦截', addObserver.status === 201 && bobObserverGet.status === 200 && bobObserverSend.status === 403 && bobObserverSend.json?.error?.code === 'CHAT_WRITE_FORBIDDEN', `add=${addObserver.status} get=${bobObserverGet.status} send=${bobObserverSend.status}`);
  const bobPromote = await call(bob, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/promote`, {});
  check('observer 执行 promote 被 403 拦截', bobPromote.status === 403, String(bobPromote.status));
  const bobDelete = await call(bob, 'DELETE', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  check('非 owner 删除绑定会话被 403 拦截', bobDelete.status === 403, String(bobDelete.status));
  await call(alice, 'DELETE', `/api/v1/workspaces/${chatNoModelData.workspace_id}/members/bob`);

  // 5) 迁移器：预置无 Work 的旧 chat 与无 chat 的旧 Work，验证重启启动时自动补齐 + 二次重启幂等
  await withDb((db) => {
    const oldTime = '2026-12-01T08:00:00.000Z';
    db.prepare(
      `INSERT INTO chat_conversations(id, person_id, title, mode, model, group_mode, system_prompt, created_at, updated_at) VALUES ('chat_legacy_orphan_1', 'alice', '历史孤立会话', 'single', '', 'round', '', ?, ?)`,
    ).run(oldTime, oldTime);
    db.prepare(
      `INSERT INTO chat_messages(id, conversation_id, role, member_id, author_name, model, content, status, error, usage_json, created_at) VALUES ('cmsg_legacy_u1', 'chat_legacy_orphan_1', 'user', NULL, 'Alice', '', '历史用户提问内容', 'done', '', '{}', ?)`,
    ).run(oldTime);
    db.prepare(
      `INSERT INTO chat_messages(id, conversation_id, role, member_id, author_name, model, content, status, error, usage_json, created_at) VALUES ('cmsg_legacy_a1', 'chat_legacy_orphan_1', 'assistant', NULL, '历史模型', '', '历史模型回答内容', 'done', '', '{}', ?)`,
    ).run(oldTime);
    db.prepare(
      `INSERT INTO workspaces(id, person_id, title, goal, status, visibility, plan_json, context_json, created_at, updated_at, last_opened_at) VALUES ('ws_legacy_no_chat_1', 'alice', '历史无会话任务', '原有目标', 'draft', 'team', '[]', '{"schema_version":1}', ?, ?, ?)`,
    ).run(oldTime, oldTime, oldTime);
  });
  await stopServer();
  const secondBootLog = await startServer();
  const s2 = lastConvergenceStats(secondBootLog);
  check('重启触发迁移器补齐孤儿 chat 与孤儿 Work', s2?.created_works === 1 && s2?.created_chats >= 1, JSON.stringify(s2));

  const migratedChat = await call(alice, 'GET', '/api/v1/chat/conversations/chat_legacy_orphan_1');
  const migratedWsId = migratedChat.json?.data?.workspace_id;
  const migratedWs = migratedWsId ? await call(alice, 'GET', `/api/v1/workspaces/${migratedWsId}`) : { status: 0, json: null };
  const legacyMsgs = await withDb((db) => db.prepare("SELECT id, role, workspace_id, author_id, content FROM chat_messages WHERE conversation_id = 'chat_legacy_orphan_1' ORDER BY created_at ASC").all(), { readOnly: true });
  check('孤儿 chat 已绑定私有 thread_kind=chat Work 且 chat.id 不变', Boolean(migratedWsId) && migratedChat.json?.data?.id === 'chat_legacy_orphan_1' && migratedWs.json?.data?.visibility === 'private' && migratedWs.json?.data?.thread_kind === 'chat');
  check('迁移后 chat_messages 原样保留未搬家、workspace_id 与 author_id 已回填', legacyMsgs.length === 2 && legacyMsgs.every((m) => m.workspace_id === migratedWsId) && legacyMsgs[0].author_id === 'alice' && legacyMsgs[0].content === '历史用户提问内容');

  const orphanWorkChat = await withDb((db) => db.prepare("SELECT id, workspace_id FROM chat_conversations WHERE workspace_id = 'ws_legacy_no_chat_1'").all(), { readOnly: true });
  const wsLegacyDetail = await call(alice, 'GET', '/api/v1/workspaces/ws_legacy_no_chat_1');
  check('无会话历史 Work 已补建 1:1 chat 且 thread_kind 保持 task、会话详情可读', orphanWorkChat.length === 1 && wsLegacyDetail.json?.data?.conversation_id === orphanWorkChat[0].id && wsLegacyDetail.json?.data?.thread_kind === 'task');
  const orphanChatDetail = await call(alice, 'GET', `/api/v1/chat/conversations/${orphanWorkChat[0].id}`);
  check('1:1 绑定后对话 id 稳定指向同一 Work 会话', orphanChatDetail.status === 200 && orphanChatDetail.json?.data?.workspace_id === 'ws_legacy_no_chat_1');

  await stopServer();
  const thirdBootLog = await startServer();
  const s3 = lastConvergenceStats(thirdBootLog);
  check('第三次重启迁移器完全幂等（所有变更计数为 0）', s3 && s3.created_works === 0 && s3.created_chats === 0 && s3.rebound_messages === 0 && s3.updated_contexts === 0, JSON.stringify(s3));

  // 6) listThreads / getThreadMeta 统一 Work 主体与兼容 chat_ id
  const threadsRes = await call(alice, 'GET', '/api/v1/threads');
  const threadItems = threadsRes.json?.data?.items ?? [];
  const uniqueIds = new Set(threadItems.map((it) => it.id));
  check('listThreads 全部以 ws_ 为主键、ws 与 conversation_id 均非空且无重复', threadItems.length > 0 && threadItems.every((it) => it.id.startsWith('ws_') && it.workspace_id === it.id && it.conversation_id) && uniqueIds.size === threadItems.length);
  const metaByChat = await call(alice, 'GET', `/api/v1/threads/${encodeURIComponent(migratedChat.json.data.conversation_id || chatNoModelData.id)}`);
  const metaByChatExplicit = await call(alice, 'GET', `/api/v1/threads/${encodeURIComponent(chatNoModelData.id)}`);
  check('getThreadMeta 传旧 chat_ id 解析出正确 workspace_id 且 kind=work', metaByChat.status === 200 && metaByChatExplicit.status === 200 && metaByChatExplicit.json?.data?.workspace_id === chatNoModelData.workspace_id && metaByChatExplicit.json?.data?.kind === 'work', `${metaByChat.status}/${metaByChatExplicit.status}`);
  void metaByChat;

  // 7) 真实 mock 模型 SSE 单聊：author_id、workspace_id 落库与消息保留，promote 原地化
  const patchModel = await call(alice, 'PATCH', `/api/v1/chat/conversations/${chatNoModelData.id}`, { model: 'prov_mock/mock-model' });
  check('PATCH 会话模型为 mock 模型成功', patchModel.status === 200 && patchModel.json?.data?.model === 'prov_mock/mock-model', String(patchModel.status));
  const sse = await readSse(alice, `/api/v1/chat/conversations/${chatNoModelData.id}/messages`, { content: '帮我整理一下本周的复盘思路' });
  const doneMsg = sse.events.find((e) => e.event === 'message_done')?.data?.message;
  check('mock 模型 SSE 返回完整 done 回复与 usage', sse.status === 200 && doneMsg?.status === 'done' && doneMsg.content.includes('这是一条真实模型回复') && Number(doneMsg.usage?.total_tokens) === 20, `${sse.status} ${doneMsg?.content}`);

  const afterSendDetail = await call(alice, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  const userMsgs = (afterSendDetail.json?.data?.messages ?? []).filter((m) => m.role === 'user');
  check('SSE 后用户消息带 author_id=alice 与 workspace_id，且无任何 system 气泡', userMsgs.length === 1 && userMsgs[0].author_id === 'alice' && userMsgs[0].workspace_id === chatNoModelData.workspace_id && afterSendDetail.json?.data?.messages.every((m) => m.role !== 'system'));
  const msgCountBefore = afterSendDetail.json?.data?.messages.length;

  const promote1 = await call(alice, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/promote`, { visibility: 'team' });
  const pws = promote1.json?.data?.workspace;
  check('promote 返回 already=false 且原地升级同一 Work（ws.id 不变）', (promote1.status === 201 || promote1.status === 200) && promote1.json?.data?.already === false && pws?.id === chatNoModelData.workspace_id, `${promote1.status} ws=${pws?.id}`);
  check('promote 后 thread_kind=task、goal 取自真实对话、默认 plan 已补齐、visibility 更新', pws?.thread_kind === 'task' && pws?.goal?.includes('复盘思路') && Array.isArray(pws?.plan) && pws.plan.length > 0 && pws.visibility === 'team' && pws.promoted_from_chat === true);
  check('promote 后 ws.conversation_id 仍指向原 chat.id', pws?.conversation_id === chatNoModelData.id);

  const afterPromoteChat = await call(alice, 'GET', `/api/v1/chat/conversations/${chatNoModelData.id}`);
  check('promote 后原 chat 消息一条未丢未搬家、无 system 伪气泡', afterPromoteChat.json?.data?.id === chatNoModelData.id && afterPromoteChat.json?.data?.messages.length === msgCountBefore && afterPromoteChat.json?.data?.messages.every((m) => m.role !== 'system'));

  const promote2 = await call(alice, 'POST', `/api/v1/chat/conversations/${chatNoModelData.id}/promote`, {});
  check('再次 promote 幂等返回 already=true 且 ws.id 不变', promote2.json?.data?.already === true && promote2.json?.data?.workspace?.id === chatNoModelData.workspace_id, `${promote2.status} already=${promote2.json?.data?.already}`);

  const promotedMeta = await call(alice, 'GET', `/api/v1/threads/${encodeURIComponent(chatNoModelData.id)}`);
  check('promote 后原 chat_ 链接经 getThreadMeta 解析到同一 ws 工作线程', promotedMeta.status === 200 && promotedMeta.json?.data?.workspace_id === chatNoModelData.workspace_id && promotedMeta.json?.data?.kind === 'work');

  const listAfterChat = await call(alice, 'GET', `/api/v1/chat/conversations/${wsData.conversation_id}`);
  void listAfterChat;
  const threadsAfterPromote = await call(alice, 'GET', '/api/v1/threads');
  const promotedItem = (threadsAfterPromote.json?.data?.items ?? []).find((it) => it.id === chatNoModelData.workspace_id);
  check('listThreads 中该线程 kind=work、last_message_preview 来自真实对话最新消息而非工作批注', promotedItem?.kind === 'work' && promotedItem?.last_message_preview === '收到：这是一条真实模型回复', JSON.stringify(promotedItem?.last_message_preview));

  // 8) 删除规则：有交付/已提交保护（409）、草稿讨论 owner 删除时同步清掉空壳 Work（200）
  const wsSubm = await call(alice, 'POST', '/api/v1/workspaces', { title: '已提交保护测试', goal: '验证提交后不可从对话侧删除', visibility: 'private' });
  await withDb((db) => db.prepare("UPDATE workspaces SET status = 'submitted' WHERE id = ?").run(wsSubm.json.data.id));
  const delSubmitted = await call(alice, 'DELETE', `/api/v1/chat/conversations/${wsSubm.json.data.conversation_id}`);
  check('已提交工作的绑定会话 DELETE 返回 409 CHAT_LINKED_TASK', delSubmitted.status === 409 && delSubmitted.json?.error?.code === 'CHAT_LINKED_TASK', `${delSubmitted.status} ${delSubmitted.json?.error?.code}`);

  const delDraftChat = await call(alice, 'DELETE', `/api/v1/chat/conversations/${chatNoModelData.id.replace('__never__', '')}`).catch(() => null);
  void delDraftChat;
  const draftForDelete = await call(alice, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: '待删除的空草稿对话' });
  const dd = draftForDelete.json?.data;
  const delDraft = await call(alice, 'DELETE', `/api/v1/chat/conversations/${dd.id}`);
  const ddChatAfter = await call(alice, 'GET', `/api/v1/chat/conversations/${dd.id}`);
  const ddWorkAfter = await call(alice, 'GET', `/api/v1/workspaces/${dd.workspace_id}`);
  check('草稿讨论 owner 删除会话成功且绑定空壳 Work 同步清理（均 404）', delDraft.status === 200 && ddChatAfter.status === 404 && ddWorkAfter.status === 404, `${delDraft.status}/${ddChatAfter.status}/${ddWorkAfter.status}`);

  failed = results.some((r) => !r.pass);
} catch (err) {
  failed = true;
  console.error('TEST EXCEPTION:', err);
} finally {
  await stopServer();
  await new Promise((resolve) => mockServer.close(resolve));
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nSUMMARY work-convergence: ${passed}/${results.length} passed`);
if (failed) process.exit(1);
