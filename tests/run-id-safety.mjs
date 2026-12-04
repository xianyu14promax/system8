import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8794;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const nonce = Date.now().toString(36);
const checks = [];

function check(name, pass, detail = '') {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

function textOf(result) {
  return (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

async function connect(token) {
  const c = new Client({ name: 'run-id-safety', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await c.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: { token: async () => token } }));
  return c;
}

async function rawCall(c, name, args = {}) {
  return c.callTool({ name, arguments: args });
}

async function call(c, name, args = {}) {
  const result = await rawCall(c, name, args);
  if (result.isError) throw new Error(`${name}: ${textOf(result)}`);
  const text = textOf(result);
  try { return JSON.parse(text); } catch { return text; }
}

function artifact(version) {
  const content = `待收｜run-id-${nonce}｜并发幂等测试｜Alice / test｜Alice｜2026-12-03｜Alice｜data/results｜文件存在、单行、9 栏齐全｜v${version}\n`;
  return [{ name: 'dispatch-line.md', content }];
}

function common(version, visibility = 'team') {
  return {
    task: `run_id safety ${nonce}`,
    agent: 'run-id-safety-test',
    capability_pack: 'solo-to-team@0.2.0',
    acceptance: { status: 'pass', checklist: ['a', 'b'] },
    visibility,
    artifacts: artifact(version),
  };
}

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (c) => { serverLog += c.toString(); });
server.stderr.on('data', (c) => { serverLog += c.toString(); });

let alice;
let bob;
let carol;
try {
  await waitHealth();
  alice = await connect(demoToken('alice'));
  bob = await connect(demoToken('bob'));
  carol = await connect(demoToken('carol'));

  const invalid = await rawCall(alice, 'sync_result', { ...common(1), run_id: 'bad id with spaces' });
  check('invalid run_id rejected', invalid.isError === true, textOf(invalid));

  for (const bad of ['.', '..', '../bob', '%2e%2e', 'a/b', 'C:\\tmp', 'a..b', 'a.', 'con']) {
    const rejected = await rawCall(alice, 'sync_result', { ...common(1), run_id: bad });
    check(`path-shaped run_id rejected: ${bad}`, rejected.isError === true, textOf(rejected));
  }

  const tooLong = `a${'b'.repeat(80)}`;
  const long = await rawCall(alice, 'sync_result', { ...common(1), run_id: tooLong });
  check('overlong run_id rejected', long.isError === true, textOf(long));

  for (const badName of ['../bob', 'sub/file', 'a\\b', '..', 'C:\\tmp', '%2e%2e']) {
    const rejected = await rawCall(alice, 'sync_result', {
      ...common(1),
      run_id: `p2r-art-${nonce}`,
      artifacts: [{ name: badName, content: 'x' }],
    });
    check(`path-shaped artifact name rejected: ${badName}`, rejected.isError === true, textOf(rejected));
  }

  const idem = `p2r-idem-${nonce}`;
  await call(alice, 'sync_result', { ...common(1), run_id: idem });
  const first = await call(alice, 'result_search', { query: idem, limit: 5 });
  await call(alice, 'sync_result', { ...common(1), run_id: idem });
  const retried = await call(alice, 'result_search', { query: idem, limit: 5 });
  check('repeated same submission keeps one row', Array.isArray(first) && first.length === 1 && Array.isArray(retried) && retried.length === 1,
    `first=${first.length} retried=${retried.length}`);

  await call(alice, 'sync_result', { ...common(2), run_id: idem });
  const updated = await call(alice, 'result_search', { query: idem, limit: 5 });
  check('same run new version updates one row', Array.isArray(updated) && updated.length === 1, `count=${updated.length}`);
  check('new version replaces artifact hash', updated[0]?.artifacts?.[0]?.sha256 !== first[0]?.artifacts?.[0]?.sha256,
    `${first[0]?.artifacts?.[0]?.sha256?.slice(0, 12)} -> ${updated[0]?.artifacts?.[0]?.sha256?.slice(0, 12)}`);

  const shared = `p2r-shared-${nonce}`;
  await call(alice, 'sync_result', { ...common(1), run_id: shared });
  await call(bob, 'sync_result', { ...common(1), run_id: shared });
  const aliceShared = await call(alice, 'result_search', { query: shared, limit: 10 });
  const bobShared = await call(bob, 'result_search', { query: shared, limit: 10 });
  const carolShared = await call(carol, 'result_search', { query: shared, limit: 10 });
  check('different users same run_id create two rows', Array.isArray(aliceShared) && aliceShared.length === 2 && Array.isArray(bobShared) && bobShared.length === 2,
    `alice=${aliceShared.length} bob=${bobShared.length}`);
  check('same run_id rows do not overwrite each other', new Set(aliceShared.map((r) => r.id)).size === 2,
    aliceShared.map((r) => r.id).join(','));
  check('sales user cannot see content team run_id', Array.isArray(carolShared) && carolShared.length === 0,
    `carol=${carolShared.length}`);

  const concurrentId = `p2r-concurrent-${nonce}`;
  const concurrent = await Promise.allSettled(Array.from({ length: 8 }, () =>
    call(alice, 'sync_result', { ...common(1), run_id: concurrentId })));
  const rejected = concurrent.filter((x) => x.status !== 'fulfilled');
  const concurrentRows = await call(alice, 'result_search', { query: concurrentId, limit: 10 });
  check('concurrent same run submissions all accepted', rejected.length === 0, `rejected=${rejected.length}`);
  check('concurrent same run submissions leave one row', Array.isArray(concurrentRows) && concurrentRows.length === 1, `rows=${concurrentRows.length}`);

  const upper = `P2R-UPPER-${nonce}`;
  await call(alice, 'sync_result', { ...common(1), run_id: upper });
  const lowerLookup = await call(alice, 'result_search', { query: upper.toLowerCase(), limit: 10 });
  check('run_id exact lookup is case-insensitive', Array.isArray(lowerLookup) && lowerLookup.length === 1, `rows=${lowerLookup.length}`);

  const mixedCase = `P2R-CASE-${nonce}`;
  await call(alice, 'sync_result', { ...common(1), run_id: mixedCase });
  await call(alice, 'sync_result', { ...common(1), run_id: mixedCase.toLowerCase() });
  const mixedRows = await call(alice, 'result_search', { query: mixedCase.toLowerCase(), limit: 10 });
  check('case variants collapse to one row', Array.isArray(mixedRows) && mixedRows.length === 1, `rows=${mixedRows.length}`);
  check('case variant stored canonical lower-case', mixedRows[0]?.run_id === mixedCase.toLowerCase(), `stored=${mixedRows[0]?.run_id}`);

  const noMatch = await call(alice, 'result_search', { query: `p2r-missing-${nonce}`, limit: 10 });
  check('missing run_id returns empty', Array.isArray(noMatch) && noMatch.length === 0, `rows=${noMatch.length}`);
} finally {
  server.kill();
  await alice?.close().catch(() => {});
  await bob?.close().catch(() => {});
  await carol?.close().catch(() => {});
}

const dbPath = path.join(process.env.CAPCLOUD_DATA_DIR ?? path.join(ROOT, 'data'), 'capcloud.db');
if (fs.existsSync(dbPath)) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const indexes = db.prepare('PRAGMA index_list(results)').all();
  check('unique person/run index exists', indexes.some((x) => x.name === 'idx_results_person_run' && x.unique === 1),
    indexes.map((x) => x.name).join(','));
  const dup = db.prepare('SELECT person_id, run_id, count(*) c FROM results GROUP BY person_id, run_id HAVING c > 1').all();
  check('database has no duplicate person/run rows', dup.length === 0, `duplicates=${dup.length}`);
  db.close();
}

const passed = checks.filter((x) => x.pass).length;
console.log(JSON.stringify({ passed, total: checks.length, checks }, null, 2));
if (passed !== checks.length) process.exitCode = 1;
