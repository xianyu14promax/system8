import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';
import { localRuntimeEnabled, isWorkdirAllowed, runAgentTurn } from '../src/agent-runtime.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
const dbFile = path.join(tmp, 'capcloud.db');
const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-allowed-'));
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-outside-'));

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
      try { db?.close(); } catch {}
      if (!String(err?.message || err).includes('locked') && !String(err?.message || err).includes('busy')) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw lastErr;
}

// --- A. 进程内函数级：本机运行总开关与目录白名单 ---
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
check('默认配置下本机网页直连运行关闭', localRuntimeEnabled() === false);
const defaultRun = await runAgentTurn({ harness: 'claude', workdir: outsideDir, prompt: '测试直连' });
check('默认 runAgentTurn 拒绝拉起本机 CLI 并返回明确错误码', defaultRun.ok === false && defaultRun.code === 'LOCAL_RUNTIME_DISABLED' && !defaultRun.canceled, JSON.stringify({ code: defaultRun.code }));

process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
check('显式开启总开关但未配白名单时目录仍全部禁用', isWorkdirAllowed(allowedDir) === false);
const noWhitelistRun = await runAgentTurn({ harness: 'claude', workdir: allowedDir, prompt: '测试直连' });
check('无白名单时 runAgentTurn 拒绝执行返回 AGENT_WORKDIR_FORBIDDEN', noWhitelistRun.ok === false && noWhitelistRun.code === 'AGENT_WORKDIR_FORBIDDEN', JSON.stringify({ code: noWhitelistRun.code }));
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = allowedDir;
check('白名单根目录及其子目录放行、根外目录拒绝', isWorkdirAllowed(allowedDir) && isWorkdirAllowed(path.join(allowedDir, 'sub')) && !isWorkdirAllowed(outsideDir));
const outsideRun = await runAgentTurn({ harness: 'claude', workdir: outsideDir, prompt: '测试直连' });
check('白名单外目录 runAgentTurn 拒绝执行', outsideRun.ok === false && outsideRun.code === 'AGENT_WORKDIR_FORBIDDEN');
const runtimeSrc = fs.readFileSync(path.join(ROOT, 'src/agent-runtime.mjs'), 'utf8');
check('Claude 执行参数不再硬编码 bypassPermissions', !runtimeSrc.includes("'bypassPermissions'") && runtimeSrc.includes("'acceptEdits'"));
delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;

// --- B. 子进程隔离服务 API 验证 ---
const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_DATA_DIR: tmp, CAPCLOUD_PORT: String(PORT), CAPCLOUD_HOST: '127.0.0.1', CAPCLOUD_RELAY_INTERVAL_MS: '500', NODE_OPTIONS: '--max-old-space-size=512' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (c) => { logs += c.toString(); });
server.stderr.on('data', (c) => { logs += c.toString(); });

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server not healthy\n${logs}`);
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
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}

let failed = false;
try {
  await waitHealth();
  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));

  const runtimeRes = await call(alice, 'GET', '/api/v1/chat/runtime');
  check('/chat/runtime 可正常返回探测结果', runtimeRes.status === 200, String(runtimeRes.status));

  const wsRes = await call(alice, 'POST', '/api/v1/workspaces', { title: '验证诚实口径测试', goal: '测试验证门槛与覆盖留痕', visibility: 'team', context: { verification_required: true } });
  let wsId = wsRes.json?.data?.id;
  if (wsRes.status !== 201) {
    const fallback = await call(alice, 'POST', '/api/v1/workspaces', { title: '验证诚实口径测试', goal: '测试验证门槛与覆盖留痕', visibility: 'team' });
    wsId = fallback.json?.data?.id;
  }
  check('创建团队工作成功', Boolean(wsId), String(wsRes.status));
  const ctxPut = await call(alice, 'PUT', `/api/v1/workspaces/${wsId}`, { context: { verification_required: true } });
  check('通过 API 显式开启强制验证门槛', ctxPut.status === 200 && ctxPut.json?.data?.context?.verification_required === true, `${ctxPut.status} ${JSON.stringify(ctxPut.json?.data?.context?.verification_required)}`);

  const artRes = await call(alice, 'POST', `/api/v1/workspaces/${wsId}/artifacts`, { name: 'draft.md', content: '第一版草稿内容，用于验证拦截与覆盖。', kind: 'markdown' });
  const artifactObj = (artRes.json?.data?.artifacts ?? []).find((a) => a.name === 'draft.md');
  const artifactId = artifactObj?.id;
  check('添加产物成功', artRes.status === 201 && Boolean(artifactId), String(artRes.status));

  const manifest = [{ artifact_id: artifactId, name: 'draft.md', version: 1, sha256: artifactObj?.sha256 || crypto.createHash('sha256').update('第一版草稿内容，用于验证拦截与覆盖。').digest('hex') }];
  const verId = 'ver_test_fail_' + Date.now();
  await withDb((db) => {
    db.prepare("INSERT INTO workspace_verifications (id, workspace_id, run_id, verifier_agent_id, verifier_agent_name, verdict, checklist_json, artifact_manifest_json, manifest_sha256, note, created_at) VALUES (?, ?, ?, ?, ?, 'fail', '[]', ?, ?, '独立验收未达标', ?)").run(
      verId, wsId, 'run-ver-' + Date.now(), 'verifier-1', '验收Agent', JSON.stringify(manifest), crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex'), new Date().toISOString()
    );
  });

  const vsCheck = await call(alice, 'GET', `/api/v1/workspaces/${wsId}/verification-state?artifact_ids=${artifactId}`);
  check('verification-state 识别到 fail 且 required=true', vsCheck.json?.data?.status === 'fail' && vsCheck.json?.data?.required === true, JSON.stringify(vsCheck.json?.data?.status));

  const blockedSubmit = await call(alice, 'POST', `/api/v1/workspaces/${wsId}/submit`, {
    artifact_ids: [artifactId], visibility: 'team', acceptance_status: 'pass', checklist: ['检查项1'], summary: '尝试未通过验证直接提交'
  });
  const blockedCode = blockedSubmit.json?.error?.code ?? '';
  check('显式强制验证且验证 fail 时普通提交被服务端验证门禁拦截', blockedSubmit.status >= 400 && blockedSubmit.status < 500 && /VERIF/i.test(blockedCode), `${blockedSubmit.status} ${blockedCode}`);

  const overrideSubmit = await call(alice, 'POST', `/api/v1/workspaces/${wsId}/submit`, {
    artifact_ids: [artifactId], visibility: 'team', acceptance_status: 'not_run', checklist: ['检查项1'], summary: '覆盖提交测试', override_verification: true, override_note: '客户已线下确认草稿结构，验证器误报已复核'
  });
  check('带覆盖开关与理由提交成功落库', overrideSubmit.status === 201, `${overrideSubmit.status} ${JSON.stringify(overrideSubmit.json?.error ?? overrideSubmit.json)}`);

  const wsDetail = await call(alice, 'GET', `/api/v1/workspaces/${wsId}`);
  const data = wsDetail.json?.data ?? {};
  const summary = data.acceptance_summary ?? {};
  check('acceptance_summary.override 持久化覆盖人/理由/时间', summary.override?.active === true && Boolean(summary.override?.by) && String(summary.override?.note || '').includes('误报已复核') && Boolean(summary.override?.at), JSON.stringify(summary.override));
  check('acceptance_summary.verification 如实记录未通过而非假验证', summary.verification?.is_passed === false && summary.verification?.status !== 'pass', JSON.stringify(summary.verification));
  check('acceptance_summary.execution 区分无运行记录的手动交付', summary.execution?.non_cancelled_runs_count === 0 && summary.execution?.has_manual_delivery === true, JSON.stringify(summary.execution));

  let projectionRow = null;
  for (let i = 0; i < 25; i += 1) {
    const rows = await withDb((db) => db.prepare('SELECT * FROM delivery_projection WHERE workspace_id = ?').all(wsId), { readOnly: true });
    if (rows.length > 0) { projectionRow = rows[0]; break; }
    await new Promise((r) => setTimeout(r, 300));
  }
  const pBadges = projectionRow ? JSON.parse(projectionRow.badges_json) : [];
  const pExec = pBadges.find((b) => b.key === 'execution');
  const pQual = pBadges.find((b) => b.key === 'quality');
  check('后端投影 execution 徽章不再因有 result_id 而假报已执行', Boolean(pExec) && pExec.text !== '已执行' && pExec.state !== 'matched', JSON.stringify(pExec));
  check('后端投影 quality 徽章如实显示人工覆盖而非已验证', Boolean(pQual) && pQual.state === 'override' && pQual.text !== '已验证', JSON.stringify(pQual));

  await withDb((db) => {
    const nowIso = new Date().toISOString();
    const insEvt = db.prepare("INSERT INTO workspace_events (id, event_type, sender_type, sender_id, sender_name, recipient_type, recipient_id, workspace_id, payload_json, created_at) VALUES (?, ?, 'user', 'alice', 'Alice', 'person', 'alice', '', ?, ?)");
    insEvt.run('evt_contract_test_1', 'contract.updated', JSON.stringify({ actor_name: 'Alice', field: 'signer_persona', from: '顾问', to: '签约人设为' }), nowIso);
    insEvt.run('evt_party_test_1', 'party.updated', JSON.stringify({ actor_name: 'Alice', field: 'name', to: '新名字' }), nowIso);
    const insHub = db.prepare("INSERT INTO message_hub_messages (id, kind, title, body, sender_id, sender_name, sender_type, recipient_type, recipient_id, priority, created_at, source_event) VALUES (?, 'notice', ?, ?, 'system', 'System8 自动化', 'system', 'person', 'bob', 'normal', ?, ?)");
    insHub.run('hm_src_reject', '无关键词标题甲', '请处理', nowIso, 'delivery.rejected');
    insHub.run('hm_src_fake', '运行失败：这是一条标题伪装通知', '不应进 action', nowIso, 'general.broadcast');
  });

  const agentList = await call(alice, 'GET', '/api/v1/agent-messages');
  const agentItems = agentList.json?.data?.items ?? [];
  const agentTotals = agentList.json?.data?.totals ?? {};
  check('Agent 动态不再包含 contract.updated 与 party.updated', agentList.status === 200 && !agentItems.some((it) => it.event_type === 'contract.updated' || it.event_type === 'party.updated'), JSON.stringify(agentItems.slice(0, 3).map((i) => i.event_type)));
  check('Agent 动态 totals.all 与过滤后列表同源计数', agentTotals.all === agentItems.length, `all=${agentTotals.all} len=${agentItems.length}`);

  const bobAction = await call(bob, 'GET', '/api/v1/messages?bucket=action');
  const bobSummary = await call(bob, 'GET', '/api/v1/messages/summary');
  const bobActionItems = bobAction.json?.data?.items ?? [];
  check('source_event=delivery.rejected 即使标题无关键词也归入 action', bobActionItems.some((it) => it.id.includes('hm_src_reject')), JSON.stringify(bobActionItems.map((i) => i.id)));
  check('有明确 source_event 时标题伪装不会误入 action', !bobActionItems.some((it) => it.id.includes('hm_src_fake')));
  check('summary.action 与 bucket=action 列表计数完全一致（角标与页签同源）', typeof bobSummary.json?.data?.action === 'number' && bobSummary.json.data.action === (bobAction.json?.data?.total ?? bobActionItems.length), JSON.stringify({ summary: bobSummary.json?.data, total: bobAction.json?.data?.total }));
} catch (error) {
  failed = true;
  console.error('TEST ERROR', error, '\nSERVER LOGS\n', logs.slice(-3000));
} finally {
  server.kill();
  if (server.exitCode === null) { try { await once(server, 'exit'); } catch {} }
  try { fs.rmSync(allowedDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
}
const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} passed`);
if (failed || passed !== results.length) process.exitCode = 1;