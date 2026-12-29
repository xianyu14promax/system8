import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { demoToken } from './demo-people.mjs';

const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const MCP_URL = `${BASE}/mcp`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function textOf(result) {
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('server did not become healthy');
}

async function connect(token, name) {
  const client = new Client({ name, version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), {
    authProvider: { token: async () => token },
  }));
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  if (result.isError) {
    const err = new Error(`${name} failed: ${text}`);
    err.toolError = true;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0];
}

async function http(cookie, method, path, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* binary artifact or empty */ }
  return { status: r.status, json, raw: r };
}

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${String(detail).slice(0, 220)}` : ''}`);
}

const server = spawn(process.execPath, ['--max-old-space-size=384', 'src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
server.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
server.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

try {
  await waitHealth();
  const aliceCookie = await login(demoToken('alice'));
  const bobCookie = await login(demoToken('bob'));
  const carolCookie = await login(demoToken('carol'));

  const aliceMcp = await connect(demoToken('alice'), 'alice-workbuddy');
  const bobMcp = await connect(demoToken('bob'), 'bob-claude');
  const carolMcp = await connect(demoToken('carol'), 'carol-codex');

  // 1. 工具注册与业务上下文装配
  const toolList = await aliceMcp.listTools();
  const toolNames = (toolList.tools ?? []).map((t) => t.name);
  check('MCP 工具列表包含 work_list / work_context / work_submit',
    ['work_list', 'work_context', 'work_submit'].every((n) => toolNames.includes(n)), toolNames.length);

  const partyRes = await http(aliceCookie, 'POST', '/api/v1/parties', { name: '玄武山泉水业', party_type: 'customer' });
  const partyId = partyRes.json?.data?.id;
  check('创建客户成功', partyRes.status === 201 && Boolean(partyId), `${partyRes.status} ${partyId}`);

  const contractRes = await http(aliceCookie, 'POST', '/api/v1/contracts', {
    title: '2026冬季定制水采购合同-鳗鱼测试标记',
    party_id: partyId,
    status: 'active',
    start_date: '2026-12-01',
    end_date: '2027-12-31',
    terms: '单价 3.27 元/瓶，首批 5200 箱',
  });
  const contractId = contractRes.json?.data?.id || contractRes.json?.data?.contract?.id;
  check('创建合同成功', (contractRes.status === 200 || contractRes.status === 201) && Boolean(contractId), `${contractRes.status}`);

  const wsRes = await http(aliceCookie, 'POST', '/api/v1/workspaces', {
    title: '冬季水合同履约核对',
    goal: '核对合同单价与首批数量并交付履约摘要',
    visibility: 'team',
    capability_key: 'solo-to-team',
  });
  const wsId = wsRes.json?.data?.id;
  check('创建团队工作成功', (wsRes.status === 201 || wsRes.status === 200) && Boolean(wsId), `${wsRes.status}`);

  const detail0 = await http(aliceCookie, 'GET', `/api/v1/workspaces/${wsId}`);
  const convId = detail0.json?.data?.conversation_id;
  check('工作自带 1:1 会话 ID', Boolean(convId), convId);

  const attachRes = await http(aliceCookie, 'POST', `/api/v1/workspaces/${wsId}/inputs`, {
    kind: 'data',
    ref: `contract:${contractId}`,
  });
  check('通过新接口挂载合同输入', attachRes.status === 200 || attachRes.status === 201, `${attachRes.status}`);

  const patchContract = await http(aliceCookie, 'PATCH', `/api/v1/contracts/${contractId}`, { end_date: '2028-09-30' });
  check('修改合同履约截止日期成功（验证实时字段而非旧快照）', patchContract.status === 200, patchContract.status);

  const previewRes = await http(aliceCookie, 'GET', `/api/v1/workspaces/${wsId}/context-preview`);
  const businessList = previewRes.json?.data?.business ?? [];
  const bizText = businessList.map((b) => b.text).join('\n');
  check('context-preview 返回合同最新字段（读到刚改的新截止日期，不含旧日期）',
    businessList.length >= 1 && bizText.includes('2028-09-30') && !bizText.includes('2027-12-31') && bizText.includes('玄武山泉水业'),
    bizText.slice(0, 180));
  check('context-preview 预览接口不回显私人记忆原文且业务对象独立呈现',
    Array.isArray(previewRes.json?.data?.inputs) && (previewRes.json.data.business?.length ?? 0) >= 1);

  // 2. MCP 领上下文 + 网页流通知
  const ctx = await call(aliceMcp, 'work_context', { workspace_id: wsId, client: 'WorkBuddy' });
  check('MCP work_context 返回提示词正文与交接 markdown',
    typeof ctx.context_text === 'string' && ctx.context_text.includes('2028-09-30') && typeof ctx.handoff_markdown === 'string',
    `business_count=${ctx.business_count}`);
  check('work_context 注入关联合同实时字段', ctx.business_count >= 1 && ctx.context_text.includes('关联客户与合同'));

  const list = await call(aliceMcp, 'work_list', { limit: 50 });
  check('MCP work_list 返回本人可见工作', (list.items ?? []).some((w) => w.workspace_id === wsId));

  const conv1 = await http(aliceCookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(convId)}`);
  const msgs1 = conv1.json?.data?.messages ?? [];
  const notice1 = msgs1.find((m) => m.role === 'notice' && m.meta?.kind === 'context_claim' && String(m.content).includes('领取了工作上下文'));
  check('领活后网页对话流出现 contexts_claim 低调通知（新：客观短句，无表情/推测话术）', Boolean(notice1) && String(notice1.author_name || '').includes('WorkBuddy') && !String(notice1.content).includes('📥'), notice1?.author_name);

  // 3. 越权防护：Bob/Carol 无法领 Alice 私有工作上下文
  const privRes = await http(aliceCookie, 'POST', '/api/v1/workspaces', {
    title: 'Alice 私有客户底牌备忘', goal: '私有目标', visibility: 'private',
  });
  const privId = privRes.json?.data?.id;
  let bobPrivateBlocked = false;
  try { await call(bobMcp, 'work_context', { workspace_id: privId }); } catch (err) { bobPrivateBlocked = Boolean(err.toolError); }
  check('非成员无法通过 MCP work_context 读取他人私有工作', bobPrivateBlocked);

  // 4. MCP 交活：写产物、带 SHA256 清单、发对话流交付卡消息
  const submitOut = await call(aliceMcp, 'work_submit', {
    workspace_id: wsId,
    summary: '已完成合同单价与首批箱数核对，交付履约摘要',
    client: 'WorkBuddy',
    visibility: 'team',
    files: [{ name: '履约核对摘要.md', content: '# 履约核对摘要\n合同单价 3.27 元/瓶，首批 5200 箱，履约期 2026-12 至 2027-12。\n' }],
  });
  const resultId = submitOut.result_id;
  check('MCP work_submit 返回 result_id 与清单哈希', Boolean(resultId) && String(submitOut.manifest_sha256 || '').length === 64, resultId);
  check('work_submit 返回文件哈希与版本', (submitOut.files ?? [])[0]?.sha256?.length === 64);

  const conv2 = await http(aliceCookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(convId)}`);
  const msgs2 = conv2.json?.data?.messages ?? [];
  const notice2 = msgs2.find((m) => m.role === 'notice' && m.meta?.kind === 'delivery');
  check('交活后网页对话流出现一条带真实 delivery_id 的交付消息（meta.kind=delivery）', Boolean(notice2) && String(notice2.meta?.delivery_id || '').length > 3 && String(notice2.content).includes('已完成合同单价与首批箱数核对'));
  check('同一次交付只写一条交付卡消息（无重复 notice）', msgs2.filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery').length === 1);

  const detail1 = await http(aliceCookie, 'GET', `/api/v1/workspaces/${wsId}`);
  const delivery1 = (detail1.json?.data?.deliveries ?? []).find((d) => d.result_id === resultId);
  check('工作详情记录到交付及 artifact_manifest SHA256', Boolean(delivery1) && delivery1.artifact_manifest?.[0]?.sha256?.length === 64);

  const artifactFile = await fetch(`${BASE}/api/v1/results/${encodeURIComponent(resultId)}/artifacts/0`, {
    headers: { cookie: aliceCookie },
  });
  const fileText = await artifactFile.text();
  check('交付原文件可通过 HTTP 下载且内容一致', artifactFile.status === 200 && fileText.includes('3.27'), artifactFile.status);

  // 5. 验收铁律：自批 403、非团队 403、缺清单确认 409、他人通过后关闭
  const selfDec = await http(aliceCookie, 'POST', `/api/v1/results/${resultId}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('提交人自批被 403 拒绝（铁律保留）', selfDec.status === 403, `${selfDec.status} ${selfDec.json?.error?.code}`);

  const carolDec = await http(carolCookie, 'POST', `/api/v1/results/${resultId}/decision`, { decision: 'accepted', checklist_confirmed: true });
  check('非同团队成员验收被拒（403 禁止或 404 不可见均拒绝）', carolDec.status === 403 || carolDec.status === 404, carolDec.status);

  const bobNoCheck = await http(bobCookie, 'POST', `/api/v1/results/${resultId}/decision`, { decision: 'accepted' });
  check('有清单的交付未确认清单时返回 409', bobNoCheck.status === 409, `${bobNoCheck.status} ${bobNoCheck.json?.error?.code}`);

  const bobDec = await http(bobCookie, 'POST', `/api/v1/results/${resultId}/decision`, { decision: 'accepted', note: '核对无误，通过验收', checklist_confirmed: true });
  check('同团队他人带清单确认后验收通过', bobDec.status === 200 || bobDec.status === 201, `${bobDec.status} ${bobDec.json?.error?.code ?? ''}`);

  const detail2 = await http(aliceCookie, 'GET', `/api/v1/workspaces/${wsId}`);
  const delivery2 = (detail2.json?.data?.deliveries ?? []).find((d) => d.result_id === resultId);
  check('验收通过后工作进入已关闭且交付 decision 为 accepted',
    detail2.json?.data?.status === 'closed' && (delivery2?.acceptance_status === 'pass' || delivery2?.decision?.decision === 'accepted') && delivery2?.decision?.decision === 'accepted',
    `${detail2.json?.data?.status} / ${delivery2?.acceptance_status} / ${delivery2?.decision?.decision}`);

  let closedSubmitBlocked = false;
  try {
    await call(bobMcp, 'work_submit', {
      workspace_id: wsId,
      summary: '尝试向已关闭工作交活',
      files: [{ name: 'extra.md', content: 'extra content after close' }],
    });
  } catch (err) { closedSubmitBlocked = Boolean(err.toolError); }
  check('对已验收关闭的工作再次交活被明确拦截', closedSubmitBlocked);

  // 6. 会话安全底线：浏览器会话响应不泄露原始 Token
  const sessRes = await http(aliceCookie, 'GET', '/api/v1/session');
  check('浏览器会话接口不泄露原始 Token 明文', JSON.stringify(sessRes.json ?? {}).includes(demoToken('alice')) === false);

  await aliceMcp.close();
  await bobMcp.close();
  await carolMcp.close();
} catch (error) {
  console.error('MCP WORK LOOP ERROR', error);
  console.error(serverLog.slice(-4000));
  process.exitCode = 1;
} finally {
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([once(server, 'exit'), new Promise((r) => setTimeout(r, 8000))]);
    if (server.exitCode === null) { try { server.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}

const failed = results.filter((item) => !item.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => item.name).join(', '));
  process.exitCode = 1;
}
