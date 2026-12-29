import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, '..');
const ROOT = path.resolve(WEB, '..');
const DATA = path.join(here, '.data');
// 能力目录同样隔离到副本：发布/校验/下架等写盘动作只能落到这份拷贝，绝不污染真实 capabilities/。
const CAPS_COPY = path.join(DATA, 'capabilities');

// 能力包 source/ 目录里自带 node:test 用例（*.test.mjs）；它们运行时不被服务端读取，
// 但副本落在 testDir 下会被 Playwright 扫描并在 worker 里执行。隔离副本跳过这类文件。
const TEST_FILE_RE = /\.(test|spec)\.(mjs|js|cjs|ts|tsx|jsx)$/;

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile() && !TEST_FILE_RE.test(entry.name)) fs.copyFileSync(from, to);
  }
}

// Node 22.23 on this Windows host crashes inside fs.cpSync (0xC0000409), so copy manually.
fs.rmSync(DATA, { recursive: true, force: true });
copyTree(path.join(ROOT, 'data', 'knowledge'), path.join(DATA, 'knowledge'));
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(DATA, 'people.json'));
fs.mkdirSync(path.join(DATA, 'results'), { recursive: true });
copyTree(path.join(ROOT, 'capabilities'), CAPS_COPY);

// P5.1：E2E 的客户端配置全部落在隔离 HOME 里，绝不读写用户真实 ~/.claude.json。
const HOME = path.join(DATA, 'home');
fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.hermes'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.config', 'opencode'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.gemini'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ mcpServers: { 'user-owned': { command: 'npx', args: ['user-server'] } }, projects: {} }, null, 2));
fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), '[model_providers.custom]\nname = "custom"\n');
fs.writeFileSync(path.join(HOME, '.hermes', 'config.yaml'), 'custom_providers:\n- name: deepseek\n  base_url: https://api.deepseek.com\n');
fs.writeFileSync(path.join(HOME, '.config', 'opencode', 'opencode.json'), JSON.stringify({ provider: {} }, null, 2));
fs.writeFileSync(path.join(HOME, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: {} }, null, 2));

const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
  cwd: ROOT,
  stdio: 'pipe',
  env: {
    ...process.env,
    CAPCLOUD_DATA_DIR: DATA,
    CAPCLOUD_CAPABILITIES_DIR: CAPS_COPY,
    CAPCLOUD_PORT: '8796',
    CAPCLOUD_HOST: '127.0.0.1',
    CAPCLOUD_LOGIN_LIMIT: '100',
    CAPCLOUD_HOME_DIR: HOME,
  },
});

child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

const stop = () => child.kill();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 0));

