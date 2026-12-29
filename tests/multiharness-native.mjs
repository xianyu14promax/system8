import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's8-native-'));
const bin = path.join(root, 'bin');
const workdir = path.join(root, 'work');
const home = path.join(root, 'home');
for (const d of [bin, workdir, home]) fs.mkdirSync(d, { recursive: true });
const logFile = path.join(root, 'calls.jsonl');

function shim(name, scriptName) {
  const script = path.join(bin, scriptName);
  return { script, cmd: path.join(bin, `${name}.cmd`) };
}
function writeShim(name, scriptBody) {
  const { script, cmd } = shim(name, `${name}-fake.mjs`);
  fs.writeFileSync(script, scriptBody, 'utf8');
  fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`, 'utf8');
}

writeShim('hermes', `
import fs from 'node:fs';
const log = ${JSON.stringify(logFile)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  fs.appendFileSync(log, JSON.stringify({ harness: 'hermes', args: process.argv.slice(2), input, stdinEnded: true }) + '\\n');
  if (input.includes('HERMES_FAIL')) {
    process.stderr.write('Traceback (most recent call last):\\n  File "hermes", line 1\\nModuleNotFoundError: secret-internal-module\\n');
    process.exit(2);
  }
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'system.init', session_id: 'hermes-sess-1' });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好，' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '来自 Hermes' } } });
  out({ type: 'result', result: '你好，来自 Hermes', session_id: 'hermes-sess-1', usage: { input_tokens: 3, output_tokens: 4 } });
});
`);

writeShim('openclaw', `
import fs from 'node:fs';
const log = ${JSON.stringify(logFile)};
fs.appendFileSync(log, JSON.stringify({ harness: 'openclaw', args: process.argv.slice(2) }) + '\\n');
process.stdout.write(JSON.stringify({ payloads: ['OpenClaw 模拟回答'], sessionId: 'oc-sess-1' }) + '\\n');
setInterval(() => {}, 1000);
`);

const oldPath = process.env.PATH || '';
process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = root;
process.env.CAPCLOUD_SYNC_HOME = home;
process.env.CAPCLOUD_CLAUDE_MODEL = 'deepseek-chat';
process.env.FAKE_CLAUDE_LEAK = 'should-not-appear';

const { runAgentTurn } = await import('../src/agent-runtime.mjs');
function readCalls() {
  try { return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

try {
  // Hermes read-only
  const h1 = await runAgentTurn({ harness: 'hermes', workdir, permission: 'read-only', prompt: '打个招呼', chatMode: 'craft' });
  check('Hermes 只读成功返回正文', h1.ok === true && h1.text.includes('来自 Hermes'), JSON.stringify(h1).slice(0, 220));
  check('Hermes 解析 session_id', h1.native_session_id === 'hermes-sess-1' || h1.session_id === 'hermes-sess-1', `${h1.native_session_id}/${h1.session_id}`);
  const hCall1 = readCalls().filter((c) => c.harness === 'hermes').pop();
  check('Hermes 假 CLI 收到 stdin EOF 后才结束', Boolean(hCall1?.stdinEnded) && String(hCall1?.input).includes('打个招呼'));
  check('Hermes 只读带真实只读工具集 -t s8-readonly 且不含 --yolo', Array.isArray(hCall1?.args) && hCall1.args.includes('-t') && hCall1.args.includes('s8-readonly') && !hCall1.args.includes('--yolo'), (hCall1?.args || []).join(' '));
  check('Hermes 参数带 --in <workdir> 与官方流式参数', Array.isArray(hCall1?.args) && hCall1.args.includes('--in') && hCall1.args[hCall1.args.indexOf('--in') + 1] === workdir && hCall1.args.includes('--format') && hCall1.args.includes('stream-json') && hCall1.args.includes('--query-file') && hCall1.args.includes('-'), (hCall1?.args || []).join(' '));
  check('Hermes 不泄漏 CAPCLOUD_CLAUDE_MODEL', !JSON.stringify(h1).includes('deepseek-chat') && !(hCall1?.args || []).includes('deepseek-chat'));

  // Hermes craft + workspace + model + resume
  const h2 = await runAgentTurn({ harness: 'hermes', workdir, permission: 'workspace', prompt: '写文件', chatMode: 'craft', model: 'foo/bar:1', resumeSessionId: 'hermes-sess-1' });
  const hCall2 = readCalls().filter((c) => c.harness === 'hermes').pop();
  check('Hermes craft+workspace 带 --yolo', h2.ok && (hCall2?.args || []).includes('--yolo'));
  check('Hermes 透传 model 与 resume', (hCall2?.args || []).includes('foo/bar:1') && (hCall2?.args || []).includes('--resume') && (hCall2?.args || []).includes('hermes-sess-1'));

  // Hermes error friendly
  const h3 = await runAgentTurn({ harness: 'hermes', workdir, permission: 'read-only', prompt: 'HERMES_FAIL', chatMode: 'ask' });
  const hCall3 = readCalls().filter((c) => c.harness === 'hermes').pop();
  check('Hermes ask 只读规则不带 --yolo 且仍带只读工具集', Array.isArray(hCall3?.args) && !hCall3.args.includes('--yolo') && hCall3.args.includes('s8-readonly'));
  check('Hermes 非零退出返回人话错误且不裸吐 traceback', h3.ok === false && !h3.error.includes('Traceback') && !h3.error.includes('ModuleNotFoundError') && h3.error.includes('Hermes'), h3.error);

  // OpenClaw hangs after printing JSON
  const started = Date.now();
  const o1 = await runAgentTurn({ harness: 'openclaw', workdir, permission: 'workspace', prompt: '你好 OpenClaw', chatMode: 'craft', model: 'foo/bar:1', resumeSessionId: 'oc-sess-1' });
  const elapsed = Date.now() - started;
  check('OpenClaw 打印 JSON 后挂住也能正常完成', o1.ok === true && o1.text.includes('OpenClaw 模拟回答'), JSON.stringify(o1).slice(0, 220));
  check('OpenClaw 5 秒内完成并回收', elapsed < 5000, `${elapsed}ms`);
  const oCall = readCalls().filter((c) => c.harness === 'openclaw').pop();
  const oArgs = oCall?.args || [];
  check('OpenClaw argv 不含 --deliver/--channel/--to', !oArgs.includes('--deliver') && !oArgs.includes('--channel') && !oArgs.includes('--to'), oArgs.join(' '));
  check('OpenClaw 带 --model 与 --session-id', oArgs.includes('--model') && oArgs.includes('foo/bar:1') && oArgs.includes('--session-id') && oArgs.includes('oc-sess-1'));
  check('OpenClaw 不带 CAPCLOUD_CLAUDE_MODEL', !oArgs.includes('deepseek-chat') && !JSON.stringify(o1).includes('deepseek-chat'));
  check('OpenClaw 返回 session_id', o1.native_session_id === 'oc-sess-1' || o1.session_id === 'oc-sess-1', `${o1.native_session_id}/${o1.session_id}`);
} finally {
  delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
  delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
  delete process.env.CAPCLOUD_SYNC_HOME;
  delete process.env.CAPCLOUD_CLAUDE_MODEL;
  delete process.env.FAKE_CLAUDE_LEAK;
  process.env.PATH = oldPath;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[multiharness-native] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);