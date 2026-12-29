import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8796;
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

async function call(cookie, method, url, body) {
  const headers = { 'x-system8-request': '1' };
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
const bodyHas = (items, text) => items.some((item) => `${item.title} ${item.body}`.includes(text));

let failed = false;
try {
  await waitHealth();
  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));
  const carol = await login(demoToken('carol'));

  const noAuth = await fetch(`${BASE}/api/v1/messages`);
  check('未登录读取消息返回 401', noAuth.status === 401, String(noAuth.status));

  const wsPrivate = await call(alice, 'POST', '/api/v1/workspaces', { title: '私有研究', goal: '验证隐私', visibility: 'private' });
  const wsTeam = await call(alice, 'POST', '/api/v1/workspaces', { title: '内容协作', goal: '验证团队', visibility: 'team' });
  check('创建私有与团队工作', wsPrivate.status === 201 && wsTeam.status === 201, `${wsPrivate.status}/${wsTeam.status}`);
  const privId = wsPrivate.json?.data?.id;
  const teamId = wsTeam.json?.data?.id;

  const msgPrivate = await call(alice, 'POST', `/api/v1/workspaces/${privId}/messages`, { content: '只给 alice 的草稿' });
  const msgTeam = await call(alice, 'POST', `/api/v1/workspaces/${teamId}/messages`, { content: '团队共享纪要' });
  check('写入工作对话', msgPrivate.status === 201 && msgTeam.status === 201, `${msgPrivate.status}/${msgTeam.status}`);

  // 直接往 SQLite 补平台来源数据：质量告警、交接、指令、系统事件
  const now = new Date().toISOString();
  const db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  db.prepare(`INSERT INTO data_quality_rules (id, name, target_type, target_id, kind, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`).run('qr_test_parties', '结算表非空', 'table', 'parties', 'table_rows_positive', now);
  db.prepare(`INSERT INTO data_quality_runs (id, rule_id, status, detail, observed, triggered_by, ran_at)
    VALUES (?, ?, 'fail', ?, ?, 'alice', ?)`).run('qrun_test_1', 'qr_test_parties', 'parties 是空表', '0', now);
  db.prepare(`INSERT INTO workspace_handoffs (id, workspace_id, from_run_id, from_agent_id, to_agent_row_id, to_agent_id, state, reason, created_at)
    VALUES (?, ?, ?, ?, 'bob-agent', ?, 'offered', ?, ?)`).run('wh_test_1', teamId, 'run_1', 'alice-agent', 'bob-agent', '调研稿交给评审', now);
  db.prepare(`INSERT INTO workspace_commands (id, workspace_id, command_type, sender_id, sender_name, recipient_id, recipient_name, work_id, idempotency_key, payload_json, delivery_status, created_at)
    VALUES (?, ?, 'task.assign', 'alice', 'Alice', 'codex', 'Codex', ?, ?, ?, 'pending', ?)`)
    .run('cmd_test_1', teamId, teamId, 'idem_test_1', JSON.stringify({ note: '整理本周选题' }), now);
  db.prepare(`INSERT INTO workspace_events (id, event_type, sender_type, sender_id, sender_name, workspace_id, payload_json, created_at)
    VALUES (?, 'token.issued', 'person', 'alice', 'Alice', '', ?, ?)`)
    .run('evt_test_1', JSON.stringify({ label: '测试令牌', scopes: ['result:read', 'knowledge:read'] }), now);
  db.close();

  // 聚合与隐私隔离
  const aliceAll = await call(alice, 'GET', '/api/v1/messages');
  const bobAll = await call(bob, 'GET', '/api/v1/messages');
  const carolAll = await call(carol, 'GET', '/api/v1/messages');
  check('Alice 收件箱含私有工作对话', bodyHas(itemsOf(aliceAll), '只给 alice 的草稿'));
  check('Alice 收件箱含团队工作对话', bodyHas(itemsOf(aliceAll), '团队共享纪要'));
  check('Bob 看不到 Alice 私有工作对话', !bodyHas(itemsOf(bobAll), '只给 alice 的草稿'));
  check('Bob 能看到同团队工作对话', bodyHas(itemsOf(bobAll), '团队共享纪要'));
  check('Carol 看不到内容团队的工作对话', !bodyHas(itemsOf(carolAll), '团队共享纪要') && !bodyHas(itemsOf(carolAll), '只给 alice 的草稿'));

  check('Alice 收件箱含系统事件', bodyHas(itemsOf(aliceAll), '令牌签发'));
  check('Bob 收不到 Alice 的令牌事件', !bodyHas(itemsOf(bobAll), '令牌签发'));

  const alertsAlice = await call(alice, 'GET', '/api/v1/messages?channel=alert');
  check('质量告警进入收件箱', itemsOf(alertsAlice).some((item) => item.title.includes('结算表非空') && item.channel === 'alert' && item.priority === 'high'));
  check('质量告警全员可见', itemsOf(await call(carol, 'GET', '/api/v1/messages?channel=alert')).length >= 1);

  const handoffsAlice = await call(alice, 'GET', '/api/v1/messages?channel=handoff');
  const handoffsCarol = await call(carol, 'GET', '/api/v1/messages?channel=handoff');
  check('交接进入收件箱并带状态', itemsOf(handoffsAlice).some((item) => item.body.includes('调研稿交给评审') && item.state === '待接收'));
  check('交接按工作可见范围隔离', itemsOf(handoffsCarol).length === 0);

  const commandsAlice = await call(alice, 'GET', '/api/v1/messages?channel=command');
  check('Agent 指令进入收件箱并带投递状态', itemsOf(commandsAlice).some((item) => item.body.includes('整理本周选题') && item.state === '待投递'));

  const search = await call(alice, 'GET', '/api/v1/messages?q=%E9%80%89%E9%A2%98');
  check('收件箱搜索命中', itemsOf(search).length === 1 && itemsOf(search)[0].channel === 'command');
  const badChannel = await call(alice, 'GET', '/api/v1/messages?channel=nope');
  check('未知渠道返回 400', badChannel.status === 400 && badChannel.json?.error?.code === 'CHANNEL_INVALID');

  // 计数与摘要口径一致
  const summary = await call(alice, 'GET', '/api/v1/messages/summary');
  check('摘要未读数与列表一致', summary.json?.data?.unread === aliceAll.json?.data?.counts?.unread && summary.json?.data?.total === aliceAll.json?.data?.counts?.total,
    `${summary.json?.data?.unread}/${aliceAll.json?.data?.counts?.unread}`);
  const channelsAlice = aliceAll.json?.data?.channels ?? [];
  check('渠道计数齐全', channelsAlice.length === 6 && channelsAlice.every((channel) => typeof channel.count === 'number'));

  // 已读 / 取消已读 / 按渠道全部已读
  const alertItem = itemsOf(alertsAlice)[0];
  const markOne = await call(alice, 'POST', '/api/v1/messages/read', { id: alertItem.id });
  const afterRead = await call(alice, 'GET', '/api/v1/messages?channel=alert');
  check('单条标已读', markOne.status === 200 && afterRead.json?.data?.items?.[0]?.read === true);
  const bobAlert = await call(bob, 'GET', '/api/v1/messages?channel=alert');
  check('已读状态按人隔离', bobAlert.json?.data?.items?.[0]?.read === false);
  const unreadOnly = await call(alice, 'GET', '/api/v1/messages?channel=alert&unread=1');
  check('未读筛选生效', itemsOf(unreadOnly).length === 0);
  await call(alice, 'POST', '/api/v1/messages/read', { id: alertItem.id, read: false });
  const unreadAgain = await call(alice, 'GET', '/api/v1/messages?channel=alert');
  check('单条标回未读', unreadAgain.json?.data?.items?.[0]?.read === false);
  const beforeAll = await call(alice, 'GET', '/api/v1/messages');
  const markAll = await call(alice, 'POST', '/api/v1/messages/read-all', { channel: 'alert' });
  const afterAllAlerts = await call(alice, 'GET', '/api/v1/messages?channel=alert&unread=1');
  const afterAllConversation = await call(alice, 'GET', '/api/v1/messages?channel=conversation&unread=1');
  check('按渠道全部已读只影响该渠道', markAll.json?.data?.updated >= 1 && itemsOf(afterAllAlerts).length === 0 && itemsOf(afterAllConversation).length >= 1);
  check('全部已读后未读总数下降', (await call(alice, 'GET', '/api/v1/messages/summary')).json?.data?.unread < beforeAll.json?.data?.counts?.unread);
  const markBad = await call(alice, 'POST', '/api/v1/messages/read', { id: 'conv:not-mine' });
  check('标记不存在的消息返回 404', markBad.status === 404);

  // 发送：成员 / 团队 / 全员 + 权限
  const sendPerson = await call(alice, 'POST', '/api/v1/messages', { kind: 'notice', title: '周会提醒', body: '明天十点周会', recipient_type: 'person', recipient_id: 'bob', priority: 'high' });
  check('Alice 给 Bob 发通知', sendPerson.status === 201 && sendPerson.json?.data?.item?.is_sent === true && sendPerson.json?.data?.recipient_name === 'Bob');
  const sentAlice = await call(alice, 'GET', '/api/v1/messages?box=sent');
  check('发件箱包含已发送通知', itemsOf(sentAlice).some((item) => item.title === '周会提醒'));
  const aliceAfterSend = await call(alice, 'GET', '/api/v1/messages');
  check('发件人收件箱不重复出现自己发的通知', !bodyHas(itemsOf(aliceAfterSend), '明天十点周会'));
  const bobAfterSend = await call(bob, 'GET', '/api/v1/messages?q=%E5%91%A8%E4%BC%9A');
  check('Bob 收到通知且为未读', itemsOf(bobAfterSend).length === 1 && itemsOf(bobAfterSend)[0].read === false && itemsOf(bobAfterSend)[0].priority === 'high' && itemsOf(bobAfterSend)[0].sender.name === 'Alice');

  const bobCompany = await call(bob, 'POST', '/api/v1/messages', { title: '越权', body: '不能发全员', recipient_type: 'company' });
  check('普通成员不能发全员', bobCompany.status === 403 && bobCompany.json?.error?.code === 'COMPANY_FORBIDDEN');
  const bobOwnTeam = await call(bob, 'POST', '/api/v1/messages', { title: '内容团队选题', body: '各交一份', recipient_type: 'team', recipient_id: 'content' });
  check('成员可发给自己团队', bobOwnTeam.status === 201);
  const bobOtherTeam = await call(bob, 'POST', '/api/v1/messages', { title: '跨团队', body: '不行', recipient_type: 'team', recipient_id: 'sales' });
  check('成员不能发到其他团队', bobOtherTeam.status === 403 && bobOtherTeam.json?.error?.code === 'TEAM_FORBIDDEN');
  const aliceSales = await call(alice, 'POST', '/api/v1/messages', { kind: 'task', title: '销售动员', body: '整理客户名单', recipient_type: 'team', recipient_id: 'sales', priority: 'normal' });
  check('发布者可发到其他团队', aliceSales.status === 201);
  const carolSalesInbox = await call(carol, 'GET', '/api/v1/messages?q=%E9%94%80%E5%94%AE');
  check('销售团队 Carol 收到团队任务', itemsOf(carolSalesInbox).length === 1 && itemsOf(carolSalesInbox)[0].kind === 'task');
  const carolContent = await call(carol, 'GET', '/api/v1/messages?q=%E5%90%84%E4%BA%A4%E4%B8%80%E4%BB%BD');
  check('团队通知不跨团队泄露', itemsOf(carolContent).length === 0);

  const badTitle = await call(alice, 'POST', '/api/v1/messages', { title: '', body: 'x', recipient_type: 'person', recipient_id: 'bob' });
  check('缺少标题返回 400', badTitle.status === 400 && badTitle.json?.error?.code === 'TITLE_REQUIRED');
  const badRecipient = await call(alice, 'POST', '/api/v1/messages', { title: 't', body: 'b', recipient_type: 'person', recipient_id: 'nobody' });
  check('接收成员不存在返回 404', badRecipient.status === 404 && badRecipient.json?.error?.code === 'RECIPIENT_NOT_FOUND');
  const badKind = await call(alice, 'POST', '/api/v1/messages', { kind: 'x', title: 't', body: 'b', recipient_type: 'person', recipient_id: 'bob' });
  check('非法类型返回 400', badKind.status === 400 && badKind.json?.error?.code === 'KIND_INVALID');

  // 无 CSRF 头的写入被拒
  const noCsrf = await fetch(`${BASE}/api/v1/messages`, {
    method: 'POST',
    headers: { cookie: alice, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 't', body: 'b', recipient_type: 'person', recipient_id: 'bob' }),
  });
  check('写接口缺 CSRF 头被拒', noCsrf.status === 403, String(noCsrf.status));

  // 发件箱按人隔离
  const sentBob = await call(bob, 'GET', '/api/v1/messages?box=sent');
  check('Bob 发件箱只有自己发的', itemsOf(sentBob).length === 1 && itemsOf(sentBob)[0].title === '内容团队选题');
} catch (error) {
  failed = true;
  console.error('TEST ERROR', error);
} finally {
  server.kill();
}

const passed = results.filter((row) => row.pass).length;
console.log(`\n${passed}/${results.length} passed`);
if (failed || passed !== results.length) process.exitCode = 1;