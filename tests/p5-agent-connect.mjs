import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';

/**
 * P5.1 Agent 连接：真实 REST + 真实 MCP 调用 + 临时 HOME 下的真实配置读写。
 * 绝不触碰用户真实 ~/.claude.json 等文件。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8794;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 's8-p51-home-'));

function seedHome() {
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.hermes'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({
    mcpServers: { 'user-owned': { command: 'npx', args: ['user-server'] } },
    projects: { 'd:/work': { allowedTools: [] } },
  }, null, 2));
  fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), '[model_providers.custom]\nname = "custom"\n');
  fs.writeFileSync(path.join(fakeHome, '.hermes', 'config.yaml'), 'custom_providers:\n- name: deepseek\n  base_url: https://api.deepseek.com\n');
  fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({ provider: { demo: { name: 'demo' } } }, null, 2));
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: {} }, null, 2));
}
seedHome();

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
const original = {
  claude: sha(path.join(fakeHome, '.claude.json')),
  codex: sha(path.join(fakeHome, '.codex', 'config.toml')),
  hermes: sha(path.join(fakeHome, '.hermes', 'config.yaml')),
};

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    CAPCLOUD_DATA_DIR: tmp,
    CAPCLOUD_PORT: String(PORT),
    CAPCLOUD_HOME_DIR: fakeHome,
    NODE_OPTIONS: '--max-old-space-size=512',
  },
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
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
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

try {
  await waitHealth();
  const cookie = await login(demoToken('carol'));

  const list = await call(cookie, 'GET', '/api/v1/agent-clients');
  check('GET /agent-clients 200', list.status === 200, `status=${list.status}`);
  const envPersist = await call(cookie, 'POST', '/api/v1/agent-clients/token-env', { token: demoToken('carol') });
  check('本机环境变量持久化接口可用', envPersist.status === 200 && envPersist.json?.data?.persisted === true && envPersist.json?.data?.env_var === 'SYSTEM8_TOKEN', JSON.stringify(envPersist.json ?? {}));
  check('持久化响应不回显明文 Token', !JSON.stringify(envPersist.json ?? {}).includes(demoToken('carol')));
  const envWrongPerson = await call(cookie, 'POST', '/api/v1/agent-clients/token-env', { token: demoToken('alice') });
  check('不能持久化别人的 Token', envWrongPerson.status === 403 && envWrongPerson.json?.error?.code === 'TOKEN_IDENTITY_MISMATCH', `${envWrongPerson.status} ${envWrongPerson.json?.error?.code}`);
  const items = list.json?.data?.items ?? [];
  check('五个客户端适配器', items.length === 5, `got ${items.length}`);
  const byKey = Object.fromEntries(items.map((item) => [item.key, item]));
  check('本机 Claude Code 已安装', byKey['claude-code']?.installed === true, byKey['claude-code']?.version);
  check('配置目录来自临时 HOME', byKey['claude-code']?.config_path.startsWith(fakeHome), byKey['claude-code']?.config_path);
  check('未写入时状态为已安装未连接', byKey['claude-code']?.status === 'installed', byKey['claude-code']?.status);

  const preview = await call(cookie, 'GET', '/api/v1/agent-clients/claude-code');
  check('preview 200', preview.status === 200);
  const diff = preview.json?.data?.preview?.diff ?? [];
  const diffText = diff.map((row) => `${row.type}:${row.text}`).join('\n');
  check('diff 含 system8 条目', diffText.includes('"system8"') && diffText.includes('mcpServers'), diffText.slice(0, 120));
  check('diff 不含明文 token', !/cc_[A-Za-z0-9]{8,}/.test(diffText));
  check('diff 使用环境变量占位', diffText.includes('${SYSTEM8_TOKEN}'));

  const noConfirm = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/connect', {});
  check('未确认写入被拒绝 400', noConfirm.status === 400, noConfirm.json?.error?.code);

  const connected = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/connect', { confirm: true });
  check('确认写入 201', connected.status === 201, connected.json?.error?.code ?? '');
  const claudeFile = path.join(fakeHome, '.claude.json');
  const claudeJson = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  check('system8 条目已写入', Boolean(claudeJson.mcpServers?.system8), JSON.stringify(claudeJson.mcpServers?.system8 ?? {}));
  check('用户原有 MCP 保留', Boolean(claudeJson.mcpServers?.['user-owned']));
  check('projects 等其他键保留', Boolean(claudeJson.projects?.['d:/work']));
  check('备份文件已生成', Boolean(connected.json?.data?.backup_path) && fs.existsSync(connected.json.data.backup_path));

  const afterConnect = await call(cookie, 'GET', '/api/v1/agent-clients/claude-code');
  check('记录状态为已配置', afterConnect.json?.data?.connection?.status === 'configured', afterConnect.json?.data?.connection?.status);

  const noAuth = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/verify', { token: demoToken('carol') });
  check('未授权时后端拒绝 MCP 验证', noAuth.status === 403 && noAuth.json?.error?.code === 'AGENT_NOT_AUTHORIZED',
    `${noAuth.status} ${noAuth.json?.error?.code}`);
  const granted = await call(cookie, 'PUT', '/api/v1/agent-clients/claude-code/authorization', {
    scopes: ['agent:connect', 'agent:verify', 'agent:readback', 'agent:collaborate'],
    data_scopes: ['knowledge:company'],
    capabilities: ['solo-to-team'],
    budget_cents: 0,
    can_delegate: true,
    valid_until: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  check('授权写入 200 且为 active', granted.status === 200 && granted.json?.data?.state === 'active', `${granted.status} ${granted.json?.data?.state}`);
  check('授权包含四项操作权限', (granted.json?.data?.scopes ?? []).length === 4, JSON.stringify(granted.json?.data?.scopes));

  // 真实 MCP 工具：authorization_check 必须返回 active + allowed，并明确声明客户端身份未验证
  {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const mcp = new Client({ name: 'p5-auth-check', version: '1.0.0' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: { token: async () => demoToken('carol') } }));
    const result = await mcp.callTool({ name: 'authorization_check', arguments: { client_key: 'claude-code', scope: 'agent:verify', capability: 'solo-to-team' } });
    const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const body = JSON.parse(text);
    check('MCP authorization_check 允许已授权客户端', body.allowed === true && body.state === 'active', JSON.stringify(body));
    check('authorization_check 不冒充客户端身份', body.client_identity_verified === false && body.identity === 'person-token', `${body.identity}/${body.client_identity_verified}`);
    await mcp.close();
  }

  const verify = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/verify', { token: demoToken('carol') });
  check('真实 MCP 握手成功', verify.status === 200 && verify.json?.data?.ok === true, verify.json?.data?.error ?? '');
  check('whoami 返回本人', verify.json?.data?.identity?.id === 'carol', verify.json?.data?.identity?.id);
  check('工具数 >= 10', (verify.json?.data?.tool_count ?? 0) >= 10, String(verify.json?.data?.tool_count));
  check('MCP 暴露 authorization_check', (verify.json?.data?.tools ?? []).includes('authorization_check'), JSON.stringify((verify.json?.data?.tools ?? []).slice(-4)));
  const caps = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/capabilities/probe', { token: demoToken('carol') });
  check('真实 MCP skill_list 取到能力包', caps.status === 200 && caps.json?.data?.ok === true && (caps.json?.data?.count ?? 0) > 0,
    `${caps.status} count=${caps.json?.data?.count}`);
  check('能力包状态区分获取与安装', caps.json?.data?.install_state === 'acquired_via_mcp' && caps.json?.data?.client_install_state === 'not_installed' && caps.json?.data?.load_state === 'unverified',
    `${caps.json?.data?.install_state}/${caps.json?.data?.client_install_state}/${caps.json?.data?.load_state}`);
  const afterVerify = await call(cookie, 'GET', '/api/v1/agent-clients');
  check('验证结果落库并持久化', afterVerify.json?.data?.items?.find((item) => item.key === 'claude-code')?.status === 'verified',
    afterVerify.json?.data?.items?.find((item) => item.key === 'claude-code')?.status);

  const badVerify = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/verify', { token: 'cc_invalid_token_for_test' });
  check('错误 token 握手失败且不显示成功', badVerify.status === 200 && badVerify.json?.data?.ok === false, String(badVerify.json?.data?.ok));

  const readback = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/readback', { token: demoToken('carol') });
  check('真实客户端回读成功', readback.status === 200 && readback.json?.data?.ok === true,
    `${readback.json?.data?.recognized} ${String(readback.json?.data?.detail ?? '').slice(0, 200)}`);
  check('回读输出不含明文 token', !String(readback.json?.data?.detail ?? '').includes(demoToken('carol')));

  // P1-09：条目地址被篡改、把正确地址藏在 Note 里，不能靠字符串包含绕过；必须在注入 Token 前拒绝。
  const connectedText = fs.readFileSync(claudeFile, 'utf8');
  const tampered = JSON.parse(connectedText);
  const goodEntry = JSON.parse(JSON.stringify(tampered.mcpServers.system8));
  tampered.mcpServers.system8.url = 'http://127.0.0.1:8799/mcp';
  tampered.mcpServers.system8.headers.Note = `${BASE}/mcp`;
  fs.writeFileSync(claudeFile, `${JSON.stringify(tampered, null, 2)}\n`);
  const blockedReadback = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/readback', { token: demoToken('carol') });
  check('篡改地址的回读被结构化校验拒绝', blockedReadback.status === 200 && blockedReadback.json?.data?.ok === false && blockedReadback.json?.data?.blocked === true,
    String(blockedReadback.json?.data?.detail ?? '').slice(0, 160));
  fs.writeFileSync(claudeFile, connectedText);

  // P1-02：外部删条目后重新 connect，不得把旧 verify_ok 带回成 verified。
  const deleted = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  delete deleted.mcpServers.system8;
  fs.writeFileSync(claudeFile, `${JSON.stringify(deleted, null, 2)}\n`);
  const afterDelete = await call(cookie, 'GET', '/api/v1/agent-clients?force=1');
  check('删除条目后不再已验证', afterDelete.json?.data?.items?.find((item) => item.key === 'claude-code')?.status !== 'verified',
    afterDelete.json?.data?.items?.find((item) => item.key === 'claude-code')?.status);
  const reconnect = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/connect', { confirm: true });
  check('重新连接 201', reconnect.status === 201);
  const afterReconnect = await call(cookie, 'GET', '/api/v1/agent-clients?force=1');
  const reconnectItem = afterReconnect.json?.data?.items?.find((item) => item.key === 'claude-code');
  check('重连后不继承旧验证状态', reconnectItem?.status !== 'verified' && reconnectItem?.connection?.verify_ok === false,
    `${reconnectItem?.status} verify_ok=${reconnectItem?.connection?.verify_ok}`);

  const codex = await call(cookie, 'POST', '/api/v1/agent-clients/codex/connect', { confirm: true });
  check('Codex 写入 201', codex.status === 201);
  const codexText = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8');
  check('Codex TOML 含 mcp_servers.system8', codexText.includes('[mcp_servers.system8]'));
  check('Codex 原有 model_providers 保留', codexText.includes('[model_providers.custom]'));
  const codexReadback = await call(cookie, 'POST', '/api/v1/agent-clients/codex/readback', { token: demoToken('carol') });
  check('Codex 未授权回读被拒绝', codexReadback.status === 403, String(codexReadback.status));
  await call(cookie, 'PUT', '/api/v1/agent-clients/codex/authorization', {
    scopes: ['agent:connect', 'agent:verify', 'agent:readback'], data_scopes: ['knowledge:company'], capabilities: [], budget_cents: 0, can_delegate: false,
  });
  const codexReadback2 = await call(cookie, 'POST', '/api/v1/agent-clients/codex/readback', { token: demoToken('carol') });
  check('Codex 客户端回读识别配置', codexReadback2.json?.data?.recognized === true,
    String(codexReadback2.json?.data?.detail ?? '').slice(0, 160));

  const hermes = await call(cookie, 'POST', '/api/v1/agent-clients/hermes/connect', { confirm: true });
  check('Hermes 写入 201', hermes.status === 201, hermes.json?.error?.code ?? '');
  const hermesText = fs.readFileSync(path.join(fakeHome, '.hermes', 'config.yaml'), 'utf8');
  check('Hermes YAML 含 mcp_servers.system8', hermesText.includes('mcp_servers:') && hermesText.includes('system8:'));
  check('Hermes 原有 custom_providers 保留', hermesText.includes('custom_providers:'));

  // 冲突保护：把 opencode 的 system8 指向别处，必须拒绝覆盖
  const opencodeFile = path.join(fakeHome, '.config', 'opencode', 'opencode.json');
  const open = JSON.parse(fs.readFileSync(opencodeFile, 'utf8'));
  open.mcp = { system8: { type: 'remote', url: 'https://other.example/mcp' } };
  fs.writeFileSync(opencodeFile, JSON.stringify(open, null, 2));
  const conflict = await call(cookie, 'POST', '/api/v1/agent-clients/opencode/connect', { confirm: true });
  check('同名外部条目冲突被拒绝 409', conflict.status === 409, `${conflict.status} ${conflict.json?.error?.code}`);
  check('冲突后文件未被改写', JSON.parse(fs.readFileSync(opencodeFile, 'utf8')).mcp.system8.url === 'https://other.example/mcp');

  const disconnect = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/disconnect', {});
  check('断开 200', disconnect.status === 200);
  const afterDisconnect = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  check('system8 条目已移除', !afterDisconnect.mcpServers?.system8);
  check('用户原有条目仍在', Boolean(afterDisconnect.mcpServers?.['user-owned']));
  const afterDiscList = await call(cookie, 'GET', '/api/v1/agent-clients');
  check('断开后状态显示已断开', afterDiscList.json?.data?.items?.find((item) => item.key === 'claude-code')?.status === 'disconnected',
    afterDiscList.json?.data?.items?.find((item) => item.key === 'claude-code')?.status);
  const forced = await call(cookie, 'GET', '/api/v1/agent-clients?force=1');
  const forcedItem = forced.json?.data?.items?.find((item) => item.key === 'claude-code');
  check('强制重扫可用且不再显示已验证', forced.status === 200 && forcedItem?.system8?.configured === false && forcedItem?.status !== 'verified',
    `${forced.status} ${forcedItem?.status}`);

  // 回滚到连接前快照（连接记录里的 backup_path 即写入前备份）
  const backup = connected.json?.data?.backup_path;
  const rollback = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/rollback', { backup_path: backup });
  check('回滚 200', rollback.status === 200, rollback.json?.error?.code ?? '');
  check('回滚后哈希等于原始文件', sha(claudeFile) === original.claude, `${sha(claudeFile)} vs ${original.claude}`);

  const revoked = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/authorization/revoke', {});
  check('撤销授权 200', revoked.status === 200 && revoked.json?.data?.state === 'revoked', revoked.json?.data?.state);
  const afterRevoke = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/verify', { token: demoToken('carol') });
  check('撤销后验证被后端拒绝', afterRevoke.status === 403 && afterRevoke.json?.error?.code === 'AGENT_NOT_AUTHORIZED', `${afterRevoke.status} ${afterRevoke.json?.error?.code}`);

  const missingConfirm = await call(cookie, 'POST', '/api/v1/agent-clients/nope/connect', { confirm: true });
  check('未知客户端 404', missingConfirm.status === 404, String(missingConfirm.status));

  const noToken = await call(cookie, 'POST', '/api/v1/agent-clients/claude-code/verify', {});
  check('缺少 token 校验 400', noToken.status === 400, noToken.json?.error?.code);
} catch (error) {
  check('测试执行未抛异常', false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  server.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.rmSync(fakeHome, { recursive: true, force: true });
  const failed = results.filter((row) => !row.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log('--- server logs ---');
    console.log(logs.slice(-4000));
    process.exitCode = 1;
  }
}
