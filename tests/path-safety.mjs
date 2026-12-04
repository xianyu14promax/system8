import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeRunId, resolveRunDir, resolveWithin, PathSecurityError } from '../src/safe-paths.mjs';

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, pass: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, pass: false, detail: error.message });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}
function rejects(name, fn) {
  check(name, () => assert.throws(fn, PathSecurityError));
}

for (const bad of ['', '.', '..', '../bob', 'a/../b', 'a\\b', '/tmp/x', 'C:\\tmp\\x', '%2e%2e', 'a..b', 'a b', ' a', 'a\n', 'a\u0000b', 'a.', 'con', 'COM1', 'x'.repeat(81)]) {
  rejects(`run_id rejected: ${JSON.stringify(bad)}`, () => normalizeRunId(bad));
}
for (const good of ['run-01', 'A.B', 'p2r_case', '9abc']) {
  check(`run_id accepted and normalized: ${good}`, () => assert.equal(normalizeRunId(good), good.toLowerCase()));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcloud-path-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'capcloud-outside-'));
try {
  rejects('resolveWithin rejects ..', () => resolveWithin(tmp, '../evil.md'));
  rejects('resolveWithin rejects absolute', () => resolveWithin(tmp, path.join(outside, 'evil.md')));
  rejects('resolveWithin rejects NUL', () => resolveWithin(tmp, 'a\u0000b'));
  rejects('resolveRunDir rejects ..', () => resolveRunDir('alice', '..'));
  rejects('resolveRunDir rejects ../bob', () => resolveRunDir('alice', '../bob'));

  check('resolveWithin accepts nested own file', () => {
    const target = resolveWithin(tmp, 'nested/report.md');
    assert.ok(target.startsWith(path.resolve(tmp) + path.sep));
  });
  check('resolveRunDir stays under person/run', () => {
    const dir = resolveRunDir('alice', 'run-01');
    assert.ok(dir.endsWith(path.join('alice', 'run-01')));
  });

  const link = path.join(tmp, 'link');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    rejects('resolveWithin rejects symlink component', () => resolveWithin(tmp, 'link/evil.md'));
  } catch (error) {
    console.log(`NOT RUN symlink component test: ${error.code ?? error.message}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

const failed = checks.filter((item) => !item.pass);
console.log(JSON.stringify({ passed: checks.length - failed.length, total: checks.length, failed }, null, 2));
if (failed.length) process.exitCode = 1;
