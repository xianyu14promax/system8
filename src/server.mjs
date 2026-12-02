import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { createMcpExpressApp, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  McpServer,
  OAuthError,
  OAuthErrorCode,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { loadPeople, sha256 } from './auth.mjs';
import { getCapability, listCapabilities } from './capabilities.mjs';
import { searchKnowledge, syncKnowledgeIndex } from './knowledge.mjs';
import { memoryRead, memoryWrite, recordResult, searchResults, syncResult } from './store.mjs';
import { initTokens, recordAudit, recordTokenFailure, verifyToken } from './tokens.mjs';
import { DATA_DIR, RESULTS_DIR } from './paths.mjs';

const PORT = Number(process.env.CAPCLOUD_PORT ?? 8787);
const HOST = process.env.CAPCLOUD_HOST ?? '127.0.0.1';
const MCP_URL = new URL(`http://${HOST}:${PORT}/mcp`);

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && process.env.CAPCLOUD_ALLOW_INSECURE !== '1') {
  console.error(`[capcloud] refusing non-loopback bind ${HOST}: run behind TLS or set CAPCLOUD_ALLOW_INSECURE=1`);
  process.exit(1);
}

const people = loadPeople();
const peopleById = new Map(people.map((person) => [person.id, person]));
initTokens(people);

function ok(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function fail(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function requireScope(person, scope) {
  if (!person.scopes.includes(scope)) {
    throw new Error(`permission denied: ${scope}`);
  }
}

function registerTools(server, person) {
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => register(name, config, async (...args) => {
    try {
      const result = await handler(...args);
      recordAudit(person.id, person.tokenId ?? null, name, !result?.isError, result?.isError ? 'tool returned error' : '');
      return result;
    } catch (error) {
      recordAudit(person.id, person.tokenId ?? null, name, false, error instanceof Error ? error.message : String(error));
      throw error;
    }
  });

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description: 'Return the authenticated person, team, and scopes.',
      inputSchema: z.object({}),
    },
    async () => ok(JSON.stringify({
      id: person.id,
      name: person.name,
      team: person.team,
      scopes: person.scopes,
    }, null, 2)),
  );

  server.registerTool(
    'memory_read',
    {
      title: 'Read personal memory',
      description: 'Read the authenticated person’s memory. Omit key to read all keys.',
      inputSchema: z.object({
        key: z.string().optional().describe('Optional memory key'),
      }),
    },
    async ({ key }) => {
      try {
        requireScope(person, 'memory:read');
        const rows = memoryRead(person.id, key);
        return ok(JSON.stringify(rows, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'memory_write',
    {
      title: 'Write personal memory',
      description: 'Write a key/value into the authenticated person’s memory. Other people cannot read it.',
      inputSchema: z.object({
        key: z.string().min(1).max(120),
        value: z.string().min(1).max(20000),
        tags: z.array(z.string()).optional(),
      }),
    },
    async ({ key, value, tags }) => {
      try {
        requireScope(person, 'memory:write');
        const payload = tags?.length ? JSON.stringify({ value, tags }) : value;
        const result = memoryWrite(person.id, key, payload);
        return ok(JSON.stringify(result, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'knowledge_search',
    {
      title: 'Search knowledge base',
      description: 'Search company/team/person knowledge. Results are filtered by the token’s ACL before returning.',
      inputSchema: z.object({
        query: z.string().min(1).max(500),
        collection: z.string().optional().describe('Optional collection: company, team-content, team-sales, person-alice...'),
        mode: z.enum(['keyword', 'vector', 'hybrid']).optional().describe('keyword = FTS5, vector = local lexical vector, hybrid = RRF'),
        page: z.number().int().min(1).optional(),
        page_size: z.number().int().min(1).max(20).optional(),
        limit: z.number().int().min(1).max(10).optional(),
      }),
    },
    async ({ query, collection, mode, page, page_size, limit }) => {
      try {
        requireScope(person, 'knowledge:read');
        const result = searchKnowledge(person, query, {
          collection: collection ?? '',
          mode: mode ?? 'hybrid',
          page: page ?? 1,
          page_size: page_size ?? limit ?? 6,
          limit: limit ?? 6,
        });
        return ok(JSON.stringify({
          ...result,
          person: person.id,
          team: person.team,
        }, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'skill_list',
    {
      title: 'List capability packs',
      description: 'List capability packs the authenticated person can use.',
      inputSchema: z.object({}),
    },
    async () => {
      try {
        requireScope(person, 'skill:read');
        return ok(JSON.stringify(listCapabilities(person), null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'skill_get',
    {
      title: 'Get capability pack or skill',
      description: 'Get a capability pack manifest, instructions, checklist, and optionally one SKILL.md.',
      inputSchema: z.object({
        name: z.string().min(1).max(120),
        skill: z.string().optional().describe('Optional skill name inside the pack'),
      }),
    },
    async ({ name, skill }) => {
      try {
        requireScope(person, 'skill:read');
        const pack = getCapability(person, name, skill ?? '');
        return ok(JSON.stringify(pack, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'standard_get',
    {
      title: 'Get acceptance standard',
      description: 'Get the acceptance checklist for a capability pack.',
      inputSchema: z.object({
        name: z.string().optional().describe('Capability pack name; defaults to solo-to-team'),
      }),
    },
    async ({ name }) => {
      try {
        requireScope(person, 'skill:read');
        const pack = getCapability(person, name ?? 'solo-to-team', '');
        return ok(JSON.stringify({
          name: pack.name,
          version: pack.version,
          checklist: pack.checklist,
        }, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'sync_result',
    {
      title: 'Sync result to cloud',
      description: 'Employee-initiated result upload. Writes a result package; visibility is chosen by the employee.',
      inputSchema: z.object({
        run_id: z.string().min(1).max(80),
        task: z.string().min(1).max(500),
        agent: z.string().min(1).max(120),
        summary: z.string().max(5000).optional(),
        capability_pack: z.string().max(120).optional(),
        artifacts: z.array(z.object({
          name: z.string().min(1).max(200),
          content: z.string().max(1_000_000).optional().describe('Text artifact content, max 1MB'),
          sha256: z.string().optional(),
          size: z.number().int().optional(),
        })).max(20).optional(),
        acceptance: z.object({
          status: z.enum(['pass', 'fail', 'not_run']),
          checklist: z.array(z.string()).optional(),
          notes: z.string().max(2000).optional(),
        }).optional(),
        visibility: z.enum(['private', 'team', 'company']).optional(),
        notes: z.string().max(5000).optional(),
        finished_at: z.string().optional(),
      }),
    },
    async (input) => {
      try {
        requireScope(person, 'result:sync');
        const result = syncResult(person, input);
        return ok(JSON.stringify(result, null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    'result_search',
    {
      title: 'Search results',
      description: 'Search result packages visible to the authenticated person.',
      inputSchema: z.object({
        query: z.string().max(300).optional(),
        limit: z.number().int().min(1).max(30).optional(),
      }),
    },
    async ({ query, limit }) => {
      try {
        requireScope(person, 'result:read');
        return ok(JSON.stringify(searchResults(person, query ?? '', limit ?? 10), null, 2));
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  );
}

const buildServer = (ctx) => {
  const personId = ctx.authInfo?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) throw new Error('unknown authenticated person');
  const server = new McpServer({
    name: 'capcloud',
    version: '0.2.0',
  });
  const authScopes = Array.isArray(ctx.authInfo?.scopes) ? ctx.authInfo.scopes : person.scopes;
  registerTools(server, { ...person, scopes: authScopes, tokenId: ctx.authInfo?.tokenId });
  return server;
};

const RATE_LIMIT = Number(process.env.CAPCLOUD_RATE_LIMIT ?? 120);
const rateWindows = new Map();

function checkRateLimit(token) {
  const key = sha256(token);
  const now = Date.now();
  const window = rateWindows.get(key);
  if (!window || window.resetAt <= now) {
    rateWindows.set(key, { count: 1, resetAt: now + 60_000 });
    return;
  }
  window.count += 1;
  if (window.count > RATE_LIMIT) {
    throw new OAuthError(OAuthErrorCode.TooManyRequests, `rate limit exceeded: max ${RATE_LIMIT} requests per minute per token`);
  }
}

const verifier = {
  async verifyAccessToken(token) {
    try {
      checkRateLimit(token);
    } catch (error) {
      recordTokenFailure(token);
      throw error;
    }
    const verified = verifyToken(token);
    const person = verified ? peopleById.get(verified.personId) : undefined;
    if (!verified || !person) {
      recordTokenFailure(token);
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'unknown, revoked, or expired token');
    }
    return {
      token,
      clientId: person.id,
      scopes: verified.scopes,
      expiresAt: Math.floor(new Date(verified.expiresAt).getTime() / 1000),
      resource: MCP_URL,
      tokenId: verified.tokenId,
    };
  },
};

const handler = createMcpHandler(buildServer);
const app = createMcpExpressApp();
const auth = requireBearerAuth({ verifier, expectedResource: MCP_URL });
const nodeHandler = toNodeHandler(handler);

const UPLOAD_ROOT = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
const uploads = new Map();

function safeRel(value) {
  const rel = path.posix.normalize(String(value).replaceAll('\\', '/')).replace(/^\/+/, '');
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw new Error(`invalid file path: ${value}`);
  }
  return rel;
}

function apiPerson(req, res) {
  const personId = req.auth?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) {
    res.status(401).json({ error: 'unknown authenticated person' });
    return null;
  }
  return person;
}

function apiError(res, status, message, extra = {}) {
  res.status(status).json({ error: message, ...extra });
}

app.post('/api/uploads/init', auth, express.json({ limit: '2mb' }), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  if (!person.scopes.includes('result:sync')) return apiError(res, 403, 'result:sync scope required');

  const body = req.body ?? {};
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(String(body.run_id ?? ''))) {
    return apiError(res, 400, 'run_id only allows letters, numbers, dot, underscore, hyphen (max 80)');
  }
  if (!['private', 'team', 'company'].includes(body.visibility ?? 'private')) {
    return apiError(res, 400, 'visibility must be private, team, or company');
  }
  if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > 200) {
    return apiError(res, 400, 'files must be an array of 1..200');
  }

  const uploadId = `up_${crypto.randomBytes(12).toString('hex')}`;
  const dir = path.join(UPLOAD_ROOT, uploadId);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const files = body.files.map((file, index) => {
      const rel = safeRel(file.path);
      const size = Number(file.size);
      if (!Number.isInteger(size) || size < 0) throw new Error(`invalid size for ${rel}`);
      const fileId = `f${index}`;
      const tempPath = path.join(dir, `${fileId}.part`);
      if (size === 0) fs.writeFileSync(tempPath, '');
      return {
        fileId,
        path: rel,
        size,
        sha256: String(file.sha256 ?? ''),
        mime: String(file.mime ?? 'application/octet-stream'),
        received: 0,
        tempPath,
      };
    });
    uploads.set(uploadId, {
      id: uploadId,
      personId: person.id,
      runId: String(body.run_id),
      task: String(body.task ?? ''),
      agent: String(body.agent ?? ''),
      summary: String(body.summary ?? ''),
      capabilityPack: String(body.capability_pack ?? 'solo-to-team@0.2.0'),
      acceptance: body.acceptance ?? { status: 'not_run', checklist: [] },
      visibility: body.visibility ?? 'private',
      notes: String(body.notes ?? ''),
      files,
    });
    res.status(201).json({
      upload_id: uploadId,
      run_id: String(body.run_id),
      files: files.map((file) => ({
        file_id: file.fileId,
        path: file.path,
        size: file.size,
        sha256: file.sha256,
        received: 0,
      })),
    });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    apiError(res, 400, error instanceof Error ? error.message : String(error));
  }
});

app.put(
  '/api/uploads/:uploadId/files/:fileId',
  auth,
  express.raw({ type: 'application/octet-stream', limit: '50mb' }),
  (req, res) => {
    const person = apiPerson(req, res);
    if (!person) return;
    const session = uploads.get(req.params.uploadId);
    if (!session) return apiError(res, 404, 'upload session not found');
    if (session.personId !== person.id) return apiError(res, 403, 'upload belongs to another person');
    const file = session.files.find((item) => item.fileId === req.params.fileId);
    if (!file) return apiError(res, 404, 'file not found in upload session');
    const chunk = req.body;
    if (!Buffer.isBuffer(chunk)) return apiError(res, 400, 'raw application/octet-stream body required');
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isInteger(offset) || offset !== file.received) {
      return apiError(res, 409, 'offset mismatch', { expected_offset: file.received });
    }
    if (file.received + chunk.length > file.size) {
      return apiError(res, 400, 'chunk exceeds declared file size');
    }
    fs.appendFileSync(file.tempPath, chunk);
    file.received += chunk.length;
    res.json({ file_id: file.fileId, received: file.received, size: file.size, done: file.received === file.size });
  },
);

app.get('/api/uploads/:uploadId', auth, (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const session = uploads.get(req.params.uploadId);
  if (!session) return apiError(res, 404, 'upload session not found');
  if (session.personId !== person.id) return apiError(res, 403, 'upload belongs to another person');
  res.json({
    upload_id: session.id,
    run_id: session.runId,
    files: session.files.map((file) => ({ file_id: file.fileId, path: file.path, size: file.size, received: file.received, done: file.received === file.size })),
  });
});

app.post('/api/uploads/:uploadId/complete', auth, (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const session = uploads.get(req.params.uploadId);
  if (!session) return apiError(res, 404, 'upload session not found');
  if (session.personId !== person.id) return apiError(res, 403, 'upload belongs to another person');

  for (const file of session.files) {
    if (file.received !== file.size) return apiError(res, 409, 'upload incomplete', { file_id: file.fileId, received: file.received, size: file.size });
    const actual = fs.existsSync(file.tempPath) ? sha256(fs.readFileSync(file.tempPath)) : '';
    if (!actual || (file.sha256 && actual !== file.sha256)) {
      return apiError(res, 422, 'file hash mismatch', { file_id: file.fileId, expected: file.sha256, actual });
    }
    file.actualSha256 = actual;
  }

  const base = path.join(RESULTS_DIR, person.id, session.runId);
  fs.mkdirSync(base, { recursive: true });
  const artifacts = [];
  try {
    for (const file of session.files) {
      const target = path.join(base, ...file.path.split('/'));
      if (!target.startsWith(base + path.sep)) throw new Error(`path escapes result dir: ${file.path}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(file.tempPath, target);
      artifacts.push({
        name: file.path,
        sha256: file.actualSha256,
        size: file.size,
        mime: file.mime,
        kind: 'file',
        path: path.relative(RESULTS_DIR, target).replaceAll('\\', '/'),
        source_path: file.path,
        upload_status: 'complete',
      });
    }

    const manifestSha256 = sha256(JSON.stringify(artifacts));

    const payload = {
      run_id: session.runId,
      person_id: person.id,
      person_name: person.name,
      team: person.team,
      task: session.task,
      agent: session.agent,
      summary: session.summary,
      capability_pack: session.capabilityPack,
      artifacts,
      manifest_sha256: manifestSha256,
      acceptance: session.acceptance,
      visibility: session.visibility,
      notes: session.notes,
      finished_at: new Date().toISOString(),
    };
    const id = recordResult(person, payload);
    recordAudit(person.id, req.auth?.tokenId ?? null, 'uploads.complete', true, `${session.runId} ${artifacts.length} files`);
    fs.rmSync(path.join(UPLOAD_ROOT, session.id), { recursive: true, force: true });
    uploads.delete(session.id);
    res.json({ id, run_id: session.runId, visibility: session.visibility, artifacts, path: `data/results/${person.id}/${session.runId}` });
  } catch (error) {
    apiError(res, 500, error instanceof Error ? error.message : String(error));
  }
});

const indexStats = syncKnowledgeIndex();
console.error(`[capcloud] knowledge index: ${indexStats.docs} docs / ${indexStats.chunks} chunks`);

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'capcloud', version: '0.2.0' });
});
app.all('/mcp', auth, (req, res) => void nodeHandler(req, res, req.body));

app.listen(PORT, HOST, () => {
  console.error(`[capcloud] listening on ${MCP_URL.href}`);
  console.error(`[capcloud] health: http://${HOST}:${PORT}/health`);
});

