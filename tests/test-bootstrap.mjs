import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CAPCLOUD_TEST_MODE = '1';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL_DATA = path.resolve(ROOT, 'data');

function canonical(value) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

function comparable(value) {
  const resolved = canonical(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const REAL_DATA_CANONICAL = comparable(REAL_DATA);

function isRealDataOrChild(value) {
  const candidate = comparable(value);
  return candidate === REAL_DATA_CANONICAL || candidate.startsWith(REAL_DATA_CANONICAL + path.sep);
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

if (process.env.CAPCLOUD_DATA_DIR) {
  if (isRealDataOrChild(process.env.CAPCLOUD_DATA_DIR)) {
    throw new Error('test bootstrap refuses to run against the real data directory; set CAPCLOUD_DATA_DIR to a separate test directory');
  }
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcloud-test-bootstrap-'));
  fs.mkdirSync(path.join(tmp, 'results'), { recursive: true });
  const knowledge = path.join(REAL_DATA, 'knowledge');
  if (fs.existsSync(knowledge)) {
    copyTree(knowledge, path.join(tmp, 'knowledge'));
  }
  const people = path.join(REAL_DATA, 'people.json');
  if (!fs.existsSync(people)) throw new Error('test bootstrap requires data/people.json');
  fs.copyFileSync(people, path.join(tmp, 'people.json'));
  process.env.CAPCLOUD_DATA_DIR = tmp;
  process.on('exit', () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // exit cleanup 不能改变测试退出码
    }
  });
}
