import './test-bootstrap.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { demoToken } from './demo-people.mjs';

const PORT = 8793;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const nonce = Date.now().toString(36);
const issued = JSON.parse(execFileSync(process.execPath, [
  'src/token.mjs', 'issue', '--person', 'alice', '--label', `result-search-revoke-${nonce}`,
], { cwd: ROOT, encoding: 'utf8' }));
execFileSync(process.execPath, ['src/token.mjs', 'revoke', '--id', issued.id], { cwd: ROOT, encoding: 'utf8' });

function textOf(result) {
  return (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

async function connect(token) {
  const client = new Client({ name: 'result-search-test', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), {
    authProvider: { token: async () => token },
  }));
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  const text = textOf(result);
  try { return JSON.parse(text); } catch { return text; }
}

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

const checks = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

try {
  await waitHealth();
  const alice = await connect(demoToken('alice'));
  const bob = await connect(demoToken('bob'));
  const carol = await connect(demoToken('carol'));

  const hyphenId = `p2-search-hyphen-${nonce}`;
  const multiId = `p2-search-multi-part-${nonce}`;
  const dotId = `p2.search.dot.${nonce}`;
  const privateId = `p2-search-private-${nonce}`;
  const keyword = `P2SearchKeyword${nonce}`;

  const common = {
    agent: 'result-search-test',
    capability_pack: 'solo-to-team@0.2.0',
    acceptance: { status: 'pass', checklist: ['test fixture'] },
    artifacts: [{ name: 'dispatch-line.md', content: `fixture ${hyphenId}\n` }],
  };

  await call(alice, 'sync_result', {
    ...common,
    run_id: hyphenId,
    task: `P2 连字符精确检索 ${keyword}`,
    summary: `精确标识符 ${hyphenId}`,
    visibility: 'team',
  });
  await call(alice, 'sync_result', {
    ...common,
    run_id: multiId,
    task: 'P2 多连字符精确检索',
    summary: 'multi hyphen identifier',
    visibility: 'team',
  });
  await call(alice, 'sync_result', {
    ...common,
    run_id: dotId,
    task: 'P2 点号精确检索',
    summary: 'dot identifier',
    visibility: 'team',
  });
  await call(alice, 'sync_result', {
    ...common,
    run_id: privateId,
    task: 'P2 private 检索',
    summary: 'private identifier',
    visibility: 'private',
  });

  const exactHyphen = await call(alice, 'result_search', { query: hyphenId, limit: 30 });
  check('Alice exact hyphen run_id hits target first', exactHyphen[0]?.run_id === hyphenId, JSON.stringify(exactHyphen.map((r) => r.run_id)));
  const exactMulti = await call(alice, 'result_search', { query: multiId, limit: 30 });
  check('Alice multi-hyphen run_id exact hit', exactMulti[0]?.run_id === multiId, JSON.stringify(exactMulti.map((r) => r.run_id)));
  const exactDot = await call(alice, 'result_search', { query: dotId, limit: 30 });
  check('Alice dotted run_id exact hit', exactDot[0]?.run_id === dotId, JSON.stringify(exactDot.map((r) => r.run_id)));
  const missing = await call(alice, 'result_search', { query: `p2-search-missing-${nonce}`, limit: 30 });
  check('missing identifier returns empty', missing.length === 0, JSON.stringify(missing));

  const partial = await call(alice, 'result_search', { query: 'p2-search-hyphen', limit: 30 });
  check('identifier prefix still searchable', partial.some((r) => r.run_id === hyphenId), JSON.stringify(partial.map((r) => r.run_id)));

  const ordinary = await call(alice, 'result_search', { query: keyword, limit: 30 });
  check('ordinary keyword search still works', ordinary.some((r) => r.run_id === hyphenId), JSON.stringify(ordinary.map((r) => r.run_id)));
  const natural = await call(alice, 'result_search', { query: '精确检索', limit: 30 });
  check('natural-language search still works', natural.length > 0, JSON.stringify(natural.map((r) => r.run_id)));

  const paged = await call(alice, 'result_search', { query: 'P2', limit: 1 });
  check('limit=1 returns one row', paged.length === 1, JSON.stringify(paged.map((r) => r.run_id)));
  const stableA = await call(alice, 'result_search', { query: 'P2', limit: 10 });
  const stableB = await call(alice, 'result_search', { query: 'P2', limit: 10 });
  check('search order stable', JSON.stringify(stableA) === JSON.stringify(stableB), 'same query twice');

  const bobHyphen = await call(bob, 'result_search', { query: hyphenId, limit: 30 });
  check('Bob same team sees team result by exact run_id', bobHyphen.some((r) => r.run_id === hyphenId), JSON.stringify(bobHyphen.map((r) => r.run_id)));
  const carolHyphen = await call(carol, 'result_search', { query: hyphenId, limit: 30 });
  check('Carol cannot see team result by exact run_id', !carolHyphen.some((r) => r.run_id === hyphenId), JSON.stringify(carolHyphen.map((r) => r.run_id)));
  const bobPrivate = await call(bob, 'result_search', { query: privateId, limit: 30 });
  check('Bob cannot see Alice private result by exact run_id', !bobPrivate.some((r) => r.run_id === privateId), JSON.stringify(bobPrivate.map((r) => r.run_id)));
  const alicePrivate = await call(alice, 'result_search', { query: privateId, limit: 30 });
  check('Alice sees own private result', alicePrivate.some((r) => r.run_id === privateId), JSON.stringify(alicePrivate.map((r) => r.run_id)));

  let invalidError = null;
  try {
    const bad = await connect(`cc_${'0'.repeat(64)}`);
    await call(bad, 'result_search', { query: 'P2' });
    await bad.close();
  } catch (e) { invalidError = String(e).slice(0, 200); }
  check('invalid token rejected on result_search path', Boolean(invalidError), invalidError ?? 'no error');

  let revokedError = null;
  try {
    const revoked = await connect(issued.token);
    await call(revoked, 'result_search', { query: 'P2' });
    await revoked.close();
  } catch (e) { revokedError = String(e).slice(0, 200); }
  check('revoked token rejected on result_search path', Boolean(revokedError), revokedError ?? 'no error');

  await alice.close(); await bob.close(); await carol.close();
} catch (e) {
  console.error('RESULT SEARCH TEST ERROR', e);
  console.error(serverLog);
  process.exitCode = 1;
} finally {
  server.kill();
}

const passed = checks.filter((c) => c.pass).length;
const summary = { passed, total: checks.length, checks };
console.log(JSON.stringify(summary, null, 2));
if (passed !== checks.length) process.exitCode = 1;
