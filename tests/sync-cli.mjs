import './test-bootstrap.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { demoToken } from './demo-people.mjs';
import { RESULTS_DIR } from '../src/paths.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8792;
const runName = `sync-test-${process.pid}`;
const runDir = path.join(ROOT, 'tests', '.tmp', runName);

fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runDir, 'nested'), { recursive: true });
fs.writeFileSync(path.join(runDir, 'result.md'), '# sync result\n\nhello capcloud\n', 'utf8');
fs.writeFileSync(path.join(runDir, 'nested', 'data.txt'), 'nested file\n', 'utf8');
fs.writeFileSync(path.join(runDir, 'empty.txt'), '', 'utf8');

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
server.stderr.on('data', (chunk) => { logs += chunk.toString(); });

async function waitHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('server did not become healthy');
}

try {
  await waitHealth();
  const { stdout } = await execFileAsync(process.execPath, [
    'src/sync.mjs',
    '--run', runDir,
    '--task', 'sync CLI folder test',
    '--agent', 'codex',
    '--token', demoToken('alice'),
    '--visibility', 'team',
    '--url', `http://127.0.0.1:${PORT}`,
  ], { cwd: ROOT });
  const parsed = JSON.parse(stdout);
  const complete = parsed.complete;
  if (complete.run_id !== runName) throw new Error('run_id mismatch');
  if (complete.artifacts.length !== 3) throw new Error('expected 3 artifacts');
  if (complete.visibility !== 'team') throw new Error('visibility mismatch');
  for (const artifact of complete.artifacts) {
    if (!/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error(`bad sha256 for ${artifact.name}`);
    const disk = path.join(RESULTS_DIR, 'alice', runName, ...artifact.name.split('/'));
    if (!fs.existsSync(disk)) throw new Error(`missing result file ${artifact.name}`);
  }
  console.log(`sync CLI: 3/3 checks passed (${complete.artifacts.length} files)`);
} catch (error) {
  console.error('SYNC TEST ERROR', error);
  console.error(logs);
  process.exitCode = 1;
} finally {
  server.kill();
  fs.rmSync(runDir, { recursive: true, force: true });
}
