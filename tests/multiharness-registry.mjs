import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCommand, HARNESS_META } from '../src/agent-runtime.mjs';
import { validateModel, validateResumeId, quoteWinArg } from '../src/agent-transport.mjs';
import { codexPolicy } from '../src/transport-codex-appserver.mjs';
import { buildNativeCommand } from '../src/transport-native-policy.mjs';
import { buildHarnessSystemPrompt } from '../src/shared-sync-resolver.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

const workdir = 'C:/tmp/s8-registry-work';
check('HARNESS_META 含 5 家引擎', ['claude', 'codex', 'opencode', 'hermes', 'openclaw'].every((h) => HARNESS_META[h]?.label));

const claude = buildCommand('claude', 'claude.cmd', {
  workdir, permission: 'workspace', prompt: 'hi', chatMode: 'craft', settingsPath: 'C:/tmp/settings.json',
  mcpJsonPath: 'C:/tmp/mcp.json', systemPromptText: '规则', onPermissionRequest: null, hostPermission: true,
});
check('Claude 带 --mcp-config 与 --strict-mcp-config', claude.args.includes('--mcp-config') && claude.args.includes('--strict-mcp-config') && claude.args.includes('--append-system-prompt'));
check('Claude craft+workspace 仍 acceptEdits + stream-json host stdio', claude.args.includes('acceptEdits') && claude.args.includes('stream-json') && claude.args.includes('host') && claude.args.includes('stdio'));

const codex = buildCommand('codex', 'codex.exe', { workdir, permission: 'workspace', prompt: 'hi', chatMode: 'craft' });
check('Codex 走 app-server stdio', codex.mode === 'codex-app-server' && codex.args.join(' ') === 'app-server --listen stdio://');
const opencode = buildCommand('opencode', 'opencode.exe', { workdir, permission: 'read-only', prompt: 'hi', chatMode: 'craft' });
check('OpenCode 走 acp --cwd', opencode.mode === 'acp' && opencode.args[0] === 'acp' && opencode.args.includes('--cwd') && opencode.args.includes(workdir));
check('OpenCode 不带 --auto', !opencode.args.includes('--auto'));

const hermesRo = buildCommand('hermes', 'hermes.exe', { workdir, permission: 'read-only', prompt: 'hi', chatMode: 'craft', model: 'foo/bar:1', resumeSessionId: 'sess_001', systemPrompt: '规则' });
check('Hermes 只读不带 --yolo', !hermesRo.args.includes('--yolo'));
check('Hermes 带 model/resume 与 stream-json', hermesRo.args.includes('--model') && hermesRo.args.includes('foo/bar:1') && hermesRo.args.includes('--resume') && hermesRo.args.includes('--format') && hermesRo.args.includes('stream-json'));
const hermesWs = buildNativeCommand('hermes', 'hermes.exe', { workdir, permission: 'workspace', prompt: 'hi', chatMode: 'craft' });
check('Hermes craft+workspace 带 --yolo', hermesWs.args.includes('--yolo'));
const hermesAsk = buildNativeCommand('hermes', 'hermes.exe', { workdir, permission: 'workspace', prompt: 'hi', chatMode: 'ask' });
check('Hermes ask+workspace 不带 --yolo', !hermesAsk.args.includes('--yolo'));

const openclaw = buildCommand('openclaw', 'openclaw.cmd', { workdir, permission: 'workspace', prompt: 'hi', chatMode: 'craft', model: 'foo/bar:1', resumeSessionId: 'sess_abc', systemPrompt: '规则' });
check('OpenClaw agent --json --session-id --model --message', openclaw.args[0] === 'agent' && openclaw.args.includes('--json') && openclaw.args.includes('--session-id') && openclaw.args.includes('sess_abc') && openclaw.args.includes('--model') && openclaw.args.includes('foo/bar:1'));
check('OpenClaw 不含 deliver/channel/to', !openclaw.args.includes('--deliver') && !openclaw.args.includes('--channel') && !openclaw.args.includes('--to'));

check('Codex 权限策略 craft+workspace = workspace-write/on-request', codexPolicy('craft', 'workspace').sandbox === 'workspace-write' && codexPolicy('craft', 'workspace').approvalPolicy === 'on-request');
check('Codex 权限策略 ask/plan/read-only = read-only/never', ['ask', 'plan'].every((m) => codexPolicy(m, 'workspace').sandbox === 'read-only') && codexPolicy('craft', 'read-only').sandbox === 'read-only');

for (const bad of ['foo bar', 'foo&bar', 'foo;bar', 'foo"bar', 'foo\'bar', '-oops']) {
  check(`非法模型拒绝 ${bad}`, validateModel('codex', bad).ok === false);
}
check('非 Claude 合法模型 foo/bar:1 通过', validateModel('opencode', 'foo/bar:1').ok === true);
check('非 Claude resume 合法 session-id 通过', validateResumeId('codex', '019b-thread_1') === '019b-thread_1');
check('非 Claude resume 非法含空格被丢弃', validateResumeId('codex', 'a b') === '');

check('规则 ask 不含交付要求', !buildHarnessSystemPrompt({ harness: 'hermes', chatMode: 'ask', permission: 'workspace' }).includes('【交付要求】'));
check('规则 hermes 只读含禁写说明', buildHarnessSystemPrompt({ harness: 'hermes', chatMode: 'craft', permission: 'read-only' }).includes('不要尝试写文件'));
check('Windows cmd 参数换行压平', !quoteWinArg('a\nb').includes('\n') && !quoteWinArg('a\r\nb').includes('\r'));

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 's8-registry-'));
try {
  for (const h of ['codex', 'opencode', 'hermes', 'openclaw']) {
    const r = await RunBadModel(h);
    check(`${h} 非法模型不执行直接拒绝`, r.ok === false && String(r.code || '').includes('INVALID'), JSON.stringify(r));
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

async function RunBadModel(harness) {
  const { runAgentTurn } = await import('../src/agent-runtime.mjs');
  return runAgentTurn({ harness, workdir: temp, permission: 'read-only', prompt: 'x', chatMode: 'ask', model: 'bad model;rm' });
}

console.log(`[multiharness-registry] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);