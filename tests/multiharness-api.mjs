import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { demoToken } from './demo-people.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's8-api-test-'));
const bin = path.join(root, 'bin');
const home = path.join(root, 'home');
const workRoot = path.join(root, 'work');
for (const d of [bin, home, workRoot]) fs.mkdirSync(d, { recursive: true });
for (const name of ['claude', 'codex', 'opencode', 'hermes', 'openclaw']) {
  const bat = `@echo off\r\nif "%1"=="--version" (\r\n  echo ${name} 1.2.3\r\n  exit /b 0\r\n)\r\necho {"ok":true}\r\nexit /b 0\r\n`;
  fs.writeFileSync(path.join(bin, `${name}.cmd`), bat, 'utf8');
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ['--max-old-space-size=384', 'src/server.mjs'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    CAPCLOUD_PORT: String(PORT),
    CAPCLOUD_DATA_DIR: process.env.CAPCLOUD_DATA_DIR,
    CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
    CAPCLOUD_AGENT_WORKDIR_ROOTS: workRoot,
    CAPCLOUD_SYNC_HOME: home,
    CAPCLOUD_DEFAULT_HARNESS: 'codex',
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

async function waitHealth() {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`server did not become healthy: ${serverLog.slice(-500)}`);
}
let alice = '';
async function login() {
  const r = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token: demoToken('alice') }),
  });
  alice = r.headers.get('set-cookie')?.split(';')[0] || '';
}
async function http(method, p, body) {
  const headers = { 'x-system8-request': '1', cookie: alice };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* ignore */ }
  return { status: r.status, json };
}

try {
  await waitHealth();
  await login();
  const rt = await http('GET', '/api/v1/chat/runtime');
  const items = rt.json?.data?.items || [];
  check('runtime 接口返回 5 家引擎且字段完整', items.length === 5 && ['claude', 'codex', 'opencode', 'hermes', 'openclaw'].every((h) => items.some((i) => i.harness === h && typeof i.usable === 'boolean' && i.supports_custom === true)), JSON.stringify(items.map((i) => i.harness)));
  check('runtime 接口带 default_harness', rt.json?.data?.default_harness === 'codex', String(rt.json?.data?.default_harness));

  const created = await http('POST', '/api/v1/chat/conversations', {});
  const conv = created.json?.data;
  check('POST conversations 不传成员时按默认引擎创建单成员', created.status === 201 && conv?.members?.length === 1 && conv.members[0].kind === 'cli' && conv.members[0].harness === 'codex', JSON.stringify(created).slice(0, 260));
  const convId = conv?.id || '';
  const memberId = conv?.members?.[0]?.id || '';
  const detail = await http('GET', `/api/v1/chat/conversations/${encodeURIComponent(convId)}`);
  check('会话详情保留 claude_model_options 且新增 harness_models/default_harness', Array.isArray(detail.json?.data?.claude_model_options) && detail.json?.data?.harness_models?.codex?.supports_custom === true && detail.json?.data?.default_harness === 'codex', JSON.stringify(Object.keys(detail.json?.data || {})).slice(0, 200));

  const models = await http('GET', '/api/v1/chat/runtime/models/codex');
  check('按引擎模型接口返回 options/default/supports_custom', models.status === 200 && Array.isArray(models.json?.data?.options) && models.json?.data?.supports_custom === true, JSON.stringify(models.json).slice(0, 160));

  const patched = await http('PATCH', `/api/v1/chat/conversations/${encodeURIComponent(convId)}/members/${encodeURIComponent(memberId)}`, { model: 'foo/bar:1' });
  check('成员 PATCH model 对 Codex 放开并校验通过', patched.status === 200 && (patched.json?.data?.member?.model === 'foo/bar:1' || patched.json?.data?.model === 'foo/bar:1' || JSON.stringify(patched.json).includes('foo/bar:1')), JSON.stringify(patched).slice(0, 260));
  const badPatch = await http('PATCH', `/api/v1/chat/conversations/${encodeURIComponent(convId)}/members/${encodeURIComponent(memberId)}`, { model: 'bad model; rm' });
  check('成员 PATCH model 非法字符签名拒绝 400', badPatch.status === 400 && badPatch.json?.error?.code === 'CHAT_MODEL_INVALID', JSON.stringify(badPatch).slice(0, 200));
  const clearPatch = await http('PATCH', `/api/v1/chat/conversations/${encodeURIComponent(convId)}/members/${encodeURIComponent(memberId)}`, { model: '' });
  check('成员 PATCH model 允许清空（跟随引擎默认）', clearPatch.status === 200);

  const mcpList0 = await http('GET', '/api/v1/mcp-servers');
  const builtin = (mcpList0.json?.data?.items || []).find((i) => i.is_builtin);
  check('MCP 注册表含内置 system8 且脱敏', Boolean(builtin) && builtin.name === 'system8' && builtin.env_json === undefined, JSON.stringify(mcpList0.json).slice(0, 300));
  const createdMcp = await http('POST', '/api/v1/mcp-servers', { name: 'api-test', transport: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 'supersecret' }, enabled: true });
  check('MCP 新增成功且响应 env 脱敏不含明文', createdMcp.status === 201 && createdMcp.json?.data?.env?.TOKEN === '•••' && !JSON.stringify(createdMcp.json).includes('supersecret'), JSON.stringify(createdMcp).slice(0, 260));
  const mcpId = createdMcp.json?.data?.id || '';
  const dupMcp = await http('POST', '/api/v1/mcp-servers', { name: 'api-test', transport: 'http', url: 'https://example.invalid' });
  check('MCP 同名新增返回 409', dupMcp.status === 409, JSON.stringify(dupMcp).slice(0, 160));
  const patchMcp = await http('PATCH', `/api/v1/mcp-servers/${encodeURIComponent(mcpId)}`, { args: ['server2.js'], env: { TOKEN: '•••', NEW: 'n' } });
  check('MCP 编辑保留 ••• 旧密钥并更新字段且响应脱敏', patchMcp.status === 200 && patchMcp.json?.data?.env?.NEW === '•••' && patchMcp.json?.data?.args_json === '["server2.js"]' && !JSON.stringify(patchMcp.json).includes('supersecret'), JSON.stringify(patchMcp).slice(0, 260));
  const builtinPatch = await http('PATCH', `/api/v1/mcp-servers/${encodeURIComponent(builtin?.id || '')}`, { enabled: true });
  check('内置 MCP 不可修改返回 403', builtinPatch.status === 403, JSON.stringify(builtinPatch).slice(0, 160));
  const builtinDel = await http('DELETE', `/api/v1/mcp-servers/${encodeURIComponent(builtin?.id || '')}`);
  check('内置 MCP 不可删除返回 403', builtinDel.status === 403, JSON.stringify(builtinDel).slice(0, 160));

  const convPatch = await http('PATCH', `/api/v1/chat/conversations/${encodeURIComponent(convId)}`, { enabled_mcp_ids: [mcpId] });
  const detail2 = await http('GET', `/api/v1/chat/conversations/${encodeURIComponent(convId)}`);
  check('会话可勾选 enabled_mcp_ids 并持久化', convPatch.status === 200 && Array.isArray(detail2.json?.data?.enabled_mcp_ids) && detail2.json.data.enabled_mcp_ids.includes(mcpId), JSON.stringify(detail2.json?.data?.enabled_mcp_ids));

  const syncStatus = await http('GET', '/api/v1/sync/status');
  const engines = syncStatus.json?.data?.engines || [];
  check('同步状态返回 5 家引擎与默认勾选 mcp+skills', engines.length === 5 && syncStatus.json?.data?.default_items?.mcp === true && syncStatus.json?.data?.default_items?.skills === true && syncStatus.json?.data?.default_items?.prompt === false, JSON.stringify(syncStatus.json).slice(0, 280));
  const syncRun = await http('POST', '/api/v1/sync/run', { action: 'sync', engines: ['claude'], items: { mcp: true, skills: true } });
  const claudeFile = path.join(home, '.claude.json');
  check('同步接口写入伪造 HOME 的 .claude.json（含 api-test MCP）', syncRun.status === 200 && fs.existsSync(claudeFile) && fs.readFileSync(claudeFile, 'utf8').includes('api-test'), `${JSON.stringify(syncRun.json).slice(0, 260)} ${fs.existsSync(claudeFile) ? fs.readFileSync(claudeFile, 'utf8').slice(0, 200) : ''}`);
  const batchId = syncRun.json?.data?.batch_id || '';
  const restore = await http('POST', '/api/v1/sync/run', { action: 'restore', backup_id: batchId });
  check('同步恢复接口可用并还原（初次不存在则删除新建路径）', restore.status === 200 && restore.json?.data?.ok === true && !fs.existsSync(claudeFile), JSON.stringify(restore.json).slice(0, 260));

  const delMcp = await http('DELETE', `/api/v1/mcp-servers/${encodeURIComponent(mcpId)}`);
  check('MCP 删除自己的条目成功', delMcp.status === 200 && delMcp.json?.data?.ok === true);
} catch (error) {
  check('API 测试未抛异常', false, error?.stack || String(error));
} finally {
  try { server.kill(); } catch { /* ignore */ }
  await sleep(400);
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }, 1000);
}

console.log(`[multiharness-api] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);