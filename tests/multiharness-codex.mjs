import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's8-codex-test-'));
const bin = path.join(root, 'bin');
const workdir = path.join(root, 'work');
const home = path.join(root, 'home');
for (const d of [bin, workdir, home]) fs.mkdirSync(d, { recursive: true });
const logFile = path.join(root, 'codex-rpc.jsonl');
const fakeScript = path.join(bin, 'codex-fake.mjs');

fs.writeFileSync(fakeScript, `
import fs from 'node:fs';
const LOG = ${JSON.stringify(logFile)};
let next = 1000;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const log = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n');
let buf = '';
let turnPrompt = '';
let currentThread = '';
let pendingResponses = new Map();
let approvalCount = 0;
let bothResolved = 0;
function askApproval(method, item, extra = {}) {
  const id = next++;
  const itemId = 'item-' + id;
  if (item === 'command') {
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: itemId, type: 'commandExecution', command: ['rm', '-rf', 'demo'], status: 'inProgress' } } });
    send({ jsonrpc: '2.0', id, method: 'item/commandExecution/requestApproval', params: { itemId, command: ['rm', '-rf', 'demo'], cwd: ${JSON.stringify(workdir)} } });
  } else {
    const path1 = ${JSON.stringify(path.join(workdir, 'deny-me.txt'))};
    send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: itemId, type: 'fileChange', changes: [{ path: path1 }], status: 'inProgress' } } });
    send({ jsonrpc: '2.0', id, method: 'item/fileChange/requestApproval', params: { itemId, changes: { [path1]: { type: 'add' } } } });
  }
  pendingResponses.set(id, { itemId, item });
  return id;
}
function finishTurn(status = 'completed') {
  send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'ignored-completed-duplicate' } } });
  send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: currentThread, turn: { id: 'turn-1', status } } });
}
function handleTurnStart(params) {
  currentThread = params.threadId;
  turnPrompt = String(params.input?.[0]?.text || '');
  send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: currentThread, turn: { id: 'turn-1', status: 'inProgress' } } });
  if (turnPrompt.includes('CODEX_ABORT')) {
    const id = askApproval('command', 'command', {});
    log({ event: 'abort-approval-sent', id });
    return;
  }
  if (turnPrompt.includes('CODEX_BOTH')) {
    askApproval('command', 'command');
    askApproval('file', 'file');
    setTimeout(() => {
      const rid = [...pendingResponses.keys()][0];
      if (rid) send({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { requestId: rid } });
    }, 120);
    return;
  }
  if (turnPrompt.includes('CODEX_DENY')) {
    askApproval('file', 'file');
  } else {
    askApproval('command', 'command');
  }
}
function onApprovalResponse(msg) {
  const p = pendingResponses.get(msg.id);
  if (!p) return;
  pendingResponses.delete(msg.id);
  const decision = msg.result?.decision || msg.error?.message || '';
  log({ event: 'permission-decision', itemId: p.itemId, decision });
  if (decision === 'accept') {
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: '已执行，' } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: '完成。' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: currentThread, turn: { id: 'turn-1', status: 'completed' } } });
  } else if (decision === 'decline') {
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm2', delta: '已收住，不执行。' } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: currentThread, turn: { id: 'turn-1', status: 'completed' } } });
  } else {
    log({ event: 'cancel-decision-received', decision });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: currentThread, turn: { id: 'turn-1', status: 'interrupted' } } });
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/); buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    log({ incoming: msg });
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-fake/1.0' } });
    else if (msg.method === 'initialized') { /* noop */ }
    else if (msg.method === 'thread/start') { currentThread = 'thr-' + (Math.random().toString(36).slice(2, 7)); send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: currentThread } } }); }
    else if (msg.method === 'thread/resume') {
      if (String(msg.params?.threadId || '').startsWith('bad')) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'thread not found' } });
      } else {
        currentThread = msg.params.threadId;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: currentThread } } });
      }
    }
    else if (msg.method === 'turn/start') { send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } }); handleTurnStart(msg.params || {}); }
    else if (msg.method === 'turn/interrupt') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); }
    else if (msg.method === 'model/list') { send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] } }); }
    else if (msg.method === undefined && msg.id !== undefined && pendingResponses.has(msg.id)) { onApprovalResponse(msg); }
  }
});
process.stdin.resume();
`, 'utf8');
fs.writeFileSync(path.join(bin, 'codex.cmd'), `@"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');

const oldPath = process.env.PATH || '';
process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = root;
process.env.CAPCLOUD_SYNC_HOME = home;

const { runAgentTurn } = await import('../src/agent-runtime.mjs');
const { probeCodexModels } = await import('../src/transport-codex-appserver.mjs');
const calls = () => { try { return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const incoming = () => calls().filter((c) => c.incoming).map((c) => c.incoming);

try {
  // allow path
  const approvals = [];
  const r1 = await runAgentTurn({
    harness: 'codex', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'CODEX_ALLOW',
    onPermissionRequest: (payload) => { approvals.push(payload); return { behavior: 'allow' }; },
  });
  const p1 = approvals[0] || {};
  check('Codex 允许：结果 ok 且正文拼接无重复', r1.ok === true && r1.text.includes('已执行，完成。') && !r1.text.includes('ignored-completed-duplicate'), JSON.stringify(r1).slice(0, 260));
  check('Codex 返回 threadId 作为 native_session_id', Boolean(r1.native_session_id) && r1.session_id === r1.native_session_id, `${r1.native_session_id}/${r1.session_id}`);
  check('Codex 审批 tool_use_id === itemId', Boolean(p1.toolUseId) && p1.toolUseId.startsWith('item-'), String(p1.toolUseId));
  check('Codex 审批 summary 中文人话', String(p1.input?.__summary || '').includes('请求运行命令') && !String(p1.input?.__summary || '').includes('Bash'), String(p1.input?.__summary));
  check('Codex 允许回包 decision=accept', calls().some((c) => c.event === 'permission-decision' && c.decision === 'accept'));
  const init = incoming().find((m) => m.method === 'initialize');
  check('Codex initialize 含 clientInfo', Boolean(init?.params?.clientInfo?.name) && Boolean(init?.params?.clientInfo?.version));
  const ts = incoming().find((m) => m.method === 'turn/start');
  check('Codex turn/start input 为 text 元素数组', Array.isArray(ts?.params?.input) && ts.params.input[0]?.type === 'text' && ts.params.input[0]?.text?.includes('CODEX_ALLOW'));
  const tstart = incoming().find((m) => m.method === 'thread/start');
  check('Codex craft+workspace 传 workspace-write + on-request', tstart?.params?.sandbox === 'workspace-write' && tstart?.params?.approvalPolicy === 'on-request');

  // deny path
  let denySummary = '';
  const r2 = await runAgentTurn({
    harness: 'codex', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'CODEX_DENY',
    onPermissionRequest: (payload) => { denySummary = String(payload.input?.__summary || ''); return { behavior: 'deny', message: '不要写' }; },
  });
  check('Codex 拒绝：文件审批文案为请求修改文件', denySummary.includes('请求修改文件') && denySummary.includes('deny-me.txt'), denySummary);
  check('Codex 拒绝：回包 decline 且模型收住完成', r2.ok === true && r2.text.includes('已收住') && calls().some((c) => c.event === 'permission-decision' && c.decision === 'decline'), JSON.stringify(r2).slice(0, 220));

  // resume success
  const r3 = await runAgentTurn({ harness: 'codex', workdir, permission: 'read-only', chatMode: 'ask', prompt: 'CODEX_RESUME', resumeSessionId: 'thr-keep-123' });
  const resumeMsg = incoming().filter((m) => m.method === 'thread/resume').pop();
  check('Codex 续接走 thread/resume 并返回同 threadId', r3.ok && r3.native_session_id === 'thr-keep-123' && resumeMsg?.params?.threadId === 'thr-keep-123');
  check('Codex ask 权限为 read-only', resumeMsg?.params?.sandbox === 'read-only' && resumeMsg?.params?.approvalPolicy === 'never');

  // resume fallback
  const r4 = await runAgentTurn({
    harness: 'codex', workdir, permission: 'read-only', chatMode: 'ask', prompt: 'CODEX_FALLBACK', resumeSessionId: 'bad-resume-999',
    contextSummary: '上一轮说过项目叫星火',
  });
  const activities = (r4.activities || []).map((a) => a.label).join(' | ');
  const prompt4 = incoming().filter((m) => m.method === 'turn/start').pop()?.params?.input?.[0]?.text || '';
  check('Codex resume 失败自动降级 thread/start 继续完成', r4.ok === true && r4.native_session_id !== 'bad-resume-999', JSON.stringify(r4).slice(0, 220));
  check('Codex 降级活动记录人话', activities.includes('原会话续接不可用，已开启新上下文'), activities);
  check('Codex 降级把上下文摘要只拼进 prompt', prompt4.includes('【上一轮对话上下文摘要】') && prompt4.includes('星火'));

  // abort while approval pending
  const ac = new AbortController();
  let cancelRid = '';
  const t0 = Date.now();
  const r5p = runAgentTurn({
    harness: 'codex', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'CODEX_ABORT',
    signal: ac.signal,
    onPermissionRequest: () => { setTimeout(() => ac.abort(), 80); return new Promise(() => {}); },
    onPermissionCancel: (rid) => { cancelRid = String(rid); },
  });
  const r5 = await r5p;
  const elapsed5 = Date.now() - t0;
  check('Codex 审批挂起时停止：本轮取消且不等待审批返回', r5.canceled === true && elapsed5 < 5000, `${elapsed5}ms ${JSON.stringify(r5).slice(0, 200)}`);
  check('Codex 停止时审批取消回调触发', Boolean(cancelRid), cancelRid);
  check('Codex 停止时向 server 回 cancel', calls().some((c) => c.event === 'permission-decision' && c.decision === 'cancel'));

  // two concurrent approvals + serverRequest/resolved for first
  const resolvers = [];
  let cancelledIds = [];
  const r6 = runAgentTurn({
    harness: 'codex', workdir, permission: 'workspace', chatMode: 'craft', prompt: 'CODEX_BOTH',
    onPermissionRequest: (payload) => new Promise((resolve) => { resolvers.push({ id: payload.requestId, toolUseId: payload.toolUseId, resolve }); }),
    onPermissionCancel: (rid) => { cancelledIds.push(String(rid)); },
  });
  // Wait for both requests to be registered; then approve the second one.
  for (let i = 0; i < 40 && resolvers.length < 2; i += 1) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  check('Codex 并发两审批各自独立注册', resolvers.length === 2 && resolvers[0].toolUseId !== resolvers[1].toolUseId, JSON.stringify(resolvers.map((x) => x.toolUseId)));
  check('Codex serverRequest/resolved 只取消对应那张审批', cancelledIds.length === 1 && cancelledIds[0] === resolvers[0].id, JSON.stringify(cancelledIds));
  if (resolvers[1]) resolvers[1].resolve({ behavior: 'allow' });
  const r6done = await Promise.race([r6, new Promise((res) => setTimeout(() => res({ timeout: true }), 4000))]);
  check('Codex 另一张审批仍正常允许并完成回合', r6done.ok === true && r6done.text.includes('已执行'), JSON.stringify(r6done).slice(0, 220));

  // model/list probe
  const probe = await probeCodexModels({ exe: path.join(bin, 'codex.cmd'), cwd: workdir, timeout: 4000 });
  check('Codex model/list 探测返回模型列表', probe.ok === true && probe.items.some((i) => i.key === 'gpt-5-codex'), JSON.stringify(probe));
} finally {
  delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
  delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
  delete process.env.CAPCLOUD_SYNC_HOME;
  process.env.PATH = oldPath;
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }, 1200);
}

console.log(`[multiharness-codex] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);