import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

/**
 * 缺陷①回归：真实库的 workspace_artifact_versions 没有 run_id 列时，
 * 新建产物 / 产物改版会在写版本快照那一步 500。
 *
 * 做法：先把数据目录里的库造成“旧结构”（版本表缺 run_id），再起真实服务，
 * 迁移块必须把列补上，且新建 / 改版 / Agent 导入三条写入路径都能正常落库。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
if (!tmp) throw new Error('test bootstrap did not provide CAPCLOUD_DATA_DIR');

const dbFile = path.join(tmp, 'capcloud.db');

// 旧结构：与 run_id 出现之前的建表语句一致（id/artifact_id/workspace_id/version/content/sha256/size/source/agent/execution_id/created_at）
{
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`
    CREATE TABLE IF NOT EXISTS workspace_artifact_versions (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'user',
      agent TEXT NOT NULL DEFAULT '',
      execution_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  const columns = legacy.prepare('PRAGMA table_info(workspace_artifact_versions)').all().map((row) => row.name);
  if (columns.includes('run_id')) throw new Error('旧结构造错了：版本表不应该有 run_id');
  legacy.close();
}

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
    } catch { /* 还没起来 */ }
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

let cookie = '';
async function call(method, url, body) {
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-system8-request': '1', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch { /* 非 JSON */ }
  return { status: response.status, json };
}

const plan = [
  { id: 'step-input', title: '准备输入', kind: 'input', capability: '', runtime: '', instructions: '整理输入。', status: 'pending', depends_on: [], condition: 'always', result_id: null, note: '', x: 48, y: 26 },
  { id: 'step-compose', title: '起草简报', kind: 'compose', capability: '', runtime: '', instructions: '写 brief.md。', status: 'pending', depends_on: ['step-input'], condition: 'success', result_id: null, note: '', x: 48, y: 190 },
];

try {
  await waitHealth();
  cookie = await login(demoToken('alice'));

  /* ---------- 1. 旧库上新产物不应 500 ---------- */
  const created = await call('POST', '/api/v1/workspaces', {
    title: '缺陷①回归：旧库产物写入',
    goal: '旧库里新建产物、改版都要能落库。',
    visibility: 'private',
  });
  const wsId = created.json?.data?.id;
  check('workspace created on legacy schema', created.status === 201 && Boolean(wsId), JSON.stringify(created.json?.error));

  const addArtifact = await call('POST', `/api/v1/workspaces/${wsId}/artifacts`, { name: 'regress.md', content: '# v1\n' });
  check('new artifact survives the missing run_id column', addArtifact.status === 201,
    `${addArtifact.status} ${JSON.stringify(addArtifact.json?.error ?? '')}`);
  const artifactId = addArtifact.json?.data?.artifacts?.find((item) => item.name === 'regress.md')?.id ?? '';

  /* ---------- 2. 旧库上改版不应 500 ---------- */
  const edited = artifactId ? await call('PUT', `/api/v1/workspaces/${wsId}/artifacts/${artifactId}`, { content: '# v2\n' }) : { status: 0, json: null };
  check('artifact revision survives the missing run_id column', edited.status === 200,
    `${edited.status} ${JSON.stringify(edited.json?.error ?? '')}`);
  check('revision bumped the version number',
    edited.json?.data?.artifacts?.find((item) => item.id === artifactId)?.version === 2,
    JSON.stringify(edited.json?.data?.artifacts?.find((item) => item.id === artifactId)?.version));

  const versions = artifactId ? await call('GET', `/api/v1/workspaces/${wsId}/artifacts/${artifactId}/versions`) : { status: 0, json: null };
  const versionItems = versions.json?.data?.versions ?? [];
  check('both snapshots are readable and carry a run_id field', versions.status === 200
    && versionItems.length === 2
    && versionItems.every((item) => item.run_id === '' && item.source === 'user'),
  JSON.stringify(versionItems.map((item) => [item.version, item.source, item.run_id])));

  /* ---------- 3. 写入路径一致：Agent 导入的版本要记下产它的 run_id ---------- */
  await call('PUT', `/api/v1/workspaces/${wsId}/plan`, { steps: plan });
  const agent = await call('POST', `/api/v1/workspaces/${wsId}/agents`, {
    name: '本地生产 Agent', role: 'producer', agent_key: 'producer-local',
    agent_id: 'local-claude', runtime: 'local-claude', capabilities: [],
  });
  const agentId = agent.json?.data?.id;
  check('producer agent registered', agent.status === 201 && Boolean(agentId), JSON.stringify(agent.json?.error));
  await call('POST', `/api/v1/workspaces/${wsId}/agents/${agentId}/heartbeat`, { runtime_version: '1.2.0', host_label: 'E2E-LOCAL-PC' });
  await call('POST', `/api/v1/workspaces/${wsId}/inputs`, {
    kind: 'note', name: '客户沟通记录', content: '客户关心交付周期，希望先看一版样例。',
  });
  const prepared = await call('POST', `/api/v1/workspaces/${wsId}/prepare`, {});
  check('context prepared', prepared.status === 200 && prepared.json?.data?.status === 'ready', JSON.stringify(prepared.json?.error));

  const dispatched = await call('POST', `/api/v1/workspaces/${wsId}/dispatch`, {
    node_id: 'step-compose', agent_id: agentId, confirm_user_assent: true, note: '回归派发',
  });
  const runId = dispatched.json?.data?.run?.id ?? '';
  check('dispatch accepted', dispatched.status === 201 && Boolean(runId), JSON.stringify(dispatched.json?.error));

  const result = await call('POST', '/api/v1/results', {
    run_id: `regress-run-${Date.now().toString(36)}`,
    task: '缺陷①回归：Agent 回传产物',
    agent: 'local-claude',
    summary: 'brief.md 已产出',
    artifacts: [{ name: 'brief.md', content: '# 回归简报\n\n- 交付周期：3 个工作日\n' }],
    visibility: 'private',
  });
  const reported = await call('POST', `/api/v1/workspaces/${wsId}/runs/${runId}/report`, { result_id: result.json?.data?.id, note: '回归回传' });
  check('agent report imports the artifact without 500', reported.status === 201 || reported.status === 200,
    `${reported.status} ${JSON.stringify(reported.json?.error ?? '')}`);

  const wsNow = await call('GET', `/api/v1/workspaces/${wsId}`);
  const brief = (wsNow.json?.data?.artifacts ?? []).find((item) => item.name === 'brief.md');
  const briefVersions = brief ? await call('GET', `/api/v1/workspaces/${wsId}/artifacts/${brief.id}/versions`) : { json: null };
  const briefItems = briefVersions.json?.data?.versions ?? [];
  check('agent-produced version records the producing run_id', briefItems.length === 1
    && briefItems[0].source === 'agent'
    && briefItems[0].run_id === runId,
  JSON.stringify(briefItems.map((item) => [item.version, item.source, item.run_id, runId])));
} finally {
  server.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));

  /* ---------- 4. 迁移本身：列已经在库里，历史行都有值 ---------- */
  try {
    const migrated = new DatabaseSync(dbFile, { readOnly: true });
    const columns = migrated.prepare('PRAGMA table_info(workspace_artifact_versions)').all().map((row) => row.name);
    const nulls = migrated.prepare("SELECT COUNT(*) AS c FROM workspace_artifact_versions WHERE run_id IS NULL").get().c;
    check('migration added run_id to workspace_artifact_versions', columns.includes('run_id'), columns.join(','));
    check('no version row left with a null run_id', Number(nulls) === 0, String(nulls));
    migrated.close();
  } catch (err) {
    check('migration added run_id to workspace_artifact_versions', false, err.message);
  }

  const failures = results.filter((item) => !item.pass);
  console.log(`\n${results.length} checks, ${results.length - failures.length} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log('--- server logs (tail) ---');
    console.log(logs.split('\n').slice(-40).join('\n'));
  }
  process.exitCode = failures.length === 0 ? 0 : 1;
}
