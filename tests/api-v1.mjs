import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';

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
process.env.CAPCLOUD_DATA_DIR = tmp;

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
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

async function loginWithPassword(username, password) {
  return fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ username, password }),
  });
}

async function call(cookie, method, url, body, extraHeaders = {}) {
  const headers = { 'x-system8-request': '1', ...extraHeaders };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {}
  return { status: response.status, json };
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

try {
  await waitHealth();

  const anon = await call(null, 'GET', '/api/v1/overview');
  check('anonymous request rejected', anon.status === 401, String(anon.status));

  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));
  const session = await call(alice, 'GET', '/api/v1/session');
  check('session resolves identity', session.status === 200 && session.json?.data?.identity?.id === 'alice', JSON.stringify(session.json?.data?.identity));

  const passwordLogin = await loginWithPassword('alice', 'alice123');
  const passwordBody = await passwordLogin.json();
  check('password login accepts local account', passwordLogin.status === 200 && passwordBody?.data?.identity?.id === 'alice', String(passwordLogin.status));
  check('password login sets HttpOnly session cookie', /s8_session=/.test(passwordLogin.headers.get('set-cookie') ?? '') && /HttpOnly/i.test(passwordLogin.headers.get('set-cookie') ?? ''), '');

  const wrongPassword = await loginWithPassword('alice', 'wrong-password');
  check('password login rejects wrong password', wrongPassword.status === 401 && (await wrongPassword.json())?.error?.code === 'CREDENTIALS_INVALID', String(wrongPassword.status));

  const missingPassword = await loginWithPassword('alice', '');
  check('password login requires both fields', missingPassword.status === 400 && (await missingPassword.json())?.error?.code === 'CREDENTIALS_REQUIRED', String(missingPassword.status));

  const csrfMissing = await fetch(`${BASE}/api/v1/memory/csrf-probe`, {
    method: 'PUT',
    headers: { cookie: alice, 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'x' }),
  });
  check('mutation without X-System8-Request rejected', csrfMissing.status === 403, String(csrfMissing.status));

  const forgedOrigin = await call(alice, 'PUT', '/api/v1/memory/origin-probe', { value: 'x' }, { origin: 'https://evil.example' });
  check('cross-origin mutation rejected', forgedOrigin.status === 403, JSON.stringify(forgedOrigin.json?.error));

  const overview = await call(alice, 'GET', '/api/v1/overview');
  check('overview returns real counts', overview.status === 200
    && overview.json.data.capabilities.visible >= 1
    && overview.json.data.knowledge.docs >= 5, JSON.stringify(overview.json?.data?.capabilities));

  const caps = await call(alice, 'GET', '/api/v1/capabilities');
  check('capability list from disk', (caps.json?.data?.items ?? []).some((item) => item.capability_key === 'solo-to-team' && item.current_version === '0.3.0'), JSON.stringify(caps.json?.data?.items?.map((item) => `${item.capability_key}@${item.current_version}`)));
  check('capability list hides other-team pack', !(caps.json?.data?.items ?? []).some((item) => item.capability_key === 'sales-brief'), JSON.stringify(caps.json?.data?.items?.map((item) => item.capability_key)));

  const acquireNoAck = await call(alice, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0' });
  check('acquire requires explicit permission acknowledgement', acquireNoAck.status === 400 && acquireNoAck.json?.error?.code === 'PERMISSION_ACK_REQUIRED', JSON.stringify(acquireNoAck.json?.error));

  const acquired = await call(alice, 'POST', '/api/v1/capabilities/solo-to-team/acquire', { version: '0.3.0', accept_permissions: true, note: 'api smoke' });
  check('acquire capability persists', acquired.status === 200 && acquired.json.data.version === '0.3.0', JSON.stringify(acquired.json?.data));
  const capDetail = await call(alice, 'GET', '/api/v1/capabilities/solo-to-team');
  check('capability detail shows acquired', capDetail.json?.data?.status?.acquired?.version === '0.3.0', JSON.stringify(capDetail.json?.data?.status?.acquired));
  check('capability detail never claims installed without report', capDetail.json?.data?.status?.installed === null, JSON.stringify(capDetail.json?.data?.status?.installed));

  const search = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}`);
  check('knowledge search returns ACL-filtered hits', search.status === 200 && (search.json?.data?.items ?? []).length > 0, `${search.json?.data?.total} hits`);
  const docId = search.json?.data?.items?.[0]?.doc_id;
  const doc = await call(alice, 'GET', `/api/v1/knowledge/documents/${docId}`);
  check('knowledge doc body readable', doc.status === 200 && typeof doc.json?.data?.body === 'string' && doc.json.data.body.length > 10, `${doc.json?.data?.body?.length} chars`);

  const memoryPut = await call(alice, 'PUT', '/api/v1/memory/smoke-key', { value: '持久化验证', tags: ['smoke', 'api'] });
  check('memory write accepted', memoryPut.status === 200, JSON.stringify(memoryPut.json?.data));
  const memoryList = await call(alice, 'GET', '/api/v1/memory');
  const saved = (memoryList.json?.data?.items ?? []).find((item) => item.key === 'smoke-key');
  check('memory read back with tags', saved?.value === '持久化验证' && saved?.tags?.includes('api'), JSON.stringify(saved));

  // 路径边界：非法 run_id / 文件路径必须在 init 阶段拒绝，不能等到写盘。
  for (const [runId, filePath] of [
    ['..', 'note.md'],
    ['../bob', 'note.md'],
    ['a/b', 'note.md'],
    ['%2e%2e', 'note.md'],
    ['C:\\tmp', 'note.md'],
    ['valid-run', '../bob/note.md'],
    ['valid-run', '%2e%2e/note.md'],
    ['valid-run', '/tmp/note.md'],
    ['valid-run', 'C:\\tmp\\note.md'],
    ['valid-run', '..\\bob\\note.md'],
    ['valid-run', 'a:b.md'],
    ['valid-run', '%255c..%255cbob.md'],
    ['valid-run', 'a\u0000b.md'],
    ['valid-run', 'dir./note.md'],
    ['valid-run', 'con.md'],
  ]) {
    const bad = await call(alice, 'POST', '/api/v1/uploads/init', {
      run_id: runId,
      task: 'path rejection',
      files: [{ path: filePath, size: 1, sha256: sha256('x') }],
    });
    check(`path rejected before write: ${runId} / ${filePath}`, bad.status === 400, JSON.stringify(bad.json));
  }

  // 真实两段式上传 → 交付包 → 证据核验 → 接受决定 → 共享范围
  const content = '# API smoke 产物\n\n这是一次真实上传。\n';
  const fileSha = sha256(content);
  const init = await call(alice, 'POST', '/api/v1/uploads/init', {
    run_id: 'api-smoke-upload',
    task: 'API 冒烟：真实上传一个产物',
    agent: 'codex',
    summary: '验证 init/chunk/complete 与证据核验闭环',
    visibility: 'private',
    acceptance: { status: 'pass', checklist: ['产物可打开'] },
    files: [{ path: 'note.md', size: Buffer.byteLength(content), sha256: fileSha, mime: 'text/markdown' }],
  });
  check('upload init returns session', init.status === 201 && init.json.upload_id, JSON.stringify(init.json).slice(0, 120));

  const uploadId = init.json.upload_id;
  const chunkResponse = await fetch(`${BASE}/api/v1/uploads/${uploadId}/files/f0`, {
    method: 'PUT',
    headers: {
      cookie: alice,
      'x-system8-request': '1',
      'content-type': 'application/octet-stream',
    },
    body: Buffer.from(content),
  });
  check('chunk upload accepted', chunkResponse.status === 200, String(chunkResponse.status));

  const complete = await call(alice, 'POST', `/api/v1/uploads/${uploadId}/complete`);
  check('upload complete records result', complete.status === 200 && complete.json.run_id === 'api-smoke-upload', JSON.stringify(complete.json).slice(0, 120));
  const resultId = complete.json.id;

  const detail = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}`);
  check('result detail readable', detail.status === 200 && detail.json.data.artifact_count === 1, JSON.stringify(detail.json?.data?.artifact_count));

  const verify = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}/verify`);
  const integrity = (verify.json?.data?.checks ?? []).find((item) => item.key === 'integrity');
  check('evidence recomputes sha256 on server', integrity?.status === 'pass', JSON.stringify(integrity));
  const sourceCheck = (verify.json?.data?.checks ?? []).find((item) => item.key === 'source');
  const standardCheck = (verify.json?.data?.checks ?? []).find((item) => item.key === 'standard');
  check('source is never a constant pass', sourceCheck?.status === 'insufficient', JSON.stringify(sourceCheck));
  check('self-reported acceptance is not a pass', standardCheck?.status === 'insufficient', JSON.stringify(standardCheck));
  check('verification keeps a timestamp', typeof verify.json?.data?.verified_at === 'string' && verify.json.data.verified_at.length > 0, JSON.stringify(verify.json?.data?.verified_at));

  const artifact = await fetch(`${BASE}/api/v1/results/${encodeURIComponent(resultId)}/artifacts/0`, { headers: { cookie: alice } });
  const artifactText = await artifact.text();
  check('artifact download matches content', artifact.status === 200 && artifactText === content, `${artifactText.length} bytes`);

  const privateDecision = await call(alice, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/decision`, { decision: 'accepted', note: 'self decision must fail' });
  check('self decision by uploader rejected (403)', privateDecision.status === 403, `${privateDecision.status} ${privateDecision.json?.error?.code ?? ''}`);
  const shareBeforeDecision = await call(alice, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/share`, { visibility: 'team' });
  check('share to team before decision ok', shareBeforeDecision.status === 200, String(shareBeforeDecision.status));
  const selfDecisionAfterShare = await call(alice, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/decision`, { decision: 'accepted', note: 'self review forbidden even in team' });
  check('self decision still forbidden after team share', selfDecisionAfterShare.status === 403 && selfDecisionAfterShare.json?.error?.code === 'SELF_DECISION_FORBIDDEN', `${selfDecisionAfterShare.status} ${selfDecisionAfterShare.json?.error?.code ?? ''}`);
  // 交付人不能自审自批：由同团队的 Bob 做出接受决定，且通过前必须逐项确认清单。
  const unconfirmed = await call(bob, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/decision`, { decision: 'accepted', note: 'no checklist confirmed' });
  check('accept without checklist confirmation rejected (409)', unconfirmed.status === 409 && unconfirmed.json?.error?.code === 'CHECKLIST_NOT_CONFIRMED', `${unconfirmed.status} ${unconfirmed.json?.error?.code ?? ''}`);
  const decision = await call(bob, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/decision`, { decision: 'accepted', note: 'bob teammate accepted', checklist_confirmed: true });
  const verifyAfter = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}/verify`);
  const decisionCheck = (verifyAfter.json?.data?.checks ?? []).find((item) => item.key === 'decision');
  check('decision persists into evidence', decision.status === 200 && decisionCheck?.status === 'pass', JSON.stringify(decisionCheck));
  check('decision is bound to result version', Boolean(decision.json?.data?.result_version) && decision.json.data.result_version === verifyAfter.json?.data?.result_version, `${decision.json?.data?.result_version?.slice(0, 12)} / ${verifyAfter.json?.data?.result_version?.slice(0, 12)}`);

  // 同一 run_id 重传新产物：版本必须变化，旧接受不能自动继承。
  const v2Content = '# API smoke 产物 v2\n\n这是第二版。\n';
  const v2Init = await call(alice, 'POST', '/api/v1/uploads/init', {
    run_id: 'api-smoke-upload',
    task: 'API 冒烟：重传第二版',
    agent: 'codex',
    summary: '验证版本绑定',
    visibility: 'private',
    acceptance: { status: 'pass', checklist: ['v2'] },
    files: [{ path: 'note.md', size: Buffer.byteLength(v2Content), sha256: sha256(v2Content), mime: 'text/markdown' }],
  });
  check('same run reupload init', v2Init.status === 201, JSON.stringify(v2Init.json).slice(0, 100));
  const v2Chunk = await fetch(`${BASE}/api/v1/uploads/${v2Init.json.upload_id}/files/f0`, {
    method: 'PUT',
    headers: { cookie: alice, 'x-system8-request': '1', 'content-type': 'application/octet-stream' },
    body: Buffer.from(v2Content),
  });
  check('same run reupload chunk', v2Chunk.status === 200, String(v2Chunk.status));
  const v2Complete = await call(alice, 'POST', `/api/v1/uploads/${v2Init.json.upload_id}/complete`);
  const v2Detail = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}`);
  const v2Verify = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}/verify`);
  const v2Decision = (v2Verify.json?.data?.checks ?? []).find((item) => item.key === 'decision');
  check('new version does not inherit old acceptance', v2Complete.status === 200 && v2Detail.json?.data?.decision === null && v2Decision?.status === 'not_run', JSON.stringify(v2Decision));
  check('old acceptance retained as history', (v2Detail.json?.data?.decision_history ?? []).some((row) => row.decision === 'accepted' && row.result_version !== v2Detail.json.data.version), 'history kept');
  check('result version changes when artifact changes', Boolean(v2Detail.json?.data?.version) && v2Detail.json.data.version !== verifyAfter.json?.data?.result_version, `${verifyAfter.json?.data?.result_version?.slice(0, 12)} -> ${v2Detail.json?.data?.version?.slice(0, 12)}`);

  // verify 四态：fail/insufficient/not_run 必须来自实际字段，缺失不能空过。
  const { recordResult } = await import('../src/store.mjs');
  const verifyPerson = { id: 'alice', name: 'Alice', team: 'content' };
  const verifyPayload = (runId, overrides = {}) => ({
    run_id: runId,
    person_id: 'alice',
    person_name: 'Alice',
    team: 'content',
    task: 'verify status fixture',
    agent: 'api-v1',
    summary: '',
    capability_pack: 'solo-to-team@0.2.0',
    artifacts: [],
    acceptance: { status: 'pass', checklist: [] },
    visibility: 'private',
    notes: '',
    finished_at: new Date().toISOString(),
    ...overrides,
  });
  recordResult(verifyPerson, verifyPayload('verify-source-fail', { person_id: 'bob' }));
  recordResult(verifyPerson, verifyPayload('verify-source-missing', { person_id: undefined }));
  recordResult(verifyPerson, verifyPayload('verify-standard-fail', { acceptance: { status: 'fail', checklist: [] } }));
  recordResult(verifyPerson, verifyPayload('verify-standard-missing', { acceptance: undefined }));
  async function verifyCheckFor(runId, key) {
    const response = await call(alice, 'GET', `/api/v1/results/${encodeURIComponent(`alice:${runId}`)}/verify`);
    return (response.json?.data?.checks ?? []).find((item) => item.key === key);
  }
  check('source status becomes fail when declared identity differs', (await verifyCheckFor('verify-source-fail', 'source'))?.status === 'fail');
  check('source status becomes fail when identity is missing', (await verifyCheckFor('verify-source-missing', 'source'))?.status === 'fail');
  check('standard status becomes fail when self-report fails', (await verifyCheckFor('verify-standard-fail', 'standard'))?.status === 'fail');
  check('standard status is not_run when self-report is missing', (await verifyCheckFor('verify-standard-missing', 'standard'))?.status === 'not_run');

  const share = await call(alice, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/share`, { visibility: 'team' });
  check('share scope changes', share.status === 200 && share.json.data.visibility === 'team', JSON.stringify(share.json));

  // 负向：bob 同团队可以看到 team 结果，但看不到 alice 私有记忆与私有交付。
  const bobPrivate = await call(bob, 'GET', '/api/v1/results/alice%3Ademo-001');
  check('private result hidden from teammate', bobPrivate.status === 404, String(bobPrivate.status));
  const bobMemory = await call(bob, 'GET', '/api/v1/memory/smoke-key');
  check('memory key is per-person', bobMemory.status === 404, `${bobMemory.status}`);
  const bobOverview = await call(bob, 'GET', '/api/v1/overview');
  check('bob overview does not leak alice memory', bobOverview.status === 200 && bobOverview.json.data.identity.id === 'bob', JSON.stringify(bobOverview.json?.data?.identity));

  const carol = await login(demoToken('carol'));
  const carolTeamResult = await call(carol, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}`);
  check('team-shared result hidden from other team', carolTeamResult.status === 404, String(carolTeamResult.status));

  // 负向：同团队可读，但共享范围只能由交付人改。
  const bobShare = await call(bob, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/share`, { visibility: 'team' });
  check('non-owner cannot change share scope', bobShare.status === 403 && bobShare.json?.error?.code === 'SHARE_NOT_OWNER', JSON.stringify(bobShare.json?.error));

  const shareCompany = await call(alice, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/share`, { visibility: 'company' });
  check('company share persists', shareCompany.status === 200 && shareCompany.json.data.visibility === 'company', JSON.stringify(shareCompany.json?.data));
  const carolCompany = await call(carol, 'GET', `/api/v1/results/${encodeURIComponent(resultId)}`);
  check('company result visible across teams', carolCompany.status === 200, String(carolCompany.status));
  const carolDecision = await call(carol, 'POST', `/api/v1/results/${encodeURIComponent(resultId)}/decision`, { decision: 'accepted' });
  check('non-owner non-team decision rejected', carolDecision.status === 403 && carolDecision.json?.error?.code === 'DECISION_NOT_ALLOWED', JSON.stringify(carolDecision.json?.error));

  // 负向：Token 的 scope 小于接口要求时，后端必须 403。
  const limitedIssue = await call(alice, 'POST', '/api/v1/tokens', { label: 'limited-scope', scopes: ['memory:read'], ttl_days: 1 });
  const limitedToken = limitedIssue.json?.data?.token;
  const limitedCookie = await login(limitedToken);
  const limitedRead = await call(limitedCookie, 'GET', '/api/v1/memory');
  check('limited token can use granted scope', limitedRead.status === 200, String(limitedRead.status));
  const limitedWrite = await call(limitedCookie, 'PUT', '/api/v1/memory/scope-probe', { value: 'blocked' });
  check('limited token denied missing scope', limitedWrite.status === 403 && limitedWrite.json?.error?.code === 'SCOPE_DENIED', JSON.stringify(limitedWrite.json?.error));
  const limitedResults = await call(limitedCookie, 'GET', '/api/v1/results');
  check('limited token denied result read', limitedResults.status === 403 && limitedResults.json?.error?.code === 'SCOPE_DENIED', JSON.stringify(limitedResults.json?.error));
  const limitedCaps = await call(limitedCookie, 'GET', '/api/v1/capabilities');
  check('limited token denied skill read', limitedCaps.status === 403 && limitedCaps.json?.error?.code === 'SCOPE_DENIED', JSON.stringify(limitedCaps.json?.error));
  const limitedOverview = await call(limitedCookie, 'GET', '/api/v1/overview');
  check('limited token denied overview', limitedOverview.status === 403, String(limitedOverview.status));
  const limitedTokens = await call(limitedCookie, 'GET', '/api/v1/tokens');
  check('limited token denied token list', limitedTokens.status === 403 && limitedTokens.json?.error?.code === 'TOKEN_ADMIN_SCOPE_REQUIRED', JSON.stringify(limitedTokens.json?.error));
  const limitedIssueEscalation = await call(limitedCookie, 'POST', '/api/v1/tokens', {
    label: 'must-not-exist',
    scopes: ['memory:read', 'result:read', 'result:sync'],
    ttl_days: 1,
  });
  check('limited token cannot mint higher scope token', limitedIssueEscalation.status === 403 && limitedIssueEscalation.json?.error?.code === 'TOKEN_ADMIN_SCOPE_REQUIRED', JSON.stringify(limitedIssueEscalation.json?.error));
  const duplicateScopes = await call(alice, 'POST', '/api/v1/tokens', { label: 'duplicate', scopes: ['memory:read', 'memory:read'], ttl_days: 1 });
  check('duplicate scopes rejected', duplicateScopes.status === 400 && duplicateScopes.json?.error?.code === 'SCOPES_INVALID', JSON.stringify(duplicateScopes.json?.error));
  const unknownScope = await call(alice, 'POST', '/api/v1/tokens', { label: 'unknown', scopes: ['unknown:scope'], ttl_days: 1 });
  check('unknown scope rejected', unknownScope.status === 400 && unknownScope.json?.error?.code === 'UNKNOWN_SCOPE', JSON.stringify(unknownScope.json?.error));
  const emptyScopes = await call(alice, 'POST', '/api/v1/tokens', { label: 'empty', scopes: [], ttl_days: 1 });
  check('empty scopes rejected', emptyScopes.status === 400 && emptyScopes.json?.error?.code === 'SCOPES_INVALID', JSON.stringify(emptyScopes.json?.error));

  // 负向：会话有效期内 Token 被撤销，下一次请求立即 401。
  const revokeIssue = await call(alice, 'POST', '/api/v1/tokens', { label: 'revoke-mid-session', scopes: ['result:read'], ttl_days: 1 });
  const revokeCookie = await login(revokeIssue.json.data.token);
  const beforeRevoke = await call(revokeCookie, 'GET', '/api/v1/session');
  check('session works before token revoke', beforeRevoke.status === 200, String(beforeRevoke.status));
  await call(alice, 'POST', `/api/v1/tokens/${revokeIssue.json.data.id}/revoke`);
  const afterRevoke = await call(revokeCookie, 'GET', '/api/v1/session');
  check('session dies immediately after token revoke', afterRevoke.status === 401, String(afterRevoke.status));

  const tokenIssue = await call(alice, 'POST', '/api/v1/tokens', { label: 'smoke-agent', scopes: ['memory:read', 'result:read'], ttl_days: 1 });
  check('token issuance returns raw token once', tokenIssue.status === 201 && /^cc_[0-9a-f]{64}$/.test(tokenIssue.json.data.token), `status=${tokenIssue.status} id=${tokenIssue.json?.data?.id ?? ''}`);
  const issuedId = tokenIssue.json.data.id;
  const tokenList = await call(alice, 'GET', '/api/v1/tokens');
  check('issued token listed without secret', (tokenList.json?.data?.items ?? []).some((item) => item.id === issuedId) && !JSON.stringify(tokenList.json).includes(tokenIssue.json.data.token), 'list ok');
  const revoke = await call(alice, 'POST', `/api/v1/tokens/${issuedId}/revoke`);
  check('token revoke persists', revoke.status === 200 && Boolean(revoke.json.data.revoked_at), JSON.stringify(revoke.json?.data));

  const badLogin = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token: 'not-a-token' }),
  });
  check('invalid token rejected', badLogin.status === 401, String(badLogin.status));

  const agent = await call(alice, 'GET', '/api/v1/agent');
  check('agent page lists real tools + scopes', agent.status === 200 && agent.json.data.tools.length >= 9, `${agent.json?.data?.tools?.length} tools`);
  const diag = await call(alice, 'POST', '/api/v1/agent/diagnostics', {});
  check('anonymous MCP probe sees 401', diag.json?.data?.auth_enforced === true, JSON.stringify(diag.json?.data));
} catch (error) {
  console.error('API SMOKE ERROR', error);
  console.error(logs);
  process.exitCode = 1;
} finally {
  server.kill();
  await new Promise((resolve) => server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

const failed = results.filter((item) => !item.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => `${item.name} (${item.detail})`).join(' | '));
  process.exitCode = 1;
}
