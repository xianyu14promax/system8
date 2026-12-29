import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './redact.mjs';
import { IS_WIN as TRANSPORT_WIN, spawnCommand, killProcessTree as killTreeSafe, validateModel, validateResumeId, friendlyError as friendlyHarnessError, clip as clipSafe } from './agent-transport.mjs';
import { runCodexAppServerTurn, probeCodexModels } from './transport-codex-appserver.mjs';
import { runAcpTurn, probeAcpModels } from './transport-acp.mjs';
import { buildNativeCommand, runHermesTurn, runOpenClawTurn } from './transport-native-policy.mjs';
import { resolveGlobalPaths, buildHarnessSystemPrompt, prepareCodexHomeDir } from './shared-sync-resolver.mjs';

/**
 * 本机编码 Agent 运行时：探测已安装的 Claude Code / Codex / OpenCode / Hermes / OpenClaw，
 * 并以无头方式真实拉起它们，把过程活动与最终回答交回房间。
 */

export const HARNESS_META = {
  claude: { label: 'Claude Code', engine: 'claude' },
  codex: { label: 'Codex', engine: 'codex' },
  opencode: { label: 'OpenCode', engine: 'opencode' },
  hermes: { label: 'Hermes', engine: 'hermes' },
  openclaw: { label: 'OpenClaw', engine: 'openclaw' },
};

const HARNESS_ORDER = ['claude', 'codex', 'opencode', 'hermes', 'openclaw'];
const IS_WIN = process.platform === 'win32';
const MAX_TURN_MS = 10 * 60 * 1000;

export function harnessLabel(harness) {
  return HARNESS_META[harness]?.label ?? harness;
}

/** 服务器本机直接拉起编码 CLI 属于高风险旁路，默认关闭；只有管理员显式开启才允许。 */
export function localRuntimeEnabled() {
  return process.env.CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME === '1';
}

/** 即使显式开启本机运行时，也只能在 CAPCLOUD_AGENT_WORKDIR_ROOTS 白名单根目录下工作。 */
export function isWorkdirAllowed(workdir) {
  const roots = String(process.env.CAPCLOUD_AGENT_WORKDIR_ROOTS ?? '')
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));
  if (roots.length === 0) return false;
  const resolved = path.resolve(String(workdir ?? ''));
  return roots.some((root) => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`));
}

export function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* noop */ }
  try { child.kill(); } catch { /* noop */ }
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

function clip(text, max = 120) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function quoteWinArg(arg) {
  const text = String(arg);
  if (!text) return '""';
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function childEnv() {
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function spawnCapture(command, args, { timeout = 8000, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      if (IS_WIN && /\.(cmd|bat)$/i.test(command)) {
        const line = `"${command}" ${args.map(quoteWinArg).join(' ')}`;
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
          cwd,
          env: childEnv(),
          windowsHide: true,
          windowsVerbatimArguments: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        child = spawn(command, args, {
          cwd,
          env: childEnv(),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, code: -2, stdout, stderr: `${stderr}\n探测超时` });
    }, timeout);
    child.on('error', (error) => finish({ ok: false, code: -1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => finish({ ok: code === 0, code: code ?? -1, stdout, stderr }));
  });
}

const exeCache = new Map();

function resolveFromPath(name) {
  const raw = String(process.env.PATH || '');
  const dirs = raw.split(path.delimiter).map((item) => item.trim().replace(/^"|"$/g, '')).filter(Boolean);
  if (!dirs.length) return '';
  if (IS_WIN) {
    const extList = String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => (item.startsWith('.') ? item : `.${item}`));
    for (const dir of dirs) {
      for (const ext of extList) {
        const candidate = path.join(dir, `${name}${ext}`);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch { /* ignore unreadable path */ }
      }
    }
    return '';
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return '';
}

async function resolveExecutable(harness) {
  const cached = exeCache.get(harness);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value = '';
  if (IS_WIN) {
    const result = await spawnCapture('where.exe', [harness], { timeout: 5000 });
    if (result.ok) {
      const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      // Respect PATH priority: tests and users may put a wrapper earlier on PATH.
      value = lines.find((line) => /\.(exe|cmd|bat)$/i.test(line)) || lines[0] || '';
    }
    // 某些受限宿主里 where.exe 会被拒绝（退出码 5 / 空输出），退回到直接按 PATH 扫描
    if (!value) value = resolveFromPath(harness);
  } else {
    const result = await spawnCapture('which', [harness], { timeout: 5000 });
    if (result.ok) value = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  }
  exeCache.set(harness, { at: Date.now(), value });
  return value;
}

function parseVersion(text) {
  const match = String(text ?? '').match(/(\d+\.\d+(?:\.\d+)?(?:[-.+][\w.-]+)?)/);
  return match ? match[1] : '';
}

async function probeClaude() {
  const exe = await resolveExecutable('claude');
  if (!exe) return { harness: 'claude', label: 'Claude Code', installed: false, usable: false, version: '', status: '未安装', note: '先安装 Claude Code CLI' };
  /* 这台机器内存不宽裕，探测逐个跑；同时拉起 6 个 CLI 会让版本号和模型列表都探空 */
  const ver = await spawnCapture(exe, ['--version'], { timeout: 6000 });
  const auth = await spawnCapture(exe, ['auth', 'status'], { timeout: 9000 });
  const version = parseVersion(stripAnsi(ver.stdout)) || parseVersion(stripAnsi(ver.stderr));
  let loggedIn = false;
  try {
    const json = JSON.parse(auth.stdout.slice(auth.stdout.indexOf('{')));
    loggedIn = Boolean(json.loggedIn);
  } catch {
    loggedIn = /logged.?in.*true|已登录/i.test(auth.stdout);
  }
  if (!loggedIn) {
    try {
      const settingsPath = path.join(process.env.USERPROFILE || process.env.HOME || '', '.claude', 'settings.json');
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const env = settings?.env ?? {};
      loggedIn = Boolean(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY);
    } catch { /* noop */ }
  }
  const usable = Boolean(exe && loggedIn);
  return {
    harness: 'claude',
    label: 'Claude Code',
    installed: true,
    usable,
    version,
    status: usable ? '已登录' : '未登录',
    note: usable ? (version ? `v${version}` : '命令行已就绪') : '先在终端完成 claude 登录',
  };
}

async function probeCodex() {
  const exe = await resolveExecutable('codex');
  if (!exe) return { harness: 'codex', label: 'Codex', installed: false, usable: false, version: '', status: '未安装', note: '先安装 Codex CLI' };
  const ver = await spawnCapture(exe, ['--version'], { timeout: 6000 });
  const login = await spawnCapture(exe, ['login', 'status'], { timeout: 9000 });
  const version = parseVersion(stripAnsi(ver.stdout)) || parseVersion(stripAnsi(ver.stderr));
  const joined = stripAnsi(`${login.stdout}\n${login.stderr}`);
  const loggedIn = /logged in/i.test(joined) && !/not logged in/i.test(joined);
  return {
    harness: 'codex',
    label: 'Codex',
    installed: true,
    usable: Boolean(exe && loggedIn),
    version,
    status: loggedIn ? '已登录' : '未登录',
    note: loggedIn ? (version ? `v${version}` : '命令行已就绪') : '先在终端运行 codex login',
  };
}

async function probeOpencode() {
  const exe = await resolveExecutable('opencode');
  if (!exe) return { harness: 'opencode', label: 'OpenCode', installed: false, usable: false, version: '', status: '未安装', note: '先安装 OpenCode' };
  const ver = await spawnCapture(exe, ['--version'], { timeout: 6000 });
  const models = await spawnCapture(exe, ['models'], { timeout: 20_000 });
  const version = parseVersion(stripAnsi(ver.stdout)) || parseVersion(stripAnsi(ver.stderr));
  const modelLines = stripAnsi(models.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/\s/.test(line) && line.includes('/'));
  const usable = Boolean(exe && modelLines.length > 0);
  return {
    harness: 'opencode',
    label: 'OpenCode',
    installed: true,
    usable,
    version,
    status: usable ? '可用' : '没有可用模型',
    note: usable ? `${modelLines.length} 个模型可用` : '先在 OpenCode 里配置一个模型',
  };
}

async function probeHermes() {
  const exe = await resolveExecutable('hermes');
  if (!exe) return { harness: 'hermes', label: 'Hermes', installed: false, usable: false, version: '', status: '未安装', note: '先安装 Hermes CLI', supports_custom: true, model_options: [], default_model: '' };
  const ver = await spawnCapture(exe, ['--version'], { timeout: 8000 });
  const raw = stripAnsi(`${ver.stdout}\n${ver.stderr}`);
  const version = parseVersion(raw);
  const broken = !ver.ok || /Traceback \(most recent call last\)|ModuleNotFoundError|ImportError/i.test(raw);
  const usable = Boolean(exe && !broken);
  return {
    harness: 'hermes',
    label: 'Hermes',
    installed: true,
    usable,
    version,
    status: usable ? '已就绪' : '启动未就绪',
    note: usable ? (version ? `v${version}` : '命令行已就绪') : '本机 Hermes 当前启动异常，需先修复安装（本轮不会改动其安装目录）',
    supports_custom: true,
    model_options: [],
    default_model: '',
  };
}

async function probeOpenClaw() {
  const exe = await resolveExecutable('openclaw');
  if (!exe) return { harness: 'openclaw', label: 'OpenClaw', installed: false, usable: false, version: '', status: '未安装', note: '先安装 OpenClaw CLI', supports_custom: true, model_options: [], default_model: '' };
  const ver = await spawnCapture(exe, ['--version'], { timeout: 9000 });
  const raw = stripAnsi(`${ver.stdout}\n${ver.stderr}`);
  const version = parseVersion(raw);
  const usable = Boolean(exe && ver.ok && version);
  return {
    harness: 'openclaw',
    label: 'OpenClaw',
    installed: true,
    usable,
    version,
    status: usable ? '已就绪' : '启动未就绪',
    note: usable ? `v${version}` : '命令行已安装但版本探测未通过，请检查 OpenClaw 配置',
    supports_custom: true,
    model_options: [],
    default_model: '',
  };
}

let runtimeCache = { at: 0, value: null };

export async function detectRuntimes({ force = false } = {}) {
  if (!force && runtimeCache.value && Date.now() - runtimeCache.at < 25_000) return runtimeCache.value;
  const items = [];
  for (const probe of [probeClaude, probeCodex, probeOpencode, probeHermes, probeOpenClaw]) {
    let item;
    try { item = await probe(); } catch (error) {
      item = { harness: probe.name.replace(/^probe/, '').toLowerCase(), installed: false, usable: false, status: '探测失败', note: String(error?.message || error) };
    }
    items.push({ supports_custom: true, model_options: [], default_model: '', ...item });
  }
  const ordered = HARNESS_ORDER.map((key) => items.find((item) => item.harness === key)).filter(Boolean);
  const value = {
    items: ordered,
    default_workdir: path.resolve(process.cwd(), '..'),
    checked_at: new Date().toISOString(),
  };
  runtimeCache = { at: Date.now(), value };
  return value;
}

/* ---------- 各引擎模型列表（懒探测，短缓存） ---------- */

const harnessModelCache = new Map();
export async function listHarnessModels(harness, { force = false } = {}) {
  const key = String(harness || '');
  const cached = harnessModelCache.get(key);
  if (!force && cached && Date.now() - cached.at < 60_000) return cached.value;
  let value = { harness: key, options: [], default_model: '', supports_custom: true };
  try {
    const exe = await resolveExecutable(key);
    if (exe && key === 'codex') {
      const probe = await probeCodexModels({ exe, timeout: 2600 });
      value = { harness: key, options: probe.items || [], default_model: (probe.items && probe.items[0]?.key) || '', supports_custom: true, note: probe.ok ? '' : '无法自动列出 Codex 模型，可手动输入模型 ID' };
    } else if (exe && key === 'opencode') {
      let probe = await probeAcpModels({ exe, timeout: 3800 });
      if (!probe.ok) {
        const m = await spawnCapture(exe, ['models'], { timeout: 12_000 });
        const lines = stripAnsi(m.stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/\s/.test(l) && l.includes('/'));
        probe = { ok: lines.length > 0, items: lines.map((line) => ({ key: line, label: line })), default_model: lines[0] || '' };
      }
      value = { harness: key, options: probe.items || [], default_model: probe.default_model || '', supports_custom: true };
    }
  } catch { /* keep empty list; UI still allows custom input */ }
  harnessModelCache.set(key, { at: Date.now(), value });
  return value;
}

/* ---------- 工具活动描述 ---------- */

function baseName(filePath) {
  const clean = String(filePath ?? '').trim();
  if (!clean) return '';
  return clean.split(/[\\/]/).filter(Boolean).pop() ?? clean;
}

function fileFromInput(input) {
  return input?.file_path || input?.filePath || input?.path || input?.target_file || '';
}

function describeTool(tool, input) {
  const name = String(tool ?? '');
  const lower = name.toLowerCase();
  const file = baseName(fileFromInput(input));
  const command = clip(input?.command || input?.cmd || '', 90);
  const pattern = clip(input?.pattern || input?.query || '', 60);
  if (['read', 'read_file', 'view'].includes(lower) || name === 'Read') return `读取 ${file || '文件'}`;
  if (['edit', 'write', 'patch', 'apply_patch', 'notebookedit', 'multi_edit'].includes(lower) || ['Edit', 'Write', 'NotebookEdit'].includes(name)) {
    return `修改 ${file || '文件'}`;
  }
  if (lower === 'bash' || lower === 'powershell' || name === 'Bash' || name === 'PowerShell') return command ? `运行命令 ${command}` : '运行命令';
  if (lower === 'grep' || name === 'Grep') return pattern ? `搜索 ${pattern}` : '搜索代码';
  if (lower === 'glob' || name === 'Glob') return pattern ? `查找 ${pattern}` : '查找文件';
  if (lower === 'list' || lower === 'ls') return `查看目录 ${file || clip(input?.path || '', 60) || '.'}`;
  if (lower === 'task' || name === 'Task' || lower === 'agent') return `派子任务 ${clip(input?.description || input?.subagent_type || '', 50) || ''}`.trim();
  if (lower === 'webfetch' || lower === 'websearch' || name === 'WebFetch' || name === 'WebSearch') return '联网查询';
  if (lower === 'todowrite' || lower === 'todoread') return '整理任务清单';
  return `调用 ${name || '工具'}`;
}

/* ---------- 执行一个真实 Agent 回合 ---------- */

const CLAUDE_MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CLAUDE_RESUME_RE = /^[0-9a-zA-Z-]{8,64}$/;

export function buildCommand(harness, exe, { workdir, permission, prompt, settingsPath = '', resumeSessionId = '', model = '', chatMode = 'craft', hostPermission = false, mcpJsonPath = '', systemPromptText = '' }) {
  const workspace = permission === 'workspace';
  const mode = ['craft', 'plan', 'ask'].includes(chatMode) ? chatMode : 'craft';
  if (harness === 'claude') {
    // 权限模式按「工作模式 + 权限档」共同决定：
    // - 只聊一聊：manual 并禁掉一切写入/执行工具；只出方案：plan（CLI 原生只读规划，ExitPlanMode 会回来问人）
    // - 直接干 + 只读：manual（不再借用 plan！）+ 禁掉写入工具；直接干 + 可修改：acceptEdits
    let permissionMode = 'manual';
    const disallowed = [];
    if (mode === 'plan') {
      permissionMode = 'plan';
    } else if (mode === 'ask') {
      permissionMode = 'manual';
      disallowed.push('Bash', 'Edit', 'Write', 'NotebookEdit', 'PowerShell');
    } else if (workspace) {
      permissionMode = 'acceptEdits';
    } else {
      permissionMode = 'manual';
      disallowed.push('Edit', 'Write', 'NotebookEdit', 'PowerShell');
    }
    const host = hostPermission === true;
    return {
      command: exe,
      args: [
        '-p',
        ...(host ? ['--input-format', 'stream-json'] : []),
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-mode', permissionMode,
        // 实测 Claude CLI 2.1.281：只有 --permission-prompts host 时仍不会走 stdio 回调，
        // 必须同时给 --permission-prompt-tool stdio 才会把 can_use_tool 作为 control_request 发回来
        ...(host ? ['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'] : ['--permission-prompts', 'none']),
        // 拆成独立参数传递，避免带空格的单个参数在 Windows cmd.exe 包装层下被引号解析截断
        ...(disallowed.length ? ['--disallowedTools', ...disallowed] : []),
        // 子进程安全隔离：不加载 .mcp.json，且用临时 settings 禁用项目/用户 hooks
        '--strict-mcp-config',
        ...(mcpJsonPath ? ['--mcp-config', mcpJsonPath] : []),
        ...(settingsPath ? ['--settings', settingsPath] : []),
        ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
        ...(model ? ['--model', model] : []),
        ...(systemPromptText ? ['--append-system-prompt', systemPromptText] : []),
      ],
      // 实时授权通道：stdin 用 stream-json 输入帧，写完保持打开等待回写审批结果
      stdin: host
        ? `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`
        : prompt,
      keepStdinOpen: host,
    };
  }
  if (harness === 'codex') {
    return { command: exe, args: ['app-server', '--listen', 'stdio://'], stdin: '', mode: 'codex-app-server' };
  }
  if (harness === 'opencode') {
    return { command: exe, args: ['acp', '--cwd', workdir], stdin: '', mode: 'acp' };
  }
  if (harness === 'hermes' || harness === 'openclaw') {
    return buildNativeCommand(harness, exe, { workdir, permission, prompt, model, resumeSessionId, chatMode, systemPrompt: systemPromptText });
  }
  return null;
}

function friendlyError(harness, raw) {
  const label = harnessLabel(harness);
  const text = stripAnsi(raw).replace(/\s+/g, ' ').trim();
  if (/401|unauthorized|missing bearer|not logged in|login required|authentication/i.test(text)) {
    return `${label} 未登录或登录已失效，先在终端完成登录再派活。`;
  }
  if (/ENOENT|not recognized|is not recognized|command not found|找不到/i.test(text)) {
    return `${label} 命令没有找到，请确认已安装并在 PATH 中。`;
  }
  if (/rate.?limit|429|too many requests/i.test(text)) return `${label} 触发了限流，稍后再试。`;
  return text.slice(0, 300) || `${label} 执行失败`;
}

/* ---------- 会话隔离临时目录（技能文件 / OpenClaw 配置） ---------- */

function normalizeSessionMcps(mcpServers) {
  return (Array.isArray(mcpServers) ? mcpServers : []).map((m) => {
    let args = [];
    let env = {};
    try { args = Array.isArray(m.args) ? m.args.map(String) : JSON.parse(m.args_json || '[]').map(String); } catch { args = []; }
    try { env = m.env && typeof m.env === 'object' ? m.env : JSON.parse(m.env_json || '{}'); } catch { env = {}; }
    return {
      name: String(m.name || 'mcp'),
      transport: m.transport === 'http' ? 'http' : 'stdio',
      command: String(m.command || ''),
      args,
      env: env && typeof env === 'object' ? env : {},
      url: String(m.url || ''),
      enabled: m.enabled === undefined ? true : Boolean(m.enabled),
    };
  }).filter((m) => m.enabled);
}

function prepareSkillWorkspace(skills) {
  const list = Array.isArray(skills) ? skills.filter((s) => s && s.name) : [];
  if (!list.length) return { dir: '', entries: [], cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-skills-'));
  const entries = [];
  for (const skill of list) {
    const safe = String(skill.name).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'skill';
    const skillDir = path.join(dir, safe);
    try {
      fs.mkdirSync(skillDir, { recursive: true });
      const file = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(file, String(skill.content || ''), 'utf8');
      entries.push({ name: String(skill.name), file });
    } catch { /* ignore one bad skill */ }
  }
  return { dir, entries, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

function prepareOpenClawConfig(mcpServers) {
  const entries = normalizeSessionMcps(mcpServers);
  if (!entries.length) return { env: null, cleanup: () => {} };
  const paths = resolveGlobalPaths();
  const userFile = paths.targets.openclaw.mcp.path;
  let base = {};
  if (fs.existsSync(userFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(userFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad json');
      base = parsed;
    } catch {
      // Comments / JSON5 in user's file: do not risk corrupting it; skip session MCP honestly.
      return { env: null, cleanup: () => {}, skipped: '原 OpenClaw 配置不是标准 JSON，未注入会话 MCP（全局同步仍可用）' };
    }
  }
  if (!base.mcp || typeof base.mcp !== 'object') base.mcp = {};
  if (!base.mcp.servers || typeof base.mcp.servers !== 'object') base.mcp.servers = {};
  for (const m of entries) {
    const key = m.name.replace(/[^A-Za-z0-9._-]+/g, '-') || 'mcp';
    if (m.transport === 'http') base.mcp.servers[key] = { url: m.url, ...(Object.keys(m.env).length ? { headers: m.env } : {}) };
    else base.mcp.servers[key] = { command: m.command, args: m.args, env: m.env };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-openclaw-cfg-'));
  const file = path.join(dir, 'openclaw.json');
  fs.writeFileSync(file, JSON.stringify(base, null, 2), 'utf8');
  return { env: { OPENCLAW_CONFIG_PATH: file }, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

function opencodePermissionOverride(chatMode, permission) {
  const workspace = permission === 'workspace';
  const mode = ['craft', 'plan', 'ask'].includes(chatMode) ? chatMode : 'craft';
  if (mode === 'craft' && workspace) return { permission: { edit: 'ask', bash: 'ask', write: 'ask', patch: 'ask' } };
  return { permission: { edit: 'deny', bash: 'deny', write: 'deny', patch: 'deny' } };
}

async function runNonClaudeTurn({ harness, workdir, permission, prompt, chatMode, signal, model, resumeSessionId, contextSummary, mcpServers, systemPrompt, skills, onDelta, onActivity, onPart, onPermissionRequest, onPermissionCancel }) {
  const meta = HARNESS_META[harness];
  const startedAt = Date.now();
  if (!meta) return { ok: false, canceled: false, text: '', error: '不支持的 Agent 引擎。', activities: [], usage: {}, session_id: '', duration_ms: 0 };
  if (signal?.aborted) return { ok: false, canceled: true, text: '', error: '已停止', activities: [], usage: {}, session_id: '', duration_ms: 0 };
  const modelCheck = validateModel(harness, model);
  if (!modelCheck.ok) {
    return { ok: false, canceled: false, text: '', error: modelCheck.error, code: modelCheck.code, activities: [], usage: {}, session_id: '', duration_ms: 0 };
  }
  const resumeId = validateResumeId(harness, resumeSessionId);
  const exe = await resolveExecutable(harness);
  if (!exe) return { ok: false, canceled: false, text: '', error: `${meta.label} 没有安装或不在 PATH 中。`, activities: [], usage: {}, session_id: '', duration_ms: Date.now() - startedAt };
  const skillWs = prepareSkillWorkspace(skills);
  const sessionMcps = normalizeSessionMcps(mcpServers);
  const rules = buildHarnessSystemPrompt({ harness, chatMode, permission, extraPrompt: systemPrompt, skills: skillWs.entries });
  let codexHome = { dir: '', cleanup: () => {} };
  let openclawCfg = { env: null, cleanup: () => {} };
  try {
    if (harness === 'codex') {
      codexHome = prepareCodexHomeDir({ mcpServers: sessionMcps });
      const res = await runCodexAppServerTurn({
        exe, workdir, permission, chatMode, prompt, model: modelCheck.model, resumeSessionId: resumeId,
        systemPrompt: rules, contextSummary, codexHome: codexHome.dir,
        onDelta, onActivity, onPart, onPermissionRequest, onPermissionCancel, signal,
        onCleanup: () => { codexHome.cleanup(); skillWs.cleanup(); },
      });
      return res;
    }
    if (harness === 'opencode') {
      const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodePermissionOverride(chatMode, permission)) };
      const res = await runAcpTurn({
        command: exe, args: ['acp', '--cwd', workdir], exe, workdir, env,
        model: modelCheck.model, resumeId, mcpServers: sessionMcps, chatMode, permission, prompt,
        systemPrompt: rules, contextSummary, onDelta, onActivity, onPart, onPermissionRequest, onPermissionCancel, signal,
        onCleanup: () => skillWs.cleanup(),
      });
      return res;
    }
    if (harness === 'hermes') {
      const res = await runHermesTurn({
        exe, workdir, permission, chatMode, prompt, model: modelCheck.model, resumeSessionId: resumeId,
        systemPrompt: rules, onDelta, onActivity, onPart, signal,
      });
      skillWs.cleanup();
      return res;
    }
    if (harness === 'openclaw') {
      openclawCfg = prepareOpenClawConfig(sessionMcps);
      const res = await runOpenClawTurn({
        exe, workdir, permission, chatMode, prompt, model: modelCheck.model, resumeSessionId: resumeId,
        systemPrompt: rules, env: openclawCfg.env, onDelta, onActivity, onPart, signal,
      }).finally(() => { openclawCfg.cleanup(); skillWs.cleanup(); });
      if (openclawCfg.skipped) res.session_mcp_skipped = openclawCfg.skipped;
      return res;
    }
    return { ok: false, canceled: false, text: '', error: '不支持的 Agent 引擎。', activities: [], usage: {}, session_id: '', duration_ms: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, canceled: false, text: '', error: friendlyHarnessError(harness, error?.message ?? String(error)), activities: [], usage: {}, session_id: '', duration_ms: Date.now() - startedAt };
  } finally {
    skillWs.cleanup();
    if (codexHome.dir) codexHome.cleanup();
  }
}

export function runAgentTurn({ harness, workdir, permission = 'read-only', prompt, signal, onDelta, onActivity, onPart, resumeSessionId = '', claudeModel = '', model = '', chatMode = 'craft', onPermissionRequest = null, onPermissionCancel = null, mcpServers = [], systemPrompt = '', skills = [], contextSummary = '' }) {
  if (harness !== 'claude') {
    return runNonClaudeTurn({ harness, workdir, permission, prompt, signal, onDelta, onActivity, onPart, resumeSessionId, model, chatMode, onPermissionRequest, onPermissionCancel, mcpServers, systemPrompt, skills, contextSummary });
  }
  return runClaudeTurn({ harness, workdir, permission, prompt, signal, onDelta, onActivity, onPart, resumeSessionId, claudeModel, model, chatMode, onPermissionRequest, onPermissionCancel, mcpServers, systemPrompt, skills, contextSummary });
}

function runClaudeTurn({ harness, workdir, permission = 'read-only', prompt, signal, onDelta, onActivity, onPart, resumeSessionId = '', claudeModel = '', model = '', chatMode = 'craft', onPermissionRequest = null, onPermissionCancel = null, mcpServers = [], systemPrompt = '', skills = [], contextSummary = '' }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();    const meta = HARNESS_META[harness];
    let settled = false;
    let child = null;
    let canceled = false;
    let timedOut = false;
    let buffer = '';
    let stderr = '';
    let rawStdoutTail = '';
    let streamText = '';
    const textParts = [];
    const activities = [];
    const toolSeen = new Set();
    const pendingPermissionIds = new Set();
    // 阶段文字（模型在工具调用之间说的话）按事件跨调用去重：必须放在 runAgentTurn 作用域，
    // 放进 handleClaude 函数体里每个事件都会重建，等于没有去重。
    const textPartSeen = new Set();
    let resultText = '';
    let sessionId = '';
    let usage = {};
    let costUsd = 0;
    let fatalError = '';
    let lastItemError = '';
    let timeout = null;
    let abortListener = null;
    let cfgDir = '';
    let skillWs = { dir: '', entries: [], cleanup: () => {} };

    const cleanupCfgDir = () => {
      try { skillWs.cleanup(); } catch { /* ignore */ }
      if (!cfgDir) return;
      try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch { /* ignore */ }
      cfgDir = '';
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupCfgDir();
      if (timeout) clearTimeout(timeout);
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      resolve({
        ...result,
        native_session_id: harness === 'claude' ? String(result?.native_session_id ?? sessionId ?? '') : '',
      });
    };

    if (!localRuntimeEnabled()) {
      finish({
        ok: false,
        canceled: false,
        code: 'LOCAL_RUNTIME_DISABLED',
        text: '',
        error: '网页直连本机 Agent 已关闭；请用本地 Runtime 派单执行，或由管理员显式开启。',
        activities,
        usage,
        session_id: '',
        duration_ms: 0,
      });
      return;
    }
    if (!isWorkdirAllowed(workdir)) {
      finish({
        ok: false,
        canceled: false,
        code: 'AGENT_WORKDIR_FORBIDDEN',
        text: '',
        error: '该工作目录不在允许的本机白名单目录（CAPCLOUD_AGENT_WORKDIR_ROOTS）内，已拒绝执行。',
        activities,
        usage,
        session_id: '',
        duration_ms: 0,
      });
      return;
    }

    if (!meta || !workdir || !fs.existsSync(workdir)) {
      finish({ ok: false, canceled: false, text: '', error: '工作目录不存在，请检查这个 Agent 绑定的目录。', activities, usage, session_id: '', duration_ms: Date.now() - startedAt });
      return;
    }

    const emitDelta = (delta) => {
      if (!delta) return;
      onDelta?.(delta);
    };
    const addActivity = (raw) => {
      if (!raw?.label) return;
      const activity = {
        id: raw.id || `act_${activities.length + 1}`,
        tool: raw.tool || '',
        label: clip(raw.label, 120),
        detail: raw.detail ? clip(raw.detail, 200) : '',
        at: new Date().toISOString(),
      };
      activities.push(activity);
      onActivity?.(activity);
      onPart?.({
        type: 'tool',
        id: activity.id,
        tool: activity.tool,
        label: activity.label,
        detail: activity.detail,
        status: 'done',
        at: activity.at,
      });
    };

    const sendControlResponse = (requestId, payload, errorText = '') => {
      if (!requestId) return;
      if (canceled || !child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded || child.stdin.writable === false) return;
      try {
        const response = errorText
          ? { subtype: 'error', request_id: requestId, error: errorText }
          : { subtype: 'success', request_id: requestId, response: payload };
        child.stdin.write(`${JSON.stringify({ type: 'control_response', response })}\n`, 'utf8');
      } catch { /* 管道已断：子进程 close 后会由调用方统一清理等待中的审批 */ }
    };

    const handleClaude = (obj) => {
      const thinkingSeen = new Set();
      if (obj.session_id) sessionId = obj.session_id;
      if (obj.type === 'system' && obj.subtype === 'init' && obj.session_id) sessionId = obj.session_id;
      // 双向协议：运行中工具请求（can_use_tool）走 control_request 挂在同一个进程上，等用户拍板后回写 control_response
      if (obj.type === 'control_request') {
        const requestId = String(obj.request_id || '');
        const req = obj.request && typeof obj.request === 'object' ? obj.request : {};
        const reqSubtype = String(req.subtype || '');
        if (reqSubtype === 'can_use_tool') {
          if (typeof onPermissionRequest !== 'function' || !requestId) {
            sendControlResponse(requestId, { behavior: 'deny', message: '当前会话未开启实时授权通道，不能执行该操作' });
            return;
          }
          const input = req.input && typeof req.input === 'object' ? req.input : {};
          const toolName = String(req.tool_name || req.toolName || '');
          pendingPermissionIds.add(requestId);
          Promise.resolve()
            .then(() => onPermissionRequest({ requestId, toolName, input, toolUseId: String(req.tool_use_id || '') }))
            .catch(() => ({ behavior: 'deny', message: '授权处理失败，已安全拒绝' }))
            .then((decision) => {
              pendingPermissionIds.delete(requestId);
              const result = decision && typeof decision === 'object' ? decision : {};
              if (result.behavior === 'allow') {
                const updatedInput = result.updatedInput && typeof result.updatedInput === 'object' ? result.updatedInput : input;
                sendControlResponse(requestId, { behavior: 'allow', updatedInput });
              } else {
                sendControlResponse(requestId, { behavior: 'deny', message: String(result.message || '用户拒绝了这次操作') });
              }
            });
          return;
        }
        // 其它 control 请求（hook 回调 / 初始化等）一律明确回错，避免 CLI 一直等
        sendControlResponse(requestId, null, `unsupported control request: ${reqSubtype || 'unknown'}`);
        return;
      }
      if (obj.type === 'control_cancel_request') {
        const canceledRequestId = String(obj.request_id || '');
        pendingPermissionIds.delete(canceledRequestId);
        try { onPermissionCancel?.(canceledRequestId); } catch { /* ignore */ }
        return;
      }
      if (obj.type === 'stream_event') {
        const ev = obj.event ?? {};
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          streamText += ev.delta.text ?? '';
          emitDelta(ev.delta.text ?? '');
        }
      } else if (obj.type === 'assistant') {
        const blocks = obj.message?.content;
        if (Array.isArray(blocks)) {
          for (let bi = 0; bi < blocks.length; bi += 1) {
            const block = blocks[bi];
            if (block?.type === 'tool_use' && block.id && !toolSeen.has(block.id)) {
              toolSeen.add(block.id);
              // 有 description 时用模型自己写的短意图当标题，原始命令/路径放进 detail 供悬停查看；
              // 没有 description（例如假 CLI 测试只有 { command: 'ls' }）时回退 describeTool，保持旧断言不变。
              const desc = typeof block.input?.description === 'string' ? block.input.description.trim() : '';
              const label = desc ? clip(desc, 120) : describeTool(block.name, block.input);
              const rawCmd = typeof block.input?.command === 'string'
                ? block.input.command
                : (typeof block.input?.file_path === 'string' ? block.input.file_path : '');
              addActivity({ id: block.id, tool: block.name, label, detail: rawCmd ? clip(rawCmd, 200) : '' });
            }
            if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              const tId = `${obj.message?.id || 'msg'}_x_${bi}`;
              if (!textPartSeen.has(tId)) {
                textPartSeen.add(tId);
                // 只发 part，不动 streamText/emitDelta：正文流式由 text_delta 负责，重复累加会翻倍。
                onPart?.({ type: 'text', id: tId, text: clip(String(block.text), 12000), at: new Date().toISOString() });
              }
            }
            if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
              const tKey = `${obj.message?.id || 'msg'}_t_${bi}`;
              if (!thinkingSeen.has(tKey)) {
                thinkingSeen.add(tKey);
                const cleanThinking = typeof redactSecrets === 'function' ? redactSecrets(block.thinking) : block.thinking;
                onPart?.({ type: 'thinking', id: tKey, text: clip(cleanThinking, 6000), at: new Date().toISOString() });
              }
            }
          }
        }
      } else if (obj.type === 'result') {
        if (obj.session_id) sessionId = obj.session_id;
        if (typeof obj.result === 'string') resultText = obj.result;
        if (obj.is_error) fatalError = resultText || 'Claude Code 返回错误';
        if (obj.usage && typeof obj.usage === 'object') {
          usage = {
            input_tokens: Number(obj.usage.input_tokens ?? 0) || 0,
            output_tokens: Number(obj.usage.output_tokens ?? 0) || 0,
            cache_read_tokens: Number(obj.usage.cache_read_input_tokens ?? 0) || 0,
          };
        }
        if (typeof obj.total_cost_usd === 'number') costUsd = obj.total_cost_usd;
        // 真机实测：host 双向模式下 stdin 必须常开，但 CLI 收到 result 后不会自己退出（它会等下一帧输入），
        // 于是会话永远卡在「在干」。result 到手即收尾：关掉 stdin 让它正常收工，1.5 秒还没退就温和结束进程树。
        if (typeof onPermissionRequest === 'function') {
          try { child?.stdin?.end(); } catch { /* ignore */ }
          const settle = setTimeout(() => {
            if (child && child.exitCode === null) killProcessTree(child);
          }, 1500);
          settle.unref?.();
        }
      }
    };

    const handleOpencode = (obj) => {
      if (obj.sessionID) sessionId = obj.sessionID;
      if (obj.type === 'text') {
        const text = obj.part?.text ?? '';
        if (text) {
          const sep = textParts.length > 0 ? '\n\n' : '';
          textParts.push(text);
          emitDelta(`${sep}${text}`);
        }
      } else if (obj.type === 'tool_use') {
        const part = obj.part ?? {};
        const callId = part.callID || part.id;
        if (callId && !toolSeen.has(callId)) {
          toolSeen.add(callId);
          const label = describeTool(part.tool, part.state?.input ?? {});
          addActivity({ id: callId, tool: part.tool, label, detail: '' });
        }
      } else if (obj.type === 'step_finish') {
        const tokens = obj.part?.tokens;
        if (tokens) {
          usage.input_tokens = (usage.input_tokens ?? 0) + (Number(tokens.input ?? 0) || 0);
          usage.output_tokens = (usage.output_tokens ?? 0) + (Number(tokens.output ?? 0) || 0);
        }
        if (typeof obj.part?.cost === 'number') costUsd += obj.part.cost;
      } else if (obj.type === 'error') {
        const message = obj.error?.message || obj.error?.data?.message || obj.message || 'OpenCode 返回错误';
        fatalError = String(message);
      }
    };

    const handleCodex = (obj) => {
      if (obj.type === 'thread.started' && obj.thread_id) sessionId = obj.thread_id;
      if (obj.type === 'item.started' || obj.type === 'item.completed') {
        const item = obj.item ?? {};
        const done = obj.type === 'item.completed';
        if (item.type === 'agent_message') {
          if (done && item.text) {
            const text = String(item.text);
            if (textParts[textParts.length - 1] !== text) {
              const sep = textParts.length > 0 ? '\n\n' : '';
              textParts.push(text);
              emitDelta(`${sep}${text}`);
            }
          }
        } else if (item.type === 'command_execution') {
          const key = item.id || 'cmd';
          if (!toolSeen.has(key)) {
            toolSeen.add(key);
            addActivity({ id: key, tool: 'command', label: `运行命令 ${clip(item.command ?? '', 90)}` });
          }
        } else if (item.type === 'file_change') {
          const key = item.id || 'file';
          if (!toolSeen.has(key)) {
            toolSeen.add(key);
            const files = Array.isArray(item.changes) ? item.changes.map((change) => baseName(change?.path)).filter(Boolean).join('、') : '';
            addActivity({ id: key, tool: 'file_change', label: `修改 ${files || '文件'}` });
          }
        } else if (item.type === 'mcp_tool_call') {
          const key = item.id || 'mcp';
          if (!toolSeen.has(key)) {
            toolSeen.add(key);
            addActivity({ id: key, tool: 'mcp', label: `调用 ${item.server ?? ''}${item.tool ? `/${item.tool}` : ''}`.trim() });
          }
        } else if (item.type === 'web_search') {
          const key = item.id || 'web';
          if (!toolSeen.has(key)) {
            toolSeen.add(key);
            addActivity({ id: key, tool: 'web_search', label: `联网搜索 ${clip(item.query ?? '', 50)}`.trim() });
          }
        } else if (item.type === 'error' && done) {
          lastItemError = item.message || lastItemError;
        }
      } else if (obj.type === 'turn.completed' && obj.usage) {
        usage = {
          input_tokens: Number(obj.usage.input_tokens ?? 0) || 0,
          output_tokens: Number(obj.usage.output_tokens ?? 0) || 0,
        };
      } else if (obj.type === 'turn.failed') {
        fatalError = obj.error?.message || 'Codex 执行失败';
      } else if (obj.type === 'error') {
        lastItemError = obj.message || lastItemError;
      }
    };

    const handlers = { claude: handleClaude, codex: handleCodex, opencode: handleOpencode };
    const handleLine = (line) => {
      const clean = line.trim();
      if (!clean) return;
      let obj;
      try { obj = JSON.parse(clean); } catch { return; }
      handlers[harness]?.(obj);
    };

    const finalize = (code, spawnError = '') => {
      const rawError = spawnError || fatalError || lastItemError || stderr.slice(-1200);
      if (canceled) {
        const partial = harness === 'claude' ? streamText : textParts.join('\n\n');
        finish({
          ok: false,
          canceled: true,
          text: partial.trim(),
          error: '已停止',
          activities,
          usage,
          session_id: sessionId,
          cost_usd: costUsd,
          duration_ms: Date.now() - startedAt,
        });
        return;
      }
      const text = (harness === 'claude' ? (streamText || resultText) : textParts.join('\n\n')).replace(/\s+$/g, '');
      if (timedOut) {
        finish({ ok: false, canceled: false, text, error: `${meta.label} 超过 10 分钟没有完成，已中止。`, activities, usage, session_id: sessionId, cost_usd: costUsd, duration_ms: Date.now() - startedAt });
        return;
      }
      if (fatalError) {
        finish({ ok: false, canceled: false, text, error: friendlyError(harness, fatalError), activities, usage, session_id: sessionId, cost_usd: costUsd, duration_ms: Date.now() - startedAt });
        return;
      }
      if (code !== 0 && !text) {
        finish({ ok: false, canceled: false, text: '', error: friendlyError(harness, rawError || `退出码 ${code}`), activities, usage, session_id: sessionId, cost_usd: costUsd, duration_ms: Date.now() - startedAt });
        return;
      }
      if (!text) {
        finish({ ok: false, canceled: false, text: '', error: `${meta.label} 没有返回内容`, activities, usage, session_id: sessionId, cost_usd: costUsd, duration_ms: Date.now() - startedAt });
        return;
      }
      finish({
        ok: true,
        canceled: false,
        text,
        error: '',
        activities,
        usage,
        session_id: sessionId,
        cost_usd: costUsd,
        duration_ms: Date.now() - startedAt,
      });
    };

    (async () => {
      const exe = await resolveExecutable(harness);
      if (!exe) {
        finish({ ok: false, canceled: false, text: '', error: `${meta.label} 没有安装或不在 PATH 中。`, activities, usage, session_id: '', duration_ms: Date.now() - startedAt });
        return;
      }
      if (signal?.aborted) {
        canceled = true;
        finalize(0);
        return;
      }
      const rawModel = String(model || claudeModel || process.env.CAPCLOUD_CLAUDE_MODEL || '').trim();
      if (harness === 'claude' && rawModel && !CLAUDE_MODEL_RE.test(rawModel)) {
        finish({
          ok: false,
          canceled: false,
          text: '',
          error: 'Claude 模型名不合法，只允许字母、数字与 . _ -（最多 64 个字符），已拒绝拼入命令行。',
          code: 'CLAUDE_MODEL_INVALID',
          activities,
          usage,
          session_id: '',
          duration_ms: Date.now() - startedAt,
        });
        return;
      }
      const modelName = harness === 'claude' && rawModel ? rawModel : '';
      const rawResume = String(resumeSessionId || '').trim();
      const resumeId = harness === 'claude' && CLAUDE_RESUME_RE.test(rawResume) ? rawResume : '';
      let settingsPath = '';
      let mcpJsonPath = '';
      skillWs = prepareSkillWorkspace(skills);
      const sessionMcps = normalizeSessionMcps(mcpServers);
      const claudeSystemPromptText = buildHarnessSystemPrompt({
        harness: 'claude', chatMode, permission, extraPrompt: systemPrompt, skills: skillWs.entries,
      });
      if (harness === 'claude') {
        try {
          cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-claude-cfg-'));
          settingsPath = path.join(cfgDir, 'settings.json');
          const settings = { disableAllHooks: true };
          if (modelName) {
            settings.env = {
              ANTHROPIC_MODEL: modelName,
              ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
              ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
              ANTHROPIC_DEFAULT_OPUS_MODEL: modelName,
              ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: modelName,
              ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: modelName,
              ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: modelName,
            };
          }
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
          if (sessionMcps.length) {
            const servers = {};
            for (const m of sessionMcps) {
              const key = m.name.replace(/[^A-Za-z0-9._-]+/g, '-') || 'mcp';
              servers[key] = m.transport === 'http'
                ? { type: 'http', url: m.url, ...(Object.keys(m.env).length ? { headers: m.env } : {}) }
                : { type: 'stdio', command: m.command, args: m.args, env: m.env };
            }
            mcpJsonPath = path.join(cfgDir, 'mcp.json');
            fs.writeFileSync(mcpJsonPath, JSON.stringify({ mcpServers: servers }, null, 2), 'utf8');
          }
        } catch (error) {
          finish({
            ok: false,
            canceled: false,
            text: '',
            error: `创建临时 Claude 安全设置失败：${error?.message || error}`,
            code: 'CLAUDE_SETTINGS_FAILED',
            activities,
            usage,
            session_id: '',
            duration_ms: Date.now() - startedAt,
          });
          return;
        }
      }
      const spec = buildCommand(harness, exe, {
        workdir,
        permission,
        prompt,
        settingsPath,
        mcpJsonPath,
        systemPromptText: claudeSystemPromptText,
        resumeSessionId: resumeId,
        model: modelName,
        chatMode,
        hostPermission: harness === 'claude' && typeof onPermissionRequest === 'function',
      });
      if (!spec) {
        finish({ ok: false, canceled: false, text: '', error: '不支持的 Agent 引擎。', activities, usage, session_id: '', duration_ms: Date.now() - startedAt });
        return;
      }
      try {
        child = spawnCommand(spec.command, spec.args, {
          cwd: workdir,
          env: childEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ ok: false, canceled: false, text: '', error: friendlyError(harness, error?.message ?? String(error)), activities, usage, session_id: '', duration_ms: Date.now() - startedAt });
        return;
      }

      child.on('error', (error) => {
        finalize(-1, error?.message ?? String(error));
      });
      // 子进程中途退出后再回写审批结果会产生 EPIPE 异步错误；不接住会直接把整个网关进程带崩
      child.stdin?.on('error', () => { /* 管道已断，close 事件统一收尾 */ });
      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString();
        rawStdoutTail = (rawStdoutTail + text).slice(-2000);
        buffer += text;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      child.on('close', (code) => {
        if (buffer.trim()) {
          for (const line of buffer.split(/\r?\n/)) handleLine(line);
          buffer = '';
        }
        finalize(code ?? -1);
      });

      abortListener = () => {
        canceled = true;
        killProcessTree(child);
      };
      signal?.addEventListener('abort', abortListener, { once: true });
      timeout = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, MAX_TURN_MS);

      try {
        if (spec.stdin) {
          // keepStdinOpen（实时授权通道）：写入首帧后绝不 end，保持管道打开等审批结果回写
          if (spec.keepStdinOpen) child.stdin?.write(spec.stdin, 'utf8');
          else child.stdin?.end(spec.stdin, 'utf8');
        } else if (spec.keepStdinOpen) {
          child.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`, 'utf8');
        } else {
          child.stdin?.end();
        }
      } catch { /* noop */ }
    })();
  });
}