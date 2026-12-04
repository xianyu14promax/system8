import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { KNOWLEDGE_DIR } from './paths.mjs';
import { getDb } from './store.mjs';

const VECTOR_MODEL = 'local-hash-trigram-v1';
const VECTOR_DIM = 512;
const RRF_K = 60;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { meta: {}, body: text };
  const raw = text.slice(3, end).trim();
  const meta = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (match) meta[match[1]] = match[2].replace(/^["']|["']$/g, '').trim();
  }
  return { meta, body: text.slice(end + 4).trim() };
}

export function canReadKnowledge(person, meta) {
  const visibility = meta.visibility ?? 'company';
  if (visibility === 'company') return true;
  if (visibility === 'team') return meta.team === person.team;
  if (visibility === 'person') return meta.owner === person.id;
  return false;
}

function splitLong(text, max = 600) {
  const chars = [...text];
  if (chars.length <= max) return [text];
  const parts = [];
  for (let i = 0; i < chars.length; i += max) parts.push(chars.slice(i, i + max).join(''));
  return parts;
}

function chunkBody(body) {
  const chunks = [];
  let heading = null;
  for (const block of body.split(/\n\s*\n/).map((item) => item.trim()).filter(Boolean)) {
    if (/^#{1,6}\s+/.test(block)) {
      heading = block.replace(/^#{1,6}\s+/, '').trim();
      continue;
    }
    for (const part of splitLong(block)) {
      chunks.push({ heading, body: part });
    }
  }
  return chunks.length > 0 ? chunks : [{ heading: null, body: body.trim() }];
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 本地词法向量：字符三元组哈希，不是语义模型。
 * 用途是先补“可插拔向量接口 + RRF”的骨架；接真实 embedding 后换掉这个 provider。
 */
function vectorize(text) {
  const chars = [...text.toLowerCase().replace(/\s+/g, '')];
  const vector = new Array(VECTOR_DIM).fill(0);
  for (let i = 0; i + 2 < chars.length; i += 1) {
    const tri = chars.slice(i, i + 3).join('');
    const index = fnv1a(tri) % VECTOR_DIM;
    vector[index] += 1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return vector.map((value) => Math.round((value / norm) * 1e6) / 1e6);
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export function syncKnowledgeIndex() {
  const db = getDb();
  const docs = [];

  for (const file of walk(KNOWLEDGE_DIR)) {
    const text = fs.readFileSync(file, 'utf8');
    const { meta, body } = parseFrontmatter(text);
    const rel = path.relative(KNOWLEDGE_DIR, file).replaceAll('\\', '/');
    const collection = meta.collection ?? rel.split('/')[0];
    const docId = sha256(rel).slice(0, 24);
    docs.push({
      docId,
      source: rel,
      title: meta.title ?? path.basename(file, '.md'),
      visibility: meta.visibility ?? 'company',
      team: meta.team ?? null,
      owner: meta.owner ?? null,
      collection,
      contentHash: sha256(body),
      updatedAt: meta.updated_at ?? fs.statSync(file).mtime.toISOString(),
      body,
    });
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM kb_fts; DELETE FROM kb_vectors; DELETE FROM kb_chunks; DELETE FROM kb_docs;');
    const insertDoc = db.prepare(`
      INSERT INTO kb_docs(id, source, title, visibility, team, owner, collection, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChunk = db.prepare(`
      INSERT INTO kb_chunks(id, doc_id, seq, heading, body, content_hash, token_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare('INSERT INTO kb_fts(chunk_id, doc_id, title, body) VALUES (?, ?, ?, ?)');
    const insertVector = db.prepare('INSERT INTO kb_vectors(chunk_id, model, vector) VALUES (?, ?, ?)');

    for (const doc of docs) {
      insertDoc.run(
        doc.docId,
        doc.source,
        doc.title,
        doc.visibility,
        doc.team,
        doc.owner,
        doc.collection,
        doc.contentHash,
        doc.updatedAt,
      );
      const chunks = chunkBody(doc.body);
      chunks.forEach((chunk, seq) => {
        const chunkId = `${doc.docId}:${seq}`;
        const body = chunk.body;
        insertChunk.run(chunkId, doc.docId, seq, chunk.heading, body, sha256(body), [...body].length);
        insertFts.run(chunkId, doc.docId, doc.title, `${chunk.heading ?? ''}\n${body}`);
        insertVector.run(chunkId, VECTOR_MODEL, JSON.stringify(vectorize(`${chunk.heading ?? ''} ${body}`)));
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { docs: docs.length, chunks: db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n };
}

function allowedDocs(person) {
  const rows = getDb().prepare(
    'SELECT id, source, title, visibility, team, owner, collection, content_hash, updated_at FROM kb_docs',
  ).all();
  const map = new Map();
  for (const row of rows) {
    if (canReadKnowledge(person, row)) map.set(row.id, row);
  }
  return map;
}

function ftsHits(allowed, ftsQuery, limit) {
  if (!ftsQuery || allowed.size === 0) return [];
  const ids = [...allowed.keys()];
  const placeholders = ids.map(() => '?').join(',');
  const sql = `
    SELECT chunk_id, doc_id, bm25(kb_fts) AS rank
    FROM kb_fts
    WHERE kb_fts MATCH ? AND doc_id IN (${placeholders})
    ORDER BY rank
    LIMIT ?
  `;
  return getDb().prepare(sql).all(ftsQuery, ...ids, limit);
}

function likeHits(allowed, terms, limit) {
  if (terms.length === 0 || allowed.size === 0) return [];
  const rows = [];
  const db = getDb();
  for (const docId of allowed.keys()) {
    const chunks = db.prepare('SELECT id, doc_id, body FROM kb_chunks WHERE doc_id = ?').all(docId);
    for (const chunk of chunks) {
      let score = 0;
      for (const term of terms) if (chunk.body.toLowerCase().includes(term.toLowerCase())) score += 1;
      if (score > 0) rows.push({ chunk_id: chunk.id, doc_id: chunk.doc_id, rank: score });
    }
  }
  return rows.sort((a, b) => b.rank - a.rank).slice(0, limit);
}

function vectorHits(allowed, queryVector, limit, minScore = 0.25) {
  if (allowed.size === 0) return [];
  const rows = getDb().prepare('SELECT chunk_id, vector FROM kb_vectors').all();
  const hits = [];
  for (const row of rows) {
    const chunk = getDb().prepare('SELECT doc_id FROM kb_chunks WHERE id = ?').get(row.chunk_id);
    if (!chunk || !allowed.has(chunk.doc_id)) continue;
    const vector = JSON.parse(row.vector);
    const score = cosine(queryVector, vector);
    // 本地词法向量只补召回，不用低分噪声凑数；真实 embedding 接入后可调这个阈值。
    if (score < minScore) continue;
    hits.push({ chunk_id: row.chunk_id, doc_id: chunk.doc_id, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function rrfMerge(lists) {
  const scores = new Map();
  const modes = new Map();
  for (const [mode, rows] of lists) {
    rows.forEach((row, index) => {
      const key = row.chunk_id;
      scores.set(key, (scores.get(key) ?? 0) + 1 / (RRF_K + index + 1));
      if (!modes.has(key)) modes.set(key, []);
      modes.get(key).push(mode);
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([chunkId, score]) => ({ chunkId, score, modes: modes.get(chunkId) ?? [] }));
}

function buildFtsQuery(query) {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const longTerms = terms.filter((term) => [...term].length >= 3);
  const shortTerms = terms.filter((term) => [...term].length < 3);
  const ftsQuery = longTerms.length
    ? longTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ')
    : '';
  return { ftsQuery, shortTerms };
}

/**
 * 检索：FTS5 关键词 + 本地词法向量 + RRF；先按 ACL 过滤文档，再返回片段。
 * 注意：local-hash-trigram-v1 不是语义模型，只是可插拔向量接口的本地占位实现。
 */
export function searchKnowledge(person, query, options = {}, legacyLimit) {
  const opts = typeof options === 'string'
    ? { collection: options, limit: legacyLimit }
    : (typeof options === 'number' ? { limit: options } : options);
  const q = String(query ?? '').trim();
  if (!q) throw new Error('query is required');

  const mode = opts.mode ?? 'hybrid';
  if (!['keyword', 'vector', 'hybrid'].includes(mode)) throw new Error('mode must be keyword, vector, or hybrid');
  const page = Math.max(Number(opts.page ?? 1), 1);
  const pageSize = Math.min(Math.max(Number(opts.page_size ?? opts.limit ?? 6), 1), 20);
  const fetchLimit = Math.max(pageSize * 4, 20);
  const collection = opts.collection ?? '';

  const allowed = allowedDocs(person);
  if (collection) {
    for (const [id, row] of allowed) if (row.collection !== collection) allowed.delete(id);
  }

  const { ftsQuery, shortTerms } = buildFtsQuery(q);
  const queryVector = vectorize(q);
  const lists = [];
  if (mode === 'keyword' || mode === 'hybrid') {
    const fts = ftsHits(allowed, ftsQuery, fetchLimit);
    lists.push(['keyword', fts]);
    if (shortTerms.length > 0) {
      const like = likeHits(allowed, shortTerms, fetchLimit);
      lists.push(['keyword', like]);
    }
  }
  if (mode === 'vector' || mode === 'hybrid') {
    lists.push(['vector', vectorHits(allowed, queryVector, fetchLimit, mode === 'vector' ? 0.08 : 0.25)]);
  }

  const merged = rrfMerge(lists);
  const limited = [];
  const perDoc = new Map();
  for (const row of merged) {
    const chunk = getDb().prepare('SELECT doc_id FROM kb_chunks WHERE id = ?').get(row.chunkId);
    if (!chunk || !allowed.has(chunk.doc_id)) continue;
    const count = perDoc.get(chunk.doc_id) ?? 0;
    // 同一文档最多保留 2 个片段，避免一个文档把结果页占满。
    if (count >= 2) continue;
    perDoc.set(chunk.doc_id, count + 1);
    limited.push(row);
  }
  const total = limited.length;
  const paginated = limited.slice((page - 1) * pageSize, page * pageSize);

  const items = paginated.map(({ chunkId, score, modes }) => {
    const chunk = getDb().prepare('SELECT id, doc_id, seq, heading, body FROM kb_chunks WHERE id = ?').get(chunkId);
    if (!chunk) return null;
    const doc = allowed.get(chunk.doc_id);
    if (!doc) return null;
    return {
      chunk_id: chunk.id,
      doc_id: doc.id,
      source: doc.source,
      title: doc.title,
      heading: chunk.heading,
      collection: doc.collection,
      visibility: doc.visibility,
      version: doc.content_hash.slice(0, 12),
      snippet: chunk.body.length > 420 ? `${chunk.body.slice(0, 420)}…` : chunk.body,
      score: Math.round(score * 1e6) / 1e6,
      retrieval: modes,
    };
  }).filter(Boolean);

  return {
    query: q,
    mode,
    page,
    page_size: pageSize,
    total,
    has_more: page * pageSize < total,
    vector_model: VECTOR_MODEL,
    note: 'local-hash-trigram-v1 is lexical, not semantic',
    items,
  };
}

function shapeDoc(row) {
  return {
    doc_id: row.id,
    source: row.source,
    title: row.title,
    collection: row.collection,
    visibility: row.visibility,
    team: row.team,
    owner: row.owner,
    content_hash: row.content_hash,
    version: String(row.content_hash).slice(0, 12),
    updated_at: row.updated_at,
  };
}

export function listKnowledgeDocs(person, options = {}) {
  const collection = String(options.collection ?? '').trim();
  const rows = getDb().prepare('SELECT * FROM kb_docs ORDER BY collection, title').all();
  return rows
    .filter((row) => canReadKnowledge(person, row))
    .filter((row) => !collection || row.collection === collection)
    .map(shapeDoc);
}

export function listKnowledgeCollections(person) {
  const rows = getDb().prepare('SELECT collection, visibility, team, owner FROM kb_docs').all();
  const map = new Map();
  for (const row of rows) {
    if (!canReadKnowledge(person, row)) continue;
    const entry = map.get(row.collection) ?? { collection: row.collection, docs: 0, visibilities: new Set() };
    entry.docs += 1;
    entry.visibilities.add(row.visibility);
    map.set(row.collection, entry);
  }
  return [...map.values()]
    .map((entry) => ({
      collection: entry.collection,
      docs: entry.docs,
      // 集合级展示只暴露"这组文档允许的可见性"，不暴露个人归属之外的信息。
      visibility: entry.visibilities.size === 1 ? [...entry.visibilities][0] : 'mixed',
    }))
    .sort((a, b) => a.collection.localeCompare(b.collection));
}

export function getKnowledgeDoc(person, docId) {
  const row = getDb().prepare('SELECT * FROM kb_docs WHERE id = ?').get(String(docId));
  if (!row) return null;
  if (!canReadKnowledge(person, row)) return null;
  const chunks = getDb().prepare(
    'SELECT seq, heading, body FROM kb_chunks WHERE doc_id = ? ORDER BY seq',
  ).all(row.id);
  return {
    ...shapeDoc(row),
    body: chunks.map((chunk) => chunk.body).join('\n\n'),
    chunks: chunks.map((chunk) => ({ seq: chunk.seq, heading: chunk.heading, chars: [...chunk.body].length })),
  };
}
