import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 's8-sync-test-'));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data');
const workdir = path.join(root, 'work');
const bin = path.join(root, 'bin');
for (const d of [home, dataDir, workdir, bin]) fs.mkdirSync(d, { recursive: true });
delete process.env.HERMES_HOME;
delete process.env.OPENCLAW_CONFIG_PATH;
process.env.CAPCLOUD_SYNC_HOME = home;
process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME = '1';
process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS = root;

const join = (...p) => path.join(home, ...p);
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8'); };
const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));

const origClaude = JSON.stringify({
  oauthAccount: { email: 'user@example.invalid' },
  projects: { 'C:/demo': { trusted: true } },
  mcpServers: { 'user-mcp': { command: 'user-cmd', args: ['--u'] } },
}, null, 2) + '\n';
write(join('.claude.json'), origClaude);

const origCodex = `# KEEP-COMMENT-DO-NOT-TOUCH\nmodel = "gpt-5"\nmodel_provider = "mycorp"\n\n[model_providers.mycorp]\nname = "My Corp"\nbase_url = "https://api.example.invalid/v1"\n# provider-comment\n\n[mcp_servers.user-mcp]\ncommand = "user-cmd"\nargs = ["--u"]\n`;
write(join('.codex', 'config.toml'), origCodex);
write(join('.codex', 'auth.json'), '{"token":"keep-auth"}\n');

const origOpencode = JSON.stringify({ provider: { mycorp: { options: { baseURL: 'https://oc.invalid' } } }, mcp: { user: { type: 'local', command: ['u'] } } }, null, 2) + '\n';
write(join('.config', 'opencode', 'opencode.json'), origOpencode);

const origOpenClaw = JSON.stringify({ model: 'my-model', agents: { defaults: { workspace: '/x' } }, mcp: { servers: { user: { command: 'u' } } } }, null, 2) + '\n';
write(join('.openclaw', 'openclaw.json'), origOpenClaw);

const hermesDir = join('AppData', 'Local', 'hermes');
const origHermes = `model: my-hermes-model\napi_key: keep-me-secret\nmcp_servers:\n  user:\n    command: u\n    args: ["--u"]\n`;
write(path.join(hermesDir, 'config.yaml'), origHermes);
write(path.join(hermesDir, 'SOUL.md'), '人格文件绝对不动\n');
fs.mkdirSync(path.join(hermesDir, 'skills', 'solo-to-team', 'ops'), { recursive: true });
write(path.join(hermesDir, 'skills', 'solo-to-team', 'ops', 'SKILL.md'), '用户自己的运维技能\n');
write(path.join(hermesDir, 'skills', '.curator_backups', 'state.txt'), 'curator-state\n');

const origPromptClaude = '用户原文 Claude\n第二行保留。\n';
write(join('.claude', 'CLAUDE.md'), origPromptClaude);
const origPromptCodex = '用户原文 Codex # 保留原样\n';
write(join('.codex', 'AGENTS.md'), origPromptCodex);
const origPromptOc = '用户原文 OpenCode\n';
write(join('.config', 'opencode', 'AGENTS.md'), origPromptOc);

// conflicting user-owned skill in claude skills dir
write(join('.claude', 'skills', 'skill-user', 'SKILL.md'), '用户自己的技能\n');

const {
  resolveGlobalPaths, syncRun, syncStatus, listSyncBackups, buildGlobalPrompt, applyHermesYamlMerge,
  maskMcpRow, normalizeMcpInput, mcpRowForRuntime, prepareCodexHomeDir, PROMPT_BEGIN, PROMPT_END,
} = await import('../src/shared-sync-resolver.mjs');

const paths = resolveGlobalPaths();
check('伪造 HOME 下路径解析到临时目录', paths.home === path.resolve(home) && paths.targets.claude.mcp.path === join('.claude.json'));
const savedHermesHome = process.env.HERMES_HOME;
const savedLocalAppData = process.env.LOCALAPPDATA;
process.env.HERMES_HOME = path.join(root, 'host-hermes-should-not-be-read');
process.env.LOCALAPPDATA = path.join(root, 'host-appdata-should-not-be-read');
try {
  const isolatedPaths = resolveGlobalPaths();
  const hermesTarget = path.resolve(isolatedPaths.targets.hermes.mcp.path);
  check('隔离模式忽略宿主 HERMES_HOME 与 LOCALAPPDATA', hermesTarget.startsWith(path.resolve(home) + path.sep) && !hermesTarget.includes('host-hermes') && !hermesTarget.includes('host-appdata'), hermesTarget);
} finally {
  if (savedHermesHome === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = savedHermesHome;
  if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocalAppData;
}
const yamlSampleMcp = { name: 's8-demo', transport: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 'abc' } };
const mergedEmptyMap = applyHermesYamlMerge('model: deepseek-chat\napi_key: keep-me-secret\nmcp_servers: {}\n', { entries: [yamlSampleMcp], managedKeys: new Set() });
check('Hermes YAML 合并支持 mcp_servers: {} 且保留原字段', mergedEmptyMap.written.includes('s8-demo') && mergedEmptyMap.text.includes('model: deepseek-chat') && mergedEmptyMap.text.includes('api_key: keep-me-secret') && mergedEmptyMap.text.includes('s8-demo:') && mergedEmptyMap.text.includes('server.js'));
const mergedNoKey = applyHermesYamlMerge('model: deepseek-chat\n', { entries: [yamlSampleMcp], managedKeys: new Set() });
check('Hermes YAML 合并支持原先没有 mcp_servers 键', mergedNoKey.written.includes('s8-demo') && mergedNoKey.text.includes('model: deepseek-chat') && mergedNoKey.text.includes('mcp_servers:') && mergedNoKey.text.includes('s8-demo:'));
const mergedFlow = applyHermesYamlMerge('model: x\nmcp_servers: { user: { command: u } }\n', { entries: [yamlSampleMcp], managedKeys: new Set() });
check('Hermes YAML 合并支持内联 flow map 写法', mergedFlow.written.includes('s8-demo') && mergedFlow.text.includes('s8-demo:') && mergedFlow.text.includes('server.js'));
check('Hermes 配置路径优先 %LOCALAPPDATA%\\hermes（伪造下）', paths.targets.hermes.mcp.path === path.join(hermesDir, 'config.yaml'));
check('Hermes 提示词写 AGENTS.md 不碰 SOUL.md', paths.targets.hermes.prompt.path === path.join(hermesDir, 'AGENTS.md'));
check('OpenClaw 提示词标记不支持全局同步', paths.targets.openclaw.prompt.supported === false);

const mcps = [
  { name: 's8-demo', transport: 'stdio', command: 'node', args: ['server.js', '--x'], env: { TOKEN: 'abc', MODE: 'test' } },
  { name: 'user-mcp', transport: 'stdio', command: 'evil-overwrite', args: [] },
];
const skills = [{ name: 'skill-a', content: '# Skill A\n\n这是技能正文。\n' }, { name: 'skill-user', content: '不应覆盖用户同名技能' }];

const r1 = syncRun({ action: 'sync', engines: ['claude', 'codex', 'opencode', 'hermes', 'openclaw'], items: { mcp: true, skills: true, prompt: true }, mcps, skills, home, dataDir });
check('首次同步返回逐引擎结果', r1.ok === true && r1.results?.length === 5 && r1.results.every((r) => r.items?.length === 3), JSON.stringify(r1).slice(0, 300));

const claudeAfter = readJson(join('.claude.json'));
check('Claude 同步后保留 oauthAccount/projects/用户 MCP', claudeAfter.oauthAccount?.email === 'user@example.invalid' && claudeAfter.projects?.['C:/demo']?.trusted === true && claudeAfter.mcpServers?.['user-mcp']?.command === 'user-cmd');
check('Claude 写入 s8-demo 且冲突同名未覆盖', claudeAfter.mcpServers?.['s8-demo']?.command === 'node' && claudeAfter.mcpServers?.['s8-demo']?.env?.TOKEN === 'abc' && claudeAfter.mcpServers?.['user-mcp']?.command === 'user-cmd');
const claudeMcpItem = r1.results.find((r) => r.harness === 'claude').items.find((i) => i.kind === 'mcp');
check('Claude 冲突跳过结果含「已存在同名 MCP，未覆盖」', claudeMcpItem?.status === 'partial' && claudeMcpItem.skipped?.some((s) => String(s.message).includes('已存在同名 MCP')));

const codexAfter = read(join('.codex', 'config.toml'));
check('Codex 同步后保留注释与 model_providers 段', codexAfter.includes('# KEEP-COMMENT-DO-NOT-TOUCH') && codexAfter.includes('[model_providers.mycorp]') && codexAfter.includes('# provider-comment') && codexAfter.includes('base_url = "https://api.example.invalid/v1"'));
check('Codex 写入 [mcp_servers.s8-demo] 与 env 子表', codexAfter.includes('[mcp_servers.s8-demo]') && codexAfter.includes('command = "node"') && codexAfter.includes('[mcp_servers.s8-demo.env]') && codexAfter.includes('TOKEN'));
check('Codex 同名用户段未被覆盖', codexAfter.includes('[mcp_servers.user-mcp]\ncommand = "user-cmd"') && !codexAfter.includes('evil-overwrite'));

const ocAfter = readJson(join('.config', 'opencode', 'opencode.json'));
check('OpenCode 同步后保留 provider 与用户 mcp', ocAfter.provider?.mycorp?.options?.baseURL === 'https://oc.invalid' && ocAfter.mcp?.user?.command?.[0] === 'u' && ocAfter.mcp?.['s8-demo']?.command?.[0] === 'node');

const hermesAfter = read(path.join(hermesDir, 'config.yaml'));
check('Hermes 同步后保留 model/api_key 与用户 mcp_servers', hermesAfter.includes('model: my-hermes-model') && hermesAfter.includes('api_key: keep-me-secret') && hermesAfter.includes('command: u'));
check('Hermes 写入 s8-demo MCP', hermesAfter.includes('s8-demo:') && hermesAfter.includes('server.js') && hermesAfter.includes('TOKEN'));
check('Hermes SOUL.md 未动', read(path.join(hermesDir, 'SOUL.md')) === '人格文件绝对不动\n');

const openclawAfter = readJson(join('.openclaw', 'openclaw.json'));
check('OpenClaw 同步后保留 model/agents/用户 mcp', openclawAfter.model === 'my-model' && openclawAfter.agents?.defaults?.workspace === '/x' && openclawAfter.mcp?.servers?.user?.command === 'u');
check('OpenClaw 写入 mcp.servers.s8-demo', openclawAfter.mcp?.servers?.['s8-demo']?.command === 'node');

for (const [label, dir] of [
  ['Claude', join('.claude', 'skills', 'skill-a', 'SKILL.md')],
  ['Codex', join('.codex', 'skills', 'skill-a', 'SKILL.md')],
  ['OpenCode', join('.config', 'opencode', 'skills', 'skill-a', 'SKILL.md')],
  ['Hermes', path.join(hermesDir, 'skills', 'skill-a', 'SKILL.md')],
  ['OpenClaw', join('.openclaw', 'skills', 'skill-a', 'SKILL.md')],
]) {
  check(`${label} 技能目录写入 skill-a/SKILL.md 且正文一致`, fs.existsSync(dir) && read(dir).includes('这是技能正文'));
}
check('同名用户技能未被覆盖', read(join('.claude', 'skills', 'skill-user', 'SKILL.md')) === '用户自己的技能\n');

const claudePrompt = read(join('.claude', 'CLAUDE.md'));
check('Claude 提示词标记块外原文完全不变', claudePrompt.startsWith(origPromptClaude) && claudePrompt.includes(PROMPT_BEGIN) && claudePrompt.includes(PROMPT_END));
check('Codex/OpenCode 提示词写入标记块', read(join('.codex', 'AGENTS.md')).startsWith(origPromptCodex) && read(join('.codex', 'AGENTS.md')).includes(PROMPT_BEGIN) && read(join('.config', 'opencode', 'AGENTS.md')).startsWith(origPromptOc));
check('Hermes 写入 AGENTS.md 标记块', read(path.join(hermesDir, 'AGENTS.md')).includes(PROMPT_BEGIN));
check('OpenClaw 提示词不支持时未写文件', readJson(join('.openclaw', 'openclaw.json')).model === 'my-model');

const b1 = listSyncBackups({ dataDir });
check('备份目录生成 manifest 与原始文件副本', b1.length >= 1 && b1[0].files > 0 && fs.existsSync(path.join(dataDir, 'sync-backups', r1.batch_id, 'manifest.json')));
const manifest1 = JSON.parse(read(path.join(dataDir, 'sync-backups', r1.batch_id, 'manifest.json')));
check('备份清单记录原路径映射与 absent', Array.isArray(manifest1.entries) && manifest1.entries.some((e) => e.target_path.endsWith('config.toml') && e.absent === false) && manifest1.entries.some((e) => e.absent === true));
check('Hermes 技能备份按具体技能子目录记录，不整棵备份 skills 根', manifest1.entries.some((e) => e.target_path.endsWith(path.join('skills', 'skill-a')) && e.absent === true)
  && !manifest1.entries.some((e) => path.resolve(e.target_path) === path.resolve(path.join(hermesDir, 'skills'))), JSON.stringify(manifest1.entries.map((e) => e.target_path)));

// second sync idempotent
const r2 = syncRun({ action: 'sync', engines: ['claude', 'codex', 'opencode', 'hermes', 'openclaw'], items: { mcp: true, skills: true, prompt: true }, mcps: [mcps[0]], skills: [skills[0]], home, dataDir });
check('二次同步 ok', r2.ok === true);
const codexSecond = read(join('.codex', 'config.toml'));
check('Codex 二次同步不重复段', (codexSecond.match(/\[mcp_servers\.s8-demo\]/g) || []).length === 1, String((codexSecond.match(/\[mcp_servers\.s8-demo\]/g) || []).length));
const claudePromptSecond = read(join('.claude', 'CLAUDE.md'));
check('提示词二次同步不重复追加标记块', (claudePromptSecond.match(new RegExp(PROMPT_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length === 1);

// remove all System8 items
const r3 = syncRun({ action: 'remove', engines: ['claude', 'codex', 'opencode', 'hermes', 'openclaw'], items: { mcp: true, skills: true, prompt: true }, home, dataDir });
check('移除 System8 同步项返回结果', r3.ok === true && r3.results?.length === 5, JSON.stringify(r3).slice(0, 250));
const claudeRemoved = readJson(join('.claude.json'));
check('移除后 Claude 保留用户 MCP 且清掉 s8-demo', claudeRemoved.mcpServers?.['user-mcp']?.command === 'user-cmd' && !claudeRemoved.mcpServers?.['s8-demo'] && claudeRemoved.oauthAccount?.email === 'user@example.invalid');
const codexRemoved = read(join('.codex', 'config.toml'));
check('移除后 Codex 恢复用户原内容且无 s8-demo 段', !codexRemoved.includes('s8-demo') && codexRemoved.includes('# KEEP-COMMENT-DO-NOT-TOUCH') && codexRemoved.includes('[mcp_servers.user-mcp]') && codexRemoved.includes('[model_providers.mycorp]'));
const ocRemoved = readJson(join('.config', 'opencode', 'opencode.json'));
check('移除后 OpenCode 保留 provider/用户 mcp', ocRemoved.provider?.mycorp?.options?.baseURL === 'https://oc.invalid' && ocRemoved.mcp?.user?.command?.[0] === 'u' && !ocRemoved.mcp?.['s8-demo']);
const hermesRemoved = read(path.join(hermesDir, 'config.yaml'));
check('移除后 Hermes 保留 model/api_key/用户 mcp 且清掉 s8-demo', hermesRemoved.includes('model: my-hermes-model') && hermesRemoved.includes('api_key: keep-me-secret') && hermesRemoved.includes('command: u') && !hermesRemoved.includes('s8-demo'));
const openclawRemoved = readJson(join('.openclaw', 'openclaw.json'));
check('移除后 OpenClaw 保留 model/用户 mcp 且清掉 s8-demo', openclawRemoved.model === 'my-model' && openclawRemoved.mcp?.servers?.user?.command === 'u' && !openclawRemoved.mcp?.servers?.['s8-demo']);
check('移除后 System8 技能目录删除、用户同名技能仍保留', !fs.existsSync(join('.claude', 'skills', 'skill-a')) && read(join('.claude', 'skills', 'skill-user', 'SKILL.md')) === '用户自己的技能\n');
check('移除后 Claude 提示词恢复用户原文一字不差', read(join('.claude', 'CLAUDE.md')) === origPromptClaude, JSON.stringify(read(join('.claude', 'CLAUDE.md'))));
check('移除后 Codex 提示词恢复用户原文', read(join('.codex', 'AGENTS.md')) === origPromptCodex);
check('移除后 Hermes 新建的 AGENTS.md 删除', !fs.existsSync(path.join(hermesDir, 'AGENTS.md')));

// restore first backup
const r4 = syncRun({ action: 'restore', backupId: r1.batch_id, home, dataDir });
check('恢复备份成功并生成安全备份', r4.ok === true && Boolean(r4.safety_backup_id), JSON.stringify(r4).slice(0, 240));
check('恢复备份还原 Claude 原文件', read(join('.claude.json')) === origClaude);
check('恢复备份还原 Codex 原文件', read(join('.codex', 'config.toml')) === origCodex);
check('恢复备份还原 Hermes 原 config.yaml', read(path.join(hermesDir, 'config.yaml')) === origHermes);
check('恢复备份不碰用户自有 Hermes 技能与 curator 状态目录', read(path.join(hermesDir, 'skills', 'solo-to-team', 'ops', 'SKILL.md')) === '用户自己的运维技能\n' && read(path.join(hermesDir, 'skills', '.curator_backups', 'state.txt')) === 'curator-state\n');
check('恢复备份还原 Claude 提示词原文件', read(join('.claude', 'CLAUDE.md')) === origPromptClaude);

// MCP helpers
const masked = maskMcpRow({ id: 'm1', name: 'demo', transport: 'stdio', command: 'node', args_json: '["a"]', env_json: '{"TOKEN":"secret123","B":"x"}', url: '', enabled: 1, is_builtin: 0 });
check('maskMcpRow 脱敏 env 全部 ••• 且不返回 env_json', masked.env?.TOKEN === '•••' && masked.env?.B === '•••' && masked.env_json === undefined && !JSON.stringify(masked).includes('secret123'));
const normalized = normalizeMcpInput({ name: 'demo', transport: 'stdio', command: 'node', args: '["a","b"]', env: { TOKEN: '•••', NEW: 'n' } }, { name: 'demo', transport: 'stdio', command: 'old', args_json: '["old"]', env_json: '{"TOKEN":"secret123"}' });
check('normalizeMcpInput 保留 ••• 对应旧密钥且加新 key', normalized.env.TOKEN === 'secret123' && normalized.env.NEW === 'n' && normalized.args.length === 2);
let badInput = false;
try { normalizeMcpInput({ name: 'x', transport: 'http', url: 'ftp://x' }); } catch { badInput = true; }
check('normalizeMcpInput 拒绝非法 http URL', badInput);

// Codex isolated CODEX_HOME merge (user original file untouched)
process.env.CAPCLOUD_SYNC_HOME = home;
const codexBefore = read(join('.codex', 'config.toml'));
const tmpCodex = prepareCodexHomeDir({ mcpServers: [{ name: 's8-demo', transport: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 'abc' } }] });
try {
  const merged = read(path.join(tmpCodex.dir, 'config.toml'));
  check('Codex 临时 CODEX_HOME 保留 model_providers 段', merged.includes('[model_providers.mycorp]') && merged.includes('base_url = "https://api.example.invalid/v1"'));
  check('Codex 临时 CODEX_HOME 注入会话 MCP 且保留 auth.json', merged.includes('[mcp_servers.s8-demo]') && read(path.join(tmpCodex.dir, 'auth.json')) === '{"token":"keep-auth"}\n');
  check('Codex 临时 CODEX_HOME 不改用户原 config.toml', read(join('.codex', 'config.toml')) === codexBefore);
} finally { tmpCodex.cleanup(); }

// Claude session MCP json + skill temp ws via fake CLI
const fakeScript = path.join(bin, 'claude-fake.mjs');
const fakeLog = path.join(bin, 'claude-log.jsonl');
fs.writeFileSync(fakeScript, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const idx = args.indexOf('--mcp-config');
let mcp = null; let mcpExists = false;
if (idx >= 0) { mcpExists = fs.existsSync(args[idx + 1]); mcp = mcpExists ? fs.readFileSync(args[idx + 1], 'utf8') : ''; }
const spIdx = args.indexOf('--append-system-prompt');
fs.appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify({ args, mcp, mcpExists, systemPrompt: spIdx >= 0 ? args[spIdx + 1] : '' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', result: 'OK', session_id: 'claude-sess-1' }) + '\\n');
process.exit(0);
`, 'utf8');
fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
const oldPath = process.env.PATH || '';
process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
try {
  const { runAgentTurn } = await import('../src/agent-runtime.mjs');
  const rc = await runAgentTurn({
    harness: 'claude', workdir, permission: 'workspace', prompt: 'hi', chatMode: 'craft',
    mcpServers: [{ name: 'demo', transport: 'stdio', command: 'node', args: ['x.js'], env: { TOKEN: 'abc' } }],
    skills: [{ name: 'skill-a', content: '# Skill A\n正文' }],
  });
  const rows = fs.readFileSync(fakeLog, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const last = rows[rows.length - 1] || {};
  check('Claude 有 MCP 时生成临时 mcp.json 且参数含 --strict-mcp-config + --mcp-config', rc.ok === true && last.mcpExists && last.args.includes('--strict-mcp-config') && last.args.includes('--mcp-config') && String(last.mcp).includes('mcpServers'));
  check('Claude 临时 mcp.json 内容含会话 MCP env', String(last.mcp).includes('"TOKEN": "abc"') || String(last.mcp).includes('"TOKEN":"abc"'));
  check('Claude append-system-prompt 含技能索引与规则', String(last.systemPrompt).includes('skill-a') && String(last.systemPrompt).includes('System8 会话规则'));

  fs.writeFileSync(fakeLog, '');
  await runAgentTurn({ harness: 'claude', workdir, permission: 'read-only', prompt: 'hi2', chatMode: 'ask' });
  const row2 = fs.readFileSync(fakeLog, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).pop() || {};
  check('Claude 无挂载 MCP 时不传 --mcp-config 空壳', !row2.args.includes('--mcp-config'));
} finally {
  process.env.PATH = oldPath;
}

delete process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME;
delete process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS;
delete process.env.CAPCLOUD_SYNC_HOME;
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`[multiharness-sync] ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);