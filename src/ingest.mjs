import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { KNOWLEDGE_DIR } from './paths.mjs';
import { resolveWithin } from './safe-paths.mjs';
import { syncKnowledgeIndex } from './knowledge.mjs';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      args[key] = value;
    } else {
      args._.push(item);
    }
  }
  return args;
}

function slugify(value) {
  const base = value.replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').replace(/^-+|-+$/g, '');
  return base.slice(0, 80) || 'document';
}

function frontmatter(meta) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && value !== null && value !== '') lines.push(`${key}: ${value}`);
  }
  lines.push('---', '');
  return lines.join('\n');
}

async function readSource(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.md') return fs.readFileSync(file, 'utf8');
  if (ext === '.txt') return fs.readFileSync(file, 'utf8');
  if (ext === '.pdf') {
    const { PDFParse } = await import('pdf-parse');
    const parser = new PDFParse({ data: fs.readFileSync(file) });
    try {
      const result = await parser.getText();
      return (result.text ?? '')
        .replace(/^-- \d+ of \d+ --$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    } finally {
      if (typeof parser.destroy === 'function') await parser.destroy();
    }
  }
  throw new Error(`unsupported file type: ${ext || '(none)'}; use .md, .txt, .pdf`);
}

function ensureMarkdown(text, meta) {
  if (text.startsWith('---')) return text;
  return `${frontmatter(meta)}${text.trim()}\n`;
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && /\.(md|txt|pdf)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function existingHashes() {
  const hashes = new Set();
  for (const file of walk(KNOWLEDGE_DIR)) {
    const text = fs.readFileSync(file, 'utf8');
    const body = text.startsWith('---') ? text.slice(text.indexOf('\n---', 3) + 4) : text;
    hashes.add(sha256(body.trim()));
  }
  return hashes;
}

const args = parseArgs(process.argv.slice(2));
if (args._.length === 0) {
  console.error('usage: node src/ingest.mjs <file-or-dir> --visibility company|team|person [--team <team>] [--owner <person>] [--collection <name>] [--title <title>] [--dry-run]');
  process.exit(2);
}

const visibility = args.visibility ?? 'company';
if (!['company', 'team', 'person'].includes(visibility)) {
  console.error('visibility must be company, team, or person');
  process.exit(2);
}
if (visibility === 'team' && !args.team) {
  console.error('team visibility requires --team');
  process.exit(2);
}
if (visibility === 'person' && !args.owner) {
  console.error('person visibility requires --owner');
  process.exit(2);
}

const collection = args.collection ?? (
  visibility === 'company' ? 'company'
    : visibility === 'team' ? `team-${args.team}`
      : `person-${args.owner}`
);
let collectionDir;
try {
  collectionDir = resolveWithin(KNOWLEDGE_DIR, String(collection), '知识集合目录');
} catch (error) {
  console.error(`invalid collection: ${error.message}`);
  process.exit(2);
}

const source = args._[0];
const files = fs.statSync(source).isDirectory() ? walk(source) : [source];
const hashes = existingHashes();
const results = [];

for (const file of files) {
  const raw = await readSource(file);
  const body = raw.trim();
  if (!body) {
    results.push({ file, status: 'skipped', reason: 'empty document' });
    continue;
  }
  const hash = sha256(body);
  if (hashes.has(hash)) {
    results.push({ file, status: 'skipped', reason: 'duplicate content' });
    continue;
  }
  const title = args.title && files.length === 1 ? String(args.title) : path.basename(file, path.extname(file));
  const meta = {
    title,
    visibility,
    ...(visibility === 'team' ? { team: args.team } : {}),
    ...(visibility === 'person' ? { owner: args.owner } : {}),
    collection,
    updated_at: new Date().toISOString().slice(0, 10),
  };
  const markdown = ensureMarkdown(raw, meta);
  const target = resolveWithin(collectionDir, `${slugify(title)}-${hash.slice(0, 8)}.md`, '知识文件名');

  if (args['dry-run']) {
    results.push({ file, status: 'dry-run', target: path.relative(KNOWLEDGE_DIR, target), title, visibility, collection });
    continue;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, markdown, 'utf8');
  hashes.add(hash);
  results.push({ file, status: 'ingested', target: path.relative(KNOWLEDGE_DIR, target), title, visibility, collection, hash: hash.slice(0, 16) });
}

const stats = args['dry-run'] ? null : syncKnowledgeIndex();
console.log(JSON.stringify({ source, files: files.length, results, index: stats }, null, 2));
