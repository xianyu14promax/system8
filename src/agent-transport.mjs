import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Shared transport helpers for local coding-agent harnesses.
 * Keeps command construction shell-safe and resolves npm .cmd shims to their
 * underlying Node script / native binary where possible (avoids cmd.exe layers
 * that keep the process tree alive after stdin closes).
 */

export const IS_WIN = process.platform === 'win32';
export const HARNESS_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
export const HARNESS_RESUME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function stripAnsi(text) {
  return String(text ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

export function clip(text, max = 120) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export function baseName(filePath) {
  const clean = String(filePath ?? '').trim();
  if (!clean) return '';
  return clean.split(/[\\/]/).filter(Boolean).pop() ?? clean;
}

export function validateModel(harness, raw) {
  const model = String(raw ?? '').trim();
  if (!model) return { ok: true, model: '' };
  if (harness === 'claude') {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(model)) {
      return { ok: false, error: 'Claude 模型名不合法，只允许字母、数字与 . _ -（最多 64 个字符），已拒绝拼入命令行。', code: 'CLAUDE_MODEL_INVALID' };
    }
    return { ok: true, model };
  }
  if (!HARNESS_MODEL_RE.test(model)) {
    return { ok: false, error: '模型名不能包含空格或特殊符号（& 引号 ; 等），已拒绝拼入命令行。', code: 'HARNESS_MODEL_INVALID' };
  }
  return { ok: true, model };
}

export function validateResumeId(harness, raw) {
  const resume = String(raw ?? '').trim();
  if (!resume) return '';
  if (harness === 'claude') return /^[0-9a-zA-Z-]{8,64}$/.test(resume) ? resume : '';
  return HARNESS_RESUME_RE.test(resume) ? resume : '';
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

export function quoteWinArg(arg) {
  const text = String(arg ?? '').replace(/[\r\n]+/g, ' ');
  if (!text) return '""';
  if (!/[\s"&|<>^()%!]/.test(text)) return text;
  // cmd.exe does not understand backslash escaping; duplicate embedded quotes and
  // escape percent so arguments with spaces / quotes survive the batch wrapper.
  return `"${text.replace(/"/g, '""').replace(/%/g, '%%')}"`;
}

export function childEnv(extra = {}) {
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function resolveShim(scriptPath) {
  // A small npm .cmd shim usually has one line invoking node with a relative JS file,
  // or directly an .exe. Resolve that target so Windows does not need cmd.exe.
  try {
    const text = fs.readFileSync(scriptPath, 'utf8');
    const dir = path.dirname(scriptPath);
    const nodeMatch = text.match(/%dp0%\\?([^"\r\n]+?\.(?:[cm]?js))(?=["\s])/i);
    if (nodeMatch) {
      const js = path.resolve(dir, nodeMatch[1].replace(/\\/g, path.sep));
      if (fs.existsSync(js)) return { command: process.execPath, prefix: [js] };
    }
    // Also resolve shims that directly invoke node with an absolute script path (avoids
    // cmd.exe OEM codepage misreading non-ASCII node.exe paths in UTF-8 batch files).
    const absNodeMatch = text.match(/^\s*@?(?:call\s+)?"[^"\r\n]*node(?:\.exe)?"\s+"([^"\r\n]+\.(?:mjs|cjs|js))"/im);
    if (absNodeMatch) {
      const rawJs = absNodeMatch[1].replace(/\//g, path.sep);
      const js = path.isAbsolute(rawJs) ? path.normalize(rawJs) : path.resolve(dir, rawJs);
      if (fs.existsSync(js)) return { command: process.execPath, prefix: [js] };
    }
    const exeMatch = text.match(/%dp0%\\?([^"\r\n]+?\.exe)(?=["\s])/i);
    if (exeMatch) {
      const exe = path.resolve(dir, exeMatch[1].replace(/\\/g, path.sep));
      if (fs.existsSync(exe)) return { command: exe, prefix: [] };
    }
  } catch { /* fall back to cmd wrapper */ }
  return null;
}

export function spawnCommand(command, args = [], options = {}) {
  const { cwd, env, stdio = ['pipe', 'pipe', 'pipe'], useComSpec = true } = options;
  const finalEnv = env || childEnv();
  if (IS_WIN && /\.(cmd|bat)$/i.test(command)) {
    const resolved = resolveShim(command);
    if (resolved) {
      return spawn(resolved.command, [...resolved.prefix, ...args], {
        cwd,
        env: finalEnv,
        shell: false,
        windowsHide: true,
        stdio,
      });
    }
    if (useComSpec) {
      const line = `"${command}" ${args.map(quoteWinArg).join(' ')}`;
      // cmd /s expects the whole command wrapped in one extra pair of quotes when
      // the executable path itself is quoted (otherwise it strips the wrong quote).
      return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
        cwd,
        env: finalEnv,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio,
      });
    }
  }
  return spawn(command, args, { cwd, env: finalEnv, shell: false, windowsHide: true, stdio });
}

export function spawnCapture(command, args, { timeout = 8000, cwd, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCommand(command, args, { cwd, env: env || childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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

export function describeTool(tool, input = {}) {
  if (input && typeof input.__summary === 'string' && input.__summary.trim()) return input.__summary.trim();
  const name = String(tool ?? '');
  const lower = name.toLowerCase();
  const file = baseName(input?.file_path || input?.filePath || input?.path || input?.target_file || '');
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

export function friendlyError(harness, raw) {
  const labels = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', hermes: 'Hermes', openclaw: 'OpenClaw' };
  const label = labels[harness] || harness || 'Agent';
  const text = stripAnsi(raw).replace(/\s+/g, ' ').trim();
  if (/Traceback \(most recent call last\)|ModuleNotFoundError|ImportError|SyntaxError:.*hermes/i.test(text)) {
    return `${label} 启动或运行异常，请检查本机安装与登录状态（详细报错已省略）。`;
  }
  if (/401|unauthorized|missing bearer|not logged in|login required|authentication/i.test(text)) {
    return `${label} 未登录或登录已失效，先在终端完成登录再派活。`;
  }
  if (/ENOENT|not recognized|is not recognized|command not found|找不到/i.test(text)) {
    return `${label} 命令没有找到，请确认已安装并在 PATH 中。`;
  }
  if (/rate.?limit|429|too many requests/i.test(text)) return `${label} 触发了限流，稍后再试。`;
  return text.slice(0, 300) || `${label} 执行失败`;
}

export function linkAbort(signal, handler) {
  if (!signal) return () => {};
  if (signal.aborted) {
    handler();
    return () => {};
  }
  signal.addEventListener('abort', handler, { once: true });
  return () => signal.removeEventListener('abort', handler);
}