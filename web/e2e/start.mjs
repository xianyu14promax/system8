import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, '..');
const ROOT = path.resolve(WEB, '..');
const DATA = path.join(here, '.data');

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

// Node 22.23 on this Windows host crashes inside fs.cpSync (0xC0000409), so copy manually.
fs.rmSync(DATA, { recursive: true, force: true });
copyTree(path.join(ROOT, 'data', 'knowledge'), path.join(DATA, 'knowledge'));
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(DATA, 'people.json'));
fs.mkdirSync(path.join(DATA, 'results'), { recursive: true });

const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
  cwd: ROOT,
  stdio: 'pipe',
  env: {
    ...process.env,
    CAPCLOUD_DATA_DIR: DATA,
    CAPCLOUD_PORT: '8796',
    CAPCLOUD_HOST: '127.0.0.1',
    CAPCLOUD_LOGIN_LIMIT: '100',
  },
});

child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

const stop = () => child.kill();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 0));
