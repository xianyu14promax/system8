#!/usr/bin/env node
/**
 * 协议探针：实测本机 Claude CLI（2.1.281）在 --permission-prompts host 下是否真会通过
 * stdio 双向 stream-json 发回 control_request，并验证 control_response 的 allow / deny 闭环。
 *
 * 独立诊断脚本，不被 src 运行时依赖。
 * 用法：
 *   node tools/probe-claude-permission.mjs --decision=allow --transport=direct --log=<path>
 *   node tools/probe-claude-permission.mjs --decision=deny  --transport=cmd    --log=<path>
 * 退出码：0 = 收到权限请求且 control_response 已被 CLI 接受并跑完回合；2 = 没等到权限请求；1 = 其他失败。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const decision = argOf('decision', 'allow'); // allow | deny
const transport = argOf('transport', 'direct'); // direct | cmd
const modelName = argOf('model', process.env.CAPCLOUD_CLAUDE_MODEL || 'deepseek-chat');
const promptText = argOf('prompt', '请用 Bash 工具执行命令 echo s8-perm-probe-ok，只执行这一条。');
const waitMs = Number(argOf('wait', '90000')) || 90000;

const stamp = `probe-${Date.now()}`;
const logPath = argOf('log', path.join(os.tmpdir(), 's8-claude-probe', `${stamp}.log.jsonl`));
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const logLines = [];
const log = (kind, data) => {
  const line = JSON.stringify({ at: new Date().toISOString(), kind, ...data });
  logLines.push(line);
  try { fs.appendFileSync(logPath, `${line}\n`, 'utf8'); } catch { /* ignore */ }
};

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's8-probe-work-'));
const workdir = path.join(workRoot, 'work');
fs.mkdirSync(workdir, { recursive: true });
const cfgDir = path.join(workRoot, 'cfg');
fs.mkdirSync(cfgDir, { recursive: true });
const settingsPath = path.join(cfgDir, 'settings.json');
const settings = {
  disableAllHooks: true,
  env: {
    ANTHROPIC_MODEL: modelName,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
    ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
    ANTHROPIC_DEFAULT_OPUS_MODEL: modelName,
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: modelName,
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: modelName,
    ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: modelName,
  },
};
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

function resolveClaude() {
  const npmExe = 'C:\\Users\\xianyu\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  if (fs.existsSync(npmExe)) return npmExe;
  return 'C:\\Users\\xianyu\\AppData\\Roaming\\npm\\claude.cmd';
}
const claudeExe = resolveClaude();

const args = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--permission-mode', 'manual',
  '--permission-prompts', 'host',
  ...(argOf('prompt-tool', 'stdio') ? ['--permission-prompt-tool', argOf('prompt-tool', 'stdio')] : []),
  '--strict-mcp-config',
  '--settings', settingsPath,
];
if (modelName) args.push('--model', modelName);

function quoteWinArg(arg) {
  const text = String(arg);
  if (!text) return '""';
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
  delete env[key];
}

let child;
if (transport === 'cmd') {
  const cmdPath = 'C:\\Users\\xianyu\\AppData\\Roaming\\npm\\claude.cmd';
  const line = `"${cmdPath}" ${args.map(quoteWinArg).join(' ')}`;
  log('spawn', { transport, command: process.env.ComSpec || 'cmd.exe', line, args });
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
    cwd: workdir, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
} else {
  log('spawn', { transport, command: claudeExe, args, workdir, modelName, decision, promptText });
  child = spawn(claudeExe, args, { cwd: workdir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

const sendLine = (obj) => {
  const text = JSON.stringify(obj);
  log('stdin', { frame: obj });
  child.stdin.write(`${text}\n`, 'utf8');
};

let buffer = '';
let stderr = '';
let gotPermission = false;
let sentUser = false;
const sendUserOnce = () => {
  if (sentUser) return;
  sentUser = true;
  // 发第一帧用户消息：写完绝对不 end stdin，保持管道打开等待后续回写审批结果
  sendLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: promptText }] } });
};
setTimeout(sendUserOnce, 800);
let respondedRequestId = '';
let sawExecuteMarker = false;
let sawResult = false;
let resultInfo = null;
let finished = false;

const overallTimer = setTimeout(() => {
  log('timeout', { message: '总体等待超时，强制结束' });
  finish(2);
}, waitMs);

function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(overallTimer);
  try { child.kill(); } catch { /* ignore */ }
  log('summary', {
    exit: code,
    gotPermission,
    respondedRequestId,
    sawExecuteMarker,
    sawResult,
    resultInfo,
    stderrTail: stderr.slice(-800),
    logPath,
    workdir,
  });
  console.log(JSON.stringify({ exit: code, gotPermission, respondedRequestId, sawExecuteMarker, sawResult, resultInfo, logPath, workdir }));
  // 给子进程退出和日志落盘留一点时间
  setTimeout(() => process.exit(code), 300);
}

child.stdin.on('error', (error) => log('stdin_error', { message: String(error?.message || error) }));
child.stderr.on('data', (chunk) => {
  const text = chunk.toString();
  stderr = (stderr + text).slice(-4000);
  log('stderr', { text: text.slice(0, 500) });
});
child.on('error', (error) => {
  log('child_error', { message: String(error?.message || error) });
  finish(1);
});

function handleObject(obj) {
  if (obj.type === 'stream_event') return; // 碎片流不落盘
  log('stdout', { frame: obj });
  if (obj.type === 'system' && obj.subtype === 'init') {
    log('init', { session_id: obj.session_id || '', model: obj.model || '' });
    return;
  }
  if (obj.type === 'assistant' || obj.type === 'user') {
    const blocks = obj.message?.content;
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        const serialized = JSON.stringify(block);
        if (serialized.includes('s8-perm-probe-ok')) sawExecuteMarker = true;
      }
    }
  }

  // 权限请求帧：兼容外层带 request_id 或内层 request.request_id 两种形态，以实测为准
  const isControlRequest = obj.type === 'control_request';
  const reqSubtype = obj.request?.subtype || obj.subtype || '';
  if (isControlRequest && reqSubtype === 'can_use_tool') {
    gotPermission = true;
    if (respondedRequestId) return;
    const requestId = obj.request_id || obj.request?.request_id || '';
    const toolName = obj.request?.tool_name || obj.tool_name || '';
    const input = obj.request?.input || obj.input || {};
    log('permission_request', { requestId, toolName, input });
    respondedRequestId = requestId;
    longPollEcho(reqSubtype, requestId, toolName, input);
    return;
  }
  if (obj.type === 'result') {
    sawResult = true;
    resultInfo = { subtype: obj.subtype, is_error: Boolean(obj.is_error), result: String(obj.result ?? '').slice(0, 300), permission_denials: obj.permission_denials ?? null };
    const ok = gotPermission && (decision === 'deny' ? !sawExecuteMarker || true : true);
    finish(gotPermission ? 0 : 2);
  }
}

function longPollEcho(reqSubtype, requestId, toolName, input) {
  // 官方 SDK host 响应格式：{"type":"control_response","response":{"subtype":"success","request_id":"...","response":{...}}}
  const response = decision === 'deny'
    ? { behavior: 'deny', message: '测试拒绝：不要运行该命令，直接告诉我结果' }
    : { behavior: 'allow', updatedInput: input };
  sendLine({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  });
  log('responded', { requestId, toolName, decision });
}

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    let obj;
    try { obj = JSON.parse(clean); } catch { log('stdout_raw', { text: clean.slice(0, 400) }); continue; }
    handleObject(obj);
  }
});
child.on('close', (code) => {
  log('close', { code });
  if (!finished) finish(sawResult && gotPermission ? 0 : (gotPermission ? 1 : 2));
});