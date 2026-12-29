import express from 'express';
import {
  bumpProviderAccountUsage,
  clearKeyCooldown,
  cooldownKey,
  getGatewaySettings,
  getProviderInternal,
  groupCandidates,
  hiddenModelKeys,
  isBreakerOpen,
  joinUpstreamUrl,
  listGroups,
  listProviders,
  markKeyAuthFailed,
  markProviderFailure,
  markProviderSuccess,
  pickProviderKey,
  providerRpmAllowed,
  recordGatewayRequest,
  resolveGatewayToken,
  resolveGroupRef,
  upstreamAuthHeaders,
} from './gateway.mjs';
import { redactSecrets } from './redact.mjs';
import {
  buildUpstreamPayload,
  createInboundStreamWriter,
  createSseParser,
  createUpstreamStreamDecoder,
  mergeUsage,
  normalizeUsage,
  parseProtocolRequest,
  parseUpstreamResponse,
  serializeCanonicalResponse,
} from './gateway-protocol.mjs';

/**
 * 真正的本地模型转发入口：
 * /gw/v1/responses、/gw/v1/chat/completions、/gw/v1/messages、
 * /gw/v1beta/models/{model}:generateContent|streamGenerateContent。
 * 同一协议直通；跨协议走 gateway-protocol 的 canonical 适配层。
 */

function extractGatewayToken(req) {
  const auth = String(req.headers.authorization ?? '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const headerKey = String(req.headers['x-api-key'] ?? '').trim() || String(req.headers['x-goog-api-key'] ?? '').trim();
  const queryKey = String(req.path ?? '').startsWith('/v1beta/') ? String(req.query?.key ?? '').trim() : '';
  return bearer || headerKey || queryKey;
}

function gatewayAuth(req, res, next) {
  const resolved = resolveGatewayToken(extractGatewayToken(req));
  if (!resolved) {
    res.status(401).json({ error: { message: '网关令牌无效，请在 System8 本地服务里重新查看接入方式', type: 'authentication_error', code: 'invalid_api_key' } });
    return;
  }
  req.gatewayAuth = resolved;
  next();
}

function sessionKeyOf(req, body, agent) {
  const header = req.headers['x-session-id'] || req.headers['session_id'] || req.headers['x-system8-session'];
  if (header) return String(header).slice(0, 160);
  const candidates = [
    body?.prompt_cache_key,
    body?.metadata?.session_id,
    body?.metadata?.conversation_id,
    body?.metadata?.user_id,
    body?.session_id,
    body?.conversation_id,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 160);
  }
  return `${agent}:default`;
}

function agentOf(req, body) {
  return String(req.headers['x-system8-agent'] || body?.metadata?.agent || 'gateway').slice(0, 80) || 'gateway';
}

function candidatesFor(model, sessionKey = 'default') {
  const requested = String(model ?? '').trim();
  if (requested.startsWith('group/')) {
    const group = resolveGroupRef(requested.slice('group/'.length));
    if (!group) return [];
    return groupCandidates(group, sessionKey);
  }
  const enabled = listProviders({ includeDisabled: false }).map((row) => getProviderInternal(row.id)).filter(Boolean);
  if (enabled.length === 0) return [];
  if (requested.includes('/')) {
    const slash = requested.indexOf('/');
    const prefix = requested.slice(0, slash).trim();
    const rest = requested.slice(slash + 1).trim();
    const provider = enabled.find((item) => item.id === prefix || item.name.toLowerCase() === prefix.toLowerCase());
    if (provider && rest) return [{ provider, upstreamModel: rest, group_id: null }];
  }
  const matched = enabled
    .filter((provider) => provider.models.includes(requested))
    .map((provider) => ({ provider, upstreamModel: requested, group_id: null }));
  if (matched.length > 0) return matched;
  // 目录外模型按顺序交给第一个启用供应商透传，不假装路由到了别的供应商。
  const first = enabled[0];
  return [{ provider: first, upstreamModel: requested || first.models[0] || 'default', group_id: null }];
}

function geminiBaseUrl(baseUrl) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  if (/\/v1beta$/.test(base)) return base;
  if (/\/v1$/.test(base)) return base.replace(/\/v1$/, '/v1beta');
  return `${base}/v1beta`;
}

function upstreamUrl(provider, upstreamModel, stream) {
  if (provider.protocol === 'gemini') {
    const model = String(upstreamModel || '').replace(/^models\//, '');
    const encoded = model.split('/').map((part) => encodeURIComponent(part)).join('/');
    return `${geminiBaseUrl(provider.base_url)}/models/${encoded}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
  }
  const suffix = provider.protocol === 'anthropic' ? '/messages'
    : provider.protocol === 'responses' ? '/responses'
      : '/chat/completions';
  return joinUpstreamUrl(provider.base_url, suffix);
}

function upstreamHeaders(provider, keyEntry, stream, req) {
  const headers = {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
  };
  const authHeaders = upstreamAuthHeaders(provider, keyEntry);
  if (provider.protocol === 'anthropic' && req?.headers?.['anthropic-beta']) {
    const merged = [authHeaders['anthropic-beta'], String(req.headers['anthropic-beta'])].filter(Boolean).join(',');
    headers['anthropic-beta'] = merged;
    delete authHeaders['anthropic-beta'];
  }
  for (const [name, value] of Object.entries(authHeaders)) {
    if (value) headers[name] = value;
  }
  return headers;
}

function sendGatewayError(res, status, code, message) {
  if (res.headersSent) {
    try { res.end(); } catch { /* noop */ }
    return;
  }
  res.status(status).json({ error: { message, type: 'gateway_error', code } });
}

function upstreamErrorInfo(status, text) {
  const safe = redactSecrets(text || '').replace(/\s+/g, ' ').slice(0, 300);
  const code = status === 429 ? 'rate_limited'
    : status === 401 || status === 403 ? 'auth_invalid'
      : status >= 500 ? 'server_error'
        : 'client_error';
  const retryable = status === 429 || status === 401 || status === 403 || status === 408 || status === 409 || status >= 500;
  return { code, retryable, message: safe || `上游返回 ${status}`, http_status: status };
}

function streamHeaders(res) {
  res.status(200);
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-cache, no-transform');
  res.setHeader('connection', 'keep-alive');
  res.setHeader('x-accel-buffering', 'no');
}

function makeAbort(req, res) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  if (typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]), cleanup: () => clearTimeout(timeout) };
  }
  return { signal: controller.signal, cleanup: () => clearTimeout(timeout) };
}

function passthroughPayload(provider, upstreamModel, body, stream) {
  const payload = { ...body };
  if (provider.protocol !== 'gemini') payload.model = upstreamModel;
  if (provider.protocol === 'chat') {
    payload.stream = stream;
    if (stream) payload.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
  } else if (provider.protocol === 'responses') {
    payload.stream = stream;
  } else if (provider.protocol === 'anthropic') {
    payload.stream = stream;
    if (payload.max_tokens == null) payload.max_tokens = 4096;
  }
  return payload;
}

async function fetchUpstream({ url, headers, payload, signal }) {
  try {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal });
    return { response };
  } catch (error) {
    return { error: { ok: false, http_status: 502, code: 'network_error', retryable: true, message: redactSecrets(error?.message ?? String(error)) } };
  }
}

async function relayPassthrough({ req, res, provider, keyEntry, upstreamModel, body, stream, started }) {
  const url = upstreamUrl(provider, upstreamModel, stream);
  const payload = passthroughPayload(provider, upstreamModel, body, stream);
  const abort = makeAbort(req, res);
  const fetched = await fetchUpstream({ url, headers: upstreamHeaders(provider, keyEntry, stream, req), payload, signal: abort.signal });
  if (fetched.error) { abort.cleanup(); return fetched.error; }
  const upstream = fetched.response;
  if (!upstream.ok) {
    abort.cleanup();
    const text = await upstream.text().catch(() => '');
    return { ok: false, ...upstreamErrorInfo(upstream.status, text) };
  }
  if (!stream) {
    let json;
    try { json = await upstream.json(); } catch {
      abort.cleanup();
      return { ok: false, http_status: 502, code: 'bad_upstream_response', retryable: true, message: '上游返回的不是 JSON' };
    }
    abort.cleanup();
    let usage = normalizeUsage(null);
    try { usage = parseUpstreamResponse(provider.protocol, json, upstreamModel).usage; } catch { /* 保持原始响应优先 */ }
    res.status(200).json(json);
    return { ok: true, usage, ttft_ms: null };
  }
  streamHeaders(res);
  let usage = normalizeUsage(null);
  let ttftMs = null;
  const decoder = createUpstreamStreamDecoder(provider.protocol, (event) => {
    if (ttftMs == null && (event.type === 'text_delta' || event.type === 'tool_start')) ttftMs = Date.now() - started;
    if (event.type === 'usage') usage = mergeUsage(usage, event.usage);
  });
  let decoderError = null;
  const parser = createSseParser(({ event, data }) => {
    try { decoder.pushEvent({ event, data }); } catch (error) { decoderError = error?.message ?? String(error); }
  });
  const textDecoder = new TextDecoder();
  try {
    for await (const chunk of upstream.body) {
      if (res.destroyed) break;
      res.write(chunk);
      parser.feed(textDecoder.decode(chunk, { stream: true }));
      if (decoderError) break;
    }
    parser.flush();
    decoder.finish();
    res.end();
  } catch (error) {
    try { res.end(); } catch { /* noop */ }
    abort.cleanup();
    return { ok: true, streamError: redactSecrets(error?.message ?? String(error)), usage, ttft_ms: ttftMs };
  }
  abort.cleanup();
  if (decoderError) return { ok: true, streamError: redactSecrets(decoderError), usage, ttft_ms: ttftMs };
  return { ok: true, usage, ttft_ms: ttftMs };
}

async function relayCrossProtocol({ req, res, incomingProtocol, provider, keyEntry, upstreamModel, canonicalRequest, stream, started }) {
  const requestForUpstream = { ...canonicalRequest, stream };
  const payload = buildUpstreamPayload(provider.protocol, requestForUpstream, upstreamModel);
  const url = upstreamUrl(provider, upstreamModel, stream);
  const abort = makeAbort(req, res);
  const fetched = await fetchUpstream({ url, headers: upstreamHeaders(provider, keyEntry, stream, req), payload, signal: abort.signal });
  if (fetched.error) { abort.cleanup(); return fetched.error; }
  const upstream = fetched.response;
  if (!upstream.ok) {
    abort.cleanup();
    const text = await upstream.text().catch(() => '');
    return { ok: false, ...upstreamErrorInfo(upstream.status, text) };
  }
  if (!stream) {
    let json;
    try { json = await upstream.json(); } catch {
      abort.cleanup();
      return { ok: false, http_status: 502, code: 'bad_upstream_response', retryable: true, message: '上游返回的不是 JSON' };
    }
    abort.cleanup();
    let canonical;
    try { canonical = parseUpstreamResponse(provider.protocol, json, upstreamModel); } catch (error) {
      return { ok: false, http_status: 502, code: 'bad_upstream_response', retryable: true, message: redactSecrets(error?.message ?? String(error)) };
    }
    const out = serializeCanonicalResponse(incomingProtocol, canonical, upstreamModel);
    res.status(200).json(out);
    return { ok: true, usage: canonical.usage, ttft_ms: null };
  }
  streamHeaders(res);
  const writer = createInboundStreamWriter(incomingProtocol, { model: upstreamModel, write: (chunk) => res.write(chunk) });
  let usage = normalizeUsage(null);
  let ttftMs = null;
  const decoder = createUpstreamStreamDecoder(provider.protocol, (event) => {
    if (ttftMs == null && (event.type === 'text_delta' || event.type === 'tool_start')) ttftMs = Date.now() - started;
    if (event.type === 'usage') usage = mergeUsage(usage, event.usage);
    writer.push(event);
  });
  let decoderError = null;
  const parser = createSseParser(({ event, data }) => {
    try { decoder.pushEvent({ event, data }); } catch (error) { decoderError = error?.message ?? String(error); }
  });
  const textDecoder = new TextDecoder();
  try {
    for await (const chunk of upstream.body) {
      if (res.destroyed) break;
      parser.feed(textDecoder.decode(chunk, { stream: true }));
      if (decoderError) break;
    }
    parser.flush();
    if (decoderError) throw new Error(decoderError);
    decoder.finish();
    writer.finish();
    res.end();
  } catch (error) {
    const message = redactSecrets(error?.message ?? String(error));
    try { writer.finish(message); res.end(); } catch { try { res.end(); } catch { /* noop */ } }
    abort.cleanup();
    return { ok: true, streamError: message, usage, ttft_ms: ttftMs };
  }
  abort.cleanup();
  return { ok: true, usage, ttft_ms: ttftMs };
}

async function handleRelay(req, res, incomingProtocol, options = {}) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const requestedModel = options.requestedModel ?? (typeof body.model === 'string' ? body.model.trim() : '');
  const auth = req.gatewayAuth;
  const agent = auth?.agentKey || agentOf(req, body);
  const personId = auth?.personId ?? null;
  const path = String(req.originalUrl ?? '').split('?')[0];
  const started = Date.now();
  const stream = options.streamOverride ?? (body.stream === true);
  const sessionKey = sessionKeyOf(req, body, agent);
  const candidates = candidatesFor(requestedModel, sessionKey);
  if (candidates.length === 0) {
    recordGatewayRequest({
      person_id: personId, agent, path, request_model: requestedModel, protocol_in: incomingProtocol, session_key: sessionKey,
      status: 'error', http_status: 503, error: 'NO_PROVIDER: 没有启用的共享供应商',
    });
    sendGatewayError(res, 503, 'NO_PROVIDER', '本地服务没有可用的共享供应商，请先在 System8 添加并启用供应商');
    return;
  }

  let failovers = 0;
  let lastFailure = null;
  const attempts = [];
  let canonicalRequest = null;

  for (let index = 0; index < candidates.length && index < 4; index += 1) {
    const { provider, upstreamModel, group_id: groupId = null } = candidates[index];
    if (isBreakerOpen(provider.id)) {
      lastFailure = { http_status: 503, code: 'breaker_open', retryable: true, message: `供应商 ${provider.name} 正在熔断冷却` };
      attempts.push({ provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol, status: 'skipped', code: 'breaker_open' });
      continue;
    }
    if (!providerRpmAllowed(provider.id, provider.rpm_limit)) {
      lastFailure = { http_status: 429, code: 'local_rate_limited', retryable: true, message: `供应商 ${provider.name} 达到本地 RPM 限制` };
      attempts.push({ provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol, status: 'skipped', code: 'local_rate_limited' });
      if (index + 1 < candidates.length) { failovers += 1; continue; }
      break;
    }
    const keyEntry = pickProviderKey(provider, sessionKey);
    if (!keyEntry) {
      lastFailure = { http_status: 503, code: 'no_api_key', retryable: true, message: `供应商 ${provider.name} 没有设置 API Key` };
      attempts.push({ provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol, status: 'skipped', code: 'no_api_key' });
      continue;
    }
    const keyId = `${provider.id}:${keyEntry.id}`;
    const attemptStarted = Date.now();
    const logBase = {
      person_id: personId,
      agent,
      path,
      request_model: requestedModel,
      provider_id: provider.id,
      upstream_model: upstreamModel,
      protocol_in: incomingProtocol,
      protocol_upstream: provider.protocol,
      session_key: sessionKey,
      model_group_id: groupId,
    };
    let outcome;
    try {
      if (incomingProtocol === provider.protocol) {
        outcome = await relayPassthrough({ req, res, provider, keyEntry, upstreamModel, body, stream, started });
      } else {
        if (!canonicalRequest) canonicalRequest = parseProtocolRequest(incomingProtocol, body, requestedModel);
        canonicalRequest.stream = stream;
        outcome = await relayCrossProtocol({ req, res, incomingProtocol, provider, keyEntry, upstreamModel, canonicalRequest, stream, started });
      }
    } catch (error) {
      outcome = { ok: false, http_status: 502, code: 'gateway_error', retryable: true, message: redactSecrets(error?.message ?? String(error)) };
    }
    if (outcome.ok) {
      if (outcome.streamError) {
        attempts.push({
          provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol,
          status: 'error', http_status: 200, error: String(outcome.streamError).slice(0, 200), duration_ms: Date.now() - attemptStarted,
        });
        markProviderFailure(provider.id);
        recordGatewayRequest({
          ...logBase, status: 'error', http_status: 200, failovers, attempts, ttft_ms: outcome.ttft_ms ?? null,
          ...(outcome.usage ?? {}), duration_ms: Date.now() - started, error: `stream_error: ${outcome.streamError}`,
        });
        return;
      }
      if (!res.headersSent) markProviderSuccess(provider.id);
      clearKeyCooldown(keyId);
      if (keyEntry.kind === 'oauth') bumpProviderAccountUsage(provider.id, keyEntry.id);
      attempts.push({
        provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol,
        status: 'ok', http_status: 200, duration_ms: Date.now() - attemptStarted,
      });
      recordGatewayRequest({
        ...logBase, status: 'ok', http_status: 200, failovers, attempts, ttft_ms: outcome.ttft_ms ?? null,
        ...(outcome.usage ?? {}), duration_ms: Date.now() - started,
      });
      return;
    }
    const status = outcome.http_status ?? 502;
    attempts.push({
      provider_id: provider.id, provider_name: provider.name, upstream_model: upstreamModel, protocol: provider.protocol,
      status: 'error', http_status: status, code: outcome.code ?? null, message: String(outcome.message ?? '').slice(0, 200),
      duration_ms: Date.now() - attemptStarted,
    });
    if (status === 429) cooldownKey(keyId, 60_000);
    if (status === 401 || status === 403) {
      if (getGatewaySettings().disable_on_auth_error) markKeyAuthFailed(keyId);
      else cooldownKey(keyId, 60_000);
    }
    if (status >= 500 && status !== 501) markProviderFailure(provider.id);
    lastFailure = { ...outcome, providerName: provider.name };
    const hasNext = index + 1 < candidates.length && index + 1 < 4;
    if (outcome.retryable && hasNext) {
      failovers += 1;
      continue;
    }
    const clientStatus = status === 429 ? 429
      : ((status >= 500 && status !== 501) || status === 401 || status === 403 || status === 408 || status === 409) ? 502
        : status >= 400 ? status : 502;
    const message = outcome.message || '上游请求失败';
    recordGatewayRequest({
      ...logBase, status: 'error', http_status: status, failovers, attempts,
      duration_ms: Date.now() - started, error: `${outcome.code ?? 'upstream_error'}: ${message}`,
    });
    sendGatewayError(res, clientStatus, outcome.code ?? 'upstream_error', message);
    return;
  }

  const status = lastFailure?.http_status === 429 ? 429 : 503;
  const message = lastFailure?.message ?? '本地服务没有可用上游（供应商可能未启用、缺少 Key 或正在熔断）';
  recordGatewayRequest({
    person_id: personId, agent, path, request_model: requestedModel, protocol_in: incomingProtocol, session_key: sessionKey,
    status: 'error', http_status: status, failovers, attempts, duration_ms: Date.now() - started,
    error: `${lastFailure?.code ?? 'no_upstream'}: ${message}`,
  });
  sendGatewayError(res, status, lastFailure?.code ?? 'no_upstream', message);
}

export function createGatewayRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '25mb' }));

  router.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'system8-gateway', version: '0.4.0', protocols: ['chat', 'responses', 'anthropic', 'gemini'] });
  });

  router.use((req, res, next) => {
    if (req.path === '/health') return next();
    return gatewayAuth(req, res, next);
  });

  router.get('/v1/models', (_req, res) => {
    const data = [];
    const hidden = hiddenModelKeys();
    for (const group of listGroups()) {
      data.push({
        id: `group/${group.id}`,
        object: 'model',
        type: 'model',
        display_name: group.name,
        created: Math.floor(Date.parse(group.created_at) / 1000) || Math.floor(Date.now() / 1000),
        owned_by: 'group',
        strategy: group.strategy,
      });
    }
    for (const provider of listProviders({ includeDisabled: false })) {
      for (const model of provider.models) {
        if (hidden.has(`${provider.id}|${model}`)) continue;
        data.push({
          id: `${provider.id}/${model}`,
          object: 'model',
          type: 'model',
          display_name: model,
          created: Math.floor(Date.now() / 1000),
          owned_by: provider.id,
          provider_name: provider.name,
          protocol: provider.protocol,
        });
      }
    }
    res.json({ object: 'list', data });
  });

  router.get('/v1beta/models', (_req, res) => {
    const models = [];
    const hidden = hiddenModelKeys();
    for (const group of listGroups()) {
      models.push({
        name: `models/group/${group.id}`,
        displayName: `模型组 / ${group.name}`,
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      });
    }
    for (const provider of listProviders({ includeDisabled: false })) {
      for (const model of provider.models) {
        if (hidden.has(`${provider.id}|${model}`)) continue;
        models.push({
          name: `models/${provider.id}/${model}`,
          displayName: `${provider.name} / ${model}`,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        });
      }
    }
    res.json({ models });
  });

  router.post('/v1/responses', (req, res) => {
    handleRelay(req, res, 'responses').catch((error) => {
      sendGatewayError(res, 500, 'gateway_internal_error', redactSecrets(error?.message ?? String(error)));
    });
  });

  router.post('/v1/chat/completions', (req, res) => {
    handleRelay(req, res, 'chat').catch((error) => {
      sendGatewayError(res, 500, 'gateway_internal_error', redactSecrets(error?.message ?? String(error)));
    });
  });

  router.post('/v1/messages', (req, res) => {
    handleRelay(req, res, 'anthropic').catch((error) => {
      sendGatewayError(res, 500, 'gateway_internal_error', redactSecrets(error?.message ?? String(error)));
    });
  });

  router.post(/^\/v1beta\/models\/(.+?):(generateContent|streamGenerateContent)$/, (req, res) => {
    const rawModel = req.params?.[0] ?? '';
    const action = req.params?.[1] ?? 'generateContent';
    let requestedModel = rawModel;
    try { requestedModel = decodeURIComponent(rawModel); } catch { /* keep raw */ }
    requestedModel = requestedModel.replace(/^models\//, '');
    const streamOverride = action === 'streamGenerateContent' || req.query?.alt === 'sse';
    handleRelay(req, res, 'gemini', { requestedModel, streamOverride }).catch((error) => {
      sendGatewayError(res, 500, 'gateway_internal_error', redactSecrets(error?.message ?? String(error)));
    });
  });

  router.use((req, res) => {
    res.status(404).json({ error: { message: '未知网关路径', type: 'invalid_request_error', code: 'not_found' } });
  });

  router.use((error, _req, res, _next) => {
    const message = redactSecrets(error?.message ?? '网关请求失败');
    if (res.headersSent) return res.end();
    res.status(Number(error?.status) || 400).json({ error: { message, type: 'invalid_request_error', code: error?.code ?? 'bad_request' } });
  });

  return router;
}