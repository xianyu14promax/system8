import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { demoToken } from './demo-people.mjs';

const PORT = 8791;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function textOf(result) {
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

async function waitHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('server did not become healthy');
}

async function connect(token) {
  const client = new Client(
    { name: 'capcloud-smoke', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), {
    authProvider: { token: async () => token },
  }));
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  const text = textOf(result);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
server.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
server.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

try {
  await waitHealth();
  const alice = await connect(demoToken('alice'));
  const bob = await connect(demoToken('bob'));
  const carol = await connect(demoToken('carol'));

  const who = await call(alice, 'whoami');
  check('alice identity', who.id === 'alice' && who.team === 'content', JSON.stringify(who));

  await call(alice, 'memory_write', { key: 'preferred_tone', value: '直接，先结论后证据' });
  const memory = await call(alice, 'memory_read', { key: 'preferred_tone' });
  check('alice memory write/read', memory?.key === 'preferred_tone', JSON.stringify(memory));

  const bobMemory = await call(bob, 'memory_read', { key: 'preferred_tone' });
  check('bob cannot read alice memory', bobMemory === null || Object.keys(bobMemory ?? {}).length === 0, JSON.stringify(bobMemory));

  const aliceKnowledge = await call(alice, 'knowledge_search', { query: '内容团队 SOP' });
  const aliceSources = (aliceKnowledge.items ?? []).map((item) => item.source);
  check('alice sees content team SOP', aliceSources.includes('team-content/content-sop.md'), aliceSources.join(', '));
  check('alice does not see sales SOP', !aliceSources.includes('team-sales/sales-playbook.md'), aliceSources.join(', '));
  check('alice does not see bob personal note', !aliceSources.includes('person-bob/bob-notes.md'), aliceSources.join(', '));

  const pdfSearch = await call(alice, 'knowledge_search', { query: 'PDF ingest verification' });
  check(
    'PDF ingested document is searchable',
    (pdfSearch.items ?? []).some((item) => String(item.source).includes('PDF入库验证')),
    JSON.stringify(pdfSearch.items ?? []),
  );

  const keyword = await call(alice, 'knowledge_search', { query: '内容团队 SOP', mode: 'keyword', page_size: 2 });
  check('keyword mode returns FTS hits', (keyword.items ?? []).some((item) => item.retrieval.includes('keyword')), JSON.stringify(keyword));
  const vector = await call(alice, 'knowledge_search', { query: '内容团队 SOP', mode: 'vector', page_size: 2 });
  check('vector mode returns vector hits', (vector.items ?? []).some((item) => item.retrieval.includes('vector')), JSON.stringify(vector));
  const paged = await call(alice, 'knowledge_search', { query: '内容团队 SOP', page_size: 1 });
  check('pagination reports has_more', paged.page_size === 1 && paged.has_more === true, JSON.stringify(paged));

  const alicePersonal = await call(alice, 'knowledge_search', { query: 'Alice 的个人偏好' });
  const alicePersonalSources = (alicePersonal.items ?? []).map((item) => item.source);
  check('alice sees own personal note', alicePersonalSources.includes('person-alice/alice-notes.md'), alicePersonalSources.join(', '));

  const bobPersonal = await call(bob, 'knowledge_search', { query: 'Alice 的个人偏好' });
  const bobPersonalSources = (bobPersonal.items ?? []).map((item) => item.source);
  check('bob cannot see alice personal note', !bobPersonalSources.includes('person-alice/alice-notes.md'), bobPersonalSources.join(', '));

  const carolKnowledge = await call(carol, 'knowledge_search', { query: '内容团队 SOP' });
  const carolSources = (carolKnowledge.items ?? []).map((item) => item.source);
  check('carol cannot see content team SOP', !carolSources.includes('team-content/content-sop.md'), carolSources.join(', '));

  const packs = await call(alice, 'skill_list');
  check('solo-to-team pack listed', (packs ?? []).some((pack) => pack.name === 'solo-to-team'), JSON.stringify(packs));

  const skill = await call(alice, 'skill_get', { name: 'solo-to-team', skill: 'dispatch-accept-verify' });
  check('skill_get returns SKILL.md', String(skill.skill?.content ?? '').includes('派出去的活要收回来'));

  const standard = await call(alice, 'standard_get', { name: 'solo-to-team' });
  check('standard_get returns checklist', String(standard.checklist ?? '').includes('验收清单'));

  const synced = await call(alice, 'sync_result', {
    run_id: 'demo-001',
    task: '用 solo-to-team 方法写一条待收登记',
    agent: 'claude-code',
    summary: '完成一条待收登记，包含谁在干、结果放哪、做到什么算完。',
    artifacts: [{
      name: 'dispatch-line.md',
      content: '待收｜M-01｜写一条待收登记｜Alice / Claude Code｜Alice｜2026-12-02 18:00｜Alice｜data/results/alice/demo-001｜有任务标识、执行者、结果位置、验收标准｜evidence-before-done\n',
    }],
    acceptance: { status: 'pass', checklist: ['任务标识唯一', '结果位置可打开'] },
    visibility: 'team',
    notes: 'demo result',
  });
  check('sync_result writes package', synced.run_id === 'demo-001' && synced.visibility === 'team', JSON.stringify(synced));

  const bobResults = await call(bob, 'result_search', { query: '待收登记' });
  check('bob sees alice team result', (bobResults ?? []).some((row) => row.run_id === 'demo-001'), JSON.stringify(bobResults));

  const carolResults = await call(carol, 'result_search', { query: '待收登记' });
  check('carol cannot see alice team result', !(carolResults ?? []).some((row) => row.run_id === 'demo-001'), JSON.stringify(carolResults));

  await alice.close();
  await bob.close();
  await carol.close();
} catch (error) {
  console.error('SMOKE ERROR', error);
  console.error(serverLog);
  process.exitCode = 1;
} finally {
  server.kill();
}

const failed = results.filter((item) => !item.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => item.name).join(', '));
  process.exitCode = 1;
}

