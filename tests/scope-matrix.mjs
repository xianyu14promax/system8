import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8796;
const BASE = `http://127.0.0.1:${PORT}`;
const checks = [];

function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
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
  const setCookie = response.headers.get('set-cookie');
  if (!response.ok || !setCookie) throw new Error(`login failed: ${response.status}`);
  return setCookie.split(';')[0];
}

async function call(cookie, method, pathname, body) {
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      'x-system8-request': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

// 每个受保护路由在这个矩阵里至少有一条记录。
const routes = [
  ['GET', '/api/v1/session'],
  ['GET', '/api/v1/sessions'],
  ['DELETE', '/api/v1/sessions/s1'],
  ['GET', '/api/v1/overview'],
  ['GET', '/api/v1/capabilities'],
  ['GET', '/api/v1/capabilities/solo-to-team'],
  ['GET', '/api/v1/capabilities/solo-to-team/skills/x'],
  ['POST', '/api/v1/capabilities/solo-to-team/acquire'],
  ['DELETE', '/api/v1/capabilities/solo-to-team/acquire'],
  ['GET', '/api/v1/skills'],
  ['GET', '/api/v1/standards'],
  ['GET', '/api/v1/knowledge/collections'],
  ['GET', '/api/v1/knowledge/documents'],
  ['GET', '/api/v1/knowledge/search?q=x'],
  ['GET', '/api/v1/knowledge/documents/doc-1'],
  ['GET', '/api/v1/memory'],
  ['PUT', '/api/v1/memory/scope-matrix', { value: 'ok' }],
  ['DELETE', '/api/v1/memory/scope-matrix'],
  ['GET', '/api/v1/results'],
  ['GET', '/api/v1/results/r1'],
  ['GET', '/api/v1/results/r1/verify'],
  ['GET', '/api/v1/results/r1/artifacts/0'],
  ['POST', '/api/v1/results/r1/decision', { decision: 'pending' }],
  ['POST', '/api/v1/results/r1/share', { visibility: 'private' }],
  ['GET', '/api/v1/experiences'],
  ['POST', '/api/v1/results/r1/experience', { title: 'x', lesson: 'y' }],
  ['POST', '/api/v1/uploads/init', { run_id: 'scope-matrix', files: [{ path: 'a.md', size: 0 }] }],
  ['PUT', '/api/v1/uploads/u1/files/f1?offset=0'],
  ['GET', '/api/v1/uploads/u1'],
  ['POST', '/api/v1/uploads/u1/complete'],
  ['GET', '/api/v1/tokens'],
  ['POST', '/api/v1/tokens', { label: 'scope-matrix', scopes: ['memory:read'], ttl_days: 1 }],
  ['POST', '/api/v1/tokens/t1/revoke'],
  ['GET', '/api/v1/access-scope'],
  ['GET', '/api/v1/audit'],
  ['GET', '/api/v1/agent'],
  ['POST', '/api/v1/agent/diagnostics', {}],
  ['GET', '/api/v1/meta'],
];

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT), CAPCLOUD_LOGIN_LIMIT: '100', NODE_OPTIONS: '--max-old-space-size=512' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
server.stderr.on('data', (chunk) => { logs += chunk.toString(); });

let limitedCookie;
try {
  await waitHealth();
  const fullCookie = await login(demoToken('alice'));
  const issued = await call(fullCookie, 'POST', '/api/v1/tokens', {
    label: 'scope-matrix-limited',
    scopes: ['memory:read'],
    ttl_days: 1,
  });
  if (issued.status !== 201 || !issued.json?.data?.token) throw new Error(`limited token issue failed: ${issued.status}`);
  limitedCookie = await login(issued.json.data.token);

  for (const [method, pathname, body] of routes) {
    const noCookie = await call(null, method, pathname, body);
    check(`no cookie 401 ${method} ${pathname}`, noCookie.status === 401, String(noCookie.status));
  }

  for (const [method, pathname, body] of routes) {
    const expectedOpen = pathname === '/api/v1/session' || pathname === '/api/v1/meta';
    const limited = await call(limitedCookie, method, pathname, body);
    const expected = expectedOpen ? 200 : (pathname === '/api/v1/memory' ? 200 : 403);
    check(`limited scope ${expected} ${method} ${pathname}`, limited.status === expected, `status=${limited.status}`);
  }

  for (const [method, pathname, body] of routes) {
    if (pathname === '/api/v1/session' || pathname === '/api/v1/meta') continue;
    const full = await call(fullCookie, method, pathname, body);
    check(`full token not 403 ${method} ${pathname}`, full.status !== 403, `status=${full.status}`);
  }

  // 4 条不显式声明 Scope 的身份例外：只处理当前身份/当前会话，不读写业务资源。
  const noTokenLogin = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: '{}',
  });
  check('POST /session without token rejected', noTokenLogin.status === 400, String(noTokenLogin.status));
  check('GET /session without cookie rejected', (await call(null, 'GET', '/api/v1/session')).status === 401);
  check('DELETE /session without cookie rejected', (await call(null, 'DELETE', '/api/v1/session')).status === 401);
  check('GET /meta without cookie rejected', (await call(null, 'GET', '/api/v1/meta')).status === 401);
  const metaLimited = await call(limitedCookie, 'GET', '/api/v1/meta');
  check('GET /meta exposes only current token scopes', metaLimited.status === 200 && JSON.stringify(metaLimited.json?.data?.scopes) === JSON.stringify(['memory:read']), JSON.stringify(metaLimited.json?.data?.scopes));
  const limitedSession = await call(limitedCookie, 'GET', '/api/v1/session');
  check('GET /session limited token allowed (self only)', limitedSession.status === 200 && JSON.stringify(limitedSession.json?.data?.identity?.scopes) === JSON.stringify(['memory:read']), JSON.stringify(limitedSession.json?.data?.identity?.scopes));
  const limitedSecondCookie = await login(issued.json.data.token);
  const loginBody = await (await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token: issued.json.data.token }),
  })).json();
  check('POST /session valid limited token allowed', Boolean(limitedSecondCookie) && JSON.stringify(loginBody?.data?.identity?.scopes) === JSON.stringify(['memory:read']), JSON.stringify(loginBody?.data?.identity?.scopes));
  check('DELETE /session limited token allowed (self only)', (await call(limitedCookie, 'DELETE', '/api/v1/session')).status === 200);

  // 资源级隔离：私有结果、团队共享、跨 Team、撤销后的 Cookie。
  const crossInit = await call(fullCookie, 'POST', '/api/v1/uploads/init', {
    run_id: 'scope-cross',
    task: 'scope cross-user check',
    agent: 'scope-matrix',
    visibility: 'private',
    files: [{ path: 'a.md', size: 0 }],
  });
  const crossId = crossInit.json?.upload_id;
  const crossComplete = await call(fullCookie, 'POST', `/api/v1/uploads/${crossId}/complete`);
  const resultId = crossComplete.json?.id;
  check('cross-user fixture result created', crossInit.status === 201 && crossComplete.status === 200 && Boolean(resultId), `init=${crossInit.status} complete=${crossComplete.status}`);
  const bobCookie = await login(demoToken('bob'));
  const carolCookie = await login(demoToken('carol'));
  const bobPrivate = await call(bobCookie, 'GET', `/api/v1/results/${resultId}`);
  check('cross-user private result hidden', bobPrivate.status === 404, `status=${bobPrivate.status}`);
  await call(fullCookie, 'POST', `/api/v1/results/${resultId}/share`, { visibility: 'team' });
  const bobTeam = await call(bobCookie, 'GET', `/api/v1/results/${resultId}`);
  const carolTeam = await call(carolCookie, 'GET', `/api/v1/results/${resultId}`);
  check('same-team result visible', bobTeam.status === 200, `status=${bobTeam.status}`);
  check('cross-team result hidden', carolTeam.status === 404, `status=${carolTeam.status}`);

  const revoked = await call(fullCookie, 'POST', '/api/v1/tokens', {
    label: 'scope-revoked',
    scopes: ['result:read'],
    ttl_days: 1,
  });
  const revokedCookie = await login(revoked.json?.data?.token);
  await call(fullCookie, 'POST', `/api/v1/tokens/${revoked.json?.data?.id}/revoke`);
  const afterRevoke = await call(revokedCookie, 'GET', '/api/v1/results');
  check('revoked token cookie dies immediately', afterRevoke.status === 401, `status=${afterRevoke.status}`);
} catch (error) {
  console.error('SCOPE MATRIX ERROR', error.message);
  console.error(logs.slice(-2000));
  process.exitCode = 1;
} finally {
  server.kill();
  await new Promise((resolve) => server.once('exit', resolve));
}

const failed = checks.filter((item) => !item.pass);
console.log(JSON.stringify({ passed: checks.length - failed.length, total: checks.length, failed }, null, 2));
if (failed.length) process.exitCode = 1;
