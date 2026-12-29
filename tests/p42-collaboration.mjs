import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';

/**
 * P4.2/P4.3 多 Agent 协作与消息通道的 REST 实证测试。
 * 只断言真实 HTTP + 真实 SQLite 落库结果；本地 Runtime 用真实 REST 协议模拟上报。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8795;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
if (!tmp) throw new Error('test bootstrap did not provide CAPCLOUD_DATA_DIR');

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
copyTree(path.join(ROOT, 'data', 'knowledge'), path.join(tmp, 'knowledge'));
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(tmp, 'people.json'));
fs.mkdirSync(path.join(tmp, 'results'), { recursive: true });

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
  results.push({ name, pass: Boolean(condition), detail });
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
  throw new Error('server did not become healthy');
}

async function login(token) {
  const response = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}: ${await response.text()}`);
  return response.headers.get('set-cookie')?.split(';')[0];
}

async function call(cookie, method, url, body) {
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      'x-system8-request': '1',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

const stamp = String(Date.now()).slice(-6);

try {
  await waitHealth();
  const carol = await login(demoToken('carol'));
  const bob = await login(demoToken('bob'));

  // ---------- 1. 准备工作 + 真实 Actor 迁移 ----------
  const created = await call(carol, 'POST', '/api/v1/workspaces', {
    title: `P4.2 多 Agent 闭环 ${stamp}`,
    goal: '把客户沟通整理成一页可交接的销售简报，并由独立 Agent 核对后提交。',
    requirement: '只使用本次沟通记录；不写客户个人隐私。',
    capability_key: 'sales-brief',
    visibility: 'private',
    business: { type: '客户', id: `customer-wang-${stamp}`, name: '王先生' },
    agents: [
      { id: `producer-${stamp}`, name: '本地起草 Agent', role: 'producer', runtime: `local-codex-${stamp}`, capabilities: ['sales-brief@0.1.0'] },
      { id: `verifier-${stamp}`, name: '独立验证 Agent', role: 'verifier', runtime: `local-claude-${stamp}`, capabilities: [] },
    ],
  });
  const wsId = created.json?.data?.id;
  check('workspace created', created.status === 201 && Boolean(wsId), JSON.stringify(created.json?.error));

  const input = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/inputs`, {
    kind: 'note',
    name: '客户沟通记录',
    content: '客户关心交付周期，担心数据迁移风险；希望先看一版样例，下周一下午再沟通。',
  });
  check('input added', input.status === 201
    && input.json?.data?.inputs?.some((item) => item.kind === 'note' && item.name === '客户沟通记录'),
  JSON.stringify(input.json?.data?.inputs?.map((item) => [item.kind, item.name])));

  const prepared = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/prepare`, {});
  check('context prepared', prepared.status === 200 && prepared.json?.data?.status === 'ready', JSON.stringify(prepared.json?.error));

  let collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('context agents migrate to real actors', collab?.agents?.length === 2
    && collab.agents.some((item) => item.role === 'producer')
    && collab.agents.some((item) => item.role === 'verifier'),
  JSON.stringify(collab?.agents?.map((item) => [item.agent_key, item.role, item.status])));
  check('actors start offline without heartbeat', collab?.agents?.every((item) => item.online === false), JSON.stringify(collab?.agents?.map((item) => item.status)));

  const producer = collab.agents.find((item) => item.role === 'producer');
  const verifier = collab.agents.find((item) => item.role === 'verifier');

  // ---------- 2. 四类派发判断分开 ----------
  const gate0 = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-compose&agent_id=${producer.id}`)).json?.data;
  check('gate blocks when runtime is offline', gate0?.ready === false
    && gate0.checks.capability_match.ok === true
    && gate0.checks.permission.ok === true
    && gate0.checks.runtime_available.ok === false
    && gate0.checks.runtime_available.reason === 'RUNTIME_OFFLINE'
    && gate0.checks.user_assent.ok === false,
  JSON.stringify(gate0?.checks));

  const heartbeatProducer = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/agents/${producer.id}/heartbeat`, {
    runtime_version: '0.9.1', host_label: 'E2E-LOCAL-PC',
  });
  check('producer heartbeat marks runtime online', heartbeatProducer.status === 200 && heartbeatProducer.json?.data?.online === true, JSON.stringify(heartbeatProducer.json?.error));
  const heartbeatVerifier = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/agents/${verifier.id}/heartbeat`, {
    runtime_version: '1.2.0', host_label: 'E2E-LOCAL-PC',
  });
  check('verifier heartbeat marks runtime online', heartbeatVerifier.status === 200 && heartbeatVerifier.json?.data?.online === true);

  const gate1 = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-compose&agent_id=${producer.id}&confirm=1`)).json?.data;
  check('gate passes only after explicit user assent', gate1?.ready === true
    && gate1.checks.user_assent.ok === true
    && gate1.blockers.length === 0,
  JSON.stringify(gate1?.checks));

  const gateNoAssent = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-compose&agent_id=${producer.id}`)).json?.data;
  check('user assent is judged separately from runtime', gateNoAssent?.ready === false
    && gateNoAssent.checks.runtime_available.ok === true
    && gateNoAssent.checks.user_assent.reason === 'USER_ASSENT_REQUIRED',
  JSON.stringify(gateNoAssent?.checks.user_assent));

  const blockedDispatch = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, {
    node_id: 'step-compose', agent_id: producer.id,
  });
  check('dispatch without assent is rejected with per-check detail', blockedDispatch.status === 409
    && blockedDispatch.json?.error?.code === 'DISPATCH_BLOCKED'
    && blockedDispatch.json?.error?.detail?.user_assent?.reason === 'USER_ASSENT_REQUIRED',
  JSON.stringify(blockedDispatch.json?.error));

  // ---------- 2b. 缺陷回归：上下文就绪必须是独立检查项 ----------
  // 现象（修复前）：四检全过 → dispatch-check 返回 ready:true → 实际派发 409 CONTEXT_NOT_PREPARED。
  const invalidatingInput = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/inputs`, {
    kind: 'note',
    name: '补充材料',
    content: '客户补充：交付周期改成 5 个工作日，报价口径不变。',
  });
  check('any workspace write invalidates the prepared marker', invalidatingInput.status === 201
    && invalidatingInput.json?.data?.status === 'draft',
  JSON.stringify(invalidatingInput.json?.data?.status));

  const gateUnprepared = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-compose&agent_id=${producer.id}&confirm=1`)).json?.data;
  check('prepared context is its own dispatch check', gateUnprepared?.ready === false
    && gateUnprepared.checks.context_prepared?.ok === false
    && gateUnprepared.checks.context_prepared.reason === 'CONTEXT_NOT_PREPARED'
    && gateUnprepared.checks.capability_match.ok === true
    && gateUnprepared.checks.permission.ok === true
    && gateUnprepared.checks.runtime_available.ok === true
    && gateUnprepared.checks.user_assent.ok === true
    && gateUnprepared.blockers.length === 1
    && gateUnprepared.blockers[0] === 'CONTEXT_NOT_PREPARED',
  JSON.stringify(gateUnprepared?.checks ?? gateUnprepared?.error));

  const blockedByPrepared = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, {
    node_id: 'step-compose', agent_id: producer.id, confirm_user_assent: true,
  });
  check('dispatch rejection agrees with the failed check', blockedByPrepared.status === 409
    && blockedByPrepared.json?.error?.code === 'CONTEXT_NOT_PREPARED',
  JSON.stringify(blockedByPrepared.json?.error));

  const reprepared = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/prepare`, {});
  const gateReprepared = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-compose&agent_id=${producer.id}&confirm=1`)).json?.data;
  check('re-preparing clears that check again', reprepared.status === 200
    && reprepared.json?.data?.status === 'ready'
    && gateReprepared?.ready === true
    && gateReprepared.checks.context_prepared.ok === true,
  JSON.stringify(gateReprepared?.checks?.context_prepared));

  // ---------- 3. 派发幂等 ----------
  const dispatchBody = { node_id: 'step-compose', agent_id: producer.id, confirm_user_assent: true, note: 'E2E 派发' };
  const dispatched = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, dispatchBody);
  const runId = dispatched.json?.data?.run?.id;
  check('dispatch creates a real run and command', dispatched.status === 201
    && dispatched.json?.data?.run?.status === 'running'
    && dispatched.json?.data?.command?.command_type === 'task.assign'
    && dispatched.json?.data?.command?.recipient?.id === producer.id
    && Boolean(runId),
  JSON.stringify(dispatched.json?.data?.run));

  const replayed = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, dispatchBody);
  check('replayed dispatch is idempotent', replayed.status === 200
    && replayed.json?.data?.duplicate === true
    && replayed.json?.data?.run?.id === runId,
  JSON.stringify([replayed.status, replayed.json?.data?.duplicate, replayed.json?.data?.run?.id]));

  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('no duplicate run or command after replay', collab?.runs?.length === 1 && collab?.commands?.length === 1, JSON.stringify([collab?.runs?.length, collab?.commands?.length]));
  check('node is bound to the real actor and run', collab?.nodes?.find((node) => node.node_id === 'step-compose')?.run_id === runId);

  // ---------- 4. 命令投递与确认 ----------
  const inbox = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/commands?agent_id=${producer.id}`)).json?.data;
  const commandId = inbox?.items?.[0]?.id;
  check('local agent inbox receives task.assign once', inbox?.items?.length === 1
    && inbox.items[0].command_type === 'task.assign'
    && inbox.items[0].delivery_status === 'delivered',
  JSON.stringify(inbox?.items?.map((item) => [item.command_type, item.delivery_status])));

  const ack = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/commands/${commandId}/ack`, { note: '本地 Agent 已接收' });
  check('ack moves command to acked', ack.status === 200 && ack.json?.data?.command?.delivery_status === 'acked', JSON.stringify(ack.json?.error));
  const ackAgain = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/commands/${commandId}/ack`, {});
  check('duplicate ack is idempotent', ackAgain.status === 200 && ackAgain.json?.data?.duplicate === true);

  const inboxAfter = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/commands?agent_id=${producer.id}`)).json?.data;
  check('acked command no longer pending', inboxAfter?.items?.length === 0, JSON.stringify(inboxAfter?.items?.length));

  // ---------- 5. 生产执行回传（真实 REST，不是 mock 执行） ----------
  const wrongAgentResult = await call(carol, 'POST', '/api/v1/results', {
    run_id: `wrong-agent-${stamp}`,
    task: '错误身份回传',
    agent: 'some-other-agent',
    summary: '身份不一致',
    artifacts: [{ name: 'brief.md', content: '# 伪造\n' }],
    visibility: 'private',
  });
  const wrongReport = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/report`, {
    result_id: wrongAgentResult.json?.data?.id,
  });
  check('report rejects result from a different agent identity', wrongReport.status === 409
    && wrongReport.json?.error?.code === 'RESULT_AGENT_MISMATCH',
  JSON.stringify(wrongReport.json?.error));

  const producerRun = `local-p42-${stamp}`;
  const synced = await call(carol, 'POST', '/api/v1/results', {
    run_id: producerRun,
    task: 'P4.2 本地生产 Agent 回传',
    agent: `local-codex-${stamp}`,
    summary: '按 sales-brief 能力起草一页简报',
    capability_pack: 'sales-brief@0.1.0',
    artifacts: [
      { name: 'brief.md', content: `# 客户沟通简报\n\n- 客户：王先生\n- 关心：交付周期、数据迁移风险\n- 下一步：下周一交付样例\n` },
      { name: 'brief.csv', content: 'item,owner,status\n样例,售前,待发\n' },
    ],
    acceptance: { status: 'not_run', checklist: [], notes: '等待独立验证' },
    visibility: 'private',
    workspace_id: wsId,
    workspace_title: `P4.2 多 Agent 闭环 ${stamp}`,
    origin: 'workspace',
  });
  check('local runtime result accepted', synced.status === 201 && Boolean(synced.json?.data?.id), JSON.stringify(synced.json?.error));

  const reported = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/report`, {
    result_id: synced.json?.data?.id,
    note: '本地 Runtime 回传 2 个产物',
  });
  check('run report imports artifacts and completes node', reported.status === 201
    && reported.json?.data?.run?.status === 'completed'
    && reported.json?.data?.imported?.length === 2,
  JSON.stringify(reported.json?.data?.imported));

  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  const briefArtifact = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}`)).json?.data?.artifacts?.find((item) => item.name === 'brief.md');
  check('artifact keeps run provenance', briefArtifact?.run_id === runId && briefArtifact?.source === 'agent', JSON.stringify([briefArtifact?.run_id, briefArtifact?.source]));
  check('producer node done with result', collab?.nodes?.find((node) => node.node_id === 'step-compose')?.status === 'done');

  // 验证节点只能来自 handoff；直接派发必须被拒绝，且不能留下死 run。
  const directReviewDispatch = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, {
    node_id: 'step-review', agent_id: verifier.id, confirm_user_assent: true,
  });
  check('review node cannot be dispatched directly', directReviewDispatch.status === 409
    && directReviewDispatch.json?.error?.code === 'REVIEW_REQUIRES_HANDOFF',
  JSON.stringify(directReviewDispatch.json?.error));
  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('rejected review dispatch leaves no run', collab?.runs?.length === 1, JSON.stringify(collab?.runs?.map((item) => item.node_id)));

  // ---------- 6. 交接必须换身份 ----------
  const selfHandoff = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/handoff`, {
    to_agent_id: producer.id, confirm_user_assent: true,
  });
  check('producer cannot hand off to itself as verifier', selfHandoff.status === 409
    && selfHandoff.json?.error?.code === 'HANDOFF_REQUIRES_VERIFIER',
  JSON.stringify(selfHandoff.json?.error));

  const handoff = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/handoff`, {
    to_agent_id: verifier.id, confirm_user_assent: true, reason: '请独立核对版本与业务结果',
  });
  const verifyRunId = handoff.json?.data?.run?.id;
  check('handoff creates a separate verifier run', handoff.status === 201
    && handoff.json?.data?.run?.status === 'queued'
    && handoff.json?.data?.run?.agent_row_id === verifier.id
    && handoff.json?.data?.handoff?.state === 'offered'
    && verifyRunId !== runId,
  JSON.stringify(handoff.json?.data?.run));

  const duplicateHandoff = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/handoff`, {
    to_agent_id: verifier.id, confirm_user_assent: true, reason: '请独立核对版本与业务结果',
  });
  check('handoff is idempotent for the same manifest', duplicateHandoff.status === 200 && duplicateHandoff.json?.data?.duplicate === true);
  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('only one handoff and one verifier run', collab?.handoffs?.length === 1 && collab?.runs?.length === 2, JSON.stringify([collab?.handoffs?.length, collab?.runs?.length]));

  const verifierInbox = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/commands?agent_id=${verifier.id}`)).json?.data;
  const verifyCommandId = verifierInbox?.items?.[0]?.id;
  check('verifier receives artifact.verify with manifest', verifierInbox?.items?.[0]?.command_type === 'artifact.verify'
    && verifierInbox.items[0].payload.manifest_sha256
    && verifierInbox.items[0].payload.must_be_independent === true,
  JSON.stringify(verifierInbox?.items?.[0]?.payload));

  await call(carol, 'POST', `/api/v1/workspaces/${wsId}/commands/${verifyCommandId}/ack`, {});
  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('verifier ack accepts handoff and starts run', collab?.handoffs?.[0]?.state === 'accepted'
    && collab.runs.find((item) => item.id === verifyRunId)?.status === 'running',
  JSON.stringify([collab?.handoffs?.[0]?.state, collab?.runs?.map((item) => [item.id, item.status])]));

  // ---------- 7. 验证结论绑定版本，且不能自证 ----------
  const emptyPass = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRunId}/verification`, {
    verdict: 'pass', checklist: [],
  });
  check('pass without checklist is rejected', emptyPass.status === 400 && emptyPass.json?.error?.code === 'VERIFICATION_CHECKLIST_REQUIRED');

  const contradictoryPass = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRunId}/verification`, {
    verdict: 'pass', checklist: [{ item: '这一项其实没通过', passed: false, evidence: '' }],
  });
  check('pass with a failed checklist item is rejected', contradictoryPass.status === 409
    && contradictoryPass.json?.error?.code === 'VERIFICATION_CHECKLIST_CONTRADICTS',
  JSON.stringify(contradictoryPass.json?.error));

  const evidenceFreePass = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRunId}/verification`, {
    verdict: 'pass', checklist: [{ item: '没有写依据的通过项', passed: true, evidence: '' }],
  });
  check('pass without any evidence is rejected', evidenceFreePass.status === 409
    && evidenceFreePass.json?.error?.code === 'VERIFICATION_EVIDENCE_REQUIRED',
  JSON.stringify(evidenceFreePass.json?.error));

  const passVerification = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRunId}/verification`, {
    verdict: 'pass',
    checklist: [
      { item: '简报包含客户关心的交付周期与风险', passed: true, evidence: 'brief.md 第 3-5 行' },
      { item: '未写入客户个人隐私', passed: true, evidence: '全文无手机号与地址' },
    ],
    note: '两个产物版本与交接清单一致',
  });
  const verificationId = passVerification.json?.data?.verification?.id;
  check('verification records distinct producer/verifier identities and versions', passVerification.status === 201
    && passVerification.json?.data?.verification?.verdict === 'pass'
    && passVerification.json?.data?.verification?.producer_agent_id === `local-codex-${stamp}`
    && passVerification.json?.data?.verification?.verifier_agent_id === `local-claude-${stamp}`
    && passVerification.json?.data?.verification?.manifest?.length === 2,
  JSON.stringify(passVerification.json?.data?.verification));

  const passAgain = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRunId}/verification`, {
    verdict: 'pass', checklist: [{ item: '重复提交', passed: true }],
  });
  check('completed verifier run cannot write a second verdict', passAgain.status === 409 && passAgain.json?.error?.code === 'RUN_NOT_VERIFIABLE');

  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('review node done after independent pass', collab?.nodes?.find((node) => node.node_id === 'step-review')?.status === 'done');

  // ---------- 8. 提交绑定验证与版本 ----------
  const workspaceNow = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}`)).json?.data;
  const artifactIds = workspaceNow.artifacts.filter((item) => ['brief.md', 'brief.csv'].includes(item.name)).map((item) => item.id);
  const submitted = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/submit`, {
    artifact_ids: artifactIds,
    visibility: 'private',
    acceptance_status: 'not_run',
    checklist: ['客户简报与明细一致', '独立验证结论覆盖当前版本'],
    summary: '客户简报一页 + 明细',
  });
  check('submit binds verification id and artifact versions', submitted.status === 201
    && submitted.json?.data?.delivery?.verification_id === verificationId
    && submitted.json?.data?.delivery?.artifact_manifest?.length === 2,
  JSON.stringify(submitted.json?.data?.delivery ?? submitted.json?.error));

  // ---------- 9. 改版后验证失效，提交被拒 ----------
  const edit = await call(carol, 'PUT', `/api/v1/workspaces/${wsId}/artifacts/${artifactIds[0]}`, {
    content: '# 客户沟通简报\n\n- 客户：王先生\n- 关心：交付周期、数据迁移风险、培训安排\n- 下一步：下周一交付样例\n',
  });
  check('artifact edit creates a new version', edit.status === 200);

  collab = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/collaboration`)).json?.data;
  check('verification becomes stale after artifact edit', collab?.verifications?.[0]?.stale === true
    && collab.verifications[0].items.some((item) => item.up_to_date === false),
  JSON.stringify(collab?.verifications?.[0]?.items?.map((item) => [item.name, item.version, item.current_version, item.up_to_date])));

  const staleSubmit = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/submit`, {
    artifact_ids: artifactIds, visibility: 'private', acceptance_status: 'not_run',
  });
  check('submit rejected while verification is stale', staleSubmit.status === 409
    && staleSubmit.json?.error?.code === 'VERIFICATION_STALE',
  JSON.stringify(staleSubmit.json?.error));

  // ---------- 10. 重新验证（同一执行、改版后） ----------
  const reverifyHandoff = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${runId}/handoff`, {
    to_agent_id: verifier.id, confirm_user_assent: true, reason: '产物已改版，重新独立验证',
  });
  const verifyRun2 = reverifyHandoff.json?.data?.run?.id;
  check('re-handoff allowed after artifact change', reverifyHandoff.status === 201 && verifyRun2 !== verifyRunId, JSON.stringify(reverifyHandoff.json?.error));

  const vInbox2 = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/commands?agent_id=${verifier.id}`)).json?.data;
  const vCmd2 = vInbox2?.items?.[0]?.id;
  await call(carol, 'POST', `/api/v1/workspaces/${wsId}/commands/${vCmd2}/ack`, {});
  const pass2 = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/runs/${verifyRun2}/verification`, {
    verdict: 'pass',
    checklist: [{ item: '改版后的培训安排已写入', passed: true, evidence: 'brief.md 第 4 行' }],
  });
  check('second verification binds the new version', pass2.status === 201
    && pass2.json?.data?.verification?.manifest?.length === 2, JSON.stringify(pass2.json?.error));

  const submitted2 = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/submit`, {
    artifact_ids: artifactIds, visibility: 'private', acceptance_status: 'not_run',
    checklist: ['改版后的培训安排已核对'],
  });
  check('submit succeeds with fresh verification', submitted2.status === 201
    && submitted2.json?.data?.delivery?.verification_id === pass2.json?.data?.verification?.id,
  JSON.stringify(submitted2.json?.data?.delivery ?? submitted2.json?.error));

  // ---------- 11. 失败报告与重派 ----------
  const ws2 = (await call(carol, 'POST', '/api/v1/workspaces', {
    title: `P4.2 失败重派 ${stamp}`,
    goal: '验证失败后可以重新派给另一个 Agent。',
    capability_key: 'sales-brief',
    visibility: 'private',
    agents: [{ id: `producer2-${stamp}`, name: '生产 Agent B', role: 'producer', runtime: `local-codex-b-${stamp}`, capabilities: ['sales-brief@0.1.0'] }],
  })).json?.data;
  await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/inputs`, { kind: 'note', name: '材料', content: '失败重派测试材料' });
  await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/prepare`, {});
  const collab2 = (await call(carol, 'GET', `/api/v1/workspaces/${ws2.id}/collaboration`)).json?.data;
  const producer2 = collab2.agents.find((item) => item.role === 'producer');
  await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/agents/${producer2.id}/heartbeat`, {});

  const run2 = (await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/dispatch`, {
    node_id: 'step-compose', agent_id: producer2.id, confirm_user_assent: true,
  })).json?.data?.run;
  const paused = await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/runs/${run2.id}/pause`, { note: '先暂停' });
  check('run can be paused with checkpoint', paused.status === 200 && paused.json?.data?.run?.status === 'paused'
    && Boolean(paused.json?.data?.run?.checkpoint?.pause), JSON.stringify(paused.json?.error));

  const resumed = await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/runs/${run2.id}/resume`, {});
  check('run resumes with a new attempt', resumed.status === 200
    && resumed.json?.data?.run?.status === 'running'
    && resumed.json?.data?.run?.attempt === 2,
  JSON.stringify([resumed.json?.data?.run?.status, resumed.json?.data?.run?.attempt]));

  const failedReport = await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/runs/${run2.id}/report`, {
    status: 'failed', reason: '本地 Runtime 模型超时',
  });
  check('failed report is persisted with reason', failedReport.status === 201
    && failedReport.json?.data?.run?.status === 'failed'
    && failedReport.json?.data?.run?.reason.includes('超时'),
  JSON.stringify(failedReport.json?.data?.run));

  const retryDispatch = await call(carol, 'POST', `/api/v1/workspaces/${ws2.id}/dispatch`, {
    node_id: 'step-compose', agent_id: producer2.id, confirm_user_assent: true,
    idempotency_key: `retry:${run2.id}:${stamp}`,
  });
  check('failed node can be re-dispatched as a new run', retryDispatch.status === 201
    && retryDispatch.json?.data?.run?.id !== run2.id,
  JSON.stringify(retryDispatch.json?.data?.run?.id));

  // ---------- 12. 事件重放与消费者水位 ----------
  const events = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/events`)).json?.data;
  const eventTypes = events?.items?.map((item) => item.event_type) ?? [];
  check('event log records dispatch / handoff / verification / delivery', ['run.dispatched', 'handoff.offered', 'verification.completed', 'delivery.submitted']
    .every((type) => eventTypes.includes(type)),
  JSON.stringify(eventTypes));
  check('events are monotonic by seq', events.items.every((item, index) => index === 0 || item.seq > events.items[index - 1].seq));

  const afterFirst = (await call(carol, 'GET', `/api/v1/workspaces/${wsId}/events?after_seq=${events.items[0].seq}`)).json?.data;
  check('event replay after_seq excludes already consumed events', afterFirst.items.every((item) => item.seq > events.items[0].seq));

  const consumer = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/consumers`, {
    consumer_id: `local-agent-${stamp}`, last_seq: events.items[events.items.length - 1].seq,
  });
  check('consumer watermark stored', consumer.status === 200 && consumer.json?.data?.last_seq === events.items[events.items.length - 1].seq);
  const consumerAgain = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/consumers`, {
    consumer_id: `local-agent-${stamp}`, last_seq: events.items[0].seq,
  });
  check('consumer watermark never moves backwards', consumerAgain.json?.data?.duplicate === true
    && consumerAgain.json?.data?.last_seq === events.items[events.items.length - 1].seq,
  JSON.stringify(consumerAgain.json?.data));

  // ---------- 13. 跨用户隔离 ----------
  const bobCollab = await call(bob, 'GET', `/api/v1/workspaces/${wsId}/collaboration`);
  check('other user cannot read collaboration', bobCollab.status === 404 && bobCollab.json?.error?.code === 'WORKSPACE_NOT_FOUND', JSON.stringify(bobCollab.json?.error));

  const bobDispatch = await call(bob, 'POST', `/api/v1/workspaces/${wsId}/dispatch`, {
    node_id: 'step-compose', agent_id: producer.id, confirm_user_assent: true,
  });
  check('other user cannot dispatch into someone else work', bobDispatch.status === 404 && bobDispatch.json?.error?.code === 'WORKSPACE_NOT_FOUND');

  const bobEvents = await call(bob, 'GET', `/api/v1/workspaces/${wsId}/events`);
  check('other user cannot read event log', bobEvents.status === 404);

  const noCsrf = await fetch(`${BASE}/api/v1/workspaces/${wsId}/dispatch`, {
    method: 'POST',
    headers: { cookie: carol, 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'step-compose', agent_id: producer.id }),
  });
  check('dispatch without CSRF header is rejected', noCsrf.status === 403 && (await noCsrf.json()).error.code === 'CSRF_REJECTED');

  // ---------- 14. 登记新 Agent 与身份唯一 ----------
  const verifierDup = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/agents`, {
    name: '冒充验证 Agent', role: 'verifier', agent_id: `local-claude-${stamp}`, runtime: `local-claude-${stamp}`,
  });
  check('verifier cannot reuse another verifier runtime identity', verifierDup.status === 409
    && verifierDup.json?.error?.code === 'VERIFIER_IDENTITY_REUSED', JSON.stringify(verifierDup.json?.error));

  const registered = await call(carol, 'POST', `/api/v1/workspaces/${wsId}/agents`, {
    name: '第二个生产 Agent', role: 'producer', agent_key: `producer-alt-${stamp}`,
    agent_id: `local-alt-${stamp}`, runtime: `local-alt-${stamp}`, capabilities: ['sales-brief@0.1.0'],
  });
  check('registering a new real actor persists independently', registered.status === 201
    && registered.json?.data?.role === 'producer'
    && registered.json?.data?.dispatch_policy === 'manual', JSON.stringify(registered.json?.data));

  const policyUpdate = await call(carol, 'PUT', `/api/v1/workspaces/${wsId}/agents/${registered.json?.data?.id}`, {
    dispatch_policy: 'allowed',
  });
  check('dispatch policy can be changed by the user', policyUpdate.status === 200 && policyUpdate.json?.data?.dispatch_policy === 'allowed');

  const revoke = await call(carol, 'DELETE', `/api/v1/workspaces/${wsId}/agents/${registered.json?.data?.id}`, {});
  check('revoked actor cannot be dispatched to', revoke.status === 200 && revoke.json?.data?.status === 'revoked');
  const revokedDispatch = await call(carol, 'GET', `/api/v1/workspaces/${wsId}/dispatch-check?node_id=step-deliver&agent_id=${registered.json?.data?.id}`);
  check('revoked actor is excluded from dispatch checks', revokedDispatch.status === 409
    && revokedDispatch.json?.error?.code === 'AGENT_ACTOR_REVOKED', JSON.stringify(revokedDispatch.json?.error));
} finally {
  server.kill();
  const failures = results.filter((item) => !item.pass);
  console.log(`\n${results.length} checks, ${results.length - failures.length} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log('--- server logs (tail) ---');
    console.log(logs.split('\n').slice(-40).join('\n'));
  }
  process.exitCode = failures.length === 0 ? 0 : 1;
}
