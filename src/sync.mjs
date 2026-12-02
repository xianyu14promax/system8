import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const CHUNK_SIZE = 256 * 1024;
const RETRY = 3;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) args[item.slice(2)] = argv[++i];
  }
  return args;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function sha256File(file) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.capcloud') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push({ full, rel: path.relative(base, full).replaceAll('\\', '/') });
  }
  return out;
}

function mimeOf(file) {
  const map = {
    '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
    '.csv': 'text/csv', '.pdf': 'application/pdf', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  };
  return map[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

async function requestJson(url, options, retry = RETRY) {
  let lastError;
  for (let attempt = 1; attempt <= retry; attempt += 1) {
    try {
      const response = await fetch(url, options);
      const text = await response.text();
      const json = text ? JSON.parse(text) : {};
      if (!response.ok) throw new Error(`${response.status} ${json.error ?? text}`);
      return json;
    } catch (error) {
      lastError = error;
      if (attempt < retry) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError;
}

async function uploadFile(baseUrl, uploadId, token, file, fileId, size) {
  const fd = fs.openSync(file.full, 'r');
  let offset = 0;
  try {
    while (offset < size) {
      const length = Math.min(CHUNK_SIZE, size - offset);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, offset);
      await requestJson(`${baseUrl}/api/uploads/${uploadId}/files/${fileId}?offset=${offset}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(buffer),
      });
      offset += length;
      process.stderr.write(`  ${file.rel}: ${offset}/${size}\r`);
    }
    process.stderr.write(`  ${file.rel}: ${size}/${size}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

const args = parseArgs(process.argv.slice(2));
if (!args.run || !args.task || !args.agent || !args.token) {
  console.error('usage: node src/sync.mjs --run <dir> --task <text> --agent <name> --token <token> [--visibility private|team|company] [--acceptance pass|fail|not_run] [--checklist "item1,item2"] [--url http://127.0.0.1:8787] [--summary <text>]');
  process.exit(2);
}
const baseUrl = String(args.url ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const acceptanceStatus = String(args.acceptance ?? 'not_run');
if (!['pass', 'fail', 'not_run'].includes(acceptanceStatus)) {
  console.error('acceptance must be pass, fail, or not_run');
  process.exit(2);
}
const runDir = path.resolve(args.run);
if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
  console.error(`run dir not found: ${runDir}`);
  process.exit(2);
}

const files = walk(runDir);
for (const file of files) {
  file.size = fs.statSync(file.full).size;
  file.sha256 = await sha256File(file.full);
  file.mime = mimeOf(file.full);
}
const manifest = {
  run_id: path.basename(runDir).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || `run-${Date.now()}`,
  task: args.task,
  agent: args.agent,
  summary: args.summary ?? '',
  capability_pack: args['capability-pack'] ?? 'solo-to-team@0.2.0',
  visibility: args.visibility ?? 'private',
  acceptance: {
    status: acceptanceStatus,
    checklist: args.checklist ? String(args.checklist).split(',').map((item) => item.trim()).filter(Boolean) : [],
  },
  notes: args.notes ?? '',
  files: files.map((file) => ({ path: file.rel, size: file.size, sha256: file.sha256, mime: file.mime })),
};

const init = await requestJson(`${baseUrl}/api/uploads/init`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${args.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(manifest),
});

for (let i = 0; i < files.length; i += 1) {
  const file = files[i];
  const remote = init.files.find((item) => item.path === file.rel);
  if (!remote) throw new Error(`server did not accept file: ${file.rel}`);
  if (file.size > 0) await uploadFile(baseUrl, init.upload_id, args.token, file, remote.file_id, file.size);
}

const complete = await requestJson(`${baseUrl}/api/uploads/${init.upload_id}/complete`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${args.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({}),
});
console.log(JSON.stringify({ manifest, upload: init, complete }, null, 2));
