import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCommand, childEnv, killProcessTree, clip, baseName, friendlyError, describeTool, linkAbort } from './agent-transport.mjs';

/**
 * Codex app-server v2 JSON-RPC transport (stdio, line-delimited).
 * Handles thread start/resume, turn streaming, and server -> client approval
 * requests mapped to the same onPermissionRequest contract used by Claude.
 */

function extractThreadId(result) {
  return String(result?.thread?.id || result?.threadId || result?.thread?.threadId || result?.id || '');
}

function normalizeDecision(response) {
  if (response && typeof response === 'object') {
    if (response.behavior === 'allow' || response.approved === true || response.decision === 'accept') return 'allow';
    if (response.behavior === 'deny' || response.approved === false || response.decision === 'decline') return 'deny';
    if (response.decision === 'cancel' || response.behavior === 'cancel') return 'cancel';
  }
  return 'deny';
}

export function codexPolicy(chatMode = 'craft', permission = 'read-only') {
  const workspace = permission === 'workspace';
  const mode = ['craft', 'plan', 'ask'].includes(chatMode) ? chatMode : 'craft';
  if (mode === 'craft' && workspace) {
    return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  }
  return { sandbox: 'read-only', approvalPolicy: 'never' };
}

export function runCodexAppServerTurn({
  exe,
  workdir,
  cwd,
  permission = 'read-only',
  chatMode = 'craft',
  prompt = '',
  model = '',
  resumeSessionId = '',
  systemPrompt = '',
  contextSummary = '',
  codexHome = '',
  onDelta,
  onActivity,
  onPart,
  onPermissionRequest,
  onPermissionCancel,
  onCleanup,
  signal,
  maxTurnMs = 10 * 60 * 1000,
  onDiagnostic,
} = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const runCwd = cwd || workdir || process.cwd();
    let child = null;
    let done = false;
    let aborted = false;
    let turnStatus = '';
    let turnError = null;
    let threadId = '';
    let turnId = '';
    let nextId = 1;
    let buffer = '';
    let stderr = '';
    let rawStdoutTail = '';
    const pending = new Map();
    const serverRequests = new Map();
    const activities = [];
    const activitySeen = new Set();
    const itemMap = new Map();
    const segments = new Map(); // itemId -> accumulated text
    const segmentOrder = [];
    let currentAgentItem = '';
    let lastDeltaEndedWithNewline = false;
    let mainTimer = null;
    let abortCleanup = () => {};
    let childClosed = false;

    const emitDelta = (text) => {
      if (!text) return;
      try { onDelta?.(text); } catch { /* ignore listener errors */ }
    };
    const emitActivity = (activity) => {
      activities.push(activity);
      try { onActivity?.(activity); } catch { /* ignore */ }
    };
    const addActivity = (id, tool, label, detail = '', status = 'running') => {
      const key = String(id || '');
      if (!key || activitySeen.has(key)) {
        if (key && activitySeen.has(key)) {
          const existing = activities.find((a) => a.id === key);
          if (existing) { existing.detail = detail || existing.detail; existing.status = status; }
          try { onPart?.({ type: 'tool', id: key, tool, label: label || existing?.label || '', detail: detail || '', status, at: new Date().toISOString() }); } catch { /* ignore */ }
        }
        return;
      }
      activitySeen.add(key);
      emitActivity({ id: key, tool, label, detail, status, at: new Date().toISOString() });
      try { onPart?.({ type: 'tool', id: key, tool, label, detail, status, at: new Date().toISOString() }); } catch { /* ignore */ }
    };

    const cleanup = () => {
      try { onCleanup?.(); } catch { /* ignore */ }
    };

    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(mainTimer);
      abortCleanup();
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('turn finished')); }
      pending.clear();
      for (const [, req] of serverRequests) {
        if (req.timer) clearTimeout(req.timer);
      }
      serverRequests.clear();
      try { child?.stdin?.end(); } catch { /* ignore */ }
      setTimeout(() => { if (child && !childClosed) killProcessTree(child); }, 250);
      setTimeout(() => { cleanup(); }, 300);
      const text = [...segmentOrder].map((id) => segments.get(id) || '').join('\n\n').replace(/\s+$/g, '');
      const base = {
        ok: false,
        canceled: false,
        text,
        error: '',
        activities,
        usage: {},
        session_id: threadId,
        native_session_id: threadId,
        cost_usd: 0,
        duration_ms: Date.now() - startedAt,
        ...outcome,
      };
      resolve(base);
    };

    const send = (obj) => {
      if (!child || !child.stdin || child.stdin.destroyed) return false;
      try { child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8'); return true; } catch { return false; }
    };
    const notify = (method, params) => send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    const request = (method, params, timeoutMs = 30_000) => new Promise((resolveReq, rejectReq) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`${method} 超时`));
      }, Math.max(500, timeoutMs));
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer, method });
      if (!send({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        rejectReq(new Error('codex app-server stdin 不可写'));
      }
    });
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

    const handlePermissionRpc = (rpcId, method, params) => {
      const reqInfo = { rpcId, method, params, timer: null, settled: false };
      serverRequests.set(String(rpcId), reqInfo);
      if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval' && method !== 'execCommandApproval' && method !== 'applyPatchApproval' && method !== 'item/permissions/requestApproval') {
        try { onPermissionRequest?.({ requestId: String(rpcId), toolName: 'Tool', input: {}, toolUseId: String(params?.itemId || params?.callId || rpcId) }); } catch { /* ignore */ }
        replyError(rpcId, -32601, 'Method not supported by System8 host');
        serverRequests.delete(String(rpcId));
        return;
      }
      const itemId = String(params?.itemId || params?.callId || params?.item_id || rpcId);
      const isCommand = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval';
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval';
      const isPermissions = method === 'item/permissions/requestApproval';
      const commandText = Array.isArray(params?.command) ? params.command.join(' ') : String(params?.command || params?.reason || '');
      const fileChanges = params?.changes && typeof params.changes === 'object' ? Object.keys(params.changes) : [];
      const grantRoot = String(params?.grantRoot || params?.cwd || '');
      let payloadReq;
      if (isCommand) {
        const input = { command: commandText, ...(params?.cwd ? { cwd: params.cwd } : {}), ...(params?.reason ? { description: params.reason } : {}), __summary: `请求运行命令：${clip(commandText || '命令', 120)}` };
        payloadReq = { requestId: String(rpcId), toolName: 'Bash', input, toolUseId: itemId };
      } else if (isFile) {
        const files = fileChanges.length ? fileChanges.map(baseName).filter(Boolean).join('、') : baseName(grantRoot) || '文件';
        const input = { file_path: fileChanges[0] || grantRoot || files, files: fileChanges.length ? fileChanges : (grantRoot ? [grantRoot] : []), __summary: `请求修改文件：${files}` };
        payloadReq = { requestId: String(rpcId), toolName: 'Write', input, toolUseId: itemId };
      } else if (isPermissions) {
        const input = { __summary: '请求权限：' + clip(params?.reason || params?.permissions?.type || '扩展权限', 100), __action_kind: 'runtime_permission' };
        payloadReq = { requestId: String(rpcId), toolName: 'Permission', input, toolUseId: itemId };
      } else {
        payloadReq = { requestId: String(rpcId), toolName: 'Tool', input: { __summary: '请求工具操作' }, toolUseId: itemId };
      }
      const decide = (response) => {
        if (reqInfo.settled) return;
        reqInfo.settled = true;
        serverRequests.delete(String(rpcId));
        if (reqInfo.timer) clearTimeout(reqInfo.timer);
        const decision = aborted ? 'cancel' : normalizeDecision(response);
        if (method === 'item/permissions/requestApproval') {
          // A denied permission request must grant nothing; an allow keeps the
          // requested subset untouched. Normal Codex turns rarely hit this path.
          reply(rpcId, { permissions: decision === 'allow' ? (params?.permissions || {}) : {}, scope: 'turn' });
          return;
        }
        reply(rpcId, { decision: decision === 'allow' ? 'accept' : decision === 'deny' ? 'decline' : 'cancel' });
      };
      if (aborted) {
        decide({ behavior: 'deny' });
        try { onPermissionCancel?.(String(rpcId)); } catch { /* ignore */ }
        return;
      }
      if (typeof onPermissionRequest !== 'function') {
        reqInfo.settled = true;
        serverRequests.delete(String(rpcId));
        reply(rpcId, method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
        return;
      }
      Promise.resolve()
        .then(() => onPermissionRequest({ ...payloadReq, signal }))
        .catch(() => ({ behavior: 'deny', message: '授权处理失败，已安全拒绝' }))
        .then((response) => decide(response));
      reqInfo.decide = decide;
    };

    const handleServerRequest = (msg) => {
      const { id: rpcId, method } = msg;
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      if (method === 'item/permissions/requestApproval') {
        // Ask the user only if they want; safe default is deny. We still route
        // through the common approval UI so it is visible and cancellable.
      }
      handlePermissionRpc(rpcId, method, params);
    };

    const handleItem = (item, phase) => {
      if (!item || typeof item !== 'object') return;
      const id = String(item.id || item.itemId || '');
      if (!id) return;
      itemMap.set(id, item);
      const type = String(item.type || '');
      if (type === 'agentMessage') {
        if (phase === 'completed' && typeof item.text === 'string') {
          if (!segments.has(id)) {
            segments.set(id, item.text);
            segmentOrder.push(id);
            if (item.text) emitDelta(item.text);
          }
          try { onPart?.({ type: 'text', id: `text_${id}`, text: clip(item.text, 20000), at: new Date().toISOString() }); } catch { /* ignore */ }
        }
        return;
      }
      if (type === 'reasoning') {
        const summary = Array.isArray(item.summary) ? item.summary.join(' ') : String(item.summary || '');
        const content = Array.isArray(item.content) ? item.content.join(' ') : String(item.content || '');
        const text = clip(summary || content, 8000);
        if (text) {
          try { onPart?.({ type: 'thinking', id: `think_${id}`, text, at: new Date().toISOString() }); } catch { /* ignore */ }
        }
        return;
      }
      if (type === 'commandExecution') {
        const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
        const label = `运行命令：${clip(command || '命令', 100)}`;
        const status = item.status === 'completed' ? 'done' : item.status === 'failed' || item.status === 'declined' ? 'failed' : 'running';
        addActivity(id, 'Bash', label, clip(command, 300), status);
        return;
      }
      if (type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const names = changes.map((c) => baseName(c?.path || '')).filter(Boolean).join('、') || '文件';
        const label = `修改文件：${clip(names, 120)}`;
        const status = item.status === 'completed' ? 'done' : item.status === 'failed' || item.status === 'declined' ? 'failed' : 'running';
        addActivity(id, 'Write', label, changes.map((c) => c?.path || '').filter(Boolean).slice(0, 6).join(', '), status);
        return;
      }
      if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
        const toolName = String(item.tool || 'mcp');
        const server = String(item.server || '');
        const label = `调用 ${server ? `${server}/` : ''}${toolName}`.trim();
        const status = item.status === 'completed' ? 'done' : item.status === 'failed' ? 'failed' : 'running';
        addActivity(id, 'mcp', label, '', status);
        return;
      }
      if (type === 'webSearch') {
        addActivity(id, 'WebSearch', `联网搜索：${clip(item.query || '', 80)}`, '', phase === 'completed' ? 'done' : 'running');
      }
    };

    const handleNotification = (msg) => {
      const method = String(msg.method || '');
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      if (method === 'item/agentMessage/delta') {
        const itemId = String(params.itemId || params.id || 'agent');
        const delta = String(params.delta ?? params.text ?? '');
        if (!delta) return;
        if (currentAgentItem !== itemId) {
          if (currentAgentItem && !segmentOrder.includes(itemId)) {
            // Separate consecutive agent messages without doubling live stream.
            emitDelta('\n\n');
            const prev = segments.get(currentAgentItem) || '';
            if (prev) segments.set(currentAgentItem, prev);
          }
          currentAgentItem = itemId;
          if (!segments.has(itemId)) segmentOrder.push(itemId);
        }
        segments.set(itemId, (segments.get(itemId) || '') + delta);
        emitDelta(delta);
        lastDeltaEndedWithNewline = delta.endsWith('\n');
        return;
      }
      if (method === 'item/started') {
        handleItem(params.item, 'started');
        return;
      }
      if (method === 'item/completed') {
        handleItem(params.item, 'completed');
        return;
      }
      if (method === 'item/updated') {
        handleItem(params.item, 'updated');
        return;
      }
      if (method === 'turn/started') {
        turnId = String(params.turn?.id || params.turnId || turnId);
        return;
      }
      if (method === 'turn/completed') {
        const turn = params.turn && typeof params.turn === 'object' ? params.turn : params;
        turnStatus = String(turn.status || turnStatus || '');
        if (turnStatus === 'failed' || turn?.error) turnError = turn?.error || turnError;
        if (turnStatus === 'completed') {
          finish({ ok: true, canceled: false, native_session_id: threadId, session_id: threadId });
        } else if (turnStatus === 'interrupted') {
          if (aborted) finish({ ok: false, canceled: true, error: '已停止', native_session_id: threadId, session_id: threadId });
          else finish({ ok: false, canceled: false, error: 'Codex 已中断本轮', native_session_id: threadId, session_id: threadId });
        } else if (turnStatus === 'failed') {
          const message = typeof turnError === 'object' ? (turnError?.message || JSON.stringify(turnError)) : String(turnError || 'Codex 回合失败');
          finish({ ok: false, error: friendlyError('codex', message), native_session_id: threadId, session_id: threadId });
        }
        return;
      }
      if (method === 'serverRequest/resolved') {
        const rid = params.requestId ?? params.request_id ?? (params.request?.id);
        const key = String(rid ?? '');
        const reqInfo = serverRequests.get(key);
        if (reqInfo && !reqInfo.settled) {
          reqInfo.settled = true;
          serverRequests.delete(key);
          if (reqInfo.timer) clearTimeout(reqInfo.timer);
          try { onPermissionCancel?.(String(rid)); } catch { /* ignore */ }
        }
        return;
      }
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      rawStdoutTail = (rawStdoutTail + line + '\n').slice(-4000);
      let msg;
      try { msg = JSON.parse(trimmed); } catch {
        try { onDiagnostic?.('non-json', trimmed.slice(0, 300)); } catch { /* ignore */ }
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      const hasId = msg.id !== undefined && msg.id !== null;
      if (hasId && msg.method) { handleServerRequest(msg); return; }
      if (hasId) {
        const p = pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(String(msg.error?.message || msg.error?.code || 'Codex RPC 错误')));
          else p.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) handleNotification(msg);
    };

    const abortHandler = () => {
      if (done || aborted) return;
      aborted = true;
      // Resolve all pending approvals with cancel and notify the UI immediately
      // so approval cards move to canceled without waiting for the process.
      for (const [rid, reqInfo] of serverRequests) {
        if (!reqInfo.settled) {
          if (reqInfo.decide) reqInfo.decide({ decision: 'cancel' });
          else {
            reqInfo.settled = true;
            if (reqInfo.timer) clearTimeout(reqInfo.timer);
            if (reqInfo.method === 'item/permissions/requestApproval') reply(rid, { permissions: {}, scope: 'turn' });
            else reply(rid, { decision: 'cancel' });
          }
          try { onPermissionCancel?.(String(rid)); } catch { /* ignore */ }
        }
      }
      serverRequests.clear();
      if (threadId && turnId) {
        try { request('turn/interrupt', { threadId, turnId }, 1000).catch(() => {}); } catch { /* ignore */ }
      } else if (threadId) {
        notify('turn/interrupt', { threadId });
      }
      setTimeout(() => { if (child) killProcessTree(child); }, 1200);
      setTimeout(() => finish({ ok: false, canceled: true, error: '已停止', native_session_id: threadId, session_id: threadId }), 1500);
    };

    (async () => {
      if (!exe) { finish({ ok: false, error: 'Codex 没有安装或不在 PATH 中。' }); return; }
      const env = childEnv();
      if (codexHome) env.CODEX_HOME = codexHome;
      try {
        child = spawnCommand(exe, ['app-server', '--listen', 'stdio://'], {
          cwd: runCwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ ok: false, error: friendlyError('codex', error?.message ?? String(error)) });
        return;
      }
      child.on('error', (error) => finish({ ok: false, error: friendlyError('codex', error?.message ?? String(error)) }));
      child.stdin?.on('error', () => { /* EPIPE handled by close/finish */ });
      child.stdout?.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.on('data', (chunk) => {
        const cleaned = chunk.toString().split(/\r?\n/).filter((line) => !/failed to clean up stale arg0 temp dirs/i.test(line)).join('\n');
        stderr = (stderr + cleaned).slice(-8000);
      });
      child.on('close', (code) => {
        childClosed = true;
        if (buffer.trim()) { handleLine(buffer); buffer = ''; }
        if (done) { cleanup(); return; }
        if (aborted) {
          finish({ ok: false, canceled: true, error: '已停止', native_session_id: threadId, session_id: threadId });
          return;
        }
        const text = [...segmentOrder].map((id) => segments.get(id) || '').join('\n\n').trim();
        if (turnStatus === 'completed' && text) {
          finish({ ok: true, native_session_id: threadId, session_id: threadId });
          return;
        }
        const raw = `${stderr}\n${rawStdoutTail}\n退出码 ${code}`;
        finish({ ok: false, error: friendlyError('codex', raw), native_session_id: threadId, session_id: threadId });
      });
      abortCleanup = linkAbort(signal, abortHandler);
      mainTimer = setTimeout(() => {
        killProcessTree(child);
        finish({ ok: false, error: 'Codex 超过 10 分钟没有完成，已中止。', native_session_id: threadId, session_id: threadId });
      }, maxTurnMs);
      try {
        await request('initialize', {
          clientInfo: { name: 'system8', title: 'System8', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        }, 20_000);
        notify('initialized', {});
        const policy = codexPolicy(chatMode, permission);
        const threadParams = {
          cwd: runCwd,
          approvalPolicy: policy.approvalPolicy,
          sandbox: policy.sandbox,
          ...(model ? { model } : {}),
          ...(systemPrompt ? { developerInstructions: systemPrompt } : {}),
        };
        let resumed = false;
        if (resumeSessionId) {
          try {
            const resumedRes = await request('thread/resume', { threadId: resumeSessionId, ...threadParams }, 30_000);
            threadId = extractThreadId(resumedRes) || resumeSessionId;
            resumed = Boolean(threadId);
          } catch {
            threadId = '';
          }
          if (!resumed) {
            addActivity(`resume_fallback_${Date.now()}`, 'session', '原会话续接不可用，已开启新上下文', '', 'done');
          }
        }
        if (!threadId) {
          const started = await request('thread/start', threadParams, 30_000);
          threadId = extractThreadId(started);
        }
        if (!threadId) throw new Error('thread/start 未返回线程 ID');
        let promptText = prompt;
        if (resumeSessionId && !resumed && contextSummary) {
          promptText = `【上一轮对话上下文摘要】\n${contextSummary}\n\n用户本轮请求：\n${prompt}`;
        }
        const turnRes = await request('turn/start', {
          threadId,
          input: [{ type: 'text', text: promptText, text_elements: [] }],
          ...(model ? { model } : {}),
        }, 30_000);
        turnId = String(turnRes?.turnId || turnRes?.turn?.id || turnRes?.id || '');
      } catch (error) {
        if (done) return;
        finish({ ok: false, error: friendlyError('codex', error?.message || rawStdoutTail || stderr), native_session_id: threadId, session_id: threadId });
      }
    })();
  });
}

/** Probe Codex model/list over a short-lived app-server process. */
export async function probeCodexModels({ exe, cwd, codexHome = '', timeout = 4000 } = {}) {
  if (!exe) return { ok: false, items: [] };
  return new Promise((resolve) => {
    const started = Date.now();
    const id = 'model-probe';
    let child = null;
    let buf = '';
    let done = false;
    let nextId = 1;
    const pending = new Map();
    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const p of pending.values()) p.reject(new Error('probe done'));
      try { child?.stdin?.end(); } catch { /* ignore */ }
      setTimeout(() => { if (child) killProcessTree(child); }, 100);
      resolve(outcome);
    };
    const send = (obj) => { try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* ignore */ } };
    const request = (method, params, ms) => new Promise((resolveReq, rejectReq) => {
      const rid = nextId++;
      const t = setTimeout(() => { pending.delete(rid); rejectReq(new Error('timeout')); }, ms);
      pending.set(rid, { resolve: (v) => { clearTimeout(t); resolveReq(v); }, reject: (e) => { clearTimeout(t); rejectReq(e); } });
      send({ jsonrpc: '2.0', id: rid, method, params });
    });
    const timer = setTimeout(() => finish({ ok: false, items: [] }), timeout);
    try {
      const env = childEnv();
      if (codexHome) env.CODEX_HOME = codexHome;
      child = spawnCommand(exe, ['app-server', '--listen', 'stdio://'], { cwd: cwd || os.tmpdir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      finish({ ok: false, items: [] });
      return;
    }
    child.on('error', () => finish({ ok: false, items: [] }));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'rpc error')); else p.resolve(msg.result);
        } else if (msg && msg.id !== undefined && msg.method) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'probe only' } });
        }
      }
    });
    child.stderr?.on('data', () => { /* ignore */ });
    (async () => {
      try {
        await request('initialize', { clientInfo: { name: 'system8-probe', title: 'System8', version: '0.1.0' } }, timeout);
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        const res = await request('model/list', { includeHidden: false, limit: 50 }, timeout);
        const data = Array.isArray(res?.data) ? res.data : [];
        const items = [];
        for (const m of data) {
          const modelId = String(m?.model || m?.id || m?.slug || '').trim();
          if (!modelId) continue;
          items.push({ key: modelId, label: String(m?.displayName || m?.name || modelId), description: String(m?.description || '') });
        }
        finish({ ok: items.length > 0, items, duration_ms: Date.now() - started });
      } catch {
        finish({ ok: false, items: [], duration_ms: Date.now() - started });
      }
    })();
  });
}