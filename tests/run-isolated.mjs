import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TESTS = [
  'tests/mcp-smoke.mjs',
  'tests/token-lifecycle.mjs',
  'tests/rate-limit.mjs',
  'tests/sync-cli.mjs',
  'tests/result-search.mjs',
  'tests/run-id-safety.mjs',
  'tests/path-safety.mjs',
  'tests/scope-matrix.mjs',
  'tests/log-redaction.mjs',
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcloud-test-'));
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

const env = {
  ...process.env,
  CAPCLOUD_DATA_DIR: tmp,
  NODE_OPTIONS: '--max-old-space-size=512',
};

let failed = null;
try {
  for (const test of TESTS) {
    console.log(`\n[isolated] ${test}`);
    const result = spawnSync(process.execPath, [test], { cwd: ROOT, env, stdio: 'inherit' });
    if (result.status !== 0) {
      failed = `${test} exited ${result.status ?? result.signal}`;
      break;
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`[isolated] FAIL: ${failed}`);
  process.exit(1);
}
console.log(`\n[isolated] PASS: temp data dir removed (${tmp})`);
