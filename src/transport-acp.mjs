import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCommand, childEnv, killProcessTree, clip, baseName, friendlyError, linkAbort } from './agent-transport.mjs';

/**
 * Generic ACP (Agent Client Protocol) client over stdio JSON-RPC 2.0.
 * Used by OpenCode (`opencode acp --cwd <dir>`) and reusable by future ACP agents.
 */

function acpPermissionSummary(update = {}) {
  const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
  const kind = String(update.kind || '').toLowerCase();
  const command = raw.command || raw.cmd || (Array.isArray(raw.argv) ? raw.argv.join(' ') : '');
  const file = raw.filePath || raw.path || raw.file_path || raw.target_file || '';
  if (command) return { summary: `请求运行命令：${clip(command, 120)}`, toolName: 'Bash', input: { command: String(command), ...(file ? { file_path: file } : {}), __summary: `请求运行命令：${clip(command, 120)}` } };
  if (['edit', 'write', 'delete', 'move', 'patch'].includes(kind) || file) {
    const name = baseName(file) || clip(update.title || '文件', 80);
    const label = kind === 'read' ? `请求读取文件：${name}` : `请求修改文件：${name}`;
    return { summary: label, toolName: kind === 'read' ? 'Read' : 'Write', input: { file_path: file || name, __summary: label } };
  }
  const title = clip(update.title || kind || '工具操作', 100);
  return { summary: `请求使用工具：${title}`, toolName: 'Tool', input: { __summary: `请求使用工具：${title}` } };
}

function acpToolLabel(update = {}) {
  const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
  const kind = String(update.kind || '').toLowerCase();
  const command = raw.command || raw.cmd || (Array.isArray(raw.argv) ? raw.argv.join(' ') : '');
  const file = raw.filePath || raw.path || raw.file_path || raw.target_file || '';
  if (command) return `运行命令：${clip(command, 100)}`;
  if (['edit', 'write', 'delete', 'move', 'patch'].includes(kind) || (file && kind !== 'read')) return `修改文件：${baseName(file) || clip(update.title || '文件', 60)}`;
  if (kind === 'read' || (file && kind === 'read')) return `读取文件：${baseName(file) || clip(update.title || '文件', 60)}`;
  if (kind === 'search' || kind === 'grep' || kind === 'glob') return `搜索：${clip(raw.pattern || raw.query || update.title || '', 60)}`;
  if (kind === 'fetch' || kind === 'web') return `联网查询：${clip(raw.url || update.title || '', 60)}`;
  const title = String(update.title || '').trim();
  if (title && /[\u4e00-\u9fff]/.test(title)) return clip(title, 100);
  if (title && !/^(edit|write|read|bash|execute|shell|search|fetch|tool|unknown)$/i.test(title)) return `操作：${clip(title, 90)}`;
  return '调用工具';
}

function pickOptionId(options, kind) {
  const list = Array.isArray(options) ? options : [];
  const want = kind === 'allow' ? 'allow_once' : 'reject_once';
  const exact = list.find((o) => String(o?.kind || '').toLowerCase() === want);
  if (exact) return String(exact.optionId || exact.id || '');
  const prefix = kind === 'allow' ? 'allow' : 'reject';
  const loose = list.find((o) => String(o?.kind || '').toLowerCase().startsWith(prefix));
  if (loose) return String(loose.optionId || loose.id || '');
  return '';
}

export function runAcpTurn({
  command,
  args = null,
  exe = '',
  workdir,
  cwd,
  env = null,
  model = '',
  resumeId = '',
  mcpServers = [],
  chatMode = 'craft',
  permission = 'read-only',
  prompt = '',
  systemPrompt = '',
  contextSummary = '',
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
    const executable = exe || command;
    let child = null;
    let done = false;
    let aborted = false;
    let buffer = '';
    let stderr = '';
    let rawStdoutTail = '';
    let nextId = 1;
    let sessionId = '';
    let loadSessionSupported = false;
    let currentMode = 'build';
    const pending = new Map();
    const serverRequests = new Map();
    const activities = [];
    const activitySeen = new Set();
    const tools = new Map();
    const textParts = new Map();
    let streamText = '';
    let thinkingText = '';
    let usage = {};
    let stopReason = '';
    let finalErrorText = '';
    let mainTimer = null;
    let abortCleanup = () => {};
    let childClosed = false;

    const emitDelta = (text) => {
      if (!text) return;
      streamText += text;
      try { onDelta?.(text); } catch { /* ignore */ }
    };
    const emitActivity = (activity) => {
      activities.push(activity);
      try { onActivity?.(activity); } catch { /* ignore */ }
    };
    const addTool = (id, tool, label, detail = '', status = 'running') => {
      const key = String(id || '');
      if (!key) return;
      if (activitySeen.has(key)) {
        const existing = activities.find((a) => a.id === key);
        if (existing) { existing.status = status; if (detail) existing.detail = detail; }
        const prev = tools.get(key) || { tool, label, detail, status };
        tools.set(key, { ...prev, status, detail: detail || prev.detail });
        try { onPart?.({ type: 'tool', id: key, tool: prev.tool || tool, label: prev.label || label, detail: detail || prev.detail, status, at: new Date().toISOString() }); } catch { /* ignore */ }
        return;
      }
      activitySeen.add(key);
      tools.set(key, { tool, label, detail, status });
      const at = new Date().toISOString();
      emitActivity({ id: key, tool, label, detail, status, at });
      try { onPart?.({ type: 'tool', id: key, tool, label, detail, status, at }); } catch { /* ignore */ }
    };

    const cleanup = () => { try { onCleanup?.(); } catch { /* ignore */ } };

    const finish = (outcome = {}) => {
      if (done) return;
      done = true;
      clearTimeout(mainTimer);
      abortCleanup();
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('acp finished')); }
      pending.clear();
      for (const [, req] of serverRequests) { if (req.timer) clearTimeout(req.timer); }
      serverRequests.clear();
      try { child?.stdin?.end(); } catch { /* ignore */ }
      setTimeout(() => { if (child && !childClosed) killProcessTree(child); }, 250);
      setTimeout(() => cleanup(), 350);
      const text = String(streamText || '').replace(/\s+$/g, '');
      resolve({
        ok: false,
        canceled: false,
        text,
        error: '',
        activities,
        usage,
        session_id: sessionId,
        native_session_id: sessionId,
        cost_usd: 0,
        duration_ms: Date.now() - startedAt,
        ...outcome,
      });
    };

    const send = (obj) => {
      if (!child || !child.stdin || child.stdin.destroyed) return false;
      try { child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8'); return true; } catch { return false; }
    };
    const request = (method, params, timeoutMs = 30_000) => new Promise((resolveReq, rejectReq) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`${method} 超时`));
      }, Math.max(500, timeoutMs));
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer, method });
      if (!send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })) {
        clearTimeout(timer);
        pending.delete(id);
        rejectReq(new Error('ACP stdin 不可写'));
      }
    });
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

    const handlePermissionRequest = (rpcId, params) => {
      const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
      const options = Array.isArray(params?.options) ? params.options : [];
      const toolCallId = String(toolCall.toolCallId || toolCall.id || rpcId);
      const info = acpPermissionSummary({ ...toolCall, kind: toolCall.kind || toolCall.title });
      // Make sure the tool row exists and uses the exact same toolCallId before the approval card is created.
      if (!tools.has(toolCallId)) addTool(toolCallId, info.toolName, info.summary.replace(/^请求/, '').replace(/^修改文件/, '修改文件'), clip(JSON.stringify(toolCall.rawInput || {}), 200), 'running');
      const reqInfo = { rpcId, params, options, toolCallId, settled: false, timer: null };
      serverRequests.set(String(rpcId), reqInfo);
      const decide = (response) => {
        if (reqInfo.settled) return;
        reqInfo.settled = true;
        serverRequests.delete(String(rpcId));
        if (reqInfo.timer) clearTimeout(reqInfo.timer);
        if (aborted) {
          reply(rpcId, { outcome: { outcome: 'cancelled' } });
          return;
        }
        const behavior = response && typeof response === 'object' ? response.behavior : '';
        if (behavior === 'allow') {
          const optionId = pickOptionId(options, 'allow');
          if (optionId) reply(rpcId, { outcome: { outcome: 'selected', optionId } });
          else reply(rpcId, { outcome: { outcome: 'cancelled' } });
        } else if (behavior === 'cancel') {
          reply(rpcId, { outcome: { outcome: 'cancelled' } });
        } else {
          const optionId = pickOptionId(options, 'reject');
          if (optionId) reply(rpcId, { outcome: { outcome: 'selected', optionId } });
          else reply(rpcId, { outcome: { outcome: 'cancelled' } });
        }
      };
      reqInfo.decide = decide;
      if (aborted) {
        decide({ behavior: 'cancel' });
        try { onPermissionCancel?.(String(rpcId)); } catch { /* ignore */ }
        return;
      }
      if (typeof onPermissionRequest !== 'function') {
        decide({ behavior: 'deny' });
        return;
      }
      Promise.resolve()
        .then(() => onPermissionRequest({ requestId: String(rpcId), toolName: info.toolName, input: info.input, toolUseId: toolCallId, signal }))
        .catch(() => ({ behavior: 'deny', message: '授权处理失败，已安全拒绝' }))
        .then((response) => decide(response));
    };

    const handleServerRequest = (msg) => {
      const { id: rpcId, method } = msg;
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      if (method === 'session/request_permission') {
        handlePermissionRequest(rpcId, params);
        return;
      }
      // Any fs/terminal/unknown request MUST be answered immediately, otherwise the agent hangs.
      replyError(rpcId, -32601, 'Method not supported by System8 host');
    };

    const handleUpdate = (params) => {
      const update = params?.update && typeof params.update === 'object' ? params.update : {};
      const kind = String(update.sessionUpdate || '');
      if (kind === 'agent_message_chunk') {
        const text = update.content?.type === 'text' || typeof update.content?.text === 'string' ? String(update.content?.text || '') : (typeof update.text === 'string' ? update.text : '');
        if (text) {
          emitDelta(text);
          try { onPart?.({ type: 'text', id: 'text_main', text: clip(streamText, 20000), at: new Date().toISOString() }); } catch { /* ignore */ }
        }
        return;
      }
      if (kind === 'agent_thought_chunk') {
        const text = String(update.content?.text || update.text || '');
        if (text) {
          thinkingText += text;
          try { onPart?.({ type: 'thinking', id: 'think_main', text: clip(thinkingText, 8000), at: new Date().toISOString() }); } catch { /* ignore */ }
        }
        return;
      }
      if (kind === 'tool_call') {
        const id = String(update.toolCallId || update.id || '');
        if (!id) return;
        const label = acpToolLabel(update);
        const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
        const detail = clip(raw.command || raw.filePath || raw.path || update.title || '', 240);
        addTool(id, String(update.kind || 'tool'), label, detail, 'running');
        return;
      }
      if (kind === 'tool_call_update') {
        const id = String(update.toolCallId || update.id || '');
        if (!id) return;
        const statusRaw = String(update.status || '').toLowerCase();
        const status = statusRaw === 'completed' || statusRaw === 'done' ? 'done' : (statusRaw === 'failed' || statusRaw === 'error' ? 'failed' : (statusRaw === 'cancelled' ? 'canceled' : 'running'));
        const prev = tools.get(id);
        const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
        const detail = clip(raw.command || raw.filePath || raw.path || update.title || update.content?.text || prev?.detail || '', 240);
        if (!prev) {
          addTool(id, String(update.kind || 'tool'), acpToolLabel(update), detail, status);
        } else {
          addTool(id, prev.tool, prev.label, detail, status);
        }
        return;
      }
      if (kind === 'usage_update') {
        if (update.inputTokens !== undefined || update.outputTokens !== undefined) {
          usage = { ...usage, input_tokens: update.inputTokens, output_tokens: update.outputTokens };
        }
        return;
      }
      if (kind === 'plan') {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        const text = entries.map((e) => `${e.status === 'completed' ? '✓' : '·'} ${e.content || ''}`).filter(Boolean).join('\n');
        if (text) {
          try { onPart?.({ type: 'thinking', id: 'plan_main', text: clip(text, 4000), at: new Date().toISOString() }); } catch { /* ignore */ }
        }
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
          if (msg.error) p.reject(new Error(String(msg.error?.message || msg.error?.code || 'ACP RPC 错误')));
          else p.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === 'session/update') {
        if (!sessionId || !msg.params?.sessionId || msg.params.sessionId === sessionId) handleUpdate(msg.params || {});
        return;
      }
      try { onDiagnostic?.('notification', msg.method || ''); } catch { /* ignore */ }
    };

    const abortHandler = () => {
      if (done || aborted) return;
      aborted = true;
      for (const [rid, reqInfo] of serverRequests) {
        if (!reqInfo.settled && reqInfo.decide) {
          reqInfo.decide({ behavior: 'cancel' });
          try { onPermissionCancel?.(String(rid)); } catch { /* ignore */ }
        }
      }
      serverRequests.clear();
      if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      setTimeout(() => { if (child) killProcessTree(child); }, 1200);
      setTimeout(() => finish({ ok: false, canceled: true, error: '已停止', native_session_id: sessionId, session_id: sessionId }), 1500);
    };

    (async () => {
      if (!executable) { finish({ ok: false, error: 'OpenCode 没有安装或不在 PATH 中。' }); return; }
      const finalArgs = Array.isArray(args) ? args : ['acp', '--cwd', runCwd];
      const finalEnv = childEnv(env || {});
      try {
        child = spawnCommand(executable, finalArgs, { cwd: runCwd, env: finalEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        finish({ ok: false, error: friendlyError('opencode', error?.message ?? String(error)) });
        return;
      }
      child.on('error', (error) => finish({ ok: false, error: friendlyError('opencode', error?.message ?? String(error)) }));
      child.stdin?.on('error', () => { /* handled by close/finish */ });
      child.stdout?.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
      child.on('close', (code) => {
        childClosed = true;
        if (buffer.trim()) { handleLine(buffer); buffer = ''; }
        if (done) { cleanup(); return; }
        if (aborted) { finish({ ok: false, canceled: true, error: '已停止', native_session_id: sessionId, session_id: sessionId }); return; }
        const text = streamText.trim();
        if (stopReason === 'end_turn' && text) {
          finish({ ok: true, native_session_id: sessionId, session_id: sessionId });
          return;
        }
        const raw = `${stderr}\n${rawStdoutTail}\n退出码 ${code}`;
        finish({ ok: false, error: friendlyError('opencode', finalErrorText || raw), native_session_id: sessionId, session_id: sessionId });
      });
      abortCleanup = linkAbort(signal, abortHandler);
      mainTimer = setTimeout(() => {
        killProcessTree(child);
        finish({ ok: false, error: 'OpenCode 超过 10 分钟没有完成，已中止。', native_session_id: sessionId, session_id: sessionId });
      }, maxTurnMs);
      try {
        const initRes = await request('initialize', {
          protocolVersion: 1,
          // CRITICAL: must stay false. System8 host does not implement fs/terminal methods.
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }, 20_000);
        loadSessionSupported = initRes?.agentCapabilities?.loadSession === true;
        const acpMcps = (Array.isArray(mcpServers) ? mcpServers : []).map((m) => {
          const name = String(m.name || 'mcp');
          if (m.transport === 'http') {
            const headers = Object.entries(m.env || {}).map(([key, value]) => ({ name: key, value: String(value) }));
            return { type: 'http', name, url: String(m.url || ''), headers };
          }
          return {
            name,
            command: String(m.command || ''),
            args: Array.isArray(m.args) ? m.args.map(String) : [],
            env: Object.entries(m.env && typeof m.env === 'object' ? m.env : {}).map(([key, value]) => ({ name: key, value: String(value) })),
          };
        });
        let resumed = false;
        if (resumeId && loadSessionSupported) {
          try {
            const loaded = await request('session/load', { sessionId: resumeId, cwd: runCwd, mcpServers: acpMcps }, 30_000);
            sessionId = String(loaded?.sessionId || resumeId);
            resumed = Boolean(sessionId);
          } catch {
            sessionId = '';
          }
        }
        if (!sessionId) {
          const created = await request('session/new', { cwd: runCwd, mcpServers: acpMcps }, 30_000);
          sessionId = String(created?.sessionId || '');
          if (!sessionId) throw new Error('session/new 未返回 sessionId');
        }
        // Model selection: prefer session/set_model; fall back to session/set_config_option (OpenCode configOptions id=model).
        const modelId = String(model || '').trim();
        if (modelId) {
          let applied = false;
          try {
            await request('session/set_model', { sessionId, modelId }, 15_000);
            applied = true;
          } catch { /* try config option fallback */ }
          if (!applied) {
            try {
              await request('session/set_config_option', { sessionId, configId: 'model', value: modelId }, 15_000);
            } catch { /* best effort; OpenCode may reject unknown config id */ }
          }
        }
        // Work mode: OpenCode ACP mode option build/plan. ask/plan both use plan/read-only.
        const desiredMode = (chatMode === 'plan' || chatMode === 'ask' || permission !== 'workspace') ? 'plan' : 'build';
        if (desiredMode !== currentMode) {
          try {
            await request('session/set_config_option', { sessionId, configId: 'mode', value: desiredMode }, 15_000);
            currentMode = desiredMode;
          } catch { /* permission config below still enforces read-only */ }
        }
        const fullPrompt = [systemPrompt, (resumeId && !resumed && contextSummary) ? `【上一轮对话上下文摘要】\n${contextSummary}` : '', prompt].filter(Boolean).join('\n\n');
        const promptRes = await request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: fullPrompt }],
        }, Math.max(1000, maxTurnMs));
        stopReason = String(promptRes?.stopReason || '');
        if (stopReason === 'end_turn') {
          finish({ ok: true, native_session_id: sessionId, session_id: sessionId });
        } else if (stopReason === 'cancelled') {
          finish({ ok: false, canceled: true, error: '已停止', native_session_id: sessionId, session_id: sessionId });
        } else if (streamText.trim()) {
          finish({ ok: true, native_session_id: sessionId, session_id: sessionId, usage });
        } else {
          finalErrorText = promptRes?.error?.message || `OpenCode 结束状态：${stopReason || 'unknown'}`;
          finish({ ok: false, error: friendlyError('opencode', finalErrorText), native_session_id: sessionId, session_id: sessionId });
        }
      } catch (error) {
        if (done) return;
        finish({ ok: false, error: friendlyError('opencode', error?.message || rawStdoutTail || stderr), native_session_id: sessionId, session_id: sessionId });
      }
    })();
  });
}

/** Short-lived ACP session probe to collect model options (configOptions id=model / models.availableModels). */
export async function probeAcpModels({ exe, workdir, env = null, timeout = 4500 } = {}) {
  if (!exe) return { ok: false, items: [], default_model: '' };
  const cwd = workdir || fs.mkdtempSync(path.join(os.tmpdir(), 's8-acp-probe-'));
  const tempDir = !workdir;
  return new Promise((resolve) => {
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
      if (tempDir) { try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ } }
      resolve(outcome);
    };
    const send = (obj) => { try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* ignore */ } };
    const request = (method, params, ms) => new Promise((resolveReq, rejectReq) => {
      const id = nextId++;
      const t = setTimeout(() => { pending.delete(id); rejectReq(new Error('timeout')); }, ms);
      pending.set(id, { resolve: (v) => { clearTimeout(t); resolveReq(v); }, reject: (e) => { clearTimeout(t); rejectReq(e); } });
      send({ jsonrpc: '2.0', id, method, params });
    });
    const timer = setTimeout(() => finish({ ok: false, items: [], default_model: '' }), timeout);
    try {
      child = spawnCommand(exe, ['acp', '--cwd', cwd], { cwd, env: childEnv(env || {}), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { finish({ ok: false, items: [], default_model: '' }); return; }
    child.on('error', () => finish({ ok: false, items: [], default_model: '' }));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split(/\r?\n/); buf = lines.pop() ?? '';
      for (const line of lines) {
        let msg; try { msg = JSON.parse(line); } catch { continue; }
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
        await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, timeout);
        const session = await request('session/new', { cwd, mcpServers: [] }, timeout);
        const items = [];
        let defaultModel = '';
        const modelOpt = (Array.isArray(session?.configOptions) ? session.configOptions : []).find((o) => o?.id === 'model' || o?.category === 'model');
        if (modelOpt) {
          defaultModel = String(modelOpt.currentValue || '');
          for (const opt of Array.isArray(modelOpt.options) ? modelOpt.options : []) {
            const key = String(opt?.value || opt?.modelId || opt?.id || '').trim();
            if (key) items.push({ key, label: String(opt?.name || key), description: String(opt?.description || '') });
          }
        }
        if (session?.models && Array.isArray(session.models.availableModels)) {
          defaultModel = defaultModel || String(session.models.currentModelId || '');
          for (const m of session.models.availableModels) {
            const key = String(m?.modelId || m?.id || '').trim();
            if (key && !items.some((i) => i.key === key)) items.push({ key, label: String(m?.name || key), description: String(m?.description || '') });
          }
        }
        finish({ ok: items.length > 0, items, default_model: defaultModel });
      } catch {
        finish({ ok: false, items: [], default_model: '' });
      }
    })();
  });
}