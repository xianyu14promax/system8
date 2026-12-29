/**
 * P3 能力中心接口自动化测试（可重复运行）。
 *
 * 隔离约定：
 * - 独立临时数据目录：%TEMP%\p3-test-<随机>，结束后删除；不触碰真实 data/。
 * - 独立端口：8802（首启）/ 8803（同目录重启）/ 8804（依赖不可见场景）；不触碰 8801。
 * - 启动真实 src/server.mjs 子进程；结束后杀进程并清理临时目录。
 * - 不引入新依赖；仅使用 Node 内置模块与仓库已有依赖。
 *
 * 覆盖：四态分离 / 权限确认 / 身份与 ACL / 依赖与版本 / 撤销 / 持久化与版本一致性 /
 * Runtime 兼容与反馈 / 错误形状。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// 先准备独立临时数据目录，再加载依赖 DATA_DIR 的模块。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-test-'));
process.env.CAPCLOUD_DATA_DIR = tmp;
process.env.CAPCLOUD_TEST_MODE = '1';

fs.mkdirSync(path.join(tmp, 'results'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(tmp, 'people.json'));
function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
const knowledgeSrc = path.join(ROOT, 'data', 'knowledge');
if (fs.existsSync(knowledgeSrc)) copyTree(knowledgeSrc, path.join(tmp, 'knowledge'));

const { demoToken } = await import('./demo-people.mjs');

const PORT_MAIN = 8802;
const PORT_RESTART = 8803;
const PORT_DEP = 8804;

const EXPECTED_HASH_030 = 'ec92fed0a05380daefc8a5108321527c5232379666a570ce80da9d024a043d71';

const results = [];
const failures = [];
function check(name, condition, detail = '') {
  const pass = Boolean(condition);
  results.push({ name, status: pass ? 'pass' : 'fail', detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!pass) failures.push({ name, detail });
}
function skip(name, reason) {
  results.push({ name, status: 'skip', detail: reason });
  console.log(`SKIP ${name}: ${reason}`);
}

const failedResponses = [];

function startServer(port) {
  const server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CAPCLOUD_DATA_DIR: tmp,
      CAPCLOUD_PORT: String(port),
      CAPCLOUD_TEST_MODE: '1',
      NODE_OPTIONS: '--max-old-space-size=512',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  server.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  const exited = new Promise((resolve) => { server.once('exit', resolve); });
  return { server, exited, logs: () => logs };
}

async function waitHealth(base) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server on ${base} did not become healthy`);
}

async function login(base, token) {
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}: ${await response.text()}`);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

async function call(base, cookie, method, url, body, extraHeaders = {}) {
  const headers = { 'x-system8-request': '1', ...extraHeaders };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  const outcome = { status: response.status, json };
  if (response.status >= 400) failedResponses.push({ url, method, ...outcome });
  return outcome;
}

// MCP（Bearer Token）原始 JSON-RPC 调用，用于校验获取态在 MCP 层的拦截。
function parseSsePayload(text) {
  const line = String(text).split(/\r?\n/).find((item) => item.startsWith('data:'));
  if (!line) return null;
  try { return JSON.parse(line.slice(5).trim()); } catch { return null; }
}
async function mcpCall(base, token, method, params, id) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await response.text();
  return { status: response.status, payload: parseSsePayload(text), raw: text };
}

const servers = [];
let mainBase = `http://127.0.0.1:${PORT_MAIN}`;

try {
  // ---------- 阶段 1：首启 8802 ----------
  const main = startServer(PORT_MAIN);
  servers.push(main);
  await waitHealth(mainBase);

  const alice = await login(mainBase, demoToken('alice'));
  const bob = await login(mainBase, demoToken('bob'));
  const carol = await login(mainBase, demoToken('carol'));

  // ---------- 3. 身份与 ACL ----------
  const aliceCaps = await call(mainBase, alice, 'GET', '/api/v1/capabilities');
  const aliceKeys = (aliceCaps.json?.data?.items ?? []).map((item) => item.capability_key);
  check('alice(content) 可见 2 个能力包', aliceCaps.json?.data?.total === 2 && aliceKeys.length === 2, JSON.stringify(aliceKeys));
  check('alice 看不到 sales-brief', !aliceKeys.includes('sales-brief'), JSON.stringify(aliceKeys));

  const carolCaps = await call(mainBase, carol, 'GET', '/api/v1/capabilities');
  const carolKeys = (carolCaps.json?.data?.items ?? []).map((item) => item.capability_key);
  check('carol(sales) 可见 3 个能力包', carolCaps.json?.data?.total === 3 && carolKeys.length === 3, JSON.stringify(carolKeys));

  const aliceSalesDetail = await call(mainBase, alice, 'GET', '/api/v1/capabilities/sales-brief');
  check('alice 读 sales-brief 详情被拒（404 CAPABILITY_NOT_FOUND）',
    aliceSalesDetail.status === 404 && aliceSalesDetail.json?.error?.code === 'CAPABILITY_NOT_FOUND',
    `status=${aliceSalesDetail.status} code=${aliceSalesDetail.json?.error?.code}`);
  const aliceSalesSkill = await call(mainBase, alice, 'GET', '/api/v1/capabilities/sales-brief/skills/brief-compose');
  check('alice 读 sales-brief 技能内容被拒（404）',
    aliceSalesSkill.status === 404 && typeof aliceSalesSkill.json?.error?.code === 'string',
    `status=${aliceSalesSkill.status} code=${aliceSalesSkill.json?.error?.code}`);

  // carol 对 solo-to-team 的获取态校验：HTTP 技能路由只做 ACL；获取态拦截在 MCP capability_get。
  const carolSkillPre = await call(mainBase, carol, 'GET', '/api/v1/capabilities/solo-to-team/skills/dispatch-accept-verify');
  check('HTTP 技能路由对跨团队身份放行（仅 ACL 校验）', carolSkillPre.status === 200, `status=${carolSkillPre.status}`);

  await mcpCall(mainBase, demoToken('carol'), 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p3-test', version: '0.1.0' } }, 1);
  const mcpPre = await mcpCall(mainBase, demoToken('carol'), 'tools/call', { name: 'capability_get', arguments: { name: 'solo-to-team' } }, 2);
  const mcpPreText = mcpPre.payload?.result?.content?.map((block) => block.text).join('\n') ?? '';
  check('MCP 未获取时拒绝下发能力包（CAPABILITY_NOT_ACQUIRED 语义）',
    mcpPre.status === 200 && mcpPre.payload?.result?.isError === true && mcpPreText.includes('尚未获取'),
    `isError=${mcpPre.payload?.result?.isError} text=${mcpPreText.slice(0, 60)}`);

  // ---------- 2. 权限确认 ----------
  const mineBeforeAck = await call(mainBase, bob, 'GET', '/api/v1/capabilities/mine');
  check('未获取时 mine 为空', (mineBeforeAck.json?.data?.total ?? -1) === 0, JSON.stringify(mineBeforeAck.json?.data));

  const ackMissing = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0' });
  check('缺少 accept_permissions → 400 PERMISSION_ACK_REQUIRED',
    ackMissing.status === 400 && ackMissing.json?.error?.code === 'PERMISSION_ACK_REQUIRED',
    `status=${ackMissing.status} code=${ackMissing.json?.error?.code}`);
  const ackFalse = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0', accept_permissions: false });
  check('accept_permissions=false → 400 PERMISSION_ACK_REQUIRED',
    ackFalse.status === 400 && ackFalse.json?.error?.code === 'PERMISSION_ACK_REQUIRED',
    `status=${ackFalse.status} code=${ackFalse.json?.error?.code}`);
  const mineAfterReject = await call(mainBase, bob, 'GET', '/api/v1/capabilities/mine');
  check('权限未确认不产生获取记录', (mineAfterReject.json?.data?.total ?? -1) === 0, JSON.stringify(mineAfterReject.json?.data));

  // ---------- 1. 四态分离 ----------
  const detailBefore = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team');
  check('获取前：无获取记录', detailBefore.json?.data?.status?.acquired === null, JSON.stringify(detailBefore.json?.data?.status?.acquired));
  check('获取前：无安装记录', detailBefore.json?.data?.status?.installed === null, JSON.stringify(detailBefore.json?.data?.status?.installed));
  check('获取前：未验证', detailBefore.json?.data?.status?.verification?.verified === false, JSON.stringify(detailBefore.json?.data?.status?.verification));

  const acquired = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0', accept_permissions: true, note: 'p3 四态测试' });
  check('显式确认权限后获取成功', acquired.status === 200 && acquired.json?.data?.version === '0.3.0', JSON.stringify(acquired.json?.data ?? acquired.json?.error));

  const detailAfterAcquire = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team');
  check('获取后：状态=已获取(active)，但未安装',
    detailAfterAcquire.json?.data?.status?.acquired?.status === 'active' && detailAfterAcquire.json?.data?.status?.installed === null,
    JSON.stringify({ acquired: detailAfterAcquire.json?.data?.status?.acquired, installed: detailAfterAcquire.json?.data?.status?.installed }));
  check('获取后：仍未验证', detailAfterAcquire.json?.data?.status?.verification?.verified === false, JSON.stringify(detailAfterAcquire.json?.data?.status?.verification));

  const installReport = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/installations', {
    version: '0.3.0',
    agent_id: 'p3/bob-laptop',
    runtime: 'claude-code',
    runtime_version: '1.0.0',
    environment_id: 'p3-test',
    installation_status: 'installed',
    evidence: { note: 'p3 安装回报' },
    reported_by_agent: true,
  });
  check('安装回报写入 201', installReport.status === 201 && installReport.json?.data?.version === '0.3.0', JSON.stringify(installReport.json?.data ?? installReport.json?.error));

  const detailAfterInstall = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team');
  check('安装回报后：installed=true，仍未验证',
    (detailAfterInstall.json?.data?.status?.installed?.count ?? 0) >= 1 && detailAfterInstall.json?.data?.status?.verification?.verified === false,
    JSON.stringify({ installed: detailAfterInstall.json?.data?.status?.installed, verification: detailAfterInstall.json?.data?.status?.verification }));

  const structureVerify = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/verifications', {
    version: '0.3.0',
    agent_id: 'p3/bob-laptop',
    runtime: 'claude-code',
    runtime_version: '1.0.0',
    verification_type: 'structure',
    status: 'pass',
    evidence_source: 'p3 结构检查',
    evidence: { note: '结构清单齐全' },
    reported_by_agent: true,
  });
  check('结构检查回报写入 201', structureVerify.status === 201, JSON.stringify(structureVerify.json?.data ?? structureVerify.json?.error));

  const detailAfterStructure = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team');
  check('结构检查通过不等于已验证',
    detailAfterStructure.json?.data?.status?.verification?.verified === false
    && (detailAfterStructure.json?.data?.status?.verification?.types ?? []).includes('structure'),
    JSON.stringify(detailAfterStructure.json?.data?.status?.verification));

  const realRunVerify = await call(mainBase, bob, 'POST', '/api/v1/capabilities/solo-to-team/verifications', {
    version: '0.3.0',
    agent_id: 'p3/bob-laptop',
    runtime: 'claude-code',
    runtime_version: '1.0.0',
    verification_type: 'real_run',
    status: 'pass',
    evidence_source: 'p3 真实运行记录',
    evidence: { note: '真实跑通并留证' },
    reported_by_agent: true,
  });
  check('真实运行回报写入 201', realRunVerify.status === 201, JSON.stringify(realRunVerify.json?.data ?? realRunVerify.json?.error));

  const detailAfterRealRun = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team');
  check('real_run + pass 后才标记已验证', detailAfterRealRun.json?.data?.status?.verification?.verified === true, JSON.stringify(detailAfterRealRun.json?.data?.status?.verification));

  // ---------- 4. 依赖与版本（主流程：0.2.0 → 0.3.0） ----------
  const aliceAcq020 = await call(mainBase, alice, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.2.0', accept_permissions: true, note: 'p3 版本更新测试' });
  check('alice 获取 0.2.0 成功', aliceAcq020.status === 200 && aliceAcq020.json?.data?.version === '0.2.0', JSON.stringify(aliceAcq020.json?.data ?? aliceAcq020.json?.error));

  const updateCheck = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team/updates?from=0.2.0');
  const updateDiff = updateCheck.json?.data?.diff ?? {};
  check('update-check 指出可更新到 0.3.0',
    updateCheck.json?.data?.available === true && updateCheck.json?.data?.to_version === '0.3.0' && updateCheck.json?.data?.from_version === '0.2.0',
    JSON.stringify({ from: updateCheck.json?.data?.from_version, to: updateCheck.json?.data?.to_version, available: updateCheck.json?.data?.available }));
  check('新增权限/依赖时 requires_reconfirmation=true', updateCheck.json?.data?.requires_reconfirmation === true, `requires_reconfirmation=${updateCheck.json?.data?.requires_reconfirmation}`);
  check('diff 含新增技能 update-evidence-log',
    (updateDiff.skills_added ?? []).some((skill) => skill.name === 'update-evidence-log'),
    JSON.stringify((updateDiff.skills_added ?? []).map((skill) => skill.name)));
  check('diff 含新增权限 knowledge:read',
    (updateDiff.permissions_added ?? []).some((perm) => perm.scope === 'knowledge:read'),
    JSON.stringify((updateDiff.permissions_added ?? []).map((perm) => perm.scope ?? perm.target)));
  check('diff 含新增依赖 evidence-ledger',
    (updateDiff.dependencies_added ?? []).some((dep) => dep.capability === 'evidence-ledger'),
    JSON.stringify((updateDiff.dependencies_added ?? []).map((dep) => dep.capability)));

  const dismissed = await call(mainBase, alice, 'POST', '/api/v1/capabilities/solo-to-team/update', { to_version: '0.3.0', decision: 'dismissed', note: 'p3 暂不更新' });
  check('dismissed 记录成功', dismissed.status === 200, JSON.stringify(dismissed.json?.data ?? dismissed.json?.error));
  const afterDismiss = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team');
  check('dismissed 不改变已获取版本', afterDismiss.json?.data?.acquisition?.version === '0.2.0', `version=${afterDismiss.json?.data?.acquisition?.version}`);

  const confirmedNoAck = await call(mainBase, alice, 'POST', '/api/v1/capabilities/solo-to-team/update', { to_version: '0.3.0', decision: 'confirmed' });
  check('确认更新但未重新确认权限 → 400 PERMISSION_ACK_REQUIRED',
    confirmedNoAck.status === 400 && confirmedNoAck.json?.error?.code === 'PERMISSION_ACK_REQUIRED',
    `status=${confirmedNoAck.status} code=${confirmedNoAck.json?.error?.code}`);

  const confirmed = await call(mainBase, alice, 'POST', '/api/v1/capabilities/solo-to-team/update', { to_version: '0.3.0', decision: 'confirmed', accept_permissions: true, note: 'p3 确认更新' });
  check('confirmed 更新成功', confirmed.status === 200 && confirmed.json?.data?.acquisition?.version === '0.3.0', JSON.stringify(confirmed.json?.data?.acquisition ?? confirmed.json?.error));
  const granted = confirmed.json?.data?.acquisition?.granted_permissions ?? [];
  check('更新后已授予权限含 knowledge:read',
    granted.some((perm) => perm.scope === 'knowledge:read'),
    JSON.stringify(granted.map((perm) => perm.scope ?? perm.target)));

  // ---------- 7. Runtime 兼容与反馈 ----------
  const hermesCompat = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team?runtime=hermes&runtime_version=0.23.1');
  check('hermes 0.23.1 判定 supported=true',
    hermesCompat.json?.data?.compatibility?.supported === true,
    JSON.stringify(hermesCompat.json?.data?.compatibility));
  const unknownCompat = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team?runtime=unknown-runtime');
  check('未知 Runtime 判定 supported=false 且给出原因',
    unknownCompat.json?.data?.compatibility?.supported === false && Boolean(unknownCompat.json?.data?.compatibility?.reason),
    JSON.stringify(unknownCompat.json?.data?.compatibility));

  const feedback = await call(mainBase, alice, 'POST', '/api/v1/capabilities/solo-to-team/feedback', {
    version: '0.3.0',
    kind: 'usage',
    message: 'p3 反馈读回校验',
    rating: 4,
  });
  check('反馈写入 201', feedback.status === 201 && feedback.json?.data?.message === 'p3 反馈读回校验', JSON.stringify(feedback.json?.data ?? feedback.json?.error));
  const feedbackList = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team/feedback');
  const feedbackBack = (feedbackList.json?.data?.items ?? []).find((item) => item.message === 'p3 反馈读回校验');
  check('反馈可在列表读回', Boolean(feedbackBack) && feedbackBack.kind === 'usage' && feedbackBack.rating === 4, JSON.stringify(feedbackBack));

  // ---------- 5. 撤销 ----------
  const revoke = await call(mainBase, bob, 'DELETE', '/api/v1/capabilities/solo-to-team/acquire');
  check('撤销获取成功', revoke.status === 200 && revoke.json?.data?.removed === 1, JSON.stringify(revoke.json?.data ?? revoke.json?.error));
  const mineAfterRevoke = await call(mainBase, bob, 'GET', '/api/v1/capabilities/mine');
  check('撤销后 mine 不显示 active 记录', !(mineAfterRevoke.json?.data?.items ?? []).some((item) => item.capability_key === 'solo-to-team'), JSON.stringify(mineAfterRevoke.json?.data));
  const bobInstalls = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team/installations');
  const bobVerifications = await call(mainBase, bob, 'GET', '/api/v1/capabilities/solo-to-team/verifications');
  check('撤销后安装历史仍可按能力查询到', (bobInstalls.json?.data?.items ?? []).length >= 1, `${(bobInstalls.json?.data?.items ?? []).length} 条安装记录`);
  check('撤销后验证历史仍可按能力查询到', (bobVerifications.json?.data?.items ?? []).length >= 1, `${(bobVerifications.json?.data?.items ?? []).length} 条验证记录`);
  const revokeAgain = await call(mainBase, bob, 'DELETE', '/api/v1/capabilities/solo-to-team/acquire');
  check('重复撤销 → 409 ACQUISITION_NOT_ACTIVE',
    revokeAgain.status === 409 && revokeAgain.json?.error?.code === 'ACQUISITION_NOT_ACTIVE',
    `status=${revokeAgain.status} code=${revokeAgain.json?.error?.code}`);

  // ---------- 6. 持久化基线：记录重启前哈希 ----------
  const detailMain = await call(mainBase, alice, 'GET', '/api/v1/capabilities/solo-to-team');
  const hashBeforeRestart = detailMain.json?.data?.content_hash;
  check('重启前 0.3.0 内容哈希可读', typeof hashBeforeRestart === 'string' && hashBeforeRestart.length === 64, hashBeforeRestart ?? '');

  // 关闭首启进程，同目录新端口重启。
  main.server.kill();
  await new Promise((resolve) => main.server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const restart = startServer(PORT_RESTART);
  servers.push(restart);
  mainBase = `http://127.0.0.1:${PORT_RESTART}`;
  await waitHealth(mainBase);

  const alice2 = await login(mainBase, demoToken('alice'));
  const bob2 = await login(mainBase, demoToken('bob'));
  const aliceDetail2 = await call(mainBase, alice2, 'GET', '/api/v1/capabilities/solo-to-team');
  const hashAfterRestart = aliceDetail2.json?.data?.content_hash;
  check('重启后 0.3.0 content_hash 不变', hashAfterRestart === hashBeforeRestart, `before=${hashBeforeRestart} after=${hashAfterRestart}`);
  check('重启后哈希与快照常量一致（小写）', hashAfterRestart === EXPECTED_HASH_030, `hash=${hashAfterRestart}`);

  const aliceMine2 = await call(mainBase, alice2, 'GET', '/api/v1/capabilities/mine');
  const aliceAcq2 = (aliceMine2.json?.data?.items ?? []).find((item) => item.capability_key === 'solo-to-team');
  check('重启后获取记录仍在（alice active 0.3.0）', aliceAcq2?.version === '0.3.0', JSON.stringify({ version: aliceAcq2?.version, status: aliceAcq2?.status }));
  const bobInstalls2 = await call(mainBase, bob2, 'GET', '/api/v1/capabilities/solo-to-team/installations');
  const bobVerifications2 = await call(mainBase, bob2, 'GET', '/api/v1/capabilities/solo-to-team/verifications');
  check('重启后安装回报记录仍在（bob 历史）', (bobInstalls2.json?.data?.items ?? []).length >= 1, `${(bobInstalls2.json?.data?.items ?? []).length} 条`);
  check('重启后验证记录仍在（bob 历史）', (bobVerifications2.json?.data?.items ?? []).length >= 1, `${(bobVerifications2.json?.data?.items ?? []).length} 条`);
  const updates2 = await call(mainBase, alice2, 'GET', '/api/v1/capability-updates');
  const aliceUpdates = (updates2.json?.data?.items ?? []).filter((item) => item.capability_key === 'solo-to-team');
  check('重启后更新决定记录仍在（含 dismissed 与 confirmed）',
    aliceUpdates.some((item) => item.decision === 'dismissed') && aliceUpdates.some((item) => item.decision === 'confirmed'),
    JSON.stringify(aliceUpdates.map((item) => `${item.from_version}->${item.to_version}:${item.decision}`)));
  const feedbackList2 = await call(mainBase, alice2, 'GET', '/api/v1/capabilities/solo-to-team/feedback');
  check('重启后反馈记录仍在', (feedbackList2.json?.data?.items ?? []).some((item) => item.message === 'p3 反馈读回校验'), `${(feedbackList2.json?.data?.items ?? []).length} 条`);

  // ---------- 4. 依赖不满足场景（在临时 DB 内构造，不改真实 capabilities/） ----------
  restart.server.kill();
  await new Promise((resolve) => restart.server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  db.prepare("UPDATE capability_versions SET status = 'deprecated' WHERE capability_key = ?").run('evidence-ledger');
  db.close();

  const dep = startServer(PORT_DEP);
  servers.push(dep);
  const depBase = `http://127.0.0.1:${PORT_DEP}`;
  await waitHealth(depBase);
  const bob3 = await login(depBase, demoToken('bob'));
  const depBadAcquire = await call(depBase, bob3, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0', accept_permissions: true });
  check('依赖不可见时获取 → 409 DEPENDENCY_UNSATISFIED',
    depBadAcquire.status === 409 && depBadAcquire.json?.error?.code === 'DEPENDENCY_UNSATISFIED',
    `status=${depBadAcquire.status} code=${depBadAcquire.json?.error?.code}`);
  const depDetail = depBadAcquire.json?.error?.detail ?? [];
  check('409 detail 指出未满足的依赖 evidence-ledger',
    depDetail.some((item) => item.capability === 'evidence-ledger' && item.satisfied === false),
    JSON.stringify(depDetail));

  // ---------- 8. 错误形状 ----------
  const unknownCap = await call(depBase, bob3, 'GET', '/api/v1/capabilities/no-such-pack');
  check('未知能力 → 404 CAPABILITY_NOT_FOUND',
    unknownCap.status === 404 && unknownCap.json?.error?.code === 'CAPABILITY_NOT_FOUND',
    `status=${unknownCap.status} code=${unknownCap.json?.error?.code}`);

  let shapeBroken = null;
  for (const failure of failedResponses) {
    const error = failure.json?.error;
    if (!error || typeof error.code !== 'string' || typeof error.message !== 'string') {
      shapeBroken = failure;
      break;
    }
  }
  check('所有失败响应均为 {error:{code,message}} 形状', shapeBroken === null, shapeBroken ? `${shapeBroken.method} ${shapeBroken.url} -> ${JSON.stringify(shapeBroken.json)}` : `${failedResponses.length} 条失败响应已校验`);
} catch (error) {
  console.error('P3 TEST ERROR', error);
  console.error(error?.stack ?? String(error));
  for (const entry of servers) console.error(entry.logs().slice(-1500));
  process.exitCode = 1;
} finally {
  for (const entry of servers) {
    try { entry.server.kill(); } catch {}
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  await Promise.allSettled(servers.map((entry) => entry.exited));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

const failed = results.filter((item) => item.status === 'fail');
const skipped = results.filter((item) => item.status === 'skip');
const passed = results.filter((item) => item.status === 'pass');
console.log(`\n${passed.length}/${results.length} checks passed, ${failed.length} failed, ${skipped.length} skipped`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => `${item.name} (${item.detail})`).join(' | '));
  process.exitCode = 1;
}
