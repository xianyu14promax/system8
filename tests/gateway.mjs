import './test-bootstrap.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

/**
 * 本地模型网关端到端验证：真实 HTTP 服务 + 真实 SQLite + 本地 mock 上游。
 * 不连接外网、不读真实用户配置；HOME 指向临时目录。
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8796;
const MOCK_PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 's8-gateway-home-'));
fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
const codexFile = path.join(fakeHome, '.codex', 'config.toml');
const originalCodex = [
  'model_provider = "custom"',
  'model = "gpt-6.3-astra"',
  '',
  '[model_providers.custom]',
  'name = "custom"',
  'base_url = "https://example.invalid/v1"',
  'wire_api = "responses"',
  '',
  '[mcp_servers.keep]',
  'url = "http://127.0.0.1:1/mcp"',
  '',
].join('\n');
fs.writeFileSync(codexFile, originalCodex);
const originalSha = crypto.createHash('sha256').update(fs.readFileSync(codexFile)).digest('hex');

// 现有仓库的 team.mjs 在导入时就会读取 workspaces 表；全新测试库先补上这张基础表，与服务现有真实库保持一致。
{
  const seedDb = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  seedDb.exec(`CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY, person_id TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft', visibility TEXT NOT NULL DEFAULT 'private',
    plan_json TEXT NOT NULL DEFAULT '[]', context_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_opened_at TEXT NOT NULL
  )`);
  seedDb.close();
}

const upstreamCalls = [];
const mockServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch {}
  upstreamCalls.push({
    url: req.url, method: req.method, auth: req.headers.authorization ?? '',
    apiKey: req.headers['x-api-key'] ?? '', googKey: req.headers['x-goog-api-key'] ?? '',
    anthropicBeta: req.headers['anthropic-beta'] ?? '', body,
  });
  if (req.url === '/v1/models' || req.url === '/ok/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-chat' }, { id: 'mock-new' }] }));
    return;
  }
  if (req.url === '/anth/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'anth-mock' }, { id: 'anth-tool' }, { id: 'anth-new' }] }));
    return;
  }
  if (req.url === '/gem/v1beta/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'models/gem-mock' }, { name: 'models/gem-tool' }] }));
    return;
  }
  if (req.url.startsWith('/fail')) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock upstream exploded' } }));
    return;
  }
  if (req.url === '/anth/v1/messages') {
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
    const isTool = String(body.model ?? '').includes('tool');
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (event, obj) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
      send('message_start', { type: 'message_start', message: { id: 'msg_anth', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 4, output_tokens: 1 } } });
      if (isTool) {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } });
      } else {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic ' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stream' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } });
      }
      send('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_anth', type: 'message', role: 'assistant', model: body.model,
      content: isTool
        ? [{ type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } }]
        : [{ type: 'text', text: `anthropic reply for ${body.model}` }],
      stop_reason: isTool ? 'tool_use' : 'end_turn',
      usage,
    }));
    return;
  }
  const gemMatch = req.url.match(/^\/gem\/v1beta\/models\/(.+?):(generateContent|streamGenerateContent)(?:\?|$)/);
  if (gemMatch) {
    const model = decodeURIComponent(gemMatch[1]);
    const action = gemMatch[2];
    const isTool = model.includes('tool');
    const usageMetadata = { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13, cachedContentTokenCount: 2 };
    const jsonBody = {
      candidates: [{
        content: { role: 'model', parts: isTool ? [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] : [{ text: `gemini reply for ${model}` }] },
        finishReason: 'STOP',
      }],
      usageMetadata,
    };
    if (action === 'streamGenerateContent' || /[?&]alt=sse/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (isTool) {
        send(jsonBody);
      } else {
        send({ candidates: [{ content: { role: 'model', parts: [{ text: 'gemini ' }] } }] });
        send({ candidates: [{ content: { role: 'model', parts: [{ text: 'stream' }] } }] });
        send({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata });
      }
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(jsonBody));
    return;
  }
  if (req.url === '/v1/chat/completions' || req.url === '/ok/v1/chat/completions' || req.url === '/v1/responses' || req.url === '/resp/v1/responses') {
    if (req.url === '/v1/responses' || req.url === '/resp/v1/responses') {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const send = (event, obj) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
        send('response.created', { type: 'response.created', response: { id: 'resp_up', object: 'response', status: 'in_progress', model: body.model, output: [] } });
        send('response.output_text.delta', { type: 'response.output_text.delta', delta: 'responses ' });
        send('response.output_text.delta', { type: 'response.output_text.delta', delta: 'stream' });
        send('response.completed', { type: 'response.completed', response: { id: 'resp_up', object: 'response', status: 'completed', model: body.model, output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses stream' }] }], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_upstream', object: 'response', status: 'completed', model: body.model, output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses pass-through' }] }], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } }));
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (body.model === 'tool-model') {
        send({ id: 'chatcmpl-tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] } }] });
        send({ id: 'chatcmpl-tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] });
      } else {
        send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'mock ' } }] });
        send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'stream' } }] });
      }
      send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `mock reply for ${body.model}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});
await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    CAPCLOUD_DATA_DIR: tmp,
    CAPCLOUD_PORT: String(PORT),
    CAPCLOUD_HOME_DIR: fakeHome,
    NODE_OPTIONS: '--max-old-space-size=512',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
server.stderr.on('data', (chunk) => { logs += chunk.toString(); });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function waitHealth() {
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server did not become healthy\n${logs.slice(-2000)}`);
}

async function login(token) {
  const response = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}: ${await response.text()}`);
  return response.headers.get('set-cookie')?.split(';')[0];
}

async function call(cookie, method, url, body) {
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      'x-system8-request': '1',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

async function gw(token, method, url, body, extraHeaders = {}) {
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(!token ? {} : { 'x-system8-agent': 'codex-test' }),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, text, json };
}

try {
  await waitHealth();
  const cookie = await login(demoToken('carol'));

  const overview0 = await call(cookie, 'GET', '/api/v1/gateway/overview');
  check('GET /gateway/overview 200', overview0.status === 200, String(overview0.status));
  check('初始没有共享供应商', (overview0.json?.data?.providers ?? []).length === 0, JSON.stringify(overview0.json?.data?.providers));
  const codexAgent = (overview0.json?.data?.agents ?? []).find((item) => item.key === 'codex');
  check('Codex 被识别为支持接入的 Agent', codexAgent?.supported === true, JSON.stringify(codexAgent));
  check('Codex 初始显示直连模型', codexAgent?.mode === 'direct' && codexAgent?.label.includes('gpt-6.3-astra'), codexAgent?.label);
  check('网关地址与主服务同源', overview0.json?.data?.gateway?.base_url === `${BASE}/gw/v1`, overview0.json?.data?.gateway?.base_url);

  // ---------- 供应商 CRUD ----------
  const secretKey = 'sk-test-secret-1234567890';
  const created = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Chat', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}`, api_key: secretKey,
    models: ['mock-chat'], key_policy: 'sticky', input_price: 2, output_price: 4,
  });
  check('POST /gateway/providers 201', created.status === 201, `${created.status} ${created.json?.error?.code ?? ''}`);
  const provider = created.json?.data;
  check('响应不回传明文 API Key', !JSON.stringify(created.json).includes(secretKey) && provider?.key_count === 1 && provider?.has_key === true, JSON.stringify(provider?.keys));
  const providerId = provider?.id;

  const secret2 = 'sk-second-secret-abcdef';
  const addedKey = await call(cookie, 'POST', `/api/v1/gateway/providers/${providerId}/keys`, { api_key: secret2 });
  check('添加第二把 Key 且只显示掩码', addedKey.status === 201 && addedKey.json?.data?.key_count === 2 && !JSON.stringify(addedKey.json).includes(secret2), `status=${addedKey.status} count=${addedKey.json?.data?.key_count}`);

  const discovered = await call(cookie, 'POST', `/api/v1/gateway/providers/${providerId}/models/discover`, {});
  check('发现模型接口 200', discovered.status === 200 && discovered.json?.data?.count === 2, `${discovered.status} ${JSON.stringify(discovered.json?.data?.models ?? discovered.json?.error)}`);
  check('发现模型记录新增/保留', (discovered.json?.data?.added ?? []).includes('mock-new') && discovered.json?.data?.provider?.models?.includes('mock-chat'), JSON.stringify({ added: discovered.json?.data?.added, removed: discovered.json?.data?.removed }));
  // 恢复后续测试需要的模型名
  const restoredModels = await call(cookie, 'PUT', `/api/v1/gateway/providers/${providerId}`, { models: ['mock-chat', 'tool-model', 'resp-model'] });
  check('PUT 更新模型列表 200', restoredModels.status === 200 && restoredModels.json?.data?.models?.includes('mock-chat'), JSON.stringify(restoredModels.json?.data?.models));

  // 读取网关 token（只用于测试请求；生产接口不返回明文）
  const db = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  let gatewayToken = db.prepare('SELECT gateway_token FROM gateway_settings WHERE id = 1').get()?.gateway_token;
  db.close();
  check('网关令牌已生成本地存储', typeof gatewayToken === 'string' && gatewayToken.startsWith('s8gw_'), String(gatewayToken).slice(0, 8));

  // ---------- 网关鉴权 ----------
  const noAuth = await gw('', 'POST', '/gw/v1/responses', { model: 'mock-chat', input: 'hi' });
  check('无令牌访问网关 401', noAuth.status === 401, String(noAuth.status));
  const badAuth = await gw('bad-token', 'POST', '/gw/v1/responses', { model: 'mock-chat', input: 'hi' });
  check('错误令牌访问网关 401', badAuth.status === 401, String(badAuth.status));

  // ---------- Responses → Chat 非流式 ----------
  const nonstream = await gw(gatewayToken, 'POST', '/gw/v1/responses', { model: 'mock-chat', instructions: 'You are concise.', input: 'hello', max_output_tokens: 64 });
  check('Responses→Chat 非流式 200', nonstream.status === 200 && nonstream.json?.object === 'response', `${nonstream.status} ${nonstream.text.slice(0, 120)}`);
  const outText = nonstream.json?.output?.[0]?.content?.[0]?.text;
  check('非流式响应转回 Responses 文本', outText === 'mock reply for mock-chat', String(outText));
  const lastCall = upstreamCalls.filter((item) => item.url === '/v1/chat/completions').pop();
  check('上游收到 Chat 协议请求', lastCall?.body?.messages?.[0]?.role === 'system' && lastCall?.body?.messages?.[0]?.content === 'You are concise.' && lastCall?.body?.messages?.[1]?.content === 'hello', JSON.stringify(lastCall?.body?.messages));
  check('上游使用供应商 Key', lastCall?.auth === `Bearer ${secretKey}` || lastCall?.auth === `Bearer ${secret2}`, lastCall?.auth?.slice(0, 14));

  // ---------- Responses → Chat 流式 ----------
  const streamRes = await fetch(`${BASE}/gw/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json', 'x-system8-agent': 'codex-stream' },
    body: JSON.stringify({ model: 'mock-chat', input: 'hello stream', stream: true }),
  });
  const streamText = await streamRes.text();
  check('Responses→Chat 流式 200 SSE', streamRes.status === 200 && String(streamRes.headers.get('content-type')).includes('text/event-stream'), `${streamRes.status} ${streamRes.headers.get('content-type')}`);
  check('流式事件包含文本增量与完成', streamText.includes('event: response.output_text.delta') && streamText.includes('mock ') && streamText.includes('event: response.completed'), streamText.slice(0, 180));
  check('流式事件未泄漏上游 Chat 原始块', !streamText.includes('chat.completion.chunk') && !streamText.includes('[DONE]'), streamText.includes('chat.completion.chunk') ? 'leaked chat chunk' : '');

  // ---------- 工具调用流式 ----------
  const toolStreamRes = await fetch(`${BASE}/gw/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'tool-model', input: 'read it', stream: true, tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] }),
  });
  const toolText = await toolStreamRes.text();
  check('工具调用转成 function_call 事件', toolText.includes('event: response.output_item.added') && toolText.includes('response.function_call_arguments.delta') && toolText.includes('read_file') && toolText.includes('a.txt'), toolText.slice(0, 220));
  const toolUpstream = upstreamCalls.filter((item) => item.url === '/v1/chat/completions' && item.body?.tools).pop();
  check('工具定义转成 Chat tools', toolUpstream?.body?.tools?.[0]?.function?.name === 'read_file', JSON.stringify(toolUpstream?.body?.tools));

  // ---------- Chat 入站直通 ----------
  const chatNon = await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'hi chat' }] });
  check('Chat 入站非流式直通 200', chatNon.status === 200 && chatNon.json?.choices?.[0]?.message?.content === 'mock reply for mock-chat', `${chatNon.status}`);
  const chatStreamRes = await fetch(`${BASE}/gw/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'hi chat stream' }], stream: true }),
  });
  const chatStreamText = await chatStreamRes.text();
  check('Chat 入站流式直通并保留原始事件', chatStreamRes.status === 200 && chatStreamText.includes('chat.completion.chunk') && chatStreamText.includes('[DONE]'), chatStreamText.slice(0, 100));

  // ---------- 失败切换 ----------
  const responsesProvider = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Responses', protocol: 'responses', base_url: `http://127.0.0.1:${MOCK_PORT}/resp`, api_key: 'sk-resp-key-123456789', models: ['resp-through'],
  });
  check('创建 Responses 上游', responsesProvider.status === 201, `${responsesProvider.status}`);
  const through = await gw(gatewayToken, 'POST', '/gw/v1/responses', { model: 'resp-through', input: 'hello responses', stream: false });
  check('Responses→Responses 直通并回传 usage', through.status === 200 && through.json?.output?.[0]?.content?.[0]?.text === 'responses pass-through' && through.json?.usage?.total_tokens === 8, `${through.status} ${through.text.slice(0, 120)}`);
  // ---------- 失败切换 ----------
  const failProvider = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Fail', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/fail`, api_key: 'sk-fail-key-123456789', models: ['failover-model'],
  });
  const okProvider = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock OK', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/ok`, api_key: 'sk-ok-key-123456789', models: ['failover-model', 'resp-model'],
  });
  check('创建失败上游与成功上游', failProvider.status === 201 && okProvider.status === 201, `${failProvider.status}/${okProvider.status}`);
  const failover = await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: 'failover-model', messages: [{ role: 'user', content: 'switch please' }] });
  check('失败上游自动切换到下一个供应商', failover.status === 200 && failover.json?.choices?.[0]?.message?.content?.includes('failover-model'), `${failover.status} ${failover.text.slice(0, 120)}`);

  const overview1 = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const d1 = overview1.json?.data;
  check('总览统计已有调用与成功率', d1?.today?.calls >= 6 && d1?.today?.success_rate === 100, JSON.stringify(d1?.today));
  check('总览统计 Token 与估算费用', d1?.today?.tokens > 0 && d1?.today?.cost_cny > 0, JSON.stringify({ tokens: d1?.today?.tokens, cost: d1?.today?.cost_cny }));
  check('近期换上游计数 >= 1', d1?.gateway?.recent_failovers >= 1, String(d1?.gateway?.recent_failovers));
  const reqLogs = d1?.requests ?? [];
  check('请求日志记录协议互转', reqLogs.some((row) => row.protocol_in === 'responses' && row.protocol_upstream === 'chat' && row.status === 'ok'), JSON.stringify(reqLogs[0]));
  check('请求日志记录换上游次数', reqLogs.some((row) => row.failovers >= 1), JSON.stringify(reqLogs.find((row) => row.failovers >= 1)));
  check('总览和日志不泄漏任何上游 Key', !JSON.stringify(overview1.json).includes(secretKey) && !JSON.stringify(overview1.json).includes(secret2) && !JSON.stringify(overview1.json).includes('sk-fail-key'), 'secret leak check');

  // ---------- 四协议：Anthropic / Gemini 供应商与互转 ----------
  const anthSecret = 'sk-anth-secret-123456789';
  const anthCreated = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Anthropic', protocol: 'anthropic', base_url: `http://127.0.0.1:${MOCK_PORT}/anth`,
    api_key: anthSecret, models: ['anth-mock', 'anth-tool'],
  });
  check('创建 Anthropic 协议供应商 201', anthCreated.status === 201 && anthCreated.json?.data?.protocol === 'anthropic' && anthCreated.json?.data?.protocol_label === 'Anthropic Messages', `${anthCreated.status} ${JSON.stringify(anthCreated.json?.data?.protocol)} ${anthCreated.json?.error?.message ?? ''}`);
  const anthId = anthCreated.json?.data?.id;
  const anthDiscovered = await call(cookie, 'POST', `/api/v1/gateway/providers/${anthId}/models/discover`, {});
  const anthModelsCall = upstreamCalls.filter((item) => item.url === '/anth/v1/models').pop();
  check('Anthropic 模型发现用 x-api-key 且去掉 models/ 前缀', anthDiscovered.status === 200 && anthModelsCall?.apiKey === anthSecret && anthDiscovered.json?.data?.added?.includes('anth-new') && anthDiscovered.json?.data?.provider?.models?.includes('anth-mock'), JSON.stringify({ status: anthDiscovered.status, apiKey: anthModelsCall?.apiKey?.slice(0, 10), data: anthDiscovered.json?.data?.models ?? anthDiscovered.json?.error }));
  await call(cookie, 'PUT', `/api/v1/gateway/providers/${anthId}`, { models: ['anth-mock', 'anth-tool'] });

  const gemSecret = 'sk-gem-secret-123456789';
  const gemCreated = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Gemini', protocol: 'gemini', base_url: `http://127.0.0.1:${MOCK_PORT}/gem`,
    api_key: gemSecret, models: ['gem-mock', 'gem-tool'],
  });
  check('创建 Gemini 协议供应商 201', gemCreated.status === 201 && gemCreated.json?.data?.protocol === 'gemini' && gemCreated.json?.data?.protocol_label === 'Gemini Native', `${gemCreated.status} ${JSON.stringify(gemCreated.json?.data?.protocol)} ${gemCreated.json?.error?.message ?? ''}`);
  const gemId = gemCreated.json?.data?.id;
  const gemDiscovered = await call(cookie, 'POST', `/api/v1/gateway/providers/${gemId}/models/discover`, {});
  const gemModelsCall = upstreamCalls.filter((item) => item.url === '/gem/v1beta/models').pop();
  check('Gemini 模型发现用 x-goog-api-key 且返回模型名不带前缀', gemDiscovered.status === 200 && gemModelsCall?.googKey === gemSecret && gemDiscovered.json?.data?.provider?.models?.includes('gem-mock') && !JSON.stringify(gemDiscovered.json?.data?.provider?.models ?? []).includes('models/'), JSON.stringify({ status: gemDiscovered.status, googKey: gemModelsCall?.googKey?.slice(0, 10), data: gemDiscovered.json?.data?.provider?.models ?? gemDiscovered.json?.error }));

  const respAnth = await gw(gatewayToken, 'POST', '/gw/v1/responses', {
    model: 'anth-mock', instructions: 'Be brief.', input: 'hello anthropic', max_output_tokens: 64,
  }, { 'x-session-id': 'anth-sess-1' });
  check('Responses→Anthropic 非流式 200', respAnth.status === 200 && respAnth.json?.object === 'response' && respAnth.json?.output?.[0]?.content?.[0]?.text === 'anthropic reply for anth-mock', `${respAnth.status} ${respAnth.text.slice(0, 160)}`);
  const anthUp = upstreamCalls.filter((item) => item.url === '/anth/v1/messages').pop();
  check('Anthropic 上游请求带 x-api-key 并转出 system 与 messages', anthUp?.apiKey === anthSecret && JSON.stringify(anthUp?.body?.system ?? '').includes('Be brief.') && JSON.stringify(anthUp?.body?.messages ?? []).includes('hello anthropic') && anthUp?.body?.model === 'anth-mock', JSON.stringify(anthUp?.body ?? {}).slice(0, 240));
  const ovAnth = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const anthLog = (ovAnth.json?.data?.requests ?? []).find((row) => row.request_model === 'anth-mock');
  check('请求日志写入 session、cache 与 attempts', anthLog?.session_key === 'anth-sess-1' && anthLog?.cache_read_tokens === 3 && anthLog?.cache_write_tokens === 4 && Array.isArray(anthLog?.attempts) && anthLog.attempts.length === 1, JSON.stringify(anthLog));

  const anthToolRes = await fetch(`${BASE}/gw/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json', 'x-session-id': 'anth-stream-1' },
    body: JSON.stringify({
      model: 'anth-tool', input: 'read it', stream: true,
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }),
  });
  const anthToolText = await anthToolRes.text();
  check('Responses→Anthropic 流式含工具调用', anthToolRes.status === 200 && anthToolText.includes('response.output_item.added') && anthToolText.includes('response.function_call_arguments.delta') && anthToolText.includes('read_file') && anthToolText.includes('a.txt') && anthToolText.includes('response.completed'), anthToolText.slice(0, 260));
  const anthToolUp = upstreamCalls.filter((item) => item.url === '/anth/v1/messages').pop()?.body;
  check('Anthropic 上游请求包含 tools.input_schema', Array.isArray(anthToolUp?.tools) && anthToolUp.tools[0]?.name === 'read_file' && Boolean(anthToolUp.tools[0]?.input_schema), JSON.stringify(anthToolUp?.tools ?? []).slice(0, 200));
  const ovAnthStream = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const anthStreamLog = (ovAnthStream.json?.data?.requests ?? []).find((row) => row.session_key === 'anth-stream-1');
  check('流式日志写入首字耗时与缓存用量', anthStreamLog?.status === 'ok' && anthStreamLog?.ttft_ms != null && anthStreamLog?.cache_read_tokens === 3 && anthStreamLog?.cache_write_tokens === 4, JSON.stringify(anthStreamLog));

  const anthIn = await gw('', 'POST', '/gw/v1/messages', {
    model: 'mock-chat', max_tokens: 64, system: 'Be nice.',
    messages: [{ role: 'user', content: 'hi from anthropic' }],
  }, { 'x-api-key': gatewayToken, 'anthropic-version': '2023-06-01' });
  check('Anthropic 入站→Chat 非流式 200', anthIn.status === 200 && anthIn.json?.type === 'message' && anthIn.json?.role === 'assistant' && anthIn.json?.content?.[0]?.text === 'mock reply for mock-chat', `${anthIn.status} ${anthIn.text.slice(0, 180)}`);
  const anthInUp = upstreamCalls.filter((item) => item.url === '/v1/chat/completions').pop();
  check('Anthropic 入站转成 Chat messages', anthInUp?.body?.messages?.[0]?.role === 'system' && JSON.stringify(anthInUp?.body?.messages?.[0]?.content).includes('Be nice.') && JSON.stringify(anthInUp?.body?.messages ?? []).includes('hi from anthropic'), JSON.stringify(anthInUp?.body?.messages ?? []).slice(0, 220));

  const chatToResp = await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', {
    model: 'resp-through', messages: [{ role: 'user', content: 'chat to responses' }],
  });
  check('Chat→Responses 非流式 200', chatToResp.status === 200 && chatToResp.json?.choices?.[0]?.message?.content === 'responses pass-through', `${chatToResp.status} ${chatToResp.text.slice(0, 160)}`);
  const chatToRespStream = await fetch(`${BASE}/gw/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'resp-through', messages: [{ role: 'user', content: 'chat to responses stream' }], stream: true }),
  });
  const c2rText = await chatToRespStream.text();
  check('Chat→Responses 流式转回 Chat chunk', chatToRespStream.status === 200 && c2rText.includes('chat.completion.chunk') && c2rText.includes('responses ') && c2rText.includes('[DONE]'), c2rText.slice(0, 240));

  const respGem = await gw(gatewayToken, 'POST', '/gw/v1/responses', {
    model: 'gem-mock', instructions: 'Be terse.', input: 'hello gemini',
  });
  check('Responses→Gemini 非流式 200', respGem.status === 200 && respGem.json?.object === 'response' && respGem.json?.output?.[0]?.content?.[0]?.text === 'gemini reply for gem-mock', `${respGem.status} ${respGem.text.slice(0, 160)}`);
  const gemUp = upstreamCalls.filter((item) => item.url.includes('/gem/v1beta/models/gem-mock:generateContent')).pop();
  check('Gemini 上游请求带 x-goog-api-key 与 systemInstruction', gemUp?.googKey === gemSecret && JSON.stringify(gemUp?.body?.systemInstruction ?? '').includes('Be terse.') && JSON.stringify(gemUp?.body?.contents ?? []).includes('hello gemini'), JSON.stringify(gemUp?.body ?? {}).slice(0, 240));
  const ovGem = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const gemLog = (ovGem.json?.data?.requests ?? []).find((row) => row.request_model === 'gem-mock');
  check('Gemini 用量缓存字段写入日志', gemLog?.status === 'ok' && gemLog?.cache_read_tokens === 2 && gemLog?.total_tokens === 13, JSON.stringify(gemLog));

  const gemToolRes = await fetch(`${BASE}/gw/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gem-tool', input: 'read gem', stream: true,
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }),
  });
  const gemToolText = await gemToolRes.text();
  check('Responses→Gemini 流式含工具调用', gemToolRes.status === 200 && gemToolText.includes('response.output_item.added') && gemToolText.includes('read_file') && gemToolText.includes('a.txt') && gemToolText.includes('response.completed'), gemToolText.slice(0, 260));
  const gemStreamUp = upstreamCalls.filter((item) => item.url.includes('/gem/v1beta/models/gem-tool:streamGenerateContent')).pop();
  check('Gemini 流式地址带 alt=sse 并转出 tools', gemStreamUp?.url?.includes('alt=sse') && JSON.stringify(gemStreamUp?.body?.tools ?? []).includes('read_file'), JSON.stringify({ url: gemStreamUp?.url, tools: gemStreamUp?.body?.tools }).slice(0, 220));

  const gemIn = await gw('', 'POST', '/gw/v1beta/models/mock-chat:generateContent', {
    systemInstruction: { parts: [{ text: 'Be gemini.' }] },
    contents: [{ role: 'user', parts: [{ text: 'hi from gemini' }] }],
  }, { 'x-goog-api-key': gatewayToken });
  check('Gemini 入站→Chat 非流式 200', gemIn.status === 200 && gemIn.json?.candidates?.[0]?.content?.parts?.[0]?.text === 'mock reply for mock-chat' && gemIn.json?.usageMetadata?.promptTokenCount === 8, `${gemIn.status} ${gemIn.text.slice(0, 180)}`);
  const gemInUp = upstreamCalls.filter((item) => item.url === '/v1/chat/completions').pop();
  check('Gemini 入站转成 Chat messages', JSON.stringify(gemInUp?.body?.messages ?? []).includes('Be gemini.') && JSON.stringify(gemInUp?.body?.messages ?? []).includes('hi from gemini'), JSON.stringify(gemInUp?.body?.messages ?? []).slice(0, 220));

  const gemDirect = await gw('', 'POST', '/gw/v1beta/models/gem-mock:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'direct gemini' }] }],
  }, { 'x-goog-api-key': gatewayToken });
  const gemDirectUp = upstreamCalls.filter((item) => item.url.includes('/gem/v1beta/models/gem-mock:generateContent')).pop();
  check('Gemini 入站直通 200 并带上游 Key', gemDirect.status === 200 && gemDirect.json?.candidates?.[0]?.content?.parts?.[0]?.text === 'gemini reply for gem-mock' && gemDirectUp?.googKey === gemSecret, `${gemDirect.status} ${gemDirect.text.slice(0, 160)}`);

  // ---------- Codex 接入预览 / 写入 / 还原 ----------
  const preview = await call(cookie, 'GET', `/api/v1/gateway/agents/codex/preview?model=mock-chat`);
  check('Codex 接入预览 200', preview.status === 200, `${preview.status} ${preview.json?.error?.code ?? ''}`);
  const diffText = (preview.json?.data?.diff ?? []).map((row) => `${row.type}:${row.text}`).join('\n');
  check('接入 diff 包含 system8 供应商与本地网关地址', diffText.includes('model_providers.system8') && diffText.includes(`${BASE}/gw/v1`) && diffText.includes('model_provider = "system8"'), diffText.slice(0, 200));
  check('接入预览不显示明文网关令牌', !diffText.includes(gatewayToken), diffText.includes('experimental_bearer_token') ? 'token line present' : 'no token line');
  check('接入预览保留原自定义供应商', diffText.includes('model_providers.custom') && !diffText.includes('-name = "custom"'), 'preserve check');

  const noConfirm = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/connect', { model: 'mock-chat' });
  check('未确认接入 Codex 被拒绝 400', noConfirm.status === 400 && noConfirm.json?.error?.code === 'CONFIRM_REQUIRED', `${noConfirm.status} ${noConfirm.json?.error?.code}`);
  const connected = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/connect', { confirm: true, model: 'mock-chat' });
  check('确认接入 Codex 201', connected.status === 201 && connected.json?.data?.status === 'connected', `${connected.status} ${connected.json?.error?.message ?? ''}`);
  const written = fs.readFileSync(codexFile, 'utf8');
  check('Codex 配置写入 model_provider=system8 与本地地址', /^model_provider\s*=\s*"system8"/m.test(written) && written.includes(`base_url = "${BASE}/gw/v1"`) && written.includes(`model = "mock-chat"`), written.slice(0, 240));
  check('Codex 原配置与受管块保留', written.includes('[model_providers.custom]') && written.includes('[mcp_servers.keep]'));
  check('Codex 备份文件存在', Boolean(connected.json?.data?.backup_path) && fs.existsSync(connected.json.data.backup_path), connected.json?.data?.backup_path ?? '');
  const agentToken = written.match(/experimental_bearer_token\s*=\s*"([^"]+)"/)?.[1] ?? '';
  check('每个 Agent 接入生成独立令牌', agentToken.startsWith('s8gw_codex_') && agentToken !== gatewayToken && !written.includes(gatewayToken), agentToken.slice(0, 14));
  const overview2 = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const agent2 = overview2.json?.data?.agents?.find((item) => item.key === 'codex');
  check('总览 Codex 显示本地服务与模型', agent2?.mode === 'gateway' && agent2?.label.includes('本地服务') && agent2?.binding?.model === 'mock-chat', JSON.stringify(agent2?.label));
  check('总览只返回 Agent 令牌掩码', agent2?.binding?.token_hint?.endsWith(agentToken.slice(-4)) && !JSON.stringify(overview2.json).includes(agentToken), JSON.stringify(agent2?.binding?.token_hint));

  const agentCall = await gw(agentToken, 'POST', '/gw/v1/chat/completions', {
    model: 'mock-chat', messages: [{ role: 'user', content: 'from codex token' }],
  }, { 'x-system8-agent': 'spoofed-agent' });
  check('Agent 独立令牌可正常请求网关', agentCall.status === 200, `${agentCall.status} ${agentCall.text.slice(0, 120)}`);
  const ovAgent = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const agentCallLog = (ovAgent.json?.data?.requests ?? []).find((row) => row.path === '/gw/v1/chat/completions' && row.agent === 'codex' && row.request_model === 'mock-chat');
  check('Agent 令牌请求日志归属真实 Agent 且忽略伪造 header', Boolean(agentCallLog) && !(ovAgent.json?.data?.requests ?? []).some((row) => row.agent === 'spoofed-agent'), JSON.stringify(agentCallLog?.agent));

  const rotatedTokenRes = await call(cookie, 'POST', '/api/v1/gateway/token/rotate', {});
  check('更换全局网关令牌 200', rotatedTokenRes.status === 200 && Boolean(rotatedTokenRes.json?.data?.token_hint), `${rotatedTokenRes.status}`);
  const oldGlobalCall = await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'old global' }] });
  check('更换全局令牌后旧全局令牌 401', oldGlobalCall.status === 401, String(oldGlobalCall.status));
  {
    const tokenDb = new DatabaseSync(path.join(tmp, 'capcloud.db'));
    gatewayToken = tokenDb.prepare('SELECT gateway_token FROM gateway_settings WHERE id = 1').get()?.gateway_token ?? gatewayToken;
    tokenDb.close();
  }
  const agentAfterRotate = await gw(agentToken, 'POST', '/gw/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'agent after rotate' }] });
  check('更换全局令牌不影响 Agent 独立令牌', agentAfterRotate.status === 200, `${agentAfterRotate.status} ${agentAfterRotate.text.slice(0, 100)}`);

  const disconnectPreview = await call(cookie, 'GET', '/api/v1/gateway/agents/codex/disconnect-preview');
  const restoreDiff = (disconnectPreview.json?.data?.diff ?? []).map((row) => `${row.type}:${row.text}`).join('\n');
  check('断开预览显示将还原的模型配置且遮住令牌', disconnectPreview.status === 200 && restoreDiff.includes('model_provider = "custom"') && !restoreDiff.includes(agentToken), restoreDiff.slice(0, 180));
  check('无外部改动时预览走备份原样还原', disconnectPreview.json?.data?.restore_mode === 'backup', String(disconnectPreview.json?.data?.restore_mode));
  const disconnected = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/disconnect', { force: true });
  const restoredSha = crypto.createHash('sha256').update(fs.readFileSync(codexFile)).digest('hex');
  check('断开后 Codex 配置按原样还原', disconnected.status === 200 && restoredSha === originalSha, `${disconnected.status} shaEqual=${restoredSha === originalSha}`);
  check('无外部改动时断开还原走备份且 SHA 一致', disconnected.json?.data?.restore_mode === 'backup' && restoredSha === originalSha, String(disconnected.json?.data?.restore_mode));
  const oldAgentTokenCall = await gw(agentToken, 'POST', '/gw/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'revoked token' }] });
  check('断开后旧 Agent 令牌立即失效 401', oldAgentTokenCall.status === 401, String(oldAgentTokenCall.status));
  const overview3 = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const agent3 = overview3.json?.data?.agents?.find((item) => item.key === 'codex');
  check('还原后 Codex 回到直连', agent3?.mode === 'direct' && agent3?.label.includes('gpt-6.3-astra'), agent3?.label);

  // ---------- 二次接入 + 外部改动后的字段级还原 ----------
  const connectedAgain = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/connect', { confirm: true, model: 'mock-chat' });
  check('可再次接入并生成此次令牌', connectedAgain.status === 201, `${connectedAgain.status} ${connectedAgain.json?.error?.message ?? ''}`);
  const written2 = fs.readFileSync(codexFile, 'utf8');
  const agentToken2 = written2.match(/experimental_bearer_token\s*=\s*"([^"]+)"/)?.[1] ?? '';
  check('再次接入生成新的独立令牌', agentToken2.startsWith('s8gw_codex_') && agentToken2 !== agentToken, agentToken2.slice(0, 14));
  const withExternal = `sandbox_mode = "workspace-write"\n${written2}\n[mcp_servers.external_keep]\ncommand = "keep-me"\n`;
  fs.writeFileSync(codexFile, withExternal);
  const noForceDisconnect = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/disconnect', {});
  check('外部改动后未确认还原返回 409 CONFIG_CHANGED', noForceDisconnect.status === 409 && noForceDisconnect.json?.error?.code === 'CONFIG_CHANGED', `${noForceDisconnect.status} ${noForceDisconnect.json?.error?.code}`);
  const ovExternal = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const codexExternal = ovExternal.json?.data?.agents?.find((item) => item.key === 'codex');
  check('总览标记配置被外部修改', codexExternal?.binding?.config_changed === true, JSON.stringify(codexExternal?.binding));
  const previewExternal = await call(cookie, 'GET', '/api/v1/gateway/agents/codex/disconnect-preview');
  const extDiff = (previewExternal.json?.data?.diff ?? []).map((row) => `${row.type}:${row.text}`).join('\n');
  check('外部改动时断开预览走字段级还原', previewExternal.status === 200 && previewExternal.json?.data?.restore_mode === 'field-level' && extDiff.includes('sandbox_mode') && extDiff.includes('external_keep'), `${previewExternal.json?.data?.restore_mode} ${extDiff.slice(0, 200)}`);
  const forced = await call(cookie, 'POST', '/api/v1/gateway/agents/codex/disconnect', { force: true });
  const fieldRestored = fs.readFileSync(codexFile, 'utf8');
  check('字段级还原保留外部改动并恢复原始根字段', forced.status === 200 && forced.json?.data?.restore_mode === 'field-level'
    && fieldRestored.includes('sandbox_mode = "workspace-write"')
    && fieldRestored.includes('[mcp_servers.external_keep]') && fieldRestored.includes('command = "keep-me"')
    && /^model_provider = "custom"/m.test(fieldRestored) && /^model = "gpt-6.3-astra"/m.test(fieldRestored)
    && !fieldRestored.includes('[model_providers.system8]') && !fieldRestored.includes('model_provider = "system8"'), `${forced.status} ${forced.json?.data?.restore_mode} ${fieldRestored.slice(0, 240)}`);
  const oldAgentToken2Call = await gw(agentToken2, 'POST', '/gw/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'revoked token 2' }] });
  check('二次断开后新 Agent 令牌失效 401', oldAgentToken2Call.status === 401, String(oldAgentToken2Call.status));

  // ---------- 模型目录与禁用 ----------
  const modelsRes = await gw(gatewayToken, 'GET', '/gw/v1/models');
  check('GET /gw/v1/models 列出共享模型', modelsRes.status === 200 && modelsRes.json?.data?.some((item) => item.id === `${providerId}/mock-chat`), `${modelsRes.status}`);
  const disabled = await call(cookie, 'POST', `/api/v1/gateway/providers/${failProvider.json.data.id}/enabled`, { enabled: false });
  check('停用供应商 200', disabled.status === 200 && disabled.json?.data?.enabled === false, JSON.stringify(disabled.json?.data?.enabled));
  const inUseDelete = await call(cookie, 'DELETE', `/api/v1/gateway/providers/${okProvider.json.data.id}`, {});
  check('删除不存在的绑定关系无副作用/或阻止使用中供应商', inUseDelete.status === 200 || inUseDelete.status === 409, `${inUseDelete.status} ${inUseDelete.json?.error?.code ?? 'deleted'}`);
  const dbCheck = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  const leakRows = dbCheck.prepare('SELECT error FROM gateway_requests WHERE error LIKE ?').all(`%${secretKey}%`);
  const leakJsonRows = dbCheck.prepare("SELECT attempts_json FROM gateway_requests WHERE COALESCE(attempts_json, '') LIKE ? OR COALESCE(attempts_json, '') LIKE ? OR COALESCE(attempts_json, '') LIKE ? OR COALESCE(attempts_json, '') LIKE ?").all(`%${secretKey}%`, `%${anthSecret}%`, `%${gemSecret}%`, '%sk-fail-key%');
  dbCheck.close();
  check('请求日志数据库不落上游 Key', leakRows.length === 0 && leakJsonRows.length === 0, `rows=${leakRows.length} attemptsLeak=${leakJsonRows.length}`);

  // ---------- 供应商一键测试 ----------
  const testOk = await call(cookie, 'POST', `/api/v1/gateway/providers/${providerId}/test`, { model: 'mock-chat' });
  check('供应商一键测试成功返回状态码与首字耗时', testOk.status === 200 && testOk.json?.data?.ok === true && testOk.json?.data?.http_status === 200 && testOk.json?.data?.ttft_ms != null && testOk.json?.data?.duration_ms != null, JSON.stringify(testOk.json?.data ?? testOk.json?.error));
  check('一键测试结果不回传明文 Key', !JSON.stringify(testOk.json).includes(secretKey));
  const testFailProvider = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Mock Test Fail', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/fail`, api_key: 'sk-test-fail-secret', models: ['fail-model'],
  });
  const testFail = await call(cookie, 'POST', `/api/v1/gateway/providers/${testFailProvider.json?.data?.id}/test`, {});
  check('供应商一键测试失败返回上游状态码与脱敏原文', testFail.status === 200 && testFail.json?.data?.ok === false && testFail.json?.data?.http_status === 500 && String(testFail.json?.data?.error_excerpt).includes('mock upstream exploded'), JSON.stringify(testFail.json?.data ?? testFail.json?.error));

  // ---------- 模型组：依次 + 失败切换、轮换 + 会话固定、额度优先、隐藏成员 ----------
  const grpFail = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Group Fail', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/fail`, api_key: 'sk-grp-fail', models: ['grp-model'],
  });
  const grpOk = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Group OK', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/ok`, api_key: 'sk-grp-ok', models: ['grp-model'],
  });
  const grpCreated = await call(cookie, 'POST', '/api/v1/gateway/groups', {
    name: '主力聚合组', strategy: 'sequential', sticky: 'session', hidden: false,
    members: [
      { provider_id: grpFail.json?.data?.id, model: 'grp-model', weight: 1 },
      { provider_id: grpOk.json?.data?.id, model: 'grp-model', weight: 2 },
    ],
  });
  check('POST /gateway/groups 创建模型组 201', grpCreated.status === 201 && grpCreated.json?.data?.model_ref === `group/${grpCreated.json?.data?.id}` && grpCreated.json?.data?.strategy_label === '依次', `${grpCreated.status} ${grpCreated.json?.error?.message ?? ''}`);
  const grpId = grpCreated.json?.data?.id;
  const grpCall = await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: `group/${grpId}`, messages: [{ role: 'user', content: 'group failover' }] }, { 'x-session-id': 'group-s1' });
  check('group/<id> 按模型组依次分配并失败切换', grpCall.status === 200 && grpCall.json?.choices?.[0]?.message?.content?.includes('grp-model'), `${grpCall.status} ${grpCall.text.slice(0, 120)}`);
  const ovGroup = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const grpLog = (ovGroup.json?.data?.requests ?? []).find((row) => row.request_model === `group/${grpId}`);
  check('模型组请求日志带 model_group_id 与两次尝试', grpLog?.model_group_id === grpId && grpLog?.failovers >= 1 && Array.isArray(grpLog?.attempts) && grpLog.attempts.length >= 2, JSON.stringify(grpLog));

  const rrA = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'RR OK', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/ok`, api_key: 'sk-rr-a', models: ['rr-model'],
  });
  const rrB = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'RR Root', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}`, api_key: 'sk-rr-b', models: ['rr-model'],
  });
  const rrGroup = await call(cookie, 'POST', '/api/v1/gateway/groups', {
    name: '轮换组', strategy: 'round_robin', sticky: 'session', hidden: true,
    members: [
      { provider_id: rrA.json?.data?.id, model: 'rr-model', weight: 1 },
      { provider_id: rrB.json?.data?.id, model: 'rr-model', weight: 1 },
    ],
  });
  const rrGroupId = rrGroup.json?.data?.id;
  await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: `group/${rrGroupId}`, messages: [{ role: 'user', content: 'rr1' }] }, { 'x-session-id': 'rr-s1' });
  const firstRrUrl = upstreamCalls.filter((item) => item.body?.model === 'rr-model').pop()?.url;
  await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: `group/${rrGroupId}`, messages: [{ role: 'user', content: 'rr2' }] }, { 'x-session-id': 'rr-s2' });
  const secondRrUrl = upstreamCalls.filter((item) => item.body?.model === 'rr-model').pop()?.url;
  await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: `group/${rrGroupId}`, messages: [{ role: 'user', content: 'rr1-again' }] }, { 'x-session-id': 'rr-s1' });
  const stickyRrUrl = upstreamCalls.filter((item) => item.body?.model === 'rr-model').pop()?.url;
  check('模型组轮换在不同会话间切换主成员', firstRrUrl === '/ok/v1/chat/completions' && secondRrUrl === '/v1/chat/completions', `${firstRrUrl} -> ${secondRrUrl}`);
  check('模型组会话固定让同一会话回到原主成员', stickyRrUrl === firstRrUrl, `${stickyRrUrl} vs ${firstRrUrl}`);
  const modelsWithHidden = await gw(gatewayToken, 'GET', '/gw/v1/models');
  check('隐藏组员不出现在 /v1/models，但模型组可见', modelsWithHidden.status === 200 && modelsWithHidden.json?.data?.some((item) => item.id === `group/${rrGroupId}`) && !modelsWithHidden.json?.data?.some((item) => item.display_name === 'rr-model'), JSON.stringify(modelsWithHidden.json?.data?.filter((item) => String(item.id).includes('rr') || item.owned_by === 'group')));

  const quotaA = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Quota A', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/ok`, models: ['quota-model'],
  });
  const quotaB = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Quota B', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}`, models: ['quota-model'],
  });
  check('无 Key 只有订阅账号的供应商创建成功', quotaA.status === 201 && quotaB.status === 201, `${quotaA.status}/${quotaB.status}`);
  const accA = await call(cookie, 'POST', `/api/v1/gateway/providers/${quotaA.json?.data?.id}/accounts`, {
    label: '主账号', plan: 'Pro', access_token: 'oauth-token-quota-a-secret', quota_total: 10, quota_used: 2,
  });
  const accB = await call(cookie, 'POST', `/api/v1/gateway/providers/${quotaB.json?.data?.id}/accounts`, {
    label: '备用账号', plan: 'Plus', access_token: 'oauth-token-quota-b-secret', quota_total: 10, quota_used: 5,
  });
  check('订阅账号入库且令牌只显示掩码', accA.status === 201 && accA.json?.data?.account_count === 1 && accA.json?.data?.active_account_count === 1 && accA.json?.data?.has_key === true && !JSON.stringify(accA.json).includes('oauth-token-quota-a-secret'), JSON.stringify(accA.json?.data?.accounts));
  check('第二个订阅账号入库', accB.status === 201 && accB.json?.data?.account_count === 1, `${accB.status}`);
  const quotaGroup = await call(cookie, 'POST', '/api/v1/gateway/groups', {
    name: '额度优先组', strategy: 'quota', sticky: 'session', hidden: false,
    members: [
      { provider_id: quotaB.json?.data?.id, model: 'quota-model', weight: 1 },
      { provider_id: quotaA.json?.data?.id, model: 'quota-model', weight: 1 },
    ],
  });
  const quotaGroupId = quotaGroup.json?.data?.id;
  await gw(gatewayToken, 'POST', '/gw/v1/chat/completions', { model: `group/${quotaGroupId}`, messages: [{ role: 'user', content: 'quota call' }] }, { 'x-session-id': 'quota-s1' });
  const quotaUp = upstreamCalls.filter((item) => item.body?.model === 'quota-model').pop();
  check('额度优先组选剩余额度更高的订阅账号', quotaUp?.url === '/ok/v1/chat/completions' && quotaUp?.auth === 'Bearer oauth-token-quota-a-secret', `${quotaUp?.url} ${quotaUp?.auth?.slice(0, 20)}`);
  const ovQuota = await call(cookie, 'GET', '/api/v1/gateway/overview');
  const quotaProviderView = (ovQuota.json?.data?.providers ?? []).find((item) => item.id === quotaA.json?.data?.id);
  check('订阅账号成功后额度用量自动加一', quotaProviderView?.accounts?.[0]?.quota_used === 3, JSON.stringify(quotaProviderView?.accounts));
  const patchedAcc = await call(cookie, 'PATCH', `/api/v1/gateway/providers/${quotaB.json?.data?.id}/accounts/${accB.json?.data?.accounts?.[0]?.id}`, { enabled: false, label: '停用账号' });
  check('可停用订阅账号', patchedAcc.status === 200 && patchedAcc.json?.data?.accounts?.[0]?.enabled === false && patchedAcc.json?.data?.accounts?.[0]?.status === 'disabled', JSON.stringify(patchedAcc.json?.data?.accounts?.[0]));
  const expiredAcc = await call(cookie, 'POST', `/api/v1/gateway/providers/${quotaB.json?.data?.id}/accounts`, {
    label: '过期账号', access_token: 'oauth-token-expired-secret', expires_at: '2020-01-01T00:00:00Z', quota_total: 5,
  });
  check('过期订阅账号标记 expired 且不计入可用', expiredAcc.status === 201 && expiredAcc.json?.data?.accounts?.some((item) => item.status === 'expired'), JSON.stringify(expiredAcc.json?.data?.accounts));
  const delAcc = await call(cookie, 'DELETE', `/api/v1/gateway/providers/${quotaB.json?.data?.id}/accounts/${accB.json?.data?.accounts?.[0]?.id}`, {});
  check('删除订阅账号 200', delAcc.status === 200 && delAcc.json?.data?.account_count === 1, `${delAcc.status}`);

  const anthOauth = await call(cookie, 'POST', '/api/v1/gateway/providers', {
    name: 'Anth OAuth', protocol: 'anthropic', base_url: `http://127.0.0.1:${MOCK_PORT}/anth`, models: ['anth-oauth-model'],
  });
  const anthOauthId = anthOauth.json?.data?.id;
  await call(cookie, 'POST', `/api/v1/gateway/providers/${anthOauthId}/accounts`, { label: 'Claude 订阅', access_token: 'oauth-anth-token-secret', plan: 'Max' });
  const anthOauthTest = await call(cookie, 'POST', `/api/v1/gateway/providers/${anthOauthId}/test`, {});
  const anthOauthCall = upstreamCalls.filter((item) => item.url === '/anth/v1/messages').pop();
  check('Anthropic 订阅账号用 Bearer 且带 oauth beta 头，不发 x-api-key', anthOauthTest.status === 200 && anthOauthTest.json?.data?.ok === true && anthOauthCall?.auth === 'Bearer oauth-anth-token-secret' && !anthOauthCall?.apiKey && String(anthOauthCall?.anthropicBeta).includes('oauth-2025-04-20'), JSON.stringify({ test: anthOauthTest.json?.data ?? anthOauthTest.json?.error, auth: anthOauthCall?.auth?.slice(0, 20), beta: anthOauthCall?.anthropicBeta, apiKey: anthOauthCall?.apiKey }));

  // ---------- 共享资产：MCP / Prompt / Skill 同步 ----------
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# 用户自己的说明\n\n保留这段。\n');
  const mcpAsset = await call(cookie, 'POST', '/api/v1/gateway/assets', {
    kind: 'mcp', name: 'shared-fs', description: '共享文件检索',
    config: { transport: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer secret-mcp-token' } },
  });
  check('创建 MCP 资产 201 且列表遮住请求头', mcpAsset.status === 201 && mcpAsset.json?.data?.kind === 'mcp' && mcpAsset.json?.data?.config?.headers?.Authorization === '••••' && !JSON.stringify(mcpAsset.json).includes('secret-mcp-token'), `${mcpAsset.status} ${JSON.stringify(mcpAsset.json?.data?.config)}`);
  const mcpId = mcpAsset.json?.data?.id;
  const mcpSync = await call(cookie, 'POST', `/api/v1/gateway/assets/${mcpId}/sync`, { clients: ['claude-code', 'codex', 'hermes', 'opencode', 'gemini-cli'] });
  check('MCP 资产可同步到五个客户端且返回逐客户端结果', mcpSync.status === 200 && mcpSync.json?.data?.outcomes?.length === 5 && mcpSync.json?.data?.outcomes?.every((item) => item.ok === true), JSON.stringify(mcpSync.json?.data?.outcomes ?? mcpSync.json?.error));
  const claudeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8'));
  check('Claude Code JSON 写入 HTTP MCP 条目且保留原状', claudeJson.mcpServers?.['shared-fs']?.type === 'http' && claudeJson.mcpServers['shared-fs'].url === 'http://127.0.0.1:9999/mcp' && claudeJson.mcpServers['shared-fs'].headers.Authorization === 'Bearer secret-mcp-token', JSON.stringify(claudeJson.mcpServers));
  const codexAssetText = fs.readFileSync(codexFile, 'utf8');
  check('Codex 受管块写入 MCP 且保留用户外部条目', codexAssetText.includes('# >>> system8 assets mcp >>>') && codexAssetText.includes('[mcp_servers."shared-fs"]') && codexAssetText.includes('[mcp_servers.external_keep]') && codexAssetText.includes('sandbox_mode = "workspace-write"'), codexAssetText.slice(-320));
  const hermesText = fs.readFileSync(path.join(fakeHome, '.hermes', 'config.yaml'), 'utf8');
  const opencodeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
  const geminiJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'settings.json'), 'utf8'));
  check('Hermes/OpenCode/Gemini 同步格式各自正确', hermesText.includes('shared-fs:') && hermesText.includes('mcp_servers:') && opencodeJson.mcp?.['shared-fs']?.type === 'remote' && geminiJson.mcpServers?.['shared-fs']?.httpUrl === 'http://127.0.0.1:9999/mcp', JSON.stringify({ opencode: opencodeJson.mcp, gemini: geminiJson.mcpServers }));

  fs.writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: { 'conflict-mcp': { type: 'http', url: 'http://foreign/mcp' } } }, null, 2));
  const conflictAsset = await call(cookie, 'POST', '/api/v1/gateway/assets', { kind: 'mcp', name: 'conflict-mcp', config: { transport: 'stdio', command: 'npx', args: ['-y', 'x'] } });
  const conflictSync = await call(cookie, 'POST', `/api/v1/gateway/assets/${conflictAsset.json?.data?.id}/sync`, { clients: ['claude-code'] });
  const claudeConflictText = fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8');
  check('外部同名 MCP 不被覆盖并返回冲突结果', conflictSync.status === 200 && conflictSync.json?.data?.outcomes?.[0]?.ok === false && conflictSync.json?.data?.outcomes?.[0]?.code === 'ASSET_CONFIG_CONFLICT' && claudeConflictText.includes('http://foreign/mcp'), JSON.stringify(conflictSync.json?.data?.outcomes));

  const promptAsset = await call(cookie, 'POST', '/api/v1/gateway/assets', { kind: 'prompt', name: '中文回答', description: '默认中文', content: '始终用简洁中文回答。' });
  const promptSync = await call(cookie, 'POST', `/api/v1/gateway/assets/${promptAsset.json?.data?.id}/sync`, { clients: ['claude-code', 'codex', 'hermes'] });
  const claudeMd = fs.readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
  const codexMd = fs.readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8');
  const hermesSoul = fs.readFileSync(path.join(fakeHome, '.hermes', 'SOUL.md'), 'utf8');
  check('Prompt 同步写入受管块并保留用户原内容', promptSync.status === 200 && promptSync.json?.data?.outcomes?.every((item) => item.ok) && claudeMd.includes('# 用户自己的说明') && claudeMd.includes('<!-- >>> system8 prompts >>> -->') && claudeMd.includes('始终用简洁中文回答。') && codexMd.includes('始终用简洁中文回答。'), `${claudeMd.slice(0, 160)}`);
  check('Hermes Prompt 写入全局 SOUL.md 而不是项目 AGENTS.md', hermesSoul.includes('<!-- >>> system8 prompts >>> -->') && hermesSoul.includes('始终用简洁中文回答。') && !fs.existsSync(path.join(fakeHome, '.hermes', 'AGENTS.md')), hermesSoul.slice(0, 160));
  const promptUnsync = await call(cookie, 'POST', `/api/v1/gateway/assets/${promptAsset.json?.data?.id}/unsync`, { client: 'claude-code' });
  const claudeMdAfter = fs.readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
  check('Prompt 取消同步只移除受管块保留用户内容', promptUnsync.status === 200 && !claudeMdAfter.includes('始终用简洁中文回答。') && claudeMdAfter.includes('# 用户自己的说明'), claudeMdAfter.slice(0, 160));

  const skillAsset = await call(cookie, 'POST', '/api/v1/gateway/assets', { kind: 'skill', name: 'Code Review Skill', description: '按清单审查', content: '逐项检查边界条件和错误处理。' });
  const skillSync = await call(cookie, 'POST', `/api/v1/gateway/assets/${skillAsset.json?.data?.id}/sync`, { clients: ['claude-code', 'codex'] });
  const skillFile = path.join(fakeHome, '.claude', 'skills', skillAsset.json?.data?.slug ?? 'code-review-skill', 'SKILL.md');
  check('Skill 同步生成 SKILL.md 并对不支持目录的客户端返回不支持', skillSync.status === 200 && fs.existsSync(skillFile) && fs.readFileSync(skillFile, 'utf8').includes('name: code-review-skill') && fs.readFileSync(skillFile, 'utf8').includes('逐项检查边界条件') && skillSync.json?.data?.outcomes?.find((item) => item.client_key === 'codex')?.code === 'ASSET_CLIENT_UNSUPPORTED', JSON.stringify(skillSync.json?.data?.outcomes));
  const skillUnsync = await call(cookie, 'POST', `/api/v1/gateway/assets/${skillAsset.json?.data?.id}/unsync`, { client: 'claude-code' });
  check('Skill 取消同步删除受管 SKILL.md', skillUnsync.status === 200 && !fs.existsSync(skillFile), String(skillUnsync.status));
  fs.rmSync(path.join(fakeHome, '.claude.json'), { force: true });

  // ---------- 加密备份与恢复 ----------
  const backupCreated = await call(cookie, 'POST', '/api/v1/gateway/backups', { label: '验收快照', passphrase: 'test-passphrase-123' });
  const backup = backupCreated.json?.data;
  check('创建加密备份 201 且信封里没有明文 Key', backupCreated.status === 201 && Boolean(backup?.blob) && backup?.sha256 && !JSON.stringify(backup).includes(secretKey) && !JSON.stringify(backup).includes('oauth-token-quota-a-secret') && !String(backup?.blob).includes(secretKey), `${backupCreated.status} ${JSON.stringify(backup?.summary ?? backupCreated.json?.error)}`);
  check('备份 summary 统计供应商/模型组/资产', backup?.summary?.providers >= 5 && backup?.summary?.groups >= 3 && backup?.summary?.assets >= 4, JSON.stringify(backup?.summary));
  const backupList = await call(cookie, 'GET', '/api/v1/gateway/backups');
  check('备份列表包含刚创建的快照', backupList.status === 200 && backupList.json?.data?.items?.some((item) => item.id === backup?.id), String(backupList.json?.data?.items?.length));
  const tempProvider = await call(cookie, 'POST', '/api/v1/gateway/providers', { name: 'Backup Temp', protocol: 'chat', base_url: `http://127.0.0.1:${MOCK_PORT}/ok`, api_key: 'sk-temp-after-backup', models: ['temp-after-backup'] });
  const tempProviderId = tempProvider.json?.data?.id;
  const wrongRestore = await call(cookie, 'POST', '/api/v1/gateway/backups/restore', { snapshot_id: backup?.id, passphrase: 'wrong-passphrase', mode: 'replace' });
  check('错误备份口令恢复被拒绝', wrongRestore.status === 400 && wrongRestore.json?.error?.code === 'BACKUP_DECRYPT_FAILED', `${wrongRestore.status} ${wrongRestore.json?.error?.code}`);
  const mergeRestore = await call(cookie, 'POST', '/api/v1/gateway/backups/restore', { snapshot_id: backup?.id, passphrase: 'test-passphrase-123', mode: 'merge' });
  const afterMergeProviders = (await call(cookie, 'GET', '/api/v1/gateway/providers')).json?.data?.items ?? [];
  check('合并恢复保留快照外新建的供应商', mergeRestore.status === 200 && mergeRestore.json?.data?.mode === 'merge' && afterMergeProviders.some((item) => item.id === tempProviderId) && afterMergeProviders.some((item) => item.id === providerId), `${mergeRestore.status} ${afterMergeProviders.length}`);
  const replaceRestore = await call(cookie, 'POST', '/api/v1/gateway/backups/restore', { snapshot_id: backup?.id, passphrase: 'test-passphrase-123', mode: 'replace' });
  const afterReplaceProviders = (await call(cookie, 'GET', '/api/v1/gateway/providers')).json?.data?.items ?? [];
  check('替换恢复移除快照后的临时供应商并还原模型组/资产', replaceRestore.status === 200 && replaceRestore.json?.data?.mode === 'replace' && !afterReplaceProviders.some((item) => item.id === tempProviderId) && afterReplaceProviders.some((item) => item.id === providerId && item.key_count >= 1), `${replaceRestore.status} count=${afterReplaceProviders.length}`);
  const afterRestoreAssets = await call(cookie, 'GET', '/api/v1/gateway/assets');
  const afterRestoreGroups = await call(cookie, 'GET', '/api/v1/gateway/groups');
  check('恢复后模型组与共享资产回来', afterRestoreAssets.json?.data?.items?.some((item) => item.id === mcpId) && afterRestoreGroups.json?.data?.items?.some((item) => item.id === grpId), `${afterRestoreAssets.json?.data?.items?.length}/${afterRestoreGroups.json?.data?.items?.length}`);
  const afterRestoreCall = await gw(gatewayToken, 'POST', '/gw/v1/responses', { model: 'mock-chat', input: 'after restore' });
  check('恢复后原供应商密钥仍可用且网关令牌未变', afterRestoreCall.status === 200, `${afterRestoreCall.status} ${afterRestoreCall.text.slice(0, 100)}`);
  const backupDeleted = await call(cookie, 'DELETE', `/api/v1/gateway/backups/${backup?.id}`, {});
  check('删除备份快照 200', backupDeleted.status === 200, String(backupDeleted.status));
} catch (error) {
  console.error('TEST ERROR', error);
  results.push({ name: 'uncaught', pass: false, detail: String(error?.stack ?? error) });
} finally {
  server.kill();
  mockServer.close();
  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((item) => !item.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log('FAILED:', failed.map((item) => item.name).join(' | '));
  console.error(logs.slice(-3000));
  process.exit(1);
}