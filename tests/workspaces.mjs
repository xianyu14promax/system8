import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8794;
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

async function call(cookie, method, url, body, headers = {}) {
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      'x-system8-request': '1',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

try {
  await waitHealth();
  const carol = await login(demoToken('carol'));
  const bob = await login(demoToken('bob'));

  const empty = await call(carol, 'GET', '/api/v1/workspaces');
  check('workspace list starts empty for carol', empty.status === 200 && empty.json?.data?.items?.length === 0, JSON.stringify(empty.json?.data?.items?.length));

  const created = await call(carol, 'POST', '/api/v1/workspaces', {
    title: '客户沟通简报',
    goal: '把 12 月 6 日与客户王先生的沟通整理成一页可交接的销售简报。',
    requirement: '只使用本次沟通记录；不写客户个人隐私。',
    capability_key: 'sales-brief',
    visibility: 'private',
    business: { type: '客户', id: 'customer-wang', name: '王先生' },
    agents: [
      { id: 'producer-1', name: '本地起草 Agent', role: 'producer', runtime: 'local-codex', capabilities: ['sales-brief@0.1.0'] },
      { id: 'verifier-1', name: '独立验证 Agent', role: 'verifier', runtime: 'local-claude', capabilities: [] },
    ],
  });
  const ws = created.json?.data;
  check('workspace created with real capability', created.status === 201 && ws?.context?.capability?.key === 'sales-brief', JSON.stringify(ws?.context?.capability));
  check('workspace context persists business object', created.status === 201
    && ws?.context?.business?.type === '客户' && ws?.context?.business?.name === '王先生', JSON.stringify(ws?.context?.business));
  check('workspace context persists producer and verifier agents', created.status === 201
    && ws?.context?.agents?.length === 2
    && ws?.context?.agents?.[0]?.role === 'producer'
    && ws?.context?.agents?.[1]?.role === 'verifier', JSON.stringify(ws?.context?.agents));
  check('default plan has four real nodes', Array.isArray(ws?.plan) && ws.plan.length === 4, JSON.stringify(ws?.plan?.map((step) => step.id)));
  check('capability output creates brief.md', ws?.artifacts?.some((item) => item.name === 'brief.md'), JSON.stringify(ws?.artifacts?.map((item) => item.name)));
  check('capability input is recorded', ws?.inputs?.some((item) => item.kind === 'capability'), JSON.stringify(ws?.inputs?.map((item) => item.kind)));

  const forgedCreate = await call(carol, 'POST', '/api/v1/workspaces', {
    title: '伪造状态测试',
    goal: '验证新建工作不能直接提交。',
    status: 'submitted',
  });
  check('create workspace cannot forge submitted status', forgedCreate.status === 201
    && forgedCreate.json?.data?.status === 'draft'
    && forgedCreate.json?.data?.deliveries?.length === 0,
  JSON.stringify({ status: forgedCreate.json?.data?.status, deliveries: forgedCreate.json?.data?.deliveries?.length }));

  const forgedStatus = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, { status: 'submitted' });
  check('update workspace cannot forge submitted status', forgedStatus.status === 400
    && forgedStatus.json?.error?.code === 'WORKSPACE_STATUS_SERVER_ONLY',
  JSON.stringify(forgedStatus.json?.error));
  const forgedReady = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, { status: 'ready' });
  check('update workspace cannot forge ready status', forgedReady.status === 400
    && forgedReady.json?.error?.code === 'WORKSPACE_STATUS_SERVER_ONLY',
  JSON.stringify(forgedReady.json?.error));

  const note = '客户关心交付周期，担心数据迁移风险；希望先看一版样例，下周一下午再沟通。';
  const withInput = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/inputs`, {
    kind: 'note',
    name: '12-06 客户沟通记录',
    content: note,
  });
  check('note input persists', withInput.status === 201 && withInput.json?.data?.inputs?.some((item) => item.name === '12-06 客户沟通记录'), String(withInput.status));

  const beforePrepare = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/agent-context`);
  check('agent context is structured before prepare', beforePrepare.status === 200
    && beforePrepare.json?.data?.workspace?.id === ws.id
    && beforePrepare.json?.data?.business?.name === '王先生'
    && beforePrepare.json?.data?.agents?.length === 2
    && beforePrepare.json?.data?.inputs?.some((item) => item.content === note)
    && /^[a-f0-9]{64}$/.test(beforePrepare.json?.data?.digest ?? ''),
  JSON.stringify({ status: beforePrepare.status, digest: beforePrepare.json?.data?.digest }));

  const beforePrepareAgain = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/agent-context`);
  check('agent context digest is stable when context is unchanged', beforePrepareAgain.status === 200
    && beforePrepareAgain.json?.data?.digest === beforePrepare.json?.data?.digest,
  JSON.stringify({ first: beforePrepare.json?.data?.digest, second: beforePrepareAgain.json?.data?.digest }));

  const prepared = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/prepare`, {});
  check('workspace context can be marked ready', prepared.status === 200
    && prepared.json?.data?.status === 'ready'
    && Boolean(prepared.json?.data?.context?.prepared_at), JSON.stringify({ status: prepared.json?.data?.status, prepared_at: prepared.json?.data?.context?.prepared_at }));

  const preparedContext = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/agent-context?include_content=0`);
  check('agent context reflects prepared state and content can be withheld', preparedContext.status === 200
    && preparedContext.json?.data?.prepared_at
    && preparedContext.json?.data?.inputs?.every((item) => item.content === undefined), JSON.stringify(preparedContext.json?.data?.prepared_at));

  const fakeReady = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, {
    context: { prepared_at: '1900-01-01T00:00:00.000Z', prepared_by: 'attacker' },
  });
  check('client cannot fake or overwrite real context prepared marker', fakeReady.status === 200
    && fakeReady.json?.data?.context?.prepared_at === prepared.json?.data?.context?.prepared_at
    && fakeReady.json?.data?.context?.prepared_by === 'carol',
  JSON.stringify({ prepared_at: fakeReady.json?.data?.context?.prepared_at, prepared_by: fakeReady.json?.data?.context?.prepared_by }));

  const goalEdit = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, {
    goal: '把 12 月 6 日与客户王先生的沟通整理成一页销售简报，重点写清交付周期与数据迁移风险。',
  });
  check('goal edit persists and invalidates prepared marker', goalEdit.status === 200
    && goalEdit.json?.data?.goal.includes('数据迁移风险')
    && goalEdit.json?.data?.status === 'draft'
    && !goalEdit.json?.data?.context?.prepared_at,
  JSON.stringify({ status: goalEdit.json?.data?.status, prepared_at: goalEdit.json?.data?.context?.prepared_at }));

  const staleContext = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/agent-context?include_content=0`);
  check('agent context has no prepared marker after goal change', staleContext.status === 200 && !staleContext.json?.data?.prepared_at, String(staleContext.status));

  const artifact = ws.artifacts.find((item) => item.name === 'brief.md');
  const md = '# 客户沟通简报\n\n## 客户\n王先生\n\n## 需求\n希望先看一版样例。\n\n## 异议\n担心数据迁移风险。\n\n## 下一步\n下周一提供样例。';
  const savedArtifact = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}`, { content: md });
  check('artifact content persists with hash', savedArtifact.status === 200
    && savedArtifact.json?.data?.artifacts?.find((item) => item.id === artifact.id)?.content === md, String(savedArtifact.status));

  const md2 = `${md}\n\n## 补充\n\n已加入一版样例链接。`;
  const savedArtifact2 = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}`, { content: md2 });
  check('second artifact edit increments version', savedArtifact2.status === 200
    && savedArtifact2.json?.data?.artifacts?.find((item) => item.id === artifact.id)?.version === 3,
  JSON.stringify(savedArtifact2.json?.data?.artifacts?.find((item) => item.id === artifact.id)?.version));

  const versions = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}/versions`);
  check('artifact version history persists every edit', versions.status === 200
    && versions.json?.data?.versions?.length === 3
    && versions.json?.data?.versions?.[0]?.version === 3
    && versions.json?.data?.versions?.[0]?.content === md2,
  JSON.stringify(versions.json?.data?.versions?.map((item) => item.version)));

  const restored = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}/versions/2/restore`, { note: '回到补样例前的正文' });
  const restoredArtifact = restored.json?.data?.artifacts?.find((item) => item.id === artifact.id);
  check('artifact version restore creates a new version without deleting history', restored.status === 200
    && restoredArtifact?.content === md
    && restoredArtifact?.version === 4,
  JSON.stringify({ status: restored.status, version: restoredArtifact?.version }));

  const versionsAfterRestore = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}/versions`);
  check('restored artifact keeps old and new snapshots', versionsAfterRestore.status === 200
    && versionsAfterRestore.json?.data?.versions?.length === 4
    && versionsAfterRestore.json?.data?.versions?.some((item) => item.version === 3 && item.content === md2)
    && versionsAfterRestore.json?.data?.versions?.[0]?.source === 'restore',
  JSON.stringify(versionsAfterRestore.json?.data?.versions?.map((item) => `${item.version}:${item.source}`)));

  const bobVersions = await call(bob, 'GET', `/api/v1/workspaces/${ws.id}/artifacts/${artifact.id}/versions`);
  check('another person cannot read artifact versions', bobVersions.status === 404, JSON.stringify(bobVersions.json));

  const plan = ws.plan.map((step) => (
    step.id === 'step-compose' ? { ...step, title: '用销售简报能力起草', x: 300, y: 60 } : step
  ));
  plan.push({
    id: 'step-extra', title: '补充样例', kind: 'manual', depends_on: ['step-compose'], condition: 'always',
    status: 'pending', instructions: '补一份脱敏样例。', x: 500, y: 220,
  });
  const savedPlan = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}/plan`, { steps: plan });
  check('plan edit persists', savedPlan.status === 200
    && savedPlan.json?.data?.plan?.find((step) => step.id === 'step-compose')?.title === '用销售简报能力起草', String(savedPlan.status));

  const cycle = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}/plan`, {
    steps: [
      { id: 'a', title: 'A', depends_on: ['b'], x: 1, y: 1 },
      { id: 'b', title: 'B', depends_on: ['a'], x: 2, y: 2 },
    ],
  });
  check('cyclic plan is rejected', cycle.status === 400 && cycle.json?.error?.code === 'PLAN_CYCLE', JSON.stringify(cycle.json?.error));

  const doneWithoutEvidence = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}/plan`, {
    steps: plan.map((step) => (step.id === 'step-input' ? { ...step, status: 'done' } : step)),
  });
  check('node done requires real result evidence', doneWithoutEvidence.status === 400
    && doneWithoutEvidence.json?.error?.code === 'STEP_EVIDENCE_REQUIRED', JSON.stringify(doneWithoutEvidence.json?.error));

  const templateCreated = await call(carol, 'POST', '/api/v1/workspaces', {
    title: '模板提交测试',
    goal: '验证未编辑模板不能进入交付。',
    capability_key: 'sales-brief',
    business: { type: '客户', name: '王先生' },
  });
  const templateWs = templateCreated.json?.data;
  const bareEmptyCreated = await call(carol, 'POST', '/api/v1/workspaces', {
    title: '完全空白上下文测试',
    goal: '不绑能力包也不加输入，验证零输入门禁仍然拦截',
  });
  const prepareWithoutInput = await call(carol, 'POST', `/api/v1/workspaces/${bareEmptyCreated.json?.data?.id}/prepare`, {});
  check('prepare requires at least one readable input', prepareWithoutInput.status === 400
    && prepareWithoutInput.json?.error?.code === 'WORK_INPUT_REQUIRED', JSON.stringify(prepareWithoutInput.json?.error));
  const prepareCapabilityOnly = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/prepare`, {});
  check('capability-only workspace can prepare context', prepareCapabilityOnly.status === 200
    && prepareCapabilityOnly.json?.data?.status === 'ready', JSON.stringify(prepareCapabilityOnly.json?.error));
  const templateArtifact = templateWs?.artifacts?.find((item) => item.name === 'brief.md');
  const templateSubmit = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/submit`, {
    artifact_ids: [templateArtifact?.id],
    visibility: 'private',
  });
  check('unedited starter artifact cannot be submitted', templateSubmit.status === 400
    && templateSubmit.json?.error?.code === 'ARTIFACT_UNEDITED', JSON.stringify(templateSubmit.json?.error));
  const goalOnly = await call(carol, 'PUT', `/api/v1/workspaces/${templateWs?.id}`, {
    goal: 'G2：只改工作目标，产物正文仍是创建时的系统模板。',
  });
  const goalOnlySubmit = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/submit`, {
    artifact_ids: [templateArtifact?.id],
    visibility: 'private',
  });
  check('goal-only edit cannot bypass starter guard', goalOnly.status === 200
    && goalOnlySubmit.status === 400 && goalOnlySubmit.json?.error?.code === 'ARTIFACT_UNEDITED',
  JSON.stringify(goalOnlySubmit.json?.error));

  const manualCreated = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/artifacts`, {
    name: 'manual.md',
    kind: 'markdown',
    content: '# 手动产物默认模板\n\n## 目标\n\n尚未写入正文。\n',
  });
  const manualArtifact = manualCreated.json?.data?.artifacts?.find((item) => item.name === 'manual.md');
  const manualSubmit = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/submit`, {
    artifact_ids: [manualArtifact?.id],
    visibility: 'private',
  });
  check('manual artifact template cannot bypass starter guard', manualCreated.status === 201
    && manualSubmit.status === 400 && manualSubmit.json?.error?.code === 'ARTIFACT_UNEDITED',
  JSON.stringify(manualSubmit.json?.error));

  const htmlArtifact = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/artifacts`, {
    name: 'sample.html',
    kind: 'html',
    content: '<h1>样例</h1><p>本地产物预览</p>',
  });
  check('html artifact type persists', htmlArtifact.status === 201
    && htmlArtifact.json?.data?.artifacts?.some((item) => item.name === 'sample.html' && item.kind === 'html'),
  JSON.stringify(htmlArtifact.json?.data?.artifacts?.find((item) => item.name === 'sample.html')));

  const forgedSource = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/artifacts`, {
    name: 'forged-source.md',
    content: '# 伪造来源测试\n\n不应被信任。\n',
    source: 'agent',
    agent: 'attacker-agent',
    execution_id: 'exe_fake',
  });
  const forgedArtifact = forgedSource.json?.data?.artifacts?.find((item) => item.name === 'forged-source.md');
  check('user artifact route ignores forged provenance fields', forgedSource.status === 201
    && forgedArtifact?.source === 'user'
    && forgedArtifact?.agent === ''
    && forgedArtifact?.execution_id === '',
  JSON.stringify({ status: forgedSource.status, source: forgedArtifact?.source, agent: forgedArtifact?.agent, execution_id: forgedArtifact?.execution_id }));

  const agentResult = await call(carol, 'POST', '/api/v1/results', {
    run_id: 'local-p41-1',
    task: '本地 Agent 产出多产物',
    agent: 'local-producer',
    summary: 'REST 本地运行时回传，用于验证执行产物导入。',
    artifacts: [
      { name: 'agent-note.md', content: '# 本地产物\n\n这是本地 Agent 的真实回传内容。\n' },
      { name: 'agent-data.json', content: '{"source":"local-agent","ok":true}\n' },
    ],
    acceptance: { status: 'not_run', checklist: [], notes: '等待独立验证' },
    visibility: 'private',
  });
  check('local runtime can sync a result over REST', agentResult.status === 201
    && agentResult.json?.data?.run_id === 'local-p41-1', JSON.stringify(agentResult.json?.data));

  const importLink = await call(carol, 'POST', `/api/v1/workspaces/${templateWs?.id}/executions`, {
    step_id: 'step-compose',
    result_id: agentResult.json?.data?.id,
    note: '本地生产 Agent 回传，导入产物',
  });
  const importedArtifacts = importLink.json?.data?.workspace?.artifacts ?? [];
  const importedNote = importedArtifacts.find((item) => item.name === 'agent-note.md');
  const importedJson = importedArtifacts.find((item) => item.name === 'agent-data.json');
  const importedExecution = importLink.json?.data?.workspace?.executions?.find((item) => item.id === importLink.json?.data?.execution?.id);
  check('linking execution imports agent artifacts with provenance', importLink.status === 201
    && importedNote?.source === 'agent'
    && importedNote?.agent === 'local-producer'
    && Boolean(importedNote?.execution_id)
    && importedJson?.kind === 'json'
    && importedExecution?.artifact_ids?.length === 2,
  JSON.stringify({ note: importedNote, execution: importedExecution }));
  check('agent-imported artifact is not treated as an unedited starter', importedNote?.starter_sha256 === '', String(importedNote?.starter_sha256));

  const submit = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/submit`, {
    artifact_ids: [artifact.id],
    visibility: 'private',
    acceptance_status: 'not_run',
    acceptance_note: '自报：尚未做独立业务验收',
    checklist: ['客户简报正文完整', '下一步与风险点写清楚'],
    summary: '一页客户简报，下一步给样例。',
  });
  check('workspace submit writes a real delivery', submit.status === 201 && submit.json?.data?.result_id?.startsWith('carol:'), JSON.stringify(submit.json?.data));
  const deliveryRun = submit.json?.data?.run_id;
  check('delivery run id is workspace-scoped', /^ws-[a-z0-9]+-\d+$/.test(deliveryRun ?? ''), deliveryRun);

  const listed = await call(carol, 'GET', '/api/v1/results');
  check('delivery visible in results with workspace origin', listed.json?.data?.items?.some((item) => item.run_id === deliveryRun && item.workspace_id === ws.id), JSON.stringify(listed.json?.data?.items?.find((item) => item.run_id === deliveryRun)));
  const verify = await call(carol, 'GET', `/api/v1/results/${encodeURIComponent(submit.json.data.result_id)}/verify`);
  check('delivery hash verification runs', verify.status === 200 && verify.json?.data?.integrity?.[0]?.status === 'pass', JSON.stringify(verify.json?.data?.integrity));

  const wsAfter = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}`);
  check('workspace reload preserves artifact and delivery', wsAfter.json?.data?.artifacts?.find((item) => item.id === artifact.id)?.content === md
    && wsAfter.json?.data?.deliveries?.some((item) => item.run_id === deliveryRun), String(wsAfter.status));

  const submittedReopen = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, { status: 'active' });
  check('submitted workspace cannot silently return to active', submittedReopen.status === 409
    && submittedReopen.json?.error?.code === 'WORKSPACE_SUBMITTED', JSON.stringify(submittedReopen.json));

  const link = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/executions`, {
    step_id: 'step-compose',
    result_id: submit.json.data.result_id,
    note: '本地 Agent 起草后回传',
  });
  check('execution link marks step done', link.status === 201
    && link.json?.data?.workspace?.plan?.find((step) => step.id === 'step-compose')?.status === 'done', JSON.stringify(link.json?.data?.execution));

  const handoff = await call(carol, 'GET', `/api/v1/workspaces/${ws.id}/handoff?step_id=step-review`);
  check('handoff brief contains goal and inputs', handoff.status === 200
    && handoff.json?.data?.markdown?.includes('数据迁移风险')
    && handoff.json?.data?.markdown?.includes('12-06 客户沟通记录'), String(handoff.status));

  const bobRead = await call(bob, 'GET', `/api/v1/workspaces/${ws.id}`);
  check('another person cannot read workspace', bobRead.status === 404, JSON.stringify(bobRead.json));
  const bobWrite = await call(bob, 'PUT', `/api/v1/workspaces/${ws.id}`, { title: 'hijack' });
  check('another person cannot write workspace', bobWrite.status === 404, JSON.stringify(bobWrite.json));

  const csrf = await call(carol, 'PUT', `/api/v1/workspaces/${ws.id}`, { title: 'csrf' }, { 'x-system8-request': '' });
  check('workspace mutation requires csrf header', csrf.status === 403, JSON.stringify(csrf.json));
  const badName = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/artifacts`, { name: '../escape.md', content: 'x' });
  check('artifact path traversal rejected', badName.status === 400 && badName.json?.error?.code === 'PATH_REJECTED', JSON.stringify(badName.json));

  const second = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/submit`, { artifact_ids: [artifact.id], visibility: 'team', checklist: ['交付内容与上一版一致'] });
  check('second submit creates a new run version', second.status === 201 && second.json?.data?.run_id?.endsWith('-2'), JSON.stringify(second.json?.data?.run_id));

  const revoked = await call(carol, 'POST', `/api/v1/workspaces/${ws.id}/deliveries/${second.json.data.delivery.id}/revoke`, {});
  const revokedDelivery = revoked.json?.data?.deliveries?.find((item) => item.id === second.json.data.delivery.id);
  check('delivery can be revoked by its owner', revoked.status === 200
    && revoked.json?.data?.status === 'draft'
    && Boolean(revokedDelivery?.revoked_at), JSON.stringify({ status: revoked.json?.data?.status, revoked_at: revokedDelivery?.revoked_at }));
  const revokedResult = await call(carol, 'GET', `/api/v1/results/${encodeURIComponent(second.json.data.result_id)}`);
  check('revoked delivery returns to private', revokedResult.json?.data?.visibility === 'private', revokedResult.json?.data?.visibility);

  const listAfter = await call(carol, 'GET', '/api/v1/workspaces');
  check('workspace list is persisted after reload', listAfter.json?.data?.items?.some((item) => item.id === ws.id && item.delivery_count >= 2), JSON.stringify(listAfter.json?.data?.items?.[0]));

  const failures = results.filter((item) => !item.pass);
  console.log(`\n${results.length - failures.length}/${results.length} passed`);
  if (failures.length) {
    console.error('\nServer logs:\n', logs);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error);
  console.error('\nServer logs:\n', logs);
  process.exitCode = 1;
} finally {
  server.kill();
}
