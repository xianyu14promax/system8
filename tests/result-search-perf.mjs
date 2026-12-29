import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcloud-perf-'));
fs.mkdirSync(path.join(tmp, 'results'), { recursive: true });
process.env.CAPCLOUD_DATA_DIR = tmp;

const store = await import('../src/store.mjs');
const db = store.getDb();

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function payload(runId, i) {
  return JSON.stringify({
    run_id: runId,
    person_id: 'alice',
    person_name: 'Alice',
    team: 'content',
    task: '待收登记性能样本',
    agent: 'perf',
    summary: '性能基准样本，不含敏感数据',
    capability_pack: 'solo-to-team@0.2.0',
    artifacts: [],
    acceptance: { status: 'pass', checklist: ['a', 'b'] },
    visibility: 'team',
    finished_at: '2026-12-03T00:00:00.000Z',
  });
}

function seed(n) {
  db.exec('DELETE FROM results');
  const insert = db.prepare('INSERT INTO results(id,person_id,run_id,task,agent,visibility,payload,created_at) VALUES(?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < n; i += 1) {
    const runId = `perf-exact-${String(i).padStart(6, '0')}-sample`;
    insert.run(`alice:${runId}`, 'alice', runId, '待收登记性能样本', 'perf', 'team', payload(runId, i), new Date(2026, 11, 3, 0, 0, i % 60).toISOString());
  }
  db.exec('COMMIT');
}

function measure(fn, iterations) {
  const started = nowMs();
  for (let i = 0; i < iterations; i += 1) fn();
  const total = nowMs() - started;
  return { iterations, total_ms: Number(total.toFixed(2)), avg_ms: Number((total / iterations).toFixed(3)) };
}

const out = { generated_at: new Date().toISOString(), scales: [], note: 'synthetic local SQLite; no production data' };

for (const n of [1000, 10000, 50000]) {
  seed(n);
  const exactId = `perf-exact-${String(n - 1).padStart(6, '0')}-sample`;
  const planWith = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM results WHERE run_id=? COLLATE NOCASE').all();
  const exactWith = measure(() => store.searchResults({ id: 'alice', team: 'content' }, exactId, 10), 40);
  db.exec('DROP INDEX IF EXISTS idx_results_run_id_nocase');
  const planWithout = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM results WHERE run_id=? COLLATE NOCASE').all();
  const exactWithout = measure(() => store.searchResults({ id: 'alice', team: 'content' }, exactId, 10), 10);
  const full = measure(() => store.searchResults({ id: 'alice', team: 'content' }, '待收登记', 10), 10);
  db.exec('CREATE INDEX IF NOT EXISTS idx_results_run_id_nocase ON results(run_id COLLATE NOCASE)');
  const count = db.prepare('SELECT count(*) c FROM results').get().c;
  out.scales.push({ rows: n, count, exact: { with_index: exactWith, without_index: exactWithout }, full_text_scan: full, plan_with_index: planWith, plan_without_index: planWithout });
}

out.final_plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM results WHERE run_id=? COLLATE NOCASE').all();
db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 2));
