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
const PORT = 8791;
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

// mock OpenAI 兼容 SSE：完整记录每次收到的 messages，回复固定文本
const mockCalls = [];
const mockServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.includes('/chat/completions')) {
    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', () => {
      try { mockCalls.push(JSON.parse(body)); } catch { mockCalls.push({ raw: body }); }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '上下文已收到并处理。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 } })}\n\n`);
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

// 预置知识库 Markdown 文档到隔离 DATA_DIR/knowledge/company（server 首次启动 syncKnowledgeIndex 时自动索引）
const knowledgeDir = path.join(tmp, 'knowledge', 'company');
fs.mkdirSync(knowledgeDir, { recursive: true });
fs.writeFileSync(path.join(knowledgeDir, 'ctx-test-玄武岩冷链.md'), [
  '---',
  'title: 玄武岩冷链批次异常处理手册',
  'visibility: company',
  'collection: company',
  'updated_at: 2026-12-26',
  '---',
  '# 玄武岩冷链批次异常处理手册',
  '',
  '玄武岩量子香蕉计划批次一旦出现温控偏差，必须优先封存独立批次编号 BX-7788-SECRET-BODY 并核对冷链运输单据。',
  '',
].join('\n'), 'utf8');

let server = null;
let logs = '';
async function startServer() {
  server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, CAPCLOUD_DATA_DIR: tmp, CAPCLOUD_PORT: String(PORT), CAPCLOUD_HOST: '127.0.0.1', CAPCLOUD_RELAY_INTERVAL_MS: '500', NODE_OPTIONS: '--max-old-space-size=512' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { logs += c.toString(); });
  server.stderr.on('data', (c) => { logs += c.toString(); });
  for (let i = 0; i < 120; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server not healthy\n${logs}`);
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
  return { status: r.status, events };
}
function lastMockSystem() {
  const last = mockCalls[mockCalls.length - 1];
  const msgs = last?.messages ?? [];
  const sys = msgs.find((m) => m.role === 'system');
  return { msgCount: msgs.length, systemContent: String(sys?.content ?? ''), allText: JSON.stringify(msgs), firstRole: msgs[0]?.role || '' };
}

let failed = false;
try {
  await startServer();
  // 预建 mock provider（重启后生效）
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO gateway_providers(id, name, protocol, base_url, keys_json, models_json, enabled, created_by, created_at, updated_at)
       VALUES ('prov_mock', 'Mock模型源', 'chat', ?, '[{"id":"key_mock1","key":"sk-mock-test"}]', '["mock-model"]', 1, 'alice', ?, ?)`,
    ).run(`http://127.0.0.1:${mockPort}/v1`, now, now);
  });
  // 预置一条他人（bob）的 company 可见历史经验
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO experiences(id, result_id, person_id, team, visibility, title, lesson, tags, created_at, updated_at)
       VALUES ('exp_ctx_kirin_1', NULL, 'bob', 'content', 'company', '麒麟批次延迟复盘', '遇到麒麟批次延迟时先核对冷链单据再出库，切勿直接放行。', '["复盘","麒麟批次"]', ?, ?)`,
    ).run(now, now);
  });
  await stopServer();
  await startServer();

  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));

  // 0) 写 Alice 个人私有记忆（真实 API）
  const memPut = await call(alice, 'PUT', '/api/v1/memory/alice_secret', { value: 'xyz-private-marker-7788' });
  check('写入 Alice 私有记忆成功', memPut.status === 200, String(memPut.status));

  // 1) 绑定能力包的工作：真实能力正文进入 system prompt、provenance 落 usage
  const capWsRes = await call(alice, 'POST', '/api/v1/workspaces', {
    title: '能力正文装配测试',
    goal: '玄武岩量子香蕉批次复盘与协作规范检查',
    visibility: 'team',
    capability_key: 'solo-to-team',
  });
  const capWs = capWsRes.json?.data;
  check('绑定 solo-to-team 创建团队工作成功', capWsRes.status === 201 && Boolean(capWs?.id), `${capWsRes.status}`);

  const preview1 = await call(alice, 'GET', `/api/v1/workspaces/${capWs.id}/context-preview?query=${encodeURIComponent('玄武岩量子香蕉')}`);
  check('context-preview 返回能力正文摘要与命中知识、团队工作 memory.injected=false 且不回显私有记忆',
    preview1.status === 200
      && preview1.json?.data?.capability?.has_content === true
      && preview1.json?.data?.capability?.instructions?.includes('协作方法包')
      && (preview1.json?.data?.knowledge?.length ?? 0) >= 1
      && preview1.json?.data?.memory?.injected === false
      && !JSON.stringify(preview1.json?.data).includes('xyz-private-marker-7788'),
    `${preview1.status} kn=${preview1.json?.data?.knowledge?.length}`);

  // 只绑能力包即可 prepare（门槛 6）
  const prep1 = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/prepare`, {});
  check('只绑能力包的工作 prepareWorkspace 成功（不报 WORK_INPUT_REQUIRED）', prep1.status === 200 && prep1.json?.data?.status === 'ready', `${prep1.status} ${prep1.json?.error?.code ?? ''}`);

  // agent-context 携带真实能力正文与 provenance
  const agentCtx = await call(alice, 'GET', `/api/v1/workspaces/${capWs.id}/agent-context`);
  const agentCap = agentCtx.json?.data?.capabilities?.[0];
  check('agent-context 的 capabilities 带真实 instructions 与 context_provenance',
    agentCtx.status === 200 && Boolean(agentCap?.instructions?.includes('协作方法包')) && Array.isArray(agentCtx.json?.data?.context_provenance?.memory_keys) && agentCtx.json.data.context_provenance.memory_keys.length === 0,
    `${agentCtx.status}`);

  // 交接书 handoff 带真实能力正文与保留安全声明（门槛 5）
  const handoff = await call(alice, 'GET', `/api/v1/workspaces/${capWs.id}/handoff`);
  const handoffMd = String(handoff.json?.data?.markdown ?? '');
  check('handoffFor 导出 Markdown 包含真实能力正文与安全声明，而不只是 key@version',
    handoff.status === 200 && handoffMd.includes('solo-to-team-skills') && handoffMd.includes('## 工作规范与能力正文') && handoffMd.includes('云端不代跑'),
    `${handoff.status} mdLen=${handoffMd.length}`);

  // 给该团队工作绑定的会话设置 mock 模型并发 SSE
  const teamChatId = capWs.conversation_id;
  await call(alice, 'PATCH', `/api/v1/chat/conversations/${teamChatId}`, { model: 'prov_mock/mock-model' });
  const expQuery = '麒麟批次 玄武岩量子香蕉 复盘一下';
  mockCalls.length = 0;
  const sse1 = await readSse(alice, `/api/v1/chat/conversations/${teamChatId}/messages`, { content: expQuery });
  const promptCheck = lastMockSystem();
  const skillMd = fs.readFileSync(path.join(ROOT, 'capabilities/solo-to-team/skills/dispatch-accept-verify/SKILL.md'), 'utf8');
  const skillSnippet = skillMd.replace(/^---[\s\S]*?---/, '').replace(/[#*\n\r]/g, ' ').split(/\s+/).filter((w) => w.length >= 4)[0] || 'solo-to-team';
  check('SSE 首条消息为 role=system 且包含真实 instructions 正文片段',
    sse1.status === 200 && promptCheck.firstRole === 'system' && promptCheck.systemContent.includes('solo-to-team-skills'),
    `${sse1.status} firstRole=${promptCheck.firstRole}`);
  // 本轮起会话内只认显式 @ 的资料：未 @ 的知识库文章不再隐式灌进 system prompt / 来源行
  check('system prompt 包含能力 SKILL 正文，且未 @ 的知识库文章不再隐式注入',
    promptCheck.systemContent.includes(skillSnippet) && !promptCheck.systemContent.includes('BX-7788-SECRET-BODY'),
    `skillKw=${skillSnippet} implicitKn=${promptCheck.systemContent.includes('BX-7788-SECRET-BODY')}`);
  check('历史经验进入 system prompt（他人写入的 company 可见经验）',
    promptCheck.systemContent.includes('麒麟批次延迟时先核对冷链单据') && (sse1.events.find((e) => e.event === 'message_done')?.data?.message?.usage?._context_provenance?.experience_ids ?? []).includes('exp_ctx_kirin_1'));
  const prov1 = sse1.events.find((e) => e.event === 'message_done')?.data?.message?.usage?._context_provenance;
  check('assistant usage._context_provenance 记录 capability_ref 结构，未 @ 时 knowledge_doc_ids 为空数组',
    Boolean(prov1?.capability_ref?.includes('solo-to-team')) && Array.isArray(prov1?.knowledge_doc_ids) && prov1.knowledge_doc_ids.length === 0 && prov1.memory_excluded_by_policy === true && Array.isArray(prov1?.memory_keys) && prov1.memory_keys.length === 0,
    JSON.stringify({ cap: prov1?.capability_ref, kn: prov1?.knowledge_doc_ids?.length }));

  // 3) 隐私红线：team 工作即便 owner 本人发言也绝不注入私有记忆
  check('隐私红线：Alice 的 team 工作 SSE prompt 不含她的私有记忆值', !promptCheck.allText.includes('xyz-private-marker-7788'));

  // 4) Alice 私有轻对话正常注入私有记忆；Bob 不可触发（404 且不产生 mock 调用）
  const privateChat = await call(alice, 'POST', '/api/v1/chat/conversations', { mode: 'single', title: 'Alice的私有偏好讨论' });
  const pc = privateChat.json?.data;
  await call(alice, 'PATCH', `/api/v1/chat/conversations/${pc.id}`, { model: 'prov_mock/mock-model' });
  mockCalls.length = 0;
  const ssePriv = await readSse(alice, `/api/v1/chat/conversations/${pc.id}/messages`, { content: '按我的偏好记录写一句提醒' });
  const privPrompt = lastMockSystem();
  check('Alice 私有轻对话（private + owner）正常注入个人私有记忆', ssePriv.status === 200 && privPrompt.systemContent.includes('xyz-private-marker-7788'));
  const prevPriv = await call(alice, 'GET', `/api/v1/workspaces/${pc.workspace_id}/context-preview`);
  check('私有轻对话 context-preview 报告 memory.injected=true 但仍不回显私有记忆值', prevPriv.json?.data?.memory?.injected === true && prevPriv.json?.data?.memory?.count >= 1 && !JSON.stringify(prevPriv.json?.data).includes('xyz-private-marker-7788'));

  mockCalls.length = 0;
  const bobSsePriv = await readSse(bob, `/api/v1/chat/conversations/${pc.id}/messages`, { content: '偷看记忆' });
  check('Bob 请求 Alice 的私有会话发消息返回 404 且不触发任何模型调用', bobSsePriv.status === 404 && mockCalls.length === 0, `status=${bobSsePriv.status} calls=${mockCalls.length}`);
  const bobPreview = await call(bob, 'GET', `/api/v1/workspaces/${pc.workspace_id}/context-preview`);
  check('Bob 请求 Alice 私有工作的 context-preview 返回 404', bobPreview.status === 404);

  // Bob 在 Alice 的 team 工作里发言，同样不会注入 Bob 或 Alice 的私有记忆
  mockCalls.length = 0;
  const bobSseTeam = await readSse(bob, `/api/v1/chat/conversations/${teamChatId}/messages`, { content: '同团队讨论进展' });
  const bobTeamPrompt = lastMockSystem();
  check('Bob 在同团队 team 工作里发 SSE 正常（200）且 prompt 不注入任何个人私有记忆', bobSseTeam.status === 200 && !bobTeamPrompt.allText.includes('xyz-private-marker-7788'), `status=${bobSseTeam.status}`);

  // 7) 派单门禁：未准备/离线/未确认均明确拦截；补齐后产生真实 workspace_runs 与 workspace_commands，且 recent_runs 进入下一轮上下文
  const dispatchNoAgent = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/dispatch`, { node_id: 'step-compose', agent_id: 'act_missing' });
  check('无执行 Agent 时派单返回明确业务错误码而非 500', dispatchNoAgent.status === 409 || dispatchNoAgent.status === 404, `${dispatchNoAgent.status} ${dispatchNoAgent.json?.error?.code}`);

  // 建一个未 prepare 的私有任务测 CONTEXT_NOT_PREPARED
  const unreadyWs = await call(alice, 'POST', '/api/v1/workspaces', { title: '未准备派发测试', goal: '验证上下文未准备门禁', visibility: 'private', capability_key: 'solo-to-team' });
  const unreadyRes = await call(alice, 'POST', `/api/v1/workspaces/${unreadyWs.json.data.id}/dispatch`, { node_id: 'step-compose', agent_id: 'act_missing' });
  check('上下文未准备时派单返回 409 CONTEXT_NOT_PREPARED', unreadyRes.status === 409 && unreadyRes.json?.error?.code === 'CONTEXT_NOT_PREPARED', `${unreadyRes.status} ${unreadyRes.json?.error?.code}`);

  // 在已 prepare 的 capWs 上（thread_kind 改回 task 且补节点计划默认已有）注册生产 Agent
  const reg = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/agents`, {
    name: '本地生产 Agent',
    role: 'producer',
    agent_key: 'producer-ctx-test',
    agent_id: 'runtime-local-prod-1',
    runtime: 'local-codex',
    capabilities: ['solo-to-team'],
    permissions: ['artifact:write'],
    dispatch_policy: 'manual',
  });
  const actorId = reg.json?.data?.id;
  check('注册本地生产 Agent 成功', reg.status === 201 && Boolean(actorId), `${reg.status} id=${actorId}`);

  const offlineDispatch = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/dispatch`, { node_id: 'step-compose', agent_id: actorId, confirm_user_assent: true });
  check('Agent 无心跳离线时派单被 409 DISPATCH_BLOCKED(RUNTIME_OFFLINE) 拦截',
    offlineDispatch.status === 409 && offlineDispatch.json?.error?.code === 'DISPATCH_BLOCKED' && JSON.stringify(offlineDispatch.json).includes('RUNTIME_OFFLINE'), String(offlineDispatch.status));

  const hb = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/agents/${actorId}/heartbeat`, { host_label: 'test-pc' });
  const noAssent = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/dispatch`, { node_id: 'step-compose', agent_id: actorId });
  check('心跳恢复后未确认派单策略仍被 USER_ASSENT_REQUIRED 拦截（manual 策略）',
    hb.status === 200 && noAssent.status === 409 && JSON.stringify(noAssent.json).includes('USER_ASSENT_REQUIRED'), `${hb.status}/${noAssent.status}`);

  const realDispatch = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/dispatch`, { node_id: 'step-compose', agent_id: actorId, confirm_user_assent: true });
  const runId = realDispatch.json?.data?.run?.id;
  check('五道门禁全过后派单成功创建真实 Run 与 Command（201）',
    realDispatch.status === 201 && realDispatch.json?.data?.duplicate === false && Boolean(runId) && Boolean(realDispatch.json?.data?.command?.id),
    `${realDispatch.status} run=${runId}`);

  const dbCounts = await withDb((db) => ({
    runs: Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_runs WHERE id = ?').get(runId)?.c ?? 0),
    commands: Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_commands WHERE run_id = ?').get(runId)?.c ?? 0),
  }), { readOnly: true });
  check('数据库中真实写入 workspace_runs 与 workspace_commands 记录', dbCounts.runs === 1 && dbCounts.commands >= 1, JSON.stringify(dbCounts));

  const dupDispatch = await call(alice, 'POST', `/api/v1/workspaces/${capWs.id}/dispatch`, { node_id: 'step-compose', agent_id: actorId, confirm_user_assent: true });
  check('相同上下文重复派单走幂等返回 duplicate=true（不重复创建 Run）', dupDispatch.status === 200 && dupDispatch.json?.data?.duplicate === true && dupDispatch.json?.data?.run?.id === runId, `${dupDispatch.status}`);

  // 派单后再次发对话：recent_runs 摘要进入模型上下文，且没有往 chat_messages 塞伪 system 气泡
  mockCalls.length = 0;
  const sseAfterRun = await readSse(alice, `/api/v1/chat/conversations/${teamChatId}/messages`, { content: '看一下刚才派单的状态' });
  const runPrompt = lastMockSystem();
  check('下一轮对话 prompt 包含最近派单 Run 摘要与 run.id', sseAfterRun.status === 200 && runPrompt.systemContent.includes(runId) && runPrompt.systemContent.includes('最近执行记录'), `${sseAfterRun.status}`);

  const chatAfterRuns = await call(alice, 'GET', `/api/v1/chat/conversations/${teamChatId}`);
  const msgsAfterRuns = chatAfterRuns.json?.data?.messages ?? [];
  check('派单全过程未往 chat_messages 写入任何伪 role=system 气泡',
    msgsAfterRuns.length >= 4 && msgsAfterRuns.every((m) => m.role === 'user' || m.role === 'assistant'),
    JSON.stringify({ count: msgsAfterRuns.length, roles: [...new Set(msgsAfterRuns.map((m) => m.role))] }));

  failed = results.some((r) => !r.pass);
} catch (err) {
  failed = true;
  console.error('TEST EXCEPTION:', err);
} finally {
  await stopServer();
  await new Promise((resolve) => mockServer.close(resolve));
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nSUMMARY context-builder: ${passed}/${results.length} passed`);
if (failed) process.exit(1);
