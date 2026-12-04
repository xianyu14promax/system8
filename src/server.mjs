import fs from 'node:fs';
import path from 'node:path';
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
import { memoryRead, memoryWrite, searchResults, syncResult } from './store.mjs';
import { initTokens, recordAudit, recordTokenFailure, verifyToken } from './tokens.mjs';
import { DATA_DIR, RESULTS_DIR, ROOT } from './paths.mjs';
import { mountApiV1 } from './api.mjs';
import { completeUpload, getUpload, initUpload, writeUploadChunk } from './uploads.mjs';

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

/**
 * Tool 注册表：既是 MCP 服务端的真实注册来源，也是前端"工具与 MCP"页的数据来源。
 * 改一个地方，两边不会不一致。
 */
const TOOL_DEFS = [
  {
    name: 'whoami',
    title: 'Who am I',
    description: 'Return the authenticated person, team, and scopes.',
    inputSchema: z.object({}),
    run: ({ person }) => ok(JSON.stringify({ id: person.id, name: person.name, team: person.team, scopes: person.scopes }, null, 2)),
  },
  {
    name: 'memory_read',
    title: 'Read personal memory',
    description: 'Read the authenticated person’s memory. Omit key to read all keys.',
    scope: 'memory:read',
    inputSchema: z.object({ key: z.string().optional().describe('Optional memory key') }),
    run: ({ person, input }) => {
      requireScope(person, 'memory:read');
      return ok(JSON.stringify(memoryRead(person.id, input.key), null, 2));
    },
  },
  {
    name: 'memory_write',
    title: 'Write personal memory',
    description: 'Write a key/value into the authenticated person’s memory. Other people cannot read it.',
    scope: 'memory:write',
    inputSchema: z.object({
      key: z.string().min(1).max(120),
      value: z.string().min(1).max(20000),
      tags: z.array(z.string()).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'memory:write');
      const payload = input.tags?.length ? JSON.stringify({ value: input.value, tags: input.tags }) : input.value;
      return ok(JSON.stringify(memoryWrite(person.id, input.key, payload), null, 2));
    },
  },
  {
    name: 'knowledge_search',
    title: 'Search knowledge base',
    description: 'Search company/team/person knowledge. Results are filtered by the token’s ACL before returning.',
    scope: 'knowledge:read',
    inputSchema: z.object({
      query: z.string().min(1).max(500),
      collection: z.string().optional().describe('Optional collection: company, team-content, team-sales, person-alice...'),
      mode: z.enum(['keyword', 'vector', 'hybrid']).optional().describe('keyword = FTS5, vector = local lexical vector, hybrid = RRF'),
      page: z.number().int().min(1).optional(),
      page_size: z.number().int().min(1).max(20).optional(),
      limit: z.number().int().min(1).max(10).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'knowledge:read');
      const result = searchKnowledge(person, input.query, {
        collection: input.collection ?? '',
        mode: input.mode ?? 'hybrid',
        page: input.page ?? 1,
        page_size: input.page_size ?? input.limit ?? 6,
        limit: input.limit ?? 6,
      });
      return ok(JSON.stringify({ ...result, person: person.id, team: person.team }, null, 2));
    },
  },
  {
    name: 'skill_list',
    title: 'List capability packs',
    description: 'List capability packs the authenticated person can use.',
    scope: 'skill:read',
    inputSchema: z.object({}),
    run: ({ person }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(listCapabilities(person), null, 2));
    },
  },
  {
    name: 'skill_get',
    title: 'Get capability pack or skill',
    description: 'Get a capability pack manifest, instructions, checklist, and optionally one SKILL.md.',
    scope: 'skill:read',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      skill: z.string().optional().describe('Optional skill name inside the pack'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(getCapability(person, input.name, input.skill ?? ''), null, 2));
    },
  },
  {
    name: 'standard_get',
    title: 'Get acceptance standard',
    description: 'Get the acceptance checklist for a capability pack.',
    scope: 'skill:read',
    inputSchema: z.object({ name: z.string().optional().describe('Capability pack name; defaults to solo-to-team') }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      const pack = getCapability(person, input.name ?? 'solo-to-team', '');
      return ok(JSON.stringify({ name: pack.name, version: pack.version, checklist: pack.checklist }, null, 2));
    },
  },
  {
    name: 'sync_result',
    title: 'Sync result to cloud',
    description: 'Employee-initiated result upload. Writes a result package; visibility is chosen by the employee.',
    scope: 'result:sync',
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
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      return ok(JSON.stringify(syncResult(person, input), null, 2));
    },
  },
  {
    name: 'result_search',
    title: 'Search results',
    description: 'Search result packages visible to the authenticated person.',
    scope: 'result:read',
    inputSchema: z.object({
      query: z.string().max(300).optional(),
      limit: z.number().int().min(1).max(30).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:read');
      return ok(JSON.stringify(searchResults(person, input.query ?? '', input.limit ?? 10), null, 2));
    },
  },
];

const TOOL_REGISTRY = TOOL_DEFS.map(({ name, title, description, scope }) => ({ name, title, description, scope }));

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

  for (const tool of TOOL_DEFS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema },
      async (input) => {
        try {
          return await tool.run({ person, input: input ?? {} });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    );
  }
}

const buildServer = (ctx) => {
  const personId = ctx.authInfo?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) throw new Error('unknown authenticated person');
  const server = new McpServer({ name: 'capcloud', version: '0.2.0' });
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

function apiPerson(req, res) {
  const personId = req.auth?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) {
    res.status(401).json({ error: 'unknown authenticated person' });
    return null;
  }
  return person;
}

function legacyScope(scope) {
  return (req, res, next) => {
    if (!req.auth?.scopes?.includes(scope)) {
      return res.status(403).json({ error: `scope required: ${scope}` });
    }
    next();
  };
}

// 兼容旧 CLI 路径：Bearer Token 直连上传。响应结构与既有测试保持字节级一致。
app.post('/api/uploads/init', auth, legacyScope('result:sync'), express.json({ limit: '2mb' }), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = initUpload(person, req.body ?? {});
  res.status(outcome.status).json(outcome.json);
});

app.put(
  '/api/uploads/:uploadId/files/:fileId',
  auth,
  legacyScope('result:sync'),
  express.raw({ type: 'application/octet-stream', limit: '50mb' }),
  (req, res) => {
    const person = apiPerson(req, res);
    if (!person) return;
    const outcome = writeUploadChunk(person, req.params.uploadId, req.params.fileId, req.body, req.query.offset);
    res.status(outcome.status).json(outcome.json);
  },
);

app.get('/api/uploads/:uploadId', auth, legacyScope('result:sync'), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = getUpload(person, req.params.uploadId);
  res.status(outcome.status).json(outcome.json);
});

app.post('/api/uploads/:uploadId/complete', auth, legacyScope('result:sync'), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = completeUpload(person, req.params.uploadId, req.auth?.tokenId ?? null);
  res.status(outcome.status).json(outcome.json);
});

const indexStats = syncKnowledgeIndex();
console.error(`[capcloud] knowledge index: ${indexStats.docs} docs / ${indexStats.chunks} chunks`);

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'capcloud', version: '0.3.0' });
});
app.all('/mcp', auth, (req, res) => void nodeHandler(req, res, req.body));

mountApiV1(app, { peopleById, toolRegistry: TOOL_REGISTRY, mcpUrl: MCP_URL.href });

// 浏览器前端：生产构建产物 single-origin 提供，避免 CORS 与跨站 cookie 问题。
const WEB_DIST = process.env.CAPCLOUD_WEB_DIST
  ? path.resolve(process.env.CAPCLOUD_WEB_DIST)
  : path.join(ROOT, 'web', 'dist');
if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api|mcp|health).*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
  console.error(`[capcloud] web ui: ${WEB_DIST}`);
} else {
  console.error(`[capcloud] web ui not built yet: ${WEB_DIST}`);
}

app.listen(PORT, HOST, () => {
  console.error(`[capcloud] listening on ${MCP_URL.href}`);
  console.error(`[capcloud] health: http://${HOST}:${PORT}/health`);
});

export { TOOL_REGISTRY, app };
