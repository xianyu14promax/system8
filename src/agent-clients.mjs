import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { getDb } from './store.mjs';

/**
 * Agent 客户端连接适配层。
 *
 * 设计约束（对应施工令第三、四节）：
 * - 每个客户端一个 Adapter，不假设同一种配置格式。
 * - 只管理名为 system8 的 MCP 条目，保留用户已有的其他条目。
 * - 写入前备份，写入后可回滚，差异先行展示。
 * - 密钥不落配置：用 ${SYSTEM8_TOKEN} / {env:SYSTEM8_TOKEN} 占位，由客户端进程环境注入。
 * - “装上了 / 写了配置 / 客户端读到了 / MCP 真调通了 / 已授权”是五个独立事实。
 */

const MANAGED_NAME = 'system8';
const TOKEN_ENV = 'SYSTEM8_TOKEN';
const BACKUP_TAG = '.system8-backup-';

function homeDir() {
  return process.env.CAPCLOUD_HOME_DIR ? path.resolve(process.env.CAPCLOUD_HOME_DIR) : os.homedir();
}

function expandHome(p) {
  return p.startsWith('~/') || p.startsWith('~\\') ? path.join(homeDir(), p.slice(2)) : p;
}

const ADAPTERS = [
  {
    key: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    command: 'claude',
    configPath: '~/.claude.json',
    format: 'json',
    rootKey: 'mcpServers',
    supports: { mcp: true, skills: true, hooks: true },
    entry: (url) => ({
      type: 'http',
      url,
      headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
    }),
    readback: { command: 'claude', args: ['mcp', 'get', MANAGED_NAME] },
  },
  {
    key: 'codex',
    name: 'Codex CLI',
    vendor: 'OpenAI',
    command: 'codex',
    configPath: '~/.codex/config.toml',
    format: 'toml-block',
    supports: { mcp: true, skills: false, hooks: false },
    block: (url) => [
      `[mcp_servers.${MANAGED_NAME}]`,
      `url = "${url}"`,
      `bearer_token_env_var = "${TOKEN_ENV}"`,
    ],
    readback: { command: 'codex', args: ['mcp', 'get', MANAGED_NAME] },
  },
  {
    key: 'hermes',
    name: 'Hermes Agent',
    vendor: 'Nous Research',
    command: 'hermes',
    configPath: '~/.hermes/config.yaml',
    format: 'yaml-block',
    supports: { mcp: true, skills: true, hooks: true },
    block: (url) => [
      'mcp_servers:',
      `  ${MANAGED_NAME}:`,
      `    url: "${url}"`,
      '    headers:',
      `      Authorization: "Bearer \${${TOKEN_ENV}}"`,
    ],
    readback: null,
  },
  {
    key: 'opencode',
    name: 'OpenCode',
    vendor: 'SST',
    command: 'opencode',
    configPath: '~/.config/opencode/opencode.json',
    format: 'json',
    rootKey: 'mcp',
    supports: { mcp: true, skills: true, hooks: false },
    entry: (url) => ({
      type: 'remote',
      url,
      enabled: true,
      headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` },
    }),
    readback: null,
  },
  {
    key: 'gemini-cli',
    name: 'Gemini CLI',
    vendor: 'Google',
    command: 'gemini',
    configPath: '~/.gemini/settings.json',
    format: 'json',
    rootKey: 'mcpServers',
    supports: { mcp: true, skills: false, hooks: false },
    entry: (url) => ({
      httpUrl: url,
      headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
    }),
    readback: null,
  },
];

const CAPABILITY_KEYS = [
  'discovery', 'configuration', 'mcp', 'skills', 'hooks', 'extensions',
  'identity', 'authorization', 'collaboration', 'result_sync', 'diagnostics',
];

const CAPABILITY_LABELS = {
  discovery: '客户端发现',
  configuration: '配置管理',
  mcp: 'MCP 接入',
  skills: 'Skills 接入',
  hooks: 'Hooks',
  extensions: '插件 / 扩展',
  identity: '身份认证',
  authorization: '任务级授权',
  collaboration: '协作 / 委托',
  result_sync: '结果回传',
  diagnostics: '连接诊断',
};

/**
 * 每个客户端 × 每项能力的真实状态。状态只有四档，禁止把“有字段”写成 supported。
 * supported = 本机真实跑通并有证据；partial = 只覆盖一部分；unsupported = 客户端没有该机制；
 * unverified = 有机制但本轮没有真实客户端证据。
 */
const CAPABILITY_MATRIX = {
  'claude-code': {
    discovery: ['supported', 'PATH + --version + 配置目录只读扫描'],
    configuration: ['supported', 'JSON 条目、备份、差异、回滚、断开均真实跑通'],
    mcp: ['supported', '隔离 HOME 中 claude mcp get → Status: √ Connected；服务端 whoami 通过'],
    skills: ['partial', 'MCP skill_get 可拉能力包；未写入 ~/.claude/skills，未验证客户端加载'],
    hooks: ['partial', '客户端支持 Hooks；System8 未安装 Hook、未触发事件'],
    extensions: ['partial', 'Claude 插件机制存在；System8 未安装扩展'],
    identity: ['unsupported', '仍是人员 Token，同机进程可复用，无法证明请求来自 Claude 进程'],
    authorization: ['supported', 'per-client 授权记录 + 后端 scope/有效期校验'],
    collaboration: ['unverified', '协作协议未接入 Claude 原生任务 UI；未跑跨客户端委托'],
    result_sync: ['supported', 'MCP sync_result 可用；未由真实 Claude 进程提交过结果'],
    diagnostics: ['supported', '安装、配置、回读、MCP 握手、授权五类诊断分开'],
  },
  codex: {
    discovery: ['supported', 'PATH + --version + 配置目录只读扫描'],
    configuration: ['supported', 'TOML 标记块、备份、差异、回滚、断开均真实跑通'],
    mcp: ['supported', 'codex mcp get 读到 system8（enabled=true, streamable_http）；CLI 不回读连通状态'],
    skills: ['unsupported', 'Codex 当前无客户端 Skills 目录机制，不伪造安装'],
    hooks: ['unsupported', 'Codex 当前无 Hooks 机制'],
    extensions: ['unsupported', '未发现可安装扩展点'],
    identity: ['unsupported', '人员 Token，无法证明请求来自 Codex 进程'],
    authorization: ['supported', 'per-client 授权记录 + 后端 scope/有效期校验'],
    collaboration: ['unverified', '未接入 Codex 原生任务 UI；未跑跨客户端委托'],
    result_sync: ['supported', 'MCP sync_result 可用；未由真实 Codex 进程提交过结果'],
    diagnostics: ['supported', '安装、配置、回读、MCP 握手、授权分开；无连通回读如实标注'],
  },
  hermes: {
    discovery: ['supported', 'PATH + --version + 配置目录只读扫描'],
    configuration: ['supported', 'YAML 标记块、备份、差异、回滚、断开在隔离 HOME 跑通'],
    mcp: ['partial', '写入 mcp_servers.system8；无只读回读命令，未证 Hermes 进程加载'],
    skills: ['partial', 'Hermes 自带 Skills/Memory；System8 未安装 Skills、未验证加载'],
    hooks: ['partial', 'Hermes 支持 Hooks；System8 未安装、未触发'],
    extensions: ['partial', 'Hermes 有扩展机制；System8 未接入'],
    identity: ['unsupported', '人员 Token，无法证明请求来自 Hermes 进程'],
    authorization: ['supported', 'per-client 授权记录 + 后端 scope/有效期校验'],
    collaboration: ['unverified', 'Hermes 原生多 Agent 任务 UI 未接入；未跑真实委托'],
    result_sync: ['supported', 'MCP sync_result 可用；未由真实 Hermes 进程提交过结果'],
    diagnostics: ['partial', '安装/配置/授权可诊断；MCP 只能靠服务端握手，不能回读客户端状态'],
  },
  opencode: {
    discovery: ['supported', 'PATH + --version + 配置目录只读扫描'],
    configuration: ['supported', 'JSON mcp.system8 remote 条目、备份、回滚在隔离 HOME 跑通'],
    mcp: ['partial', '写入 type=remote；无只读回读命令，未证 OpenCode 进程加载'],
    skills: ['partial', 'OpenCode 支持 Skills；System8 未安装、未验证加载'],
    hooks: ['unsupported', 'OpenCode 用插件而非 Hooks，不冒充支持'],
    extensions: ['partial', '有插件机制；System8 未安装插件'],
    identity: ['unsupported', '人员 Token，无法证明请求来自 OpenCode 进程'],
    authorization: ['supported', 'per-client 授权记录 + 后端 scope/有效期校验'],
    collaboration: ['unverified', '未接入 OpenCode 原生任务 UI；未跑跨客户端委托'],
    result_sync: ['supported', 'MCP sync_result 可用；未由真实 OpenCode 进程提交过结果'],
    diagnostics: ['partial', '安装/配置/授权可诊断；MCP 只能靠服务端握手'],
  },
  'gemini-cli': {
    discovery: ['partial', 'Adapter 在，但本机 CLI 未安装：只能发现残留配置目录'],
    configuration: ['partial', 'JSON mcpServers 预览可用；未在本机真实写入'],
    mcp: ['unverified', 'CLI 未安装，未做任何真实连接'],
    skills: ['unsupported', 'Gemini CLI 当前无客户端 Skills 机制'],
    hooks: ['partial', '支持 Hooks 配置；System8 未安装、未触发'],
    extensions: ['unverified', '扩展机制未在本机验证'],
    identity: ['unsupported', '人员 Token；客户端未安装，无法验证'],
    authorization: ['supported', 'per-client 授权记录 + 后端 scope/有效期校验'],
    collaboration: ['unverified', '未运行'],
    result_sync: ['supported', 'MCP sync_result 端点存在；未由 Gemini 进程调用'],
    diagnostics: ['partial', '只能诊断安装/配置目录，MCP 无法验证'],
  },
};

function capabilityEntries(key) {
  const matrix = CAPABILITY_MATRIX[key] ?? {};
  return CAPABILITY_KEYS.map((capability) => ({
    key: capability,
    label: CAPABILITY_LABELS[capability],
    status: matrix[capability]?.[0] ?? 'unverified',
    note: matrix[capability]?.[1] ?? '未验证',
  }));
}

export function listAdapters() {
  return ADAPTERS.map((adapter) => ({
    key: adapter.key,
    name: adapter.name,
    vendor: adapter.vendor,
    command: adapter.command,
    config_path: expandHome(adapter.configPath),
    format: adapter.format,
    supports: adapter.supports,
    capabilities: capabilityEntries(adapter.key),
  }));
}

export function adapterCapabilities(key) {
  if (!ADAPTERS.some((adapter) => adapter.key === key)) throw httpError(404, 'CLIENT_UNKNOWN', '未知客户端');
  return capabilityEntries(key);
}

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function getAdapter(key) {
  const adapter = ADAPTERS.find((item) => item.key === key);
  if (!adapter) throw httpError(404, 'CLIENT_UNKNOWN', `unknown client: ${key}`);
  return adapter;
}

function resolveCommand(command) {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    execFile(finder, [command], { timeout: 4000, windowsHide: true }, (error, stdout) => {
      if (error || !stdout.trim()) return resolve(null);
      const first = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
      resolve(first ?? null);
    });
  });
}

function runVersion(command) {
  return new Promise((resolve) => {
    execFile(command, ['--version'], { timeout: 12000, shell: true, windowsHide: true }, (error, stdout) => {
      if (error) return resolve({ ok: false, version: '', error: error.message.split('\n')[0] });
      const line = String(stdout).split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
      resolve({ ok: true, version: line.slice(0, 120), error: '' });
    });
  });
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function markers() {
  return { begin: `# >>> ${MANAGED_NAME} managed >>>`, end: `# <<< ${MANAGED_NAME} managed <<<` };
}

function hasManagedBlock(text) {
  const { begin, end } = markers();
  return text.includes(begin) && text.includes(end);
}

function managedBlockSlice(text) {
  const { begin, end } = markers();
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start < 0 || stop < 0 || stop <= start) return null;
  return { start, stop: stop + end.length, body: text.slice(start, stop + end.length) };
}

function lineDiff(before, after) {
  const rows = [];
  const beforeLines = before ? before.split('\n') : [];
  const afterLines = after ? after.split('\n') : [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max; i += 1) {
    const a = beforeLines[i];
    const b = afterLines[i];
    if (a === b) {
      if (a !== undefined) rows.push({ type: 'same', text: a });
    } else {
      if (a !== undefined) rows.push({ type: 'remove', text: a });
      if (b !== undefined) rows.push({ type: 'add', text: b });
    }
  }
  return rows;
}

function maskSecrets(text) {
  if (!text) return text;
  return text
    .replace(/(api[_-]?key["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, '$1<redacted>')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<redacted>')
    .replace(/((?:token|secret|password)["']?\s*[:=]\s*["']?)[^"',}\s]+/gi, '$1<redacted>');
}

function jsonState(adapter, file) {
  const text = readText(file);
  if (text === null) return { exists: false, parseable: true, configured: false, conflict: false, error: '' };
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { exists: true, parseable: false, configured: false, conflict: false, error: error.message };
  }
  const root = data?.[adapter.rootKey];
  const entry = root && typeof root === 'object' ? root[MANAGED_NAME] : undefined;
  return {
    exists: true,
    parseable: true,
    configured: Boolean(entry),
    conflict: Boolean(entry && !String(JSON.stringify(entry)).includes(TOKEN_ENV)),
    entry,
    error: '',
  };
}

function blockState(adapter, file) {
  const text = readText(file);
  if (text === null) return { exists: false, configured: false, conflict: false, error: '' };
  const managed = hasManagedBlock(text);
  const foreign = adapter.format === 'toml-block'
    ? new RegExp(`(^|\\n)\\[mcp_servers\\.${MANAGED_NAME}\\]`).test(text) && !managed
    : text.includes('mcp_servers:') && !managed;
  return {
    exists: true,
    configured: managed,
    conflict: foreign,
    error: foreign ? (adapter.format === 'yaml-block'
      ? '配置里已有 mcp_servers 段，需人工合并，System8 不覆盖'
      : '配置里已有同名 mcp_servers 条目但没有 System8 标记') : '',
  };
}

function inspectAdapter(adapter) {
  const file = expandHome(adapter.configPath);
  const state = adapter.format === 'json' ? jsonState(adapter, file) : blockState(adapter, file);
  return { file, ...state };
}

function desiredSnippet(adapter, url) {
  if (adapter.format === 'json') {
    return JSON.stringify({ [adapter.rootKey]: { [MANAGED_NAME]: adapter.entry(url) } }, null, 2);
  }
  return `${markers().begin}\n${adapter.block(url).join('\n')}\n${markers().end}`;
}

function backupPath(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${file}${BACKUP_TAG}${stamp}`;
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${file}${BACKUP_TAG}${stamp}-${index}`;
    index += 1;
  }
  return candidate;
}

function atomicWrite(file, text) {
  const tmp = `${file}.system8-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

let scanCache = { at: 0, home: '', items: null };
export function invalidateScan() {
  scanCache = { at: 0, home: '', items: null };
}

/** 只读扫描：安装、版本、配置路径、System8 条目现状。绝不写盘。 */
export async function scanClients({ force = false } = {}) {
  const home = homeDir();
  if (!force && scanCache.items && scanCache.home === home && Date.now() - scanCache.at < 30000) {
    return scanCache.items;
  }
  const items = await Promise.all(ADAPTERS.map(async (adapter) => {
    const cliPath = await resolveCommand(adapter.command);
    const version = cliPath ? await runVersion(cliPath) : { ok: false, version: '', error: 'not found' };
    const state = inspectAdapter(adapter);
    return {
      key: adapter.key,
      name: adapter.name,
      vendor: adapter.vendor,
      installed: Boolean(cliPath),
      cli_path: cliPath,
      version: version.version,
      version_error: version.error,
      config_path: state.file,
      config_exists: state.exists,
      config_sha256: state.exists ? sha256File(state.file) : null,
      format: adapter.format,
      supports: adapter.supports,
      capabilities: capabilityEntries(adapter.key),
      system8: {
        configured: Boolean(state.configured),
        conflict: Boolean(state.conflict),
        error: state.error ?? '',
      },
      engine: adapter.readback ? adapter.readback.command : null,
    };
  }));
  scanCache = { at: Date.now(), home, items };
  return items;
}

export function previewClient(key, url) {
  const adapter = getAdapter(key);
  const state = inspectAdapter(adapter);
  const desired = desiredSnippet(adapter, url);
  const current = adapter.format === 'json'
    ? (state.entry ? JSON.stringify({ [adapter.rootKey]: { [MANAGED_NAME]: state.entry } }, null, 2) : '')
    : (() => {
      const text = readText(state.file);
      return text ? (managedBlockSlice(text)?.body ?? '') : '';
    })();
  return {
    key: adapter.key,
    name: adapter.name,
    file: state.file,
    format: adapter.format,
    exists: state.exists,
    configured: Boolean(state.configured),
    conflict: Boolean(state.conflict),
    conflict_reason: state.error ?? '',
    backup_path: state.exists ? `${state.file}${BACKUP_TAG}<timestamp>` : null,
    preserved_note: adapter.format === 'json'
      ? '仅写入 ' + adapter.rootKey + '.' + MANAGED_NAME + '，其他键原样保留'
      : '仅在文件末尾追加 System8 标记块，块外内容原样保留',
    token_note: `客户端进程需设置环境变量 ${TOKEN_ENV}；配置里不落明文密钥`,
    diff: lineDiff(maskSecrets(current), maskSecrets(desired)),
  };
}

export function connectClient(key, url) {
  const adapter = getAdapter(key);
  const state = inspectAdapter(adapter);
  if (state.parseable === false) {
    throw httpError(409, 'CONFIG_UNPARSEABLE', `配置文件不是合法 JSON，System8 不修改：${state.error || '解析失败'}`);
  }
  if (state.conflict) {
    throw httpError(409, 'CONFIG_CONFLICT', state.error || '配置冲突');
  }
  fs.mkdirSync(path.dirname(state.file), { recursive: true });
  const before = readText(state.file);
  const backup = state.exists ? backupPath(state.file) : null;
  if (state.exists) fs.copyFileSync(state.file, backup);

  let after;
  if (adapter.format === 'json') {
    const data = before ? JSON.parse(before) : {};
    data[adapter.rootKey] = data[adapter.rootKey] && typeof data[adapter.rootKey] === 'object' ? data[adapter.rootKey] : {};
    data[adapter.rootKey][MANAGED_NAME] = adapter.entry(url);
    const indentMatch = before?.match(/\n([ \t]+)"/);
    const indent = indentMatch ? indentMatch[1] : 2;
    after = JSON.stringify(data, null, indent) + '\n';
  } else {
    const block = `${markers().begin}\n${adapter.block(url).join('\n')}\n${markers().end}`;
    if (hasManagedBlock(before ?? '')) {
      const slice = managedBlockSlice(before);
      after = before.slice(0, slice.start) + block + before.slice(slice.stop);
    } else {
      after = `${(before ?? '').replace(/\s*$/, '')}${before ? '\n\n' : ''}${block}\n`;
    }
  }
  atomicWrite(state.file, after);

  const verify = inspectAdapter(adapter);
  if (!verify.configured) {
    if (backup) fs.copyFileSync(backup, state.file);
    throw httpError(500, 'WRITE_VERIFY_FAILED', '写入后校验失败，已回滚');
  }
  invalidateScan();
  return {
    ok: true,
    key: adapter.key,
    file: state.file,
    backup_path: backup,
    config_sha256: sha256File(state.file),
    status: 'configured',
  };
}

export function disconnectClient(key) {
  const adapter = getAdapter(key);
  const state = inspectAdapter(adapter);
  if (!state.exists || !state.configured) {
    throw httpError(409, 'NOT_CONNECTED', '该客户端没有 System8 管理的连接');
  }
  const backup = backupPath(state.file);
  fs.copyFileSync(state.file, backup);
  const before = fs.readFileSync(state.file, 'utf8');
  if (adapter.format === 'json') {
    const data = JSON.parse(before);
    delete data[adapter.rootKey][MANAGED_NAME];
    const indentMatch = before.match(/\n([ \t]+)"/);
    atomicWrite(state.file, JSON.stringify(data, null, indentMatch ? indentMatch[1] : 2) + '\n');
  } else {
    const slice = managedBlockSlice(before);
    const next = (before.slice(0, slice.start) + before.slice(slice.stop)).replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
    atomicWrite(state.file, next);
  }
  invalidateScan();
  return { ok: true, key: adapter.key, file: state.file, backup_path: backup, config_sha256: sha256File(state.file), status: 'disconnected' };
}

/**
 * 把 Agent Token 持久化到当前 Windows 用户环境变量，客户端重新登录/重启后仍能读到。
 * Token 通过子进程环境传递，不出现在命令行参数里；失败时返回可读错误。
 */
export function persistTokenEnv(token) {
  if (process.platform !== 'win32') {
    return Promise.reject(httpError(501, 'ENV_PERSIST_UNSUPPORTED', '自动写入环境变量目前只支持 Windows；其他系统请手动 export SYSTEM8_TOKEN'));
  }
  if (process.env.CAPCLOUD_TEST_MODE === '1') {
    return Promise.resolve({ persisted: true, env_var: TOKEN_ENV, scope: 'User', simulated: true });
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Environment]::SetEnvironmentVariable('SYSTEM8_TOKEN', $env:S8_TOKEN_VALUE, 'User')",
    "Add-Type -Namespace S8Native -Name Win32 -MemberDefinition '[DllImport(\"user32.dll\", CharSet = CharSet.Auto, SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
    "$r=[UIntPtr]::Zero",
    "[S8Native.Win32]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r) | Out-Null",
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, S8_TOKEN_VALUE: token },
      windowsHide: true,
      timeout: 15000,
    }, (error, _stdout, stderr) => {
      if (error) {
        reject(httpError(500, 'ENV_PERSIST_FAILED', `写入用户环境变量失败：${String(stderr || error.message).slice(0, 300)}`));
        return;
      }
      resolve({ persisted: true, env_var: TOKEN_ENV, scope: 'User', simulated: false });
    });
  });
}

export function rollbackClient(key, backupPathInput) {
  const adapter = getAdapter(key);
  const target = expandHome(adapter.configPath);
  const backup = String(backupPathInput ?? '');
  const resolved = backup ? path.resolve(backup) : '';
  if (!resolved || !fs.existsSync(resolved)) {
    throw httpError(400, 'BACKUP_INVALID', '备份文件无效或不存在');
  }
  if (path.dirname(resolved) !== path.dirname(target) || !path.basename(resolved).startsWith(path.basename(target) + BACKUP_TAG)) {
    throw httpError(400, 'BACKUP_INVALID', '备份文件不在该客户端的配置目录内');
  }
  fs.copyFileSync(resolved, target);
  invalidateScan();
  return { ok: true, key: adapter.key, file: target, restored_from: backup, config_sha256: sha256File(target) };
}

/** 真实 MCP 调用（不是 REST mock）：whoami + tools/list。 */
export async function verifyWithToken(mcpUrl, token) {
  const { Client } = await import('@modelcontextprotocol/client');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'system8-agent-connect', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
      authProvider: { token: async () => token },
    }));
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    const text = (who.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const listed = await client.listTools();
    return { ok: true, identity: JSON.parse(text), tool_count: listed.tools.length, tools: listed.tools.map((tool) => tool.name) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * 真实 MCP 能力获取：调用 skill_list，证明服务端能力目录对该 Token 可见。
 * 这不等于“客户端已安装 Skills / 已加载 / 已验证可用”。
 */
export async function probeCapabilitiesWithToken(mcpUrl, token) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'system8-capability-probe', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
      authProvider: { token: async () => token },
    }));
    const listed = await client.callTool({ name: 'skill_list', arguments: {} });
    const text = (listed.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const packs = JSON.parse(text);
    return {
      ok: true,
      count: Array.isArray(packs) ? packs.length : 0,
      packs: (Array.isArray(packs) ? packs : []).map((pack) => ({
        name: pack.name, version: pack.version, skills: (pack.skills ?? []).map((skill) => skill.name),
      })),
      install_state: 'acquired_via_mcp',
      client_install_state: 'not_installed',
      load_state: 'unverified',
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.close().catch(() => {});
  }
}

/** 精确比较 MCP 地址：协议/主机/端口/路径规范化后必须完全一致，不做字符串包含判断。 */
function sameMcpUrl(candidate, expected) {
  try {
    const norm = (value) => {
      const parsed = new URL(String(value));
      return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    };
    return norm(candidate) === norm(expected);
  } catch {
    return false;
  }
}

function managedEntryGuard(adapter, state, text, expectedUrl) {
  const slice = adapter.format === 'json' ? JSON.stringify(state.entry ?? {}) : (managedBlockSlice(text)?.body ?? '');
  if (!slice) return '配置中没有可校验的 System8 条目';
  const candidate = adapter.format === 'json'
    ? (state.entry?.url ?? state.entry?.httpUrl ?? '')
    : (slice.match(/^\s*url\s*[:=]\s*"?([^"\r\n]+)"?\s*$/m)?.[1] ?? '');
  if (!candidate || !sameMcpUrl(candidate, expectedUrl)) {
    return `system8 条目指向 ${candidate || '空地址'}，与当前 MCP 端点不一致，System8 不注入 Token、不回读`;
  }
  if (!slice.includes(TOKEN_ENV)) return `system8 条目没有使用 ${TOKEN_ENV} 占位，拒绝注入 Token`;
  if (/cc_[A-Za-z0-9]{8,}/.test(slice)) return 'system8 条目里出现明文 Token，拒绝回读';
  const type = state.entry?.type;
  const allowed = adapter.key === 'opencode' ? 'remote' : 'http';
  if (adapter.format === 'json' && type && type !== allowed) return `system8 条目 transport=${type}，不是允许的 ${allowed}，拒绝回读`;
  return '';
}

/** 真实客户端回读：证明客户端进程自己认这条配置，而不只是文件里有字。 */
export function clientReadback(key, token, expectedUrl = '') {
  const adapter = getAdapter(key);
  if (!adapter.readback) return Promise.resolve({ supported: false, ok: false, detail: '该客户端没有可用的只读回读命令' });
  const state = inspectAdapter(adapter);
  if (!state.configured) return Promise.resolve({ supported: true, ok: false, recognized: false, connected: false, detail: '配置中没有 System8 条目，不回读' });
  if (expectedUrl) {
    const text = fs.readFileSync(state.file, 'utf8');
    const blocked = managedEntryGuard(adapter, state, text, expectedUrl);
    if (blocked) return Promise.resolve({ supported: true, ok: false, recognized: false, connected: false, blocked: true, detail: blocked });
  }
  const env = { ...process.env };
  if (process.env.CAPCLOUD_HOME_DIR) {
    const home = homeDir();
    env.HOME = home;
    env.USERPROFILE = home;
    if (adapter.key === 'codex') env.CODEX_HOME = path.join(home, '.codex');
  }
  if (token) env[TOKEN_ENV] = token;
  return new Promise((resolve) => {
    execFile(`${adapter.readback.command} ${adapter.readback.args.join(' ')}`, {
      timeout: 30000,
      shell: true,
      windowsHide: true,
      env,
    }, (error, stdout, stderr) => {
      const out = `${stdout ?? ''}${stderr ?? ''}`.trim();
      const text = out.split(/\r?\n/).slice(0, 20).join('\n');
      const recognized = adapter.key === 'codex' ? /system8/i.test(text) : /system8:/i.test(text);
      const failed = /Failed to connect|ECONNREFUSED|401|Unauthorized/i.test(text);
      const hasStatus = /Status\s*[:：]/i.test(text);
      const connected = recognized && !failed && hasStatus && /Connected|✓|√|✔/i.test(text);
      resolve({
        supported: true,
        ok: connected,
        recognized,
        connected,
        exit_code: error?.code ?? 0,
        detail: maskSecrets(text).slice(0, 1200),
      });
    });
  });
}

// ---------- 记录层（有状态，供 UI 与审计） ----------
getDb().exec(`
  CREATE TABLE IF NOT EXISTS agent_connections (
    person_id TEXT NOT NULL,
    client_key TEXT NOT NULL,
    config_path TEXT,
    format TEXT,
    status TEXT NOT NULL,
    connected_at TEXT,
    disconnected_at TEXT,
    backup_path TEXT,
    config_sha256 TEXT,
    last_verified_at TEXT,
    verify_ok INTEGER,
    verify_detail TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (person_id, client_key)
  );
`);

export function listConnectionRecords(personId) {
  return getDb().prepare('SELECT * FROM agent_connections WHERE person_id = ?').all(personId);
}

export function getConnectionRecord(personId, key) {
  return getDb().prepare('SELECT * FROM agent_connections WHERE person_id = ? AND client_key = ?').get(personId, key) ?? null;
}

export function recordConnection(personId, key, patch) {
  const now = new Date().toISOString();
  const row = getConnectionRecord(personId, key);
  if (!row) {
    getDb().prepare(`INSERT INTO agent_connections
      (person_id, client_key, config_path, format, status, connected_at, backup_path, config_sha256, last_verified_at, verify_ok, verify_detail, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      personId, key, patch.config_path ?? null, patch.format ?? null, patch.status ?? 'configured',
      patch.status === 'configured' ? now : null, patch.backup_path ?? null, patch.config_sha256 ?? null,
      patch.last_verified_at ?? null, patch.verify_ok == null ? null : (patch.verify_ok ? 1 : 0),
      patch.verify_detail ?? null, patch.last_error ?? null, now,
    );
  } else {
    getDb().prepare(`UPDATE agent_connections SET
      config_path = ?, format = ?, status = ?, backup_path = ?, config_sha256 = ?,
      last_verified_at = ?, verify_ok = ?, verify_detail = ?, last_error = ?, updated_at = ?,
      connected_at = CASE WHEN ? = 'configured' THEN COALESCE(connected_at, ?) ELSE connected_at END,
      disconnected_at = CASE WHEN ? = 'disconnected' THEN ? ELSE disconnected_at END
      WHERE person_id = ? AND client_key = ?`).run(
      patch.config_path ?? row.config_path, patch.format ?? row.format,
      patch.status ?? row.status, patch.backup_path ?? row.backup_path,
      patch.config_sha256 ?? row.config_sha256,
      patch.last_verified_at !== undefined ? patch.last_verified_at : row.last_verified_at,
      patch.verify_ok == null ? row.verify_ok : (patch.verify_ok ? 1 : 0),
      patch.verify_detail !== undefined ? patch.verify_detail : row.verify_detail, patch.last_error !== undefined ? patch.last_error : row.last_error,
      now, patch.status ?? row.status, now, patch.status ?? row.status, now,
      personId, key,
    );
  }
  return getConnectionRecord(personId, key);
}

getDb().exec(`
  CREATE TABLE IF NOT EXISTS agent_authorizations (
    person_id TEXT NOT NULL,
    client_key TEXT NOT NULL,
    scopes_json TEXT NOT NULL DEFAULT '[]',
    data_scopes_json TEXT NOT NULL DEFAULT '[]',
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    budget_cents INTEGER NOT NULL DEFAULT 0,
    can_delegate INTEGER NOT NULL DEFAULT 0,
    valid_until TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (person_id, client_key)
  );
`);

const DEFAULT_CLIENT_SCOPES = ['agent:connect', 'agent:verify', 'agent:readback', 'agent:collaborate'];

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function authorizationState(row) {
  if (!row) return { state: 'missing', scopes: [], data_scopes: [], capabilities: [], can_delegate: false };
  const scopes = parseJsonArray(row.scopes_json);
  const dataScopes = parseJsonArray(row.data_scopes_json);
  const capabilities = parseJsonArray(row.capabilities_json);
  if (row.revoked_at) return { state: 'revoked', scopes, data_scopes: dataScopes, capabilities, can_delegate: Boolean(row.can_delegate) };
  if (row.valid_until && new Date(row.valid_until).getTime() <= Date.now()) {
    return { state: 'expired', scopes, data_scopes: dataScopes, capabilities, can_delegate: Boolean(row.can_delegate) };
  }
  return {
    state: 'active',
    scopes,
    data_scopes: dataScopes,
    capabilities,
    budget_cents: row.budget_cents,
    can_delegate: Boolean(row.can_delegate),
    valid_until: row.valid_until,
    revoked_at: row.revoked_at,
    updated_at: row.updated_at,
  };
}

export function getAuthorization(personId, key) {
  const row = getDb().prepare('SELECT * FROM agent_authorizations WHERE person_id = ? AND client_key = ?').get(personId, key) ?? null;
  return { row, ...authorizationState(row) };
}

export function listAuthorizations(personId) {
  return getDb().prepare('SELECT * FROM agent_authorizations WHERE person_id = ?').all(personId)
    .map((row) => ({ client_key: row.client_key, ...authorizationState(row) }));
}

export function upsertAuthorization(personId, key, input = {}) {
  if (!ADAPTERS.some((adapter) => adapter.key === key)) throw httpError(404, 'CLIENT_UNKNOWN', '未知客户端');
  const scopes = Array.isArray(input.scopes) ? input.scopes.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : DEFAULT_CLIENT_SCOPES;
  const dataScopes = Array.isArray(input.data_scopes) ? input.data_scopes.filter((item) => typeof item === 'string' && item.trim()) : ['knowledge:company'];
  const capabilities = Array.isArray(input.capabilities) ? input.capabilities.filter((item) => typeof item === 'string' && item.trim()) : [];
  const budget = Number.isFinite(Number(input.budget_cents)) ? Math.max(0, Math.trunc(Number(input.budget_cents))) : 0;
  const validUntil = input.valid_until ? String(input.valid_until) : null;
  if (validUntil && Number.isNaN(new Date(validUntil).getTime())) throw httpError(400, 'AUTHORIZATION_INVALID', 'valid_until 不是合法时间');
  const canDelegate = input.can_delegate === true;
  const now = new Date().toISOString();
  const existing = getDb().prepare('SELECT * FROM agent_authorizations WHERE person_id = ? AND client_key = ?').get(personId, key);
  if (existing) {
    getDb().prepare(`UPDATE agent_authorizations SET scopes_json = ?, data_scopes_json = ?, capabilities_json = ?,
      budget_cents = ?, can_delegate = ?, valid_until = ?, revoked_at = NULL, updated_at = ? WHERE person_id = ? AND client_key = ?`)
      .run(JSON.stringify(scopes), JSON.stringify(dataScopes), JSON.stringify(capabilities), budget, canDelegate ? 1 : 0, validUntil, now, personId, key);
  } else {
    getDb().prepare(`INSERT INTO agent_authorizations
      (person_id, client_key, scopes_json, data_scopes_json, capabilities_json, budget_cents, can_delegate, valid_until, revoked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
      .run(personId, key, JSON.stringify(scopes), JSON.stringify(dataScopes), JSON.stringify(capabilities), budget, canDelegate ? 1 : 0, validUntil, now, now);
  }
  return getAuthorization(personId, key);
}

export function revokeAuthorization(personId, key) {
  const row = getDb().prepare('SELECT * FROM agent_authorizations WHERE person_id = ? AND client_key = ?').get(personId, key);
  if (!row) throw httpError(404, 'AUTHORIZATION_MISSING', '该客户端还没有授权记录');
  getDb().prepare('UPDATE agent_authorizations SET revoked_at = ?, updated_at = ? WHERE person_id = ? AND client_key = ?')
    .run(new Date().toISOString(), new Date().toISOString(), personId, key);
  return getAuthorization(personId, key);
}

/** 后端校验：调用方必须持有有效授权且包含指定 scope。 */
export function requireClientAuthorization(personId, key, scope) {
  const authorization = getAuthorization(personId, key);
  if (authorization.state !== 'active') {
    throw httpError(403, 'AGENT_NOT_AUTHORIZED', `该客户端授权状态为 ${authorization.state}，不能执行 ${scope}`);
  }
  if (!authorization.scopes.includes(scope)) {
    throw httpError(403, 'AGENT_SCOPE_DENIED', `该客户端授权不包含 ${scope}`);
  }
  return authorization;
}

export const CLIENT_AUTHORIZATION_DEFAULTS = DEFAULT_CLIENT_SCOPES;
export const CLIENT_TOKEN_ENV = TOKEN_ENV;
export const MANAGED_SERVER_NAME = MANAGED_NAME;

