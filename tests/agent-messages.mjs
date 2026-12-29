import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_DATA_DIR: tmp, CAPCLOUD_PORT: String(PORT), NODE_OPTIONS: '--max-old-space-size=512' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
server.stderr.on('data', (chunk) => { logs += chunk.toString(); });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server did not become healthy\n${logs}`);
}

async function login(token) {
  const response = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}`);
  return response.headers.get('set-cookie')?.split(';')[0];
}

async function call(cookie, method, url, body, { csrf = true } = {}) {
  const headers = {};
  if (csrf) headers['x-system8-request'] = '1';
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

const itemsOf = (res) => res.json?.data?.items ?? [];
const byId = (res, id) => itemsOf(res).find((item) => item.id === id) ?? null;

let failed = false;
try {
  await waitHealth();
  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));
  const carol = await login(demoToken('carol'));

  const noAuth = await fetch(`${BASE}/api/v1/agent-messages`);
  check('未登录读取 Agent 消息返回 401', noAuth.status === 401, String(noAuth.status));

  const wsPrivate = await call(alice, 'POST', '/api/v1/workspaces', { title: '私有 Agent 工作', goal: '验证隔离', visibility: 'private' });
  const wsTeam = await call(alice, 'POST', '/api/v1/workspaces', { title: '团队 Agent 工作', goal: '验证共享', visibility: 'team' });
  check('创建私有与团队工作', wsPrivate.status === 201 && wsTeam.status === 201, `${wsPrivate.status}/${wsTeam.status}`);
  const privId = wsPrivate.json?.data?.id;
  const teamId = wsTeam.json?.data?.id;

  const now = new Date().toISOString();
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  const insertAgent = db.prepare(`INSERT INTO workspace_agents
    (id, workspace_id, agent_key, name, role, agent_id, runtime, capabilities_json, permissions_json, status, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'codex', '[]', '[]', 'registered', ?, ?, ?)`);
  insertAgent.run('act_prod', teamId, 'producer', 'Codex 生产', 'producer', 'codex', now, now, now);
  insertAgent.run('act_verify', teamId, 'verifier', 'Claude 验收', 'verifier', 'claude', now, now, now);

  const insertCommand = db.prepare(`INSERT INTO workspace_commands
    (id, workspace_id, message_type, command_type, sender_type, sender_id, sender_name, recipient_type,
     recipient_id, recipient_name, work_id, run_id, correlation_id, idempotency_key, payload_json,
     delivery_policy, expires_at, delivery_status, attempts, delivered_at, ack_at, last_error, security_json, created_at)
    VALUES (?, ?, 'command', ?, 'user', 'alice', 'Alice', 'agent', ?, ?, ?, ?, ?, ?, ?, 'at_least_once', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addCommand = (opts) => insertCommand.run(
    opts.id, opts.workspaceId, opts.type, opts.recipientId, opts.recipientName, opts.workspaceId,
    opts.runId, opts.correlationId, opts.idempotencyKey, JSON.stringify({ note: opts.note }),
    opts.expiresAt, opts.status, opts.attempts, opts.deliveredAt ?? '', opts.ackAt ?? '',
    opts.lastError ?? '', opts.security ?? '{}', now,
  );
  addCommand({ id: 'cmd_team_pending', workspaceId: teamId, type: 'task.assign', recipientId: 'act_prod', recipientName: 'Codex 生产', runId: 'run_1', correlationId: 'corr_1', idempotencyKey: 'idem_pending', note: '整理本周选题', expiresAt: future, status: 'pending', attempts: 0, security: JSON.stringify({ person_id: 'alice', scopes: ['result:sync'] }) });
  addCommand({ id: 'cmd_private_pending', workspaceId: privId, type: 'task.assign', recipientId: 'act_private', recipientName: '私有 Agent', runId: 'run_p', correlationId: 'corr_p', idempotencyKey: 'idem_private', note: '私有秘密指令', expiresAt: future, status: 'pending', attempts: 0 });
  addCommand({ id: 'cmd_team_acked', workspaceId: teamId, type: 'artifact.verify', recipientId: 'act_verify', recipientName: 'Claude 验收', runId: 'run_2', correlationId: 'corr_2', idempotencyKey: 'idem_acked', note: '核验交付物', expiresAt: future, status: 'acked', attempts: 1, deliveredAt: now, ackAt: now });
  addCommand({ id: 'cmd_team_expired', workspaceId: teamId, type: 'run.pause', recipientId: 'act_prod', recipientName: 'Codex 生产', runId: 'run_3', correlationId: 'corr_3', idempotencyKey: 'idem_expired', note: '暂停得太晚', expiresAt: past, status: 'pending', attempts: 0 });
  addCommand({ id: 'cmd_team_failed', workspaceId: teamId, type: 'run.resume', recipientId: 'act_prod', recipientName: 'Codex 生产', runId: 'run_4', correlationId: 'corr_4', idempotencyKey: 'idem_failed', note: '恢复执行失败', expiresAt: future, status: 'failed', attempts: 2, lastError: 'runtime unreachable' });
  addCommand({ id: 'cmd_team_exhausted', workspaceId: teamId, type: 'task.assign', recipientId: 'act_prod', recipientName: 'Codex 生产', runId: 'run_5', correlationId: 'corr_5', idempotencyKey: 'idem_exhausted', note: '已经重试三次', expiresAt: future, status: 'pending', attempts: 3 });

  db.prepare(`INSERT INTO workspace_handoffs
    (id, workspace_id, from_run_id, from_agent_row_id, from_agent_id, to_agent_row_id, to_agent_id, state, reason, created_at)
    VALUES (?, ?, 'run_1', 'act_prod', 'codex', 'act_verify', 'claude', 'offered', ?, ?)`)
    .run('wh_team_1', teamId, '调研稿交给评审', now);

  db.prepare(`INSERT INTO workspace_events
    (id, event_type, sender_type, sender_id, sender_name, recipient_type, recipient_id, workspace_id, payload_json, created_at)
    VALUES (?, 'agent_client.authorized', 'user', 'alice', 'Alice', 'agent_client', 'claude-code', '', ?, ?)`)
    .run('evt_agent_global', JSON.stringify({ client_key: 'claude-code', actor: 'alice' }), now);
  db.prepare(`INSERT INTO workspace_events
    (id, event_type, sender_type, sender_id, sender_name, recipient_type, recipient_id, workspace_id, payload_json, created_at)
    VALUES (?, 'workspace.created', 'user', 'alice', 'Alice', 'workspace', ?, ?, ?, ?)`)
    .run('evt_team_1', teamId, teamId, JSON.stringify({ note: '团队工作已创建' }), now);
  db.prepare(`INSERT INTO event_subscriptions (consumer_id, label, event_types_json, status, created_at, updated_at)
    VALUES ('test_consumer', '测试订阅者', '["workspace.created"]', 'active', ?, ?)
    ON CONFLICT(consumer_id) DO UPDATE SET event_types_json = excluded.event_types_json`).run(now, now);
  db.prepare(`INSERT INTO event_consumer_errors
    (workspace_id, consumer_id, seq, event_id, event_type, error, attempts, first_seen_at, last_seen_at)
    VALUES (?, 'test_consumer', 99, 'evt_missing', 'workspace.created', '测试消费错误', 1, ?, ?)
    ON CONFLICT(workspace_id, consumer_id, seq) DO UPDATE SET error = excluded.error`).run(teamId, now, now);
  db.close();

  const aliceList = await call(alice, 'GET', '/api/v1/agent-messages');
  check('Alice 读取 Agent 消息 200', aliceList.status === 200, String(aliceList.status));
  const aliceItems = itemsOf(aliceList);
  const totals = aliceList.json?.data?.totals ?? {};
  check('聚合指令/交接/事件三类', totals.commands >= 6 && totals.handoffs === 1 && totals.events === 2, JSON.stringify({ c: totals.commands, h: totals.handoffs, e: totals.events }));
  check('指令状态口径一致', totals.pending >= 2 && totals.acked === 1 && totals.expired >= 1 && totals.failed === 1, JSON.stringify(totals));
  check('事件订阅健康汇总', totals.subscriptions >= 1 && totals.lag >= 1 && totals.errors >= 1, JSON.stringify({ s: totals.subscriptions, l: totals.lag, e: totals.errors }));
  check('Agent 节点计数', totals.agents === 2, String(totals.agents));

  const pending = byId(aliceList, 'cmd_team_pending');
  check('待投递指令带信封字段', pending?.kind === 'command' && pending.status === 'pending' && pending.title === '派发任务' && pending.summary.includes('整理本周选题') && pending.can_resend === true && pending.attempts === 0, JSON.stringify({ s: pending?.status, c: pending?.can_resend }));
  check('指令不泄露安全上下文', pending && !Object.prototype.hasOwnProperty.call(pending, 'security') && !JSON.stringify(pending).includes('person_id'), '');
  const expired = byId(aliceList, 'cmd_team_expired');
  check('过期未确认指令按过期展示且可重发', expired?.status === 'expired' && expired.status_label === '已过期' && expired.can_resend === true);
  const acked = byId(aliceList, 'cmd_team_acked');
  check('已确认指令不可重发', acked?.status === 'acked' && acked.can_resend === false);
  const exhausted = byId(aliceList, 'cmd_team_exhausted');
  check('重试耗尽指令不可重发', exhausted?.status === 'pending' && exhausted.can_resend === false);
  const failedItem = byId(aliceList, 'cmd_team_failed');
  check('失败指令保留最近错误', failedItem?.status === 'failed' && failedItem.last_error === 'runtime unreachable');

  const handoff = byId(aliceList, 'wh_team_1');
  check('交接进入 Agent 消息并解析 Agent 名称', handoff?.kind === 'handoff' && handoff.status === 'offered' && handoff.summary === '调研稿交给评审' && handoff.sender.name === 'Codex 生产' && handoff.recipient.name === 'Claude 验收', JSON.stringify({ s: handoff?.sender?.name, r: handoff?.recipient?.name }));
  const globalEvent = byId(aliceList, 'evt_agent_global');
  check('平台 Agent 事件仅本人可见', globalEvent?.kind === 'event' && globalEvent.title === '客户端授权' && globalEvent.workspace_title === '平台');
  const teamEvent = byId(aliceList, 'evt_team_1');
  check('工作事件进入列表', teamEvent?.kind === 'event' && teamEvent.summary.includes('团队工作已创建'));

  const bobList = await call(bob, 'GET', '/api/v1/agent-messages');
  const bobItems = itemsOf(bobList);
  check('Bob 看到团队指令与交接', Boolean(byId(bobList, 'cmd_team_pending')) && Boolean(byId(bobList, 'wh_team_1')));
  check('Bob 看不到私有指令与本人平台事件', !byId(bobList, 'cmd_private_pending') && !byId(bobList, 'evt_agent_global'));
  check('Bob 作为团队 contributor 可以重发共享指令', byId(bobList, 'cmd_team_pending')?.can_resend === true);
  const carolList = await call(carol, 'GET', '/api/v1/agent-messages');
  const carolItems = itemsOf(carolList);
  check('Carol 看不到内容团队 Agent 消息', !byId(carolList, 'cmd_team_pending') && !byId(carolList, 'wh_team_1') && !byId(carolList, 'evt_team_1'));
  check('Carol 也看不到私有指令与本人事件', !byId(carolList, 'cmd_private_pending') && !byId(carolList, 'evt_agent_global'));

  const onlyCommands = await call(alice, 'GET', '/api/v1/agent-messages?kind=command');
  check('按类型筛选仅返回指令', itemsOf(onlyCommands).length > 0 && itemsOf(onlyCommands).every((item) => item.kind === 'command'));
  const onlyHandoffs = await call(alice, 'GET', '/api/v1/agent-messages?kind=handoff');
  check('按类型筛选仅返回交接', itemsOf(onlyHandoffs).length === 1 && itemsOf(onlyHandoffs)[0].id === 'wh_team_1');
  const onlyExpired = await call(alice, 'GET', '/api/v1/agent-messages?status=expired');
  check('已过期筛选含过期与失败', itemsOf(onlyExpired).some((item) => item.id === 'cmd_team_expired') && itemsOf(onlyExpired).some((item) => item.id === 'cmd_team_failed'));
  const search = await call(alice, 'GET', `/api/v1/agent-messages?q=${encodeURIComponent('选题')}`);
  check('搜索命中指令摘要', search.status === 200 && itemsOf(search).length === 1 && itemsOf(search)[0].id === 'cmd_team_pending');
  const byWorkspace = await call(alice, 'GET', `/api/v1/agent-messages?workspace_id=${encodeURIComponent(privId)}`);
  check('按工作筛选隔离私有指令', byWorkspace.status === 200 && itemsOf(byWorkspace).length === 1 && itemsOf(byWorkspace)[0].id === 'cmd_private_pending');
  const badKind = await call(alice, 'GET', '/api/v1/agent-messages?kind=nope');
  check('未知类型返回 400', badKind.status === 400 && badKind.json?.error?.code === 'KIND_INVALID');
  const badStatus = await call(alice, 'GET', '/api/v1/agent-messages?status=nope');
  check('未知状态返回 400', badStatus.status === 400 && badStatus.json?.error?.code === 'STATUS_INVALID');

  const before = byId(aliceList, 'cmd_team_expired');
  const resend = await call(alice, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_expired/resend`, {});
  check('重发过期指令成功', resend.status === 200 && resend.json?.data?.delivery_status === 'pending', String(resend.status));
  const after = byId(await call(alice, 'GET', '/api/v1/agent-messages'), 'cmd_team_expired');
  check('重发后续期 24 小时并记最近错误', after?.status === 'pending' && after.expires_at > before.expires_at && after.last_error === 'resent by user', `${after?.status}/${after?.last_error}`);
  const resendAcked = await call(alice, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_acked/resend`, {});
  check('重发已确认指令返回 409', resendAcked.status === 409 && resendAcked.json?.error?.code === 'COMMAND_ALREADY_ACKED', String(resendAcked.status));
  const resendExhausted = await call(alice, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_exhausted/resend`, {});
  check('重发重试耗尽指令返回 409', resendExhausted.status === 409 && resendExhausted.json?.error?.code === 'COMMAND_RETRY_EXHAUSTED', String(resendExhausted.status));
  const resendNoCsrf = await call(alice, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_pending/resend`, {}, { csrf: false });
  check('缺 CSRF 重发被拒绝', resendNoCsrf.status === 403, String(resendNoCsrf.status));
  const carolResend = await call(carol, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_pending/resend`, {});
  check('无访问权限的成员重发被拒绝', carolResend.status === 404, String(carolResend.status));
  const bobResend = await call(bob, 'POST', `/api/v1/workspaces/${teamId}/commands/cmd_team_pending/resend`, {});
  check('团队 contributor 重发共享指令成功', bobResend.status === 200 && bobResend.json?.data?.delivery_status === 'pending', String(bobResend.status));
  const bobAfter = await call(bob, 'GET', '/api/v1/agent-messages');
  check('重发状态在共享视图可见', byId(bobAfter, 'cmd_team_pending')?.status === 'pending' && byId(bobAfter, 'cmd_team_pending')?.last_error === 'resent by user', '');

  const passed = results.filter((item) => item.pass).length;
  console.log(`\n${passed}/${results.length} passed`);
  if (passed !== results.length) failed = true;
} catch (error) {
  failed = true;
  console.error(error);
  console.error(logs);
} finally {
  server.kill();
}

process.exit(failed ? 1 : 0);