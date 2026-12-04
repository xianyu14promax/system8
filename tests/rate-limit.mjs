import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDb } from '../src/store.mjs';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8796;
const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_PORT: String(PORT), CAPCLOUD_RATE_LIMIT: '2' },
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
  const body = JSON.stringify({
    run_id: `rate-${process.pid}`,
    visibility: 'private',
    files: [{ path: 'a.txt', size: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }],
  });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/uploads/init`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoToken('alice')}`, 'Content-Type': 'application/json' },
      body,
    });
    statuses.push(response.status);
    await response.text();
  }
  if (statuses[0] !== 201 || statuses[1] !== 201 || statuses[2] !== 400) {
    throw new Error(`unexpected statuses: ${statuses.join(',')}`);
  }
  const token = getDb().prepare('SELECT failed_count FROM tokens WHERE id = ?').get('demo-alice');
  if (!token || token.failed_count < 1) throw new Error('failed_count was not incremented');
  console.log(`rate limit: 2/2 checks passed (${statuses.join(',')})`);
} catch (error) {
  console.error('RATE LIMIT TEST ERROR', error);
  console.error(logs);
  process.exitCode = 1;
} finally {
  server.kill();
}
