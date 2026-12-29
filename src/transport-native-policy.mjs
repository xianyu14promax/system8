import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCommand, childEnv, killProcessTree, clip, friendlyError, describeTool, linkAbort } from './agent-transport.mjs';

/**
 * Native one-shot CLI transports for Hermes and OpenClaw with explicit policy
 * mapping (Hermes read-only never passes --yolo; OpenClaw never passes delivery
 * flags and does not wait for a process that keeps running after printing JSON).
 */

export const HERMES_READ_ONLY_TOOLSET = 's8-readonly';
const HERMES_RESUME_RETRY_RE = /Resume retains gateway session policy|creation overrides are unsupported|No session found matching|session.*not found/i;
export const OPENCLAW_FIRST_RESPONSE_TIMEOUT_MESSAGE = 'OpenClaw 超过 1 分钟没有响应。它通常需要先启动本地 Gateway（可在终端检查 openclaw gateway status），本次已停止等待。';

export function buildNativeCommand(harness, exe, {
  workdir = '',
  permission = 'read-only',
  prompt = '',
  model = '',
  resumeSessionId = '',
  chatMode = 'craft',
  systemPrompt = '',
  sessionId = '',
} = {}) {
  const workspace = permission === 'workspace';
  const mode = ['craft', 'plan', 'ask'].includes(chatMode) ? chatMode : 'craft';
  const fullPrompt = [systemPrompt, prompt].filter(Boolean).join('\n\n');
  if (harness === 'hermes') {
    const args = ['chat', '--query-file', '-', '--format', 'stream-json'];
    if (workdir) args.push('--in', workdir);
    if (model) args.push('--model', model);
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    if (permission === 'read-only' || mode === 'ask' || mode === 'plan') args.push('-t', HERMES_READ_ONLY_TOOLSET);
    if (mode === 'craft' && workspace) args.push('--yolo');
    return { command: exe, args, stdin: fullPrompt, closeStdin: true };
  }
  if (harness === 'openclaw') {
    const sid = sessionId || resumeSessionId || `s8-chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const args = ['agent', '--json', '--session-id', sid];
    if (model) args.push('--model', model);
    args.push('--message', fullPrompt);
    return { command: exe, args, stdin: '', sessionId: sid };
  }
  return null;
}

function emitJsonLineTool(harness, event, addActivity) {
  const tool = event.tool_name || event.tool || event.name || event.toolName || '';
  if (!tool) return;
  const input = event.input || event.args || event.arguments || {};
  const id = String(event.id || event.tool_call_id || event.tool_use_id || event.call_id || `${tool}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  addActivity(id, tool, describeTool(tool, input), clip(input.command || input.file_path || input.path || '', 240), 'running');
}

function makeIsolatedEnv(extra) {
  const env = childEnv(extra || {});
  for (const key of Object.keys(extra || {})) {
    if (extra[key] === undefined || extra[key] === null) delete env[key];
  }
  return env;
}

export function runHermesTurn({
  exe,
  workdir,
  permission = 'read-only',
  chatMode = 'craft',
  prompt = '',
  model = '',
  resumeSessionId = '',
  systemPrompt = '',
  contextSummary = '',
  runtimeHome = '',
  env = null,
  onDelta,
  onActivity,
  onPart,
  signal,
  maxTurnMs = 10 * 60 * 1000,
} = {}) {
  const turnStartedAt = Date.now();
  let outerAborted = Boolean(signal?.aborted);
  let activeAbort = null;
  const onOuterAbort = () => {
    outerAborted = true;
    try { activeAbort?.(); } catch { /* ignore */ }
  };

  const tempDirs = [];
  const makeTempHome = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-hermes-turn-'));
    tempDirs.push(dir);
    return dir;
  };
  const cleanTempDirs = () => {
    for (const dir of tempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore locked files until next sweep */ }
    }
  };

  if (outerAborted) {
    return Promise.resolve({
      ok: false, canceled: true, text: '', error: '已停止', activities: [], usage: {}, session_id: '', native_session_id: '', cost_usd: 0, duration_ms: 0,
    });
  }

  // Without an explicit isolated runtimeHome, never let a turn inherit the user's real HERMES_HOME.
  const turnEnv = makeIsolatedEnv(env || {});
  if (runtimeHome) turnEnv.HERMES_HOME = path.resolve(runtimeHome);
  else if (!env?.HERMES_HOME) turnEnv.HERMES_HOME = makeTempHome();
  delete turnEnv.HERMES_TUI_GATEWAY_URL;
  turnEnv.PYTHONDONTWRITEBYTECODE = '1';
  turnEnv.HERMES_DISABLE_LAZY_INSTALLS = '1';

  function runAttempt({ resumeId, promptText, isRetry }) {
    return new Promise((resolveAttempt) => {
      const startedAt = Date.now();
      const spec = buildNativeCommand('hermes', exe, { workdir, permission, chatMode, prompt: promptText, model, resumeSessionId: resumeId, systemPrompt });
      let child = null;
      let done = false;
      let localAborted = false;
      let buffer = '';
      let stderr = '';
      let rawStdoutTail = '';
      let streamText = '';
      let resultText = '';
      let replayGap = false;
      let resultEnvelope = false;
      let sessionId = '';
      let fatalError = '';
      let usage = {};
      const activities = [];
      const activitySeen = new Set();
      let mainTimer = null;
      let abortCleanup = () => {};
      let childClosed = false;

      const emitDelta = (text) => {
        if (!text) return;
        streamText += text;
        try { onDelta?.(text); } catch { /* ignore */ }
      };
      const addActivity = (id, tool, label, detail = '', status = 'running') => {
        const key = String(id || '');
        if (!key || activitySeen.has(key)) return;
        activitySeen.add(key);
        const at = new Date().toISOString();
        const item = { id: key, tool, label, detail, status, at };
        activities.push(item);
        try { onActivity?.(item); } catch { /* ignore */ }
        try { onPart?.({ type: 'tool', ...item }); } catch { /* ignore */ }
      };
      const finish = (outcome = {}) => {
        if (done) return;
        done = true;
        clearTimeout(mainTimer);
        abortCleanup();
        if (activeAbort === localAbort) activeAbort = null;
        try { child?.stdin?.end(); } catch { /* ignore */ }
        const timer = setTimeout(() => { if (child && !childClosed) killProcessTree(child); }, outcome.ok ? 350 : 150);
        timer.unref?.();
        const text = (replayGap ? (resultText || streamText) : (streamText || resultText)).replace(/\s+$/g, '');
        const rawDetail = `${fatalError}\n${stderr}\n${rawStdoutTail}`;
        const shouldRetryResume = !isRetry && Boolean(resumeId) && !outerAborted && !localAborted && !outcome.canceled && !outcome.ok
          && !streamText && !resultText && HERMES_RESUME_RETRY_RE.test(rawDetail);
        resolveAttempt({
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
          ...(shouldRetryResume ? { __retryResume: true } : {}),
        });
      };
      const localAbort = () => {
        if (done || localAborted) return;
        localAborted = true;
        killProcessTree(child);
        const timer = setTimeout(() => finish({ ok: false, canceled: true, error: '已停止' }), 800);
        timer.unref?.();
      };

      const settleTerminal = (code) => {
        if (done) return;
        const text = (replayGap ? (resultText || streamText) : (streamText || resultText)).replace(/\s+$/g, '');
        if (outerAborted || localAborted) { finish({ ok: false, canceled: true, error: '已停止' }); return; }
        if (fatalError) { finish({ ok: false, error: friendlyError('hermes', fatalError) }); return; }
        if (code !== 0 && !text && !resultEnvelope) { finish({ ok: false, error: friendlyError('hermes', stderr || rawStdoutTail || `退出码 ${code}`) }); return; }
        if (!text) { finish({ ok: false, error: /Traceback|Error/i.test(stderr) ? friendlyError('hermes', stderr) : 'Hermes 没有返回内容' }); return; }
        finish({ ok: true, text });
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || done) return;
        rawStdoutTail = (rawStdoutTail + trimmed + '\n').slice(-4000);
        let obj;
        try { obj = JSON.parse(trimmed); } catch {
          resultText += `${resultText ? '\n' : ''}${trimmed}`;
          return;
        }
        if (!obj || typeof obj !== 'object') return;
        const sid = obj.session_id || obj.sessionId || obj.session?.id || obj.data?.session_id;
        if (sid) sessionId = String(sid);
        const type = String(obj.type || '');
        if (type === 'system.init' || (type === 'system' && (obj.subtype === 'init' || obj.event === 'init'))) {
          if (obj.session_id) sessionId = String(obj.session_id);
          return;
        }
        if (type === 'stream_event' && obj.event) {
          const ev = obj.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') emitDelta(String(ev.delta.text || ''));
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            addActivity(String(ev.content_block.id || `tu_${Date.now()}`), String(ev.content_block.name || 'tool'), describeTool(ev.content_block.name, ev.content_block.input || {}), '', 'running');
          }
          return;
        }
        if (type === 'assistant' || type === 'message') {
          const content = obj.message?.content ?? obj.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block?.type === 'text' && typeof block.text === 'string' && !streamText) resultText += block.text;
              else if (block?.type === 'tool_use') emitJsonLineTool('hermes', block, addActivity);
            }
          } else if (typeof content === 'string' && !streamText) {
            resultText += content;
          }
          return;
        }
        if (type === 'text' || type === 'message.delta' || type === 'response.output_text.delta' || type === 'assistant.delta') {
          const text = obj.delta ?? obj.text ?? obj.content ?? '';
          if (typeof text === 'string') emitDelta(text);
          return;
        }
        if (type === 'tool_use' || type === 'tool_call' || type === 'tool.started' || type === 'tool_call_start') {
          emitJsonLineTool('hermes', obj, addActivity);
          return;
        }
        if (type === 'result' || type === 'final' || type === 'response.completed') {
          const final = obj.result ?? obj.text ?? obj.final_response ?? obj.content;
          if (typeof final === 'string') resultText = final;
          if (obj.session_id) sessionId = String(obj.session_id);
          if (obj.tokens && typeof obj.tokens === 'object') {
            usage = {
              input_tokens: Number(obj.tokens.input ?? 0) || 0,
              output_tokens: Number(obj.tokens.output ?? 0) || 0,
              cache_read_tokens: Number(obj.tokens.cache_read ?? 0) || 0,
            };
          } else if (obj.usage && typeof obj.usage === 'object') {
            usage = obj.usage;
          }
          if (obj.replay_gap) replayGap = true;
          resultEnvelope = true;
          const exitCode = Number(obj.exit_code ?? 0) || 0;
          if (obj.is_error || obj.error || exitCode !== 0) {
            fatalError = String(obj.error?.message || obj.error || (exitCode !== 0 ? obj.text || '' : '') || 'Hermes 返回错误');
          }
          settleTerminal(exitCode || 0);
          return;
        }
        if (type === 'error') {
          fatalError = String(obj.error?.message || obj.message || obj.error || 'Hermes 返回错误');
        }
      };

      try {
        child = spawnCommand(exe, spec.args, { cwd: workdir || undefined, env: turnEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        finish({ ok: false, error: friendlyError('hermes', error?.message ?? String(error)) });
        return;
      }
      activeAbort = localAbort;
      if (outerAborted) { localAbort(); return; }
      child.on('error', (error) => finish({ ok: false, error: friendlyError('hermes', error?.message ?? String(error)) }));
      child.stdin?.on('error', () => { /* EPIPE handled on close */ });
      child.stdout?.on('data', (chunk) => {
        if (done) return;
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
      child.on('close', (code) => {
        childClosed = true;
        if (done) return;
        if (buffer.trim()) { handleLine(buffer); buffer = ''; }
        settleTerminal(code ?? -1);
      });
      mainTimer = setTimeout(() => {
        killProcessTree(child);
        finish({ ok: false, error: 'Hermes 超过 10 分钟没有完成，已中止。' });
      }, maxTurnMs);
      try {
        // Hermes reads --query-file - until EOF; not closing stdin would hang forever.
        child.stdin?.end(spec.stdin, 'utf8');
      } catch { /* close handler settles */ }
    });
  }

  signal?.addEventListener('abort', onOuterAbort, { once: true });
  return (async () => {
    try {
      const first = await runAttempt({ resumeId: resumeSessionId, promptText: prompt, isRetry: false });
      if (first && first.__retryResume) {
        const fallbackPrompt = contextSummary
          ? `【上一轮对话上下文摘要】\n${contextSummary}\n\n用户本轮请求：\n${prompt}`
          : prompt;
        const second = await runAttempt({ resumeId: '', promptText: fallbackPrompt, isRetry: true });
        const notice = {
          id: `resume_fallback_${Date.now()}`,
          tool: 'session',
          label: '原会话运行策略已变化，已用新上下文继续',
          detail: '',
          status: 'done',
          at: new Date().toISOString(),
        };
        try { onActivity?.(notice); } catch { /* ignore */ }
        return { ...second, activities: [notice, ...(second.activities || [])], duration_ms: Date.now() - turnStartedAt };
      }
      return { ...first, duration_ms: Date.now() - turnStartedAt };
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      cleanTempDirs();
      const later = setTimeout(cleanTempDirs, 1500);
      later.unref?.();
    }
  })();
}

function extractOpenClawText(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((item) => extractOpenClawText(item, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof value !== 'object') return '';
  for (const key of ['payloads', 'reply', 'result', 'response', 'answer', 'finalText', 'text', 'content', 'message', 'messages']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const got = extractOpenClawText(value[key], depth + 1);
      if (got && got.trim()) return got;
    }
  }
  return '';
}

export function parseOpenClawOutput(raw) {
  const text = String(raw || '').trim();
  if (!text) return { text: '', sessionId: '' };
  const whole = (() => { try { return JSON.parse(text); } catch { return null; } })();
  if (whole) {
    const sid = String(whole.sessionId || whole.session_id || whole.session?.id || '');
    const out = extractOpenClawText(whole).trim();
    if (out) return { text: out, sessionId: sid };
  }
  let collected = '';
  let sid = '';
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try { obj = JSON.parse(t); } catch { collected += `${collected ? '\n' : ''}${t}`; continue; }
    sid = sid || String(obj.sessionId || obj.session_id || '');
    const delta = typeof obj.delta === 'string' ? obj.delta : (typeof obj.text === 'string' ? obj.text : '');
    if (delta) collected += delta;
    else { const got = extractOpenClawText(obj); if (got) collected += `${collected ? '\n' : ''}${got}`; }
  }
  return { text: collected.trim(), sessionId: sid };
}

export function runOpenClawTurn({
  exe,
  workdir,
  permission = 'read-only',
  chatMode = 'craft',
  prompt = '',
  model = '',
  resumeSessionId = '',
  systemPrompt = '',
  sessionId: providedSessionId = '',
  env = null,
  onDelta,
  onActivity,
  onPart,
  signal,
  firstResponseMs = 60_000,
  maxTurnMs = 3 * 60 * 1000,
} = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const spec = buildNativeCommand('openclaw', exe, {
      workdir, permission, chatMode, prompt, model, resumeSessionId,
      systemPrompt, sessionId: providedSessionId,
    });
    const sessionId = spec.sessionId;
    let child = null;
    let done = false;
    let aborted = false;
    let stdout = '';
    let stderr = '';
    const activities = [];
    let mainTimer = null;
    let firstTimer = null;
    let abortCleanup = () => {};
    let childClosed = false;

    const finish = (outcome = {}, { fastKill = false } = {}) => {
      if (done) return;
      done = true;
      clearTimeout(mainTimer);
      clearTimeout(firstTimer);
      abortCleanup();
      try { child?.stdin?.end(); } catch { /* ignore */ }
      if (fastKill) {
        // OpenClaw may keep a gateway process alive after printing the JSON result.
        setTimeout(() => { if (child && !childClosed) killProcessTree(child); }, 40);
      } else {
        setTimeout(() => { if (child && !childClosed) killProcessTree(child); }, 200);
      }
      const parsed = outcome.text !== undefined ? { text: outcome.text, sessionId } : parseOpenClawOutput(stdout);
      resolve({
        ok: false,
        canceled: false,
        text: String(parsed.text || '').replace(/\s+$/g, ''),
        error: '',
        activities,
        usage: {},
        session_id: parsed.sessionId || sessionId,
        native_session_id: parsed.sessionId || sessionId,
        cost_usd: 0,
        duration_ms: Date.now() - startedAt,
        ...outcome,
      });
    };

    try {
      child = spawnCommand(exe, spec.args, { cwd: workdir, env: childEnv(env || {}), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ ok: false, error: friendlyError('openclaw', error?.message ?? String(error)) });
      return;
    }
    child.on('error', (error) => finish({ ok: false, error: friendlyError('openclaw', error?.message ?? String(error)) }));
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
      // Early completion: once a complete JSON result has been printed, don't
      // wait for the CLI process to exit on its own (gateway may stay resident).
      const trimmed = stdout.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        const parsed = parseOpenClawOutput(trimmed);
        if (parsed.text && parsed.text.trim()) {
          try { onDelta?.(parsed.text); } catch { /* ignore */ }
          finish({ ok: true, text: parsed.text }, { fastKill: true });
        }
      }
    });
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.on('close', (code) => {
      childClosed = true;
      if (done) return;
      if (aborted) { finish({ ok: false, canceled: true, error: '已停止' }); return; }
      const parsed = parseOpenClawOutput(stdout);
      if (parsed.text.trim()) { finish({ ok: true, text: parsed.text }); return; }
      finish({ ok: false, error: friendlyError('openclaw', stderr || stdout || `退出码 ${code}`) });
    });
    abortCleanup = linkAbort(signal, () => {
      if (done) return;
      aborted = true;
      killProcessTree(child);
      setTimeout(() => finish({ ok: false, canceled: true, error: '已停止' }), 800);
    });
    mainTimer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, error: 'OpenClaw 超过 3 分钟没有完成，已中止。' });
    }, maxTurnMs);
    firstTimer = setTimeout(() => {
      if (done || childClosed) return;
      const parsed = parseOpenClawOutput(stdout);
      if (parsed.text.trim()) return;
      killProcessTree(child);
      finish({ ok: false, error: OPENCLAW_FIRST_RESPONSE_TIMEOUT_MESSAGE }, { fastKill: true });
    }, firstResponseMs);
  });
}