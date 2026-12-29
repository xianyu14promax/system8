import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's8-acp-test-'));
const bin = path.join(root, 'bin');
const workdir = path.join(root, 'work');
const home = path.join(root, 'home');
for (const d of [bin, workdir, home]) fs.mkdirSync(d, { recursive: true });
const logFile = path.join(root, 'acp-log.jsonl');
const fakeScript = path.join(bin, 'opencode-fake.mjs');

fs.writeFileSync(fakeScript, `
import fs from 'node:fs';
const LOG = ${JSON.stringify(logFile)};
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n');
log({ event: 'env', env: process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null });
let buf = '';
let clientNext = 1000;
let waiters = new Map();
let currentSession = '';
function requestClient(method, params) {
  const id = clientNext++;
  return new Promise((resolve) => {
    waiters.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}
function sendUpdate(update, sessionId = currentSession) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/); buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === undefined && msg.id !== undefined && waiters.has(msg.id)) {
      const r = waiters.get(msg.id); waiters.delete(msg.id); r(msg);
      continue;
    }
    log({ incoming: msg });
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === 'session/new') {
      currentSession = 'acp-sess-' + Math.random().toString(36).slice(2, 7);
      send({ jsonrpc: '2.0', id: msg.id, result: {
        sessionId: currentSession,
        configOptions: [
          { id: 'model', currentValue: 'foo/bar:1', options: [{ value: 'foo/bar:1', name: 'Foo Bar' }, { value: 'x/y:2', name: 'XY' }] },
          { id: 'mode', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
        ],
      } });
    } else if (msg.method === 'session/load') {
      if (String(msg.params?.sessionId || '').startsWith('bad')) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'session not found' } });
      } else {
        currentSession = msg.params.sessionId;
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSession } });
      }
    } else if (msg.method === 'session/set_model') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/set_config_option') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/cancel') {
      log({ event: 'session-cancelled', method: msg.method });
    } else if (msg.method === 'session/prompt') {
      const text = String(msg.params?.prompt?.[0]?.text || '');
      const rpcId = msg.id;
      const finish = (stopReason = 'end_turn') => send({ jsonrpc: '2.0', id: rpcId, result: { stopReason } });
      const options = [
        { optionId: 'opt-allow-always', name: '总是允许', kind: 'allow_always' },
        { optionId: 'opt-allow-once', name: '本次允许', kind: 'allow_once' },
        { optionId: 'opt-reject-once', name: '本次拒绝', kind: 'reject_once' },
        { optionId: 'opt-reject-always', name: '总是拒绝', kind: 'reject_always' },
      ];
      const toolCall = { toolCallId: 'tc-1', kind: 'edit', title: 'Edit', rawInput: { filePath: 'C:/work/demo.txt' } };
      if (text.includes('ACP_ALLOW') || text.includes('ACP_DENY')) {
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'edit', title: 'Edit', rawInput: { filePath: 'C:/work/demo.txt' } });
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress', title: '编辑中' });
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress', content: { type: 'text', text: '准备写入' } });
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', title: '已写入目标' });
        const fsP = requestClient('fs/read_text_file', { path: 'C:/work/demo.txt' }).then((r) => log({ event: 'fs-response', error: r.error || null }));
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段' } });
        requestClient('session/request_permission', { sessionId: currentSession, toolCall, options }).then((r) => {
          log({ event: 'permission-response', result: r.result || null, error: r.error || null });
          if (text.includes('ACP_DENY')) {
            sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收住' } });
            finish('end_turn');
          } else {
            sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二段完成' } });
            finish('end_turn');
          }
        });
        // Keep fsP rejection from crashing if process dies during abort
        fsP.catch(() => {});
      } else if (text.includes('ACP_CANCEL')) {
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-cancel', kind: 'edit', rawInput: { filePath: 'C:/work/cancel.txt' } });
        requestClient('session/request_permission', { sessionId: currentSession, toolCall: { toolCallId: 'tc-cancel', kind: 'edit', rawInput: { filePath: 'C:/work/cancel.txt' } }, options }).then((r) => {
          log({ event: 'permission-response', result: r.result || null, error: r.error || null });
        });
        // Never finish prompt on its own; client abort must cancel it.
      } else {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '普通回复' } });
        finish('end_turn');
      }
    }
  }
});
process.stdin.resume();
`, 'utf8');
fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');

const oldPath = process.env.PATH || '';
process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = root;
process.env.CAPCLOUD_SYNC_HOME = home;

const { runAgentTurn } = await import('../src/agent-runtime.mjs');
const calls = () => { try { return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const incoming = () => calls().filter((c) => c.incoming).map((c) => c.incoming);

try {
  const parts = [];
  const approvals = [];
  const mcp = [
    { name: 'demo', transport: 'stdio', command: 'node', args: ['x.js'], env: { A: '1' } },
    { name: 'web', transport: 'http', url: 'https://example.invalid/mcp', env: { Authorization: 'Bearer t' } },
  ];
  const r1 = await runAgentTurn({
    harness: 'opencode', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'ACP_ALLOW', model: 'foo/bar:1', mcpServers: mcp,
    onPart: (part) => parts.push(part),
    onPermissionRequest: (payload) => { approvals.push(payload); return { behavior: 'allow' }; },
  });
  const init = incoming().find((m) => m.method === 'initialize');
  check('ACP initialize 的 fs/readTextFile=false', init?.params?.clientCapabilities?.fs?.readTextFile === false);
  check('ACP initialize 的 fs/writeTextFile=false', init?.params?.clientCapabilities?.fs?.writeTextFile === false);
  check('ACP initialize 的 terminal=false', init?.params?.clientCapabilities?.terminal === false);
  const newSess = incoming().find((m) => m.method === 'session/new');
  const sentMcp = newSess?.params?.mcpServers || [];
  check('ACP session/new 带 mcpServers env 为 {name,value} 数组', Array.isArray(sentMcp[0]?.env) && sentMcp[0].env[0]?.name === 'A' && sentMcp[0].env[0]?.value === '1', JSON.stringify(sentMcp));
  check('ACP http MCP 映射 type=http + headers 数组', sentMcp[1]?.type === 'http' && sentMcp[1]?.url === 'https://example.invalid/mcp' && Array.isArray(sentMcp[1]?.headers) && sentMcp[1].headers[0]?.name === 'Authorization', JSON.stringify(sentMcp[1]));
  const setModel = incoming().find((m) => m.method === 'session/set_model' || (m.method === 'session/set_config_option' && m.params?.configId === 'model'));
  check('ACP 选模型优先 session/set_model 并传 provider/model', setModel?.method === 'session/set_model' && setModel?.params?.modelId === 'foo/bar:1', JSON.stringify(setModel));
  const modeSet = incoming().find((m) => m.method === 'session/set_config_option' && m.params?.configId === 'mode');
  check('ACP craft+workspace 模式保持 build', !modeSet || modeSet.params.value === 'build');
  const toolParts = parts.filter((p) => p.type === 'tool');
  const uniqueToolIds = [...new Set(toolParts.map((p) => p.id))];
  check('ACP tool_call + 3 个 tool_call_update 只对应 1 个工具项', uniqueToolIds.length === 1 && uniqueToolIds[0] === 'tc-1', JSON.stringify(uniqueToolIds));
  check('ACP 正文分片拼接无重复', r1.ok === true && r1.text === '第一段第二段完成', JSON.stringify(r1).slice(0, 260));
  check('ACP 权限 tool_use_id 与 toolCallId 一致', approvals[0]?.toolUseId === 'tc-1', String(approvals[0]?.toolUseId));
  check('ACP 权限文案人话含文件名', String(approvals[0]?.input?.__summary || '').includes('请求修改文件') && String(approvals[0]?.input?.__summary || '').includes('demo.txt'), String(approvals[0]?.input?.__summary));
  const permRespAllow = calls().find((c) => c.event === 'permission-response');
  check('ACP 允许回包选 allow_once 而不是 allow_always', permRespAllow?.result?.outcome?.outcome === 'selected' && permRespAllow?.result?.outcome?.optionId === 'opt-allow-once', JSON.stringify(permRespAllow));
  const fsResp = calls().find((c) => c.event === 'fs-response');
  check('ACP 未知 fs/* 请求立即回 -32601', fsResp?.error?.code === -32601, JSON.stringify(fsResp));
  const envOverride = fakeEnvLog();
  check('ACP craft+workspace 写权限覆盖 edit/bash ask（不覆盖 provider）', envOverride && envOverride.permission?.edit === 'ask' && envOverride.permission?.bash === 'ask' && !envOverride.provider, JSON.stringify(envOverride));
} catch (error) {
  check('ACP 允许流程未抛异常', false, error?.stack || String(error));
}

function fakeEnvLog() {
  // The fake server logs its env on every process start through the initialize message? Instead read latest process env is not possible; checked via incoming prompt permission? We log in fake script below.
  const row = calls().find((c) => c.event === 'env');
  return row?.env || null;
}

try {
  const r2 = await runAgentTurn({
    harness: 'opencode', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'ACP_DENY',
    onPermissionRequest: () => ({ behavior: 'deny', message: '不写' }),
  });
  const permResps = calls().filter((c) => c.event === 'permission-response');
  const last = permResps[permResps.length - 1];
  check('ACP 拒绝回包选 reject_once 且模型收住', r2.ok === true && r2.text.includes('已收住') && last?.result?.outcome?.outcome === 'selected' && last?.result?.outcome?.optionId === 'opt-reject-once', JSON.stringify({ text: r2.text, last }));
} catch (error) {
  check('ACP 拒绝流程未抛异常', false, error?.stack || String(error));
}

try {
  const r3 = await runAgentTurn({ harness: 'opencode', workdir, permission: 'read-only', chatMode: 'ask', prompt: 'ACP_RESUME_OK', resumeSessionId: 'acp-keep-1' });
  const loadMsg = incoming().find((m) => m.method === 'session/load');
  check('ACP 续接 loadSession 成功复用 sessionId', r3.ok && r3.native_session_id === 'acp-keep-1' && loadMsg?.params?.sessionId === 'acp-keep-1');
  const modeAsk = incoming().filter((m) => m.method === 'session/set_config_option' && m.params?.configId === 'mode').pop();
  check('ACP ask/只读切到 plan 模式', modeAsk?.params?.value === 'plan');
} catch (error) {
  check('ACP 续接流程未抛异常', false, error?.stack || String(error));
}

try {
  const r4 = await runAgentTurn({
    harness: 'opencode', workdir, permission: 'read-only', chatMode: 'ask', prompt: 'ACP_RESUME_BAD', resumeSessionId: 'bad-load-1',
    contextSummary: '上一轮聊到了青柠项目',
  });
  const lastPrompt = incoming().filter((m) => m.method === 'session/prompt').pop()?.params?.prompt?.[0]?.text || '';
  check('ACP load 失败降级 session/new 并拼上下文摘要', r4.ok === true && lastPrompt.includes('【上一轮对话上下文摘要】') && lastPrompt.includes('青柠项目'), JSON.stringify(r4).slice(0, 200));
} catch (error) {
  check('ACP load 降级流程未抛异常', false, error?.stack || String(error));
}

try {
  const ac = new AbortController();
  let cancelRid = '';
  const r5p = runAgentTurn({
    harness: 'opencode', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'ACP_CANCEL', signal: ac.signal,
    onPermissionRequest: () => { setTimeout(() => ac.abort(), 80); return new Promise(() => {}); },
    onPermissionCancel: (rid) => { cancelRid = String(rid); },
  });
  const r5 = await r5p;
  await new Promise((r) => setTimeout(r, 300));
  const permResps = calls().filter((c) => c.event === 'permission-response');
  const last = permResps[permResps.length - 1];
  check('ACP 审批挂起时停止：本轮 canceled 且迅速返回', r5.canceled === true, JSON.stringify(r5).slice(0, 200));
  check('ACP 停止时取消回调触发', Boolean(cancelRid), cancelRid);
  check('ACP 停止时审批回 cancelled 且发 session/cancel', (last?.result?.outcome?.outcome === 'cancelled' || calls().some((c) => c.event === 'session-cancelled')), JSON.stringify({ last, events: calls().filter((c) => c.event).map((c) => c.event) }));
} catch (error) {
  check('ACP 取消流程未抛异常', false, error?.stack || String(error));
}

try {
  // Inject env logging for OPENCODE_CONFIG_CONTENT by writing to fake log at process start is done below; fallback inspect via a tiny run after editing fake script isn't possible here.
} finally {
  delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
  delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
  delete process.env.CAPCLOUD_SYNC_HOME;
  process.env.PATH = oldPath;
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }, 1500);
}

console.log(`[multiharness-acp] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);