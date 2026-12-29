import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * WorkBuddy 收口补丁 · 后端 15 套件串行回归 runner
 * 每套件带 test-bootstrap、限制 384MB 堆，输出写入验收目录 日志/backend-regression/<suite>.log
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_ROOT = process.env.REGRESSION_OUT_DIR || 'D:\\Users\\xianyu\\Desktop\\系统8\\WorkBuddy收口补丁验收-20261228';
const LOG_DIR = path.join(OUT_ROOT, '日志', 'backend-regression');
fs.mkdirSync(LOG_DIR, { recursive: true });

const SUITES = [
  'run-isolated',
  'api-v1',
  'work-convergence',
  'context-builder',
  'honesty-and-security',
  'p3-capabilities',
  'p42-collaboration',
  'p5-agent-connect',
  'workspaces',
  'stage1-wrapup-patch',
  'session-primitives-unify',
  'workbuddy-closure-backend',
  'result-search',
  'knowledge-input-refs',
  'session-mainline-stage1',
];

function runSuite(suite) {
  return new Promise((resolve) => {
    const started = Date.now();
    const logPath = path.join(LOG_DIR, `${suite}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: 'w', encoding: 'utf8' });
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [
      '--import', './tests/test-bootstrap.mjs',
      '--max-old-space-size=384',
      `tests/${suite}.mjs`,
    ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const onData = (chunk) => {
      const text = chunk.toString();
      out += text;
      logStream.write(text);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      logStream.end();
      const passCount = (out.match(/^PASS\b/gm) || []).length;
      const failCount = (out.match(/^FAIL\b/gm) || []).length;
      const seconds = Number(((Date.now() - started) / 1000).toFixed(2));
      const exit = typeof code === 'number' ? code : 1;
      console.log(`${exit === 0 && failCount === 0 ? 'PASS' : 'FAIL'} ${suite} (${passCount} PASS / ${failCount} FAIL, ${seconds}s, exit ${exit})`);
      resolve({ suite, exit, seconds, passCount, failCount });
    });
    child.on('error', (err) => {
      logStream.write(`\n[runner] spawn error: ${err?.stack || err}\n`);
      logStream.end();
      resolve({ suite, exit: 1, seconds: Number(((Date.now() - started) / 1000).toFixed(2)), passCount: 0, failCount: 1 });
    });
  });
}

const startedAt = Date.now();
const summary = [];
for (const suite of SUITES) {
  // 串行执行，避免多套件同时拉起服务/数据库造成内存压力
  // eslint-disable-next-line no-await-in-loop
  summary.push(await runSuite(suite));
}
const failed = summary.filter((row) => row.exit !== 0 || row.failCount > 0);
const payload = {
  at: new Date().toISOString(),
  root: ROOT,
  seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  suites: summary.length,
  passedSuites: summary.length - failed.length,
  failedSuites: failed.map((row) => row.suite),
  totalPass: summary.reduce((sum, row) => sum + row.passCount, 0),
  totalFail: summary.reduce((sum, row) => sum + row.failCount, 0),
  summary,
};
fs.writeFileSync(path.join(LOG_DIR, 'summary.json'), JSON.stringify(payload, null, 2), 'utf8');
console.log(`\nbackend regression: ${payload.passedSuites}/${payload.suites} suites passed, ${payload.totalPass} PASS / ${payload.totalFail} FAIL, ${payload.seconds}s`);
process.exit(failed.length ? 1 : 0);