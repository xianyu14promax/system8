/**
 * P3.1/P3.2 发布者工作台 + 反馈接口自动化测试（可重复运行，无新依赖）。
 *
 * 隔离约定（与 tests/p3-capabilities.mjs 对齐）：
 * - 独立临时数据目录：%TEMP%\p3-pub-data-<随机>；独立临时能力目录：%TEMP%\p3-pub-caps-<随机>，
 *   结束后删除；绝不写入真实 data/ 或 capabilities/。
 * - 独立端口：8813（首启）/ 8815（同目录重启持久化）/ 8817（bob 临时加发布 scope 复验）；
 *   不触碰 8801/8812/8802-8804。
 * - 启动真实 src/server.mjs 子进程；结束后杀进程并清理临时目录。
 * - 仅使用 Node 内置模块与仓库已有依赖；不 Mock 服务端行为。
 *
 * 覆盖：
 * 1. 权限边界（PUBLISHER_SCOPE_REQUIRED / CSRF_REJECTED / 草稿归属 DRAFT_FORBIDDEN）
 * 2. 草稿与校验（FAIL 拦截 / 补齐 PASS / WARNING 需显式接受）
 * 3. 发布一致性（写盘、复算哈希、目录可见、DB 发布者与技能、重启无冲突）
 * 4. 不可覆盖（同版本 409、0.2.0 历史与时间戳、旧版本文件未被改写）
 * 5. 下架（发现页移除 / 新获取 409 / 历史保留 / 重新上架 / 重复下架 409）
 * 6. 反馈（7 新 kind + 2 旧 kind / 非法 kind / 未获取 / 版本不一致 / 版本缺省 /
 *    仅自己可见 / 跨身份 404 / 收件箱不含 person_id / 状态流转 / 无 scope 403）
 * 7. 审计与事务（events + audit 落库；发布失败不留半成品 DB 行）
 * 8. 持久化（重启后草稿、版本、生命周期、事件、反馈、哈希全部保留）
 * 9. 回归：结束后运行 tests/p3-capabilities.mjs，原样记录结果，不改旧断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---------- 隔离目录：先准备，再加载依赖 DATA_DIR 的模块 ----------
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-pub-data-'));
const tmpCaps = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-pub-caps-'));
process.env.CAPCLOUD_DATA_DIR = tmpData;
process.env.CAPCLOUD_CAPABILITIES_DIR = tmpCaps;
process.env.CAPCLOUD_TEST_MODE = '1';

fs.mkdirSync(path.join(tmpData, 'results'), { recursive: true });

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

const knowledgeSrc = path.join(ROOT, 'data', 'knowledge');
if (fs.existsSync(knowledgeSrc)) copyTree(knowledgeSrc, path.join(tmpData, 'knowledge'));
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(tmpData, 'people.json'));
copyTree(path.join(ROOT, 'capabilities'), tmpCaps);

const { demoToken } = await import('./demo-people.mjs');

const PORT_A = 8813;
const PORT_B = 8815;
const PORT_C = 8817;
const CAP = 'p3-pub-demo';

const results = [];
const failures = [];
function check(name, condition, detail = '') {
  const pass = Boolean(condition);
  results.push({ name, status: pass ? 'pass' : 'fail', detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!pass) failures.push({ name, detail });
}
function skip(name, reason) {
  results.push({ name, status: 'skip', detail: reason });
  console.log(`SKIP ${name}: ${reason}`);
}

const failedResponses = [];

function startServer(port) {
  const server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CAPCLOUD_DATA_DIR: tmpData,
      CAPCLOUD_CAPABILITIES_DIR: tmpCaps,
      CAPCLOUD_PORT: String(port),
      CAPCLOUD_TEST_MODE: '1',
      NODE_OPTIONS: '--max-old-space-size=512',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  server.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  const exited = new Promise((resolve) => { server.once('exit', resolve); });
  return { server, exited, logs: () => logs };
}

async function waitHealth(base) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server on ${base} did not become healthy`);
}

async function login(base, token) {
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}: ${await response.text()}`);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

async function call(base, cookie, method, url, body, { csrf = true, extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (csrf) headers['x-system8-request'] = '1';
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  const outcome = { status: response.status, json };
  if (response.status >= 400) failedResponses.push({ url, method, ...outcome });
  return outcome;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 复刻 capability-catalog.contentHash：遍历目录文件逐个 sha256，再对清单做一次 sha256。 */
function recomputeHash(dir, { isRoot = false } = {}) {
  if (!fs.existsSync(dir)) return null;
  const files = [];
  const walk = (current, base) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      const rel = path.relative(base, abs).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (isRoot && rel === 'versions') continue;
        walk(abs, base);
      } else {
        files.push(rel);
      }
    }
  };
  walk(dir, dir);
  const manifest = files.map((rel) => ({
    path: rel,
    sha256: sha256Hex(fs.readFileSync(path.join(dir, rel))),
  }));
  return sha256Hex(JSON.stringify(manifest));
}

function snapshotDir(dir, { isRoot = false } = {}) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (current, base) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      const rel = path.relative(base, abs).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (isRoot && rel === 'versions') continue;
        walk(abs, base);
      } else {
        out.set(rel, sha256Hex(fs.readFileSync(abs)));
      }
    }
  };
  walk(dir, dir);
  return out;
}

function baseManifest(extra = {}) {
  return {
    name: CAP,
    description: 'P3 发布者与反馈隔离测试用能力包（临时目录生成，不写入真实 capabilities）。',
    category: '测试治理',
    publisher: 'alice',
    visibility: 'company',
    entry_skill: 'demo-step',
    checklist: 'checklists/acceptance.md',
    instructions: 'instructions.md',
    skills: [
      { name: 'demo-step', title: '演示步骤', path: 'skills/demo-step/SKILL.md', description: '第一步演示。' },
    ],
    required_permissions: [
      { kind: 'scope', level: 'read', target: '记忆', scope: 'memory:read' },
    ],
    runtime_compatibility: [
      { runtime: 'claude-code', version_range: '>=1.0.0', os: ['windows'] },
    ],
    verification_requirements: [
      { key: 'structure', label: '结构检查', type: 'structure', required: true },
      { key: 'real_run', label: '真实运行', type: 'real_run', required: true },
    ],
    ...extra,
  };
}

function fullFiles() {
  return [
    { path: 'instructions.md', content: '# 使用说明\n这是临时测试能力包的使用说明。\n' },
    { path: 'checklists/acceptance.md', content: '- [ ] 验收项一：结构齐全\n- [ ] 验收项二：真实运行通过\n' },
    { path: 'skills/demo-step/SKILL.md', content: '# 演示步骤\n1. 打开能力包。\n' },
  ];
}

const servers = [];
let mainBase = `http://127.0.0.1:${PORT_A}`;

// 记录发布时 0.1.0 根目录文件快照，供后续比对“旧版本未被改写”。
let snapshot010 = null;
let hash010 = null;
let hash020 = null;
let draft020Id = null;
let draft040Id = null;
let bobFeedbackIds = [];

try {
  // ---------- 阶段 A：首启 8813 ----------
  const main = startServer(PORT_A);
  servers.push(main);
  await waitHealth(mainBase);

  const alice = await login(mainBase, demoToken('alice'));
  const bob = await login(mainBase, demoToken('bob'));
  const carol = await login(mainBase, demoToken('carol'));

  // ===== 1. 权限边界 =====
  console.log('\n--- 1. 权限边界 ---');
  for (const [who, cookie] of [['bob', bob], ['carol', carol]]) {
    const gList = await call(mainBase, cookie, 'GET', '/api/v1/publisher/capabilities');
    check(`${who} GET /publisher/capabilities → 403 PUBLISHER_SCOPE_REQUIRED`,
      gList.status === 403 && gList.json?.error?.code === 'PUBLISHER_SCOPE_REQUIRED',
      `status=${gList.status} code=${gList.json?.error?.code}`);
    const gOne = await call(mainBase, cookie, 'GET', `/api/v1/publisher/capabilities/${CAP}`);
    check(`${who} GET /publisher/capabilities/:name → 403 PUBLISHER_SCOPE_REQUIRED`,
      gOne.status === 403 && gOne.json?.error?.code === 'PUBLISHER_SCOPE_REQUIRED',
      `status=${gOne.status} code=${gOne.json?.error?.code}`);
    const pDraft = await call(mainBase, cookie, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, { version: '0.1.0', manifest: baseManifest(), files: [] });
    check(`${who} POST /publisher/.../drafts → 403 PUBLISHER_SCOPE_REQUIRED`,
      pDraft.status === 403 && pDraft.json?.error?.code === 'PUBLISHER_SCOPE_REQUIRED',
      `status=${pDraft.status} code=${pDraft.json?.error?.code}`);
  }

  // 缺 x-system8-request 的写请求：alice 有发布 scope，但 CSRF 必须先拦。
  const csrfReject = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`,
    { version: '0.1.0', manifest: baseManifest(), files: [] }, { csrf: false });
  check('缺 x-system8-request → 403 CSRF_REJECTED',
    csrfReject.status === 403 && csrfReject.json?.error?.code === 'CSRF_REJECTED',
    `status=${csrfReject.status} code=${csrfReject.json?.error?.code}`);

  const aliceList = await call(mainBase, alice, 'GET', '/api/v1/publisher/capabilities');
  check('alice（有 capability:publish）GET /publisher/capabilities 200', aliceList.status === 200, `status=${aliceList.status}`);

  // ===== 2. 草稿与校验 =====
  console.log('\n--- 2. 草稿与校验 ---');
  // D1：0.1.0，技能文件缺失 → 校验 FAIL。
  const draftFail = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, {
    version: '0.1.0',
    manifest: baseManifest(),
    files: [
      { path: 'instructions.md', content: '# 使用说明\n' },
      { path: 'checklists/acceptance.md', content: '- [ ] 验收\n' },
    ],
    note: 'FAIL 草稿：技能文件缺失',
  });
  check('FAIL 草稿创建 201', draftFail.status === 201 && draftFail.json?.data?.id, JSON.stringify(draftFail.json?.data ?? draftFail.json?.error));
  const draftFailId = draftFail.json?.data?.id;

  const validateFail = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draftFailId}/validate`);
  check('缺技能文件 validate=FAIL',
    validateFail.json?.data?.result === 'FAIL',
    `result=${validateFail.json?.data?.result} summary=${JSON.stringify(validateFail.json?.data?.summary)}`);
  check('FAIL 校验含 skills[0].path 失败项',
    (validateFail.json?.data?.checks ?? []).some((item) => item.level === 'FAIL' && item.code === 'skills[0].path'),
    JSON.stringify((validateFail.json?.data?.checks ?? []).filter((item) => item.level === 'FAIL').map((item) => item.code)));

  const publishFail = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draftFailId}/publish`, {});
  check('FAIL 草稿 publish → 422 MANIFEST_INVALID',
    publishFail.status === 422 && publishFail.json?.error?.code === 'MANIFEST_INVALID',
    `status=${publishFail.status} code=${publishFail.json?.error?.code}`);
  check('422 detail 为 checks 数组', Array.isArray(publishFail.json?.error?.detail) && publishFail.json.error.detail.length > 0, `${(publishFail.json?.error?.detail ?? []).length} 条`);

  const failDiskDir = path.join(tmpCaps, CAP);
  check('FAIL 发布后磁盘无版本目录', !fs.existsSync(failDiskDir), failDiskDir);

  // 补齐文件 → 校验 PASS。
  // 注意：PUT 同时回传 manifest（子集保留路径在服务端存在缺陷，见回报说明；这里按可用写法显式带上）。
  const fixDraft = await call(mainBase, alice, 'PUT', `/api/v1/publisher/drafts/${draftFailId}`, {
    manifest: baseManifest(), files: fullFiles(),
  });
  check('补齐文件后草稿更新 200', fixDraft.status === 200, `status=${fixDraft.status}`);
  const validatePass = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draftFailId}/validate`);
  check('补齐后 validate=PASS',
    validatePass.json?.data?.result === 'PASS',
    `result=${validatePass.json?.data?.result} summary=${JSON.stringify(validatePass.json?.data?.summary)}`);

  // D2：0.2.0，仅 WARNING（缺 checklist）。
  const warnManifest = baseManifest({ checklist: '' });
  delete warnManifest.checklist;
  const draftWarn = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, {
    version: '0.2.0',
    manifest: warnManifest,
    files: [
      { path: 'instructions.md', content: '# 使用说明\nWARNING 草稿。\n' },
      { path: 'skills/demo-step/SKILL.md', content: '# 演示步骤\n' },
    ],
    note: 'WARNING 草稿：未声明 checklist',
  });
  check('WARNING 草稿创建 201', draftWarn.status === 201 && draftWarn.json?.data?.id, JSON.stringify(draftWarn.json?.data ?? draftWarn.json?.error));
  draft020Id = draftWarn.json?.data?.id;
  const validateWarn = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draft020Id}/validate`);
  check('缺 checklist validate=WARNING（无 FAIL）',
    validateWarn.json?.data?.result === 'WARNING' && (validateWarn.json?.data?.summary?.fail ?? 1) === 0,
    `result=${validateWarn.json?.data?.result} summary=${JSON.stringify(validateWarn.json?.data?.summary)}`);

  const warnNoAck = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draft020Id}/publish`, {});
  check('WARNING 未显式接受 → 409 WARNINGS_NOT_ACKNOWLEDGED',
    warnNoAck.status === 409 && warnNoAck.json?.error?.code === 'WARNINGS_NOT_ACKNOWLEDGED',
    `status=${warnNoAck.status} code=${warnNoAck.json?.error?.code}`);

  // ===== 3. 发布一致性（0.1.0） =====
  console.log('\n--- 3. 发布一致性 ---');
  const publish010 = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draftFailId}/publish`, { accept_warnings: true });
  check('0.1.0 发布 201', publish010.status === 201 && publish010.json?.data?.version === '0.1.0',
    JSON.stringify(publish010.json?.data ?? publish010.json?.error));
  hash010 = publish010.json?.data?.content_hash;
  check('0.1.0 返回 64 位 content_hash', typeof hash010 === 'string' && hash010.length === 64, hash010 ?? '');

  const rootDir = path.join(tmpCaps, CAP);
  const rootManifest = path.join(rootDir, 'manifest.json');
  const rootSkill = path.join(rootDir, 'skills', 'demo-step', 'SKILL.md');
  check('发布后磁盘 manifest.json 存在', fs.existsSync(rootManifest), rootManifest);
  check('发布后磁盘技能文件存在', fs.existsSync(rootSkill), rootSkill);

  const recomputed010 = recomputeHash(rootDir, { isRoot: true });
  check('复算 0.1.0 哈希与返回一致', recomputed010 === hash010, `api=${hash010} recompute=${recomputed010}`);
  snapshot010 = snapshotDir(rootDir, { isRoot: true });

  for (const [who, cookie] of [['bob', bob], ['carol', carol]]) {
    const catalog = await call(mainBase, cookie, 'GET', '/api/v1/capabilities');
    const keys = (catalog.json?.data?.items ?? []).map((item) => item.capability_key);
    check(`catalog 对 ${who} 可见（company）`, keys.includes(CAP), JSON.stringify(keys));
  }

  const detailAfter010 = await call(mainBase, alice, 'GET', `/api/v1/publisher/capabilities/${CAP}`);
  const row010 = (detailAfter010.json?.data?.versions ?? []).find((item) => item.version === '0.1.0');
  check('DB/详情 0.1.0 published_by=alice', row010?.published_by === 'alice', JSON.stringify(row010?.published_by));
  check('DB/详情 0.1.0 skills 含 demo-step', Array.isArray(row010?.skills) && row010.skills.includes('demo-step'), JSON.stringify(row010?.skills));

  // ===== 4. 不可覆盖 =====
  console.log('\n--- 4. 不可覆盖 ---');
  const dupDraft = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, {
    version: '0.1.0', manifest: baseManifest(), files: fullFiles(),
  });
  check('同版本再建草稿 → 409 VERSION_ALREADY_PUBLISHED',
    dupDraft.status === 409 && dupDraft.json?.error?.code === 'VERSION_ALREADY_PUBLISHED',
    `status=${dupDraft.status} code=${dupDraft.json?.error?.code}`);

  const publish020 = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draft020Id}/publish`, { accept_warnings: true });
  check('0.2.0 发布 201', publish020.status === 201 && publish020.json?.data?.version === '0.2.0',
    JSON.stringify(publish020.json?.data ?? publish020.json?.error));
  hash020 = publish020.json?.data?.content_hash;

  const detailAfter020 = await call(mainBase, alice, 'GET', `/api/v1/publisher/capabilities/${CAP}`);
  const versions020 = detailAfter020.json?.data?.versions ?? [];
  check('版本历史两条', versions020.length === 2, JSON.stringify(versions020.map((item) => item.version)));
  const v010 = versions020.find((item) => item.version === '0.1.0');
  const v020 = versions020.find((item) => item.version === '0.2.0');
  check('0.2.0 published_at 晚于 0.1.0（未沿用旧值）',
    v010?.published_at && v020?.published_at && new Date(v020.published_at).getTime() > new Date(v010.published_at).getTime(),
    `0.1.0=${v010?.published_at} 0.2.0=${v020?.published_at}`);

  const snapshot010After = snapshotDir(rootDir, { isRoot: true });
  const oldFilesUnchanged = [...snapshot010.entries()].every(
    ([rel, hash]) => snapshot010After.get(rel) === hash,
  );
  check('0.1.0 根目录文件未被 0.2.0 改写', oldFilesUnchanged,
    `before=${snapshot010.size} after=${snapshot010After.size}`);

  const republishPublished = await call(mainBase, alice, 'POST', `/api/v1/publisher/drafts/${draft020Id}/publish`, {});
  check('已发布草稿重复发布 → 409 DRAFT_NOT_EDITABLE',
    republishPublished.status === 409 && republishPublished.json?.error?.code === 'DRAFT_NOT_EDITABLE',
    `status=${republishPublished.status} code=${republishPublished.json?.error?.code}`);

  // ===== 获取与反馈前置：bob/carol 先获取 =====
  const bobAcquire = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/acquire`, {
    version: '0.2.0', accept_permissions: true, note: 'p3 发布者测试获取',
  });
  check('bob 获取 0.2.0 成功', bobAcquire.status === 200 && bobAcquire.json?.data?.version === '0.2.0',
    JSON.stringify(bobAcquire.json?.data ?? bobAcquire.json?.error));
  const bobInstall = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/installations`, {
    version: '0.2.0', agent_id: 'p3/bob-laptop', runtime: 'claude-code', runtime_version: '1.0.0',
    environment_id: 'p3-test', installation_status: 'installed', evidence: { note: '隔离测试安装回报' }, reported_by_agent: true,
  });
  check('bob 安装回报 201', bobInstall.status === 201, `status=${bobInstall.status}`);
  const bobVerify = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/verifications`, {
    version: '0.2.0', agent_id: 'p3/bob-laptop', runtime: 'claude-code', runtime_version: '1.0.0',
    verification_type: 'real_run', status: 'pass', evidence_source: 'p3 隔离测试真实运行记录',
    evidence: { note: '真实跑通并留证' }, reported_by_agent: true,
  });
  check('bob 验证回报 201', bobVerify.status === 201, `status=${bobVerify.status}`);

  const aliceAcquire = await call(mainBase, alice, 'POST', `/api/v1/capabilities/${CAP}/acquire`, {
    version: '0.2.0', accept_permissions: true,
  });
  check('alice 获取 0.2.0 成功', aliceAcquire.status === 200, `status=${aliceAcquire.status}`);

  // ===== 6. 反馈（在下架前完成主体反馈链路） =====
  console.log('\n--- 6. 反馈 ---');
  const NEW_KINDS = ['usage', 'installation', 'runtime', 'documentation', 'quality', 'suggestion', 'other'];
  const OLD_KINDS = ['issue', 'improvement'];
  bobFeedbackIds = [];
  for (const kind of NEW_KINDS) {
    const res = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
      version: '0.2.0', kind, message: `p3 反馈-${kind}`, rating: 4,
    });
    check(`新 kind=${kind} 提交 201`, res.status === 201 && res.json?.data?.kind === kind,
      `status=${res.status} code=${res.json?.error?.code}`);
    if (res.status === 201) bobFeedbackIds.push(res.json.data.id);
  }
  for (const kind of OLD_KINDS) {
    const res = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
      version: '0.2.0', kind, message: `p3 旧 kind-${kind}`,
    });
    check(`旧 kind=${kind} 仍接受 201`, res.status === 201 && res.json?.data?.kind === kind,
      `status=${res.status} code=${res.json?.error?.code}`);
    if (res.status === 201) bobFeedbackIds.push(res.json.data.id);
  }

  const badKind = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
    version: '0.2.0', kind: 'bomb', message: '非法 kind',
  });
  check('非法 kind → 400 INPUT_INVALID',
    badKind.status === 400 && badKind.json?.error?.code === 'INPUT_INVALID',
    `status=${badKind.status} code=${badKind.json?.error?.code}`);

  const notAcquired = await call(mainBase, carol, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
    version: '0.2.0', kind: 'usage', message: '未获取就反馈',
  });
  check('未获取 → 409 CAPABILITY_NOT_ACQUIRED',
    notAcquired.status === 409 && notAcquired.json?.error?.code === 'CAPABILITY_NOT_ACQUIRED',
    `status=${notAcquired.status} code=${notAcquired.json?.error?.code}`);

  const mismatch = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
    version: '0.1.0', kind: 'usage', message: '版本不一致',
  });
  check('版本不一致 → 409 VERSION_NOT_ACQUIRED',
    mismatch.status === 409 && mismatch.json?.error?.code === 'VERSION_NOT_ACQUIRED',
    `status=${mismatch.status} code=${mismatch.json?.error?.code}`);

  const noVersion = await call(mainBase, bob, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
    kind: 'usage', message: '不传 version，服务端写已获取版本',
  });
  check('不传 version → 201 且写入已获取版本 0.2.0',
    noVersion.status === 201 && noVersion.json?.data?.version === '0.2.0',
    `status=${noVersion.status} version=${noVersion.json?.data?.version}`);

  const aliceFeedback = await call(mainBase, alice, 'POST', `/api/v1/capabilities/${CAP}/feedback`, {
    version: '0.2.0', kind: 'quality', message: 'alice 的反馈（不应出现在 bob 列表）',
  });
  check('alice 反馈 201', aliceFeedback.status === 201, `status=${aliceFeedback.status}`);

  const bobFeedbackList = await call(mainBase, bob, 'GET', '/api/v1/feedback');
  const bobMessages = (bobFeedbackList.json?.data?.items ?? []).map((item) => item.message);
  check('GET /feedback 只有自己的反馈',
    !bobMessages.includes('alice 的反馈（不应出现在 bob 列表）') && bobMessages.length >= NEW_KINDS.length + OLD_KINDS.length,
    `bob=${bobMessages.length} 条`);

  const crossGet = await call(mainBase, alice, 'GET', `/api/v1/feedback/${bobFeedbackIds[0]}`);
  check('他人 GET /feedback/:id → 404 FEEDBACK_NOT_FOUND',
    crossGet.status === 404 && crossGet.json?.error?.code === 'FEEDBACK_NOT_FOUND',
    `status=${crossGet.status} code=${crossGet.json?.error?.code}`);

  const inbox = await call(mainBase, alice, 'GET', `/api/v1/publisher/capabilities/${CAP}/feedback`);
  const inboxItems = inbox.json?.data?.items ?? [];
  check('发布者收件箱含双方反馈', inboxItems.length >= 2, `${inboxItems.length} 条`);
  check('收件箱条目不含 person_id', inboxItems.every((item) => !('person_id' in item)),
    JSON.stringify(Object.keys(inboxItems[0] ?? {})));

  // 状态流转：submitted → reviewed → resolved，note 用户可见。
  const targetFbId = bobFeedbackIds[0];
  const toReviewed = await call(mainBase, alice, 'POST', `/api/v1/publisher/feedback/${targetFbId}/status`, {
    status: 'reviewed', note: '发布者已查看，正在排查。',
  });
  check('受理 reviewed 200', toReviewed.status === 200 && toReviewed.json?.data?.status === 'reviewed',
    `status=${toReviewed.status} body=${JSON.stringify(toReviewed.json?.data ?? toReviewed.json?.error)}`);
  const bobSeesReviewed = await call(mainBase, bob, 'GET', `/api/v1/feedback/${targetFbId}`);
  check('用户可见 reviewed 状态与受理 note',
    bobSeesReviewed.json?.data?.status === 'reviewed' && bobSeesReviewed.json?.data?.response_note === '发布者已查看，正在排查。',
    JSON.stringify(bobSeesReviewed.json?.data));

  const toResolved = await call(mainBase, alice, 'POST', `/api/v1/publisher/feedback/${targetFbId}/status`, {
    status: 'resolved', note: '已修复并在下一版本验证。',
  });
  check('受理 resolved 200', toResolved.status === 200 && toResolved.json?.data?.status === 'resolved',
    `status=${toResolved.status}`);
  const bobSeesResolved = await call(mainBase, bob, 'GET', `/api/v1/feedback/${targetFbId}`);
  check('用户可见 resolved 状态与最终 note',
    bobSeesResolved.json?.data?.status === 'resolved' && bobSeesResolved.json?.data?.response_note === '已修复并在下一版本验证。',
    JSON.stringify(bobSeesResolved.json?.data));

  const bobStatusForbidden = await call(mainBase, bob, 'POST', `/api/v1/publisher/feedback/${targetFbId}/status`, {
    status: 'resolved',
  });
  check('无 capability:publish 的 bob 调状态接口 → 403 PUBLISHER_SCOPE_REQUIRED',
    bobStatusForbidden.status === 403 && bobStatusForbidden.json?.error?.code === 'PUBLISHER_SCOPE_REQUIRED',
    `status=${bobStatusForbidden.status} code=${bobStatusForbidden.json?.error?.code}`);

  // ===== 5. 下架 =====
  console.log('\n--- 5. 下架 ---');
  const unpublish = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/unpublish`, { reason: 'p3 隔离测试下架' });
  check('下架 200', unpublish.status === 200 && unpublish.json?.data?.lifecycle?.state === 'unpublished',
    JSON.stringify(unpublish.json?.data ?? unpublish.json?.error));

  for (const [who, cookie] of [['bob', bob], ['carol', carol]]) {
    const catalog = await call(mainBase, cookie, 'GET', '/api/v1/capabilities');
    const keys = (catalog.json?.data?.items ?? []).map((item) => item.capability_key);
    check(`下架后 ${who} 发现页不再出现`, !keys.includes(CAP), JSON.stringify(keys));
  }

  const carolAcquireBlocked = await call(mainBase, carol, 'POST', `/api/v1/capabilities/${CAP}/acquire`, {
    version: '0.2.0', accept_permissions: true,
  });
  check('下架后新获取 → 409 CAPABILITY_UNPUBLISHED',
    carolAcquireBlocked.status === 409 && carolAcquireBlocked.json?.error?.code === 'CAPABILITY_UNPUBLISHED',
    `status=${carolAcquireBlocked.status} code=${carolAcquireBlocked.json?.error?.code}`);

  const bobMineAfter = await call(mainBase, bob, 'GET', '/api/v1/capabilities/mine');
  const bobMineRecord = (bobMineAfter.json?.data?.items ?? []).find((item) => item.capability_key === CAP);
  check('下架前已获取的 bob mine 仍有记录', Boolean(bobMineRecord) && bobMineRecord.version === '0.2.0',
    JSON.stringify({ version: bobMineRecord?.version, unavailable: bobMineRecord?.unavailable }));
  const bobInstallsAfter = await call(mainBase, bob, 'GET', `/api/v1/capabilities/${CAP}/installations`);
  const bobVerifiesAfter = await call(mainBase, bob, 'GET', `/api/v1/capabilities/${CAP}/verifications`);
  check('下架后安装历史仍可读', (bobInstallsAfter.json?.data?.items ?? []).length >= 1,
    `${(bobInstallsAfter.json?.data?.items ?? []).length} 条安装`);
  check('下架后验证历史仍可读', (bobVerifiesAfter.json?.data?.items ?? []).length >= 1,
    `${(bobVerifiesAfter.json?.data?.items ?? []).length} 条验证`);

  const republish = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/republish`, { reason: 'p3 隔离测试重新上架' });
  check('重新上架 200', republish.status === 200 && republish.json?.data?.lifecycle?.state === 'published',
    JSON.stringify(republish.json?.data ?? republish.json?.error));
  const carolAcquireBack = await call(mainBase, carol, 'POST', `/api/v1/capabilities/${CAP}/acquire`, {
    version: '0.2.0', accept_permissions: true,
  });
  check('重新上架后新获取恢复 200', carolAcquireBack.status === 200, `status=${carolAcquireBack.status}`);

  const unpublishAgain = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/unpublish`, { reason: '再次下架' });
  check('二次下架 200', unpublishAgain.status === 200, `status=${unpublishAgain.status}`);
  const unpublishDupe = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/unpublish`, { reason: '重复下架' });
  check('重复下架 → 409 LIFECYCLE_UNCHANGED',
    unpublishDupe.status === 409 && unpublishDupe.json?.error?.code === 'LIFECYCLE_UNCHANGED',
    `status=${unpublishDupe.status} code=${unpublishDupe.json?.error?.code}`);
  // 恢复为已发布，便于持久化阶段核对生命周期。
  await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/republish`, { reason: '恢复上架' });

  // 保留一个 alice 拥有的活动草稿，供阶段 C 校验草稿归属。
  const draft040 = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, {
    version: '0.4.0', manifest: baseManifest(), files: fullFiles(), note: '归属测试草稿（alice 所有）',
  });
  check('0.4.0 归属测试草稿创建 201', draft040.status === 201 && draft040.json?.data?.id, JSON.stringify(draft040.json?.data ?? draft040.json?.error));
  draft040Id = draft040.json?.data?.id;

  // 发布失败不留半成品：先在 A 上建 0.3.0 草稿，再预置 DB 冲突行。
  const conflictDraft = await call(mainBase, alice, 'POST', `/api/v1/publisher/capabilities/${CAP}/drafts`, {
    version: '0.3.0', manifest: baseManifest(), files: fullFiles(), note: '事务回滚测试草稿',
  });
  check('0.3.0 冲突测试草稿已落库（draft）', conflictDraft.status === 201, `status=${conflictDraft.status}`);
  const conflictDraftId = conflictDraft.json?.data?.id;

  // ===== 7. 审计与事务（先停 A，直接查临时 DB） =====
  console.log('\n--- 7. 审计与事务 ---');
  main.server.kill();
  await new Promise((resolve) => main.server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const db = new DatabaseSync(path.join(tmpData, 'capcloud.db'));
  const eventRows = db.prepare('SELECT action, actor_id, version FROM capability_events WHERE capability_key = ? ORDER BY created_at').all(CAP);
  const eventActions = eventRows.map((row) => row.action);
  for (const action of ['draft.created', 'version.published', 'capability.unpublished', 'capability.republished']) {
    check(`capability_events 含 ${action}`, eventActions.includes(action), JSON.stringify(eventActions));
  }
  const auditTools = db.prepare("SELECT DISTINCT tool FROM audit WHERE person_id = 'alice'").all().map((row) => row.tool);
  for (const tool of ['capability.draft.create', 'capability.publish', 'capability.unpublish', 'capability.republish', 'capability.feedback.status']) {
    check(`audit 表含 ${tool}`, auditTools.includes(tool), JSON.stringify(auditTools));
  }

  db.prepare(`
    INSERT INTO capability_versions
      (capability_key, version, manifest_json, content_hash, status, category, publisher, visibility, created_at)
    VALUES (?, ?, '{}', 'seeded-conflict', 'published', '测试治理', 'alice', 'company', ?)
  `).run(CAP, '0.3.0', new Date().toISOString());

  // 重新拉起一个临时进程在隔离目录内尝试发布，验证事务边界。
  const conflictServer = startServer(PORT_A);
  servers.push(conflictServer);
  mainBase = `http://127.0.0.1:${PORT_A}`;
  await waitHealth(mainBase);
  const aliceC = await login(mainBase, demoToken('alice'));
  const conflictPublish = await call(mainBase, aliceC, 'POST', `/api/v1/publisher/drafts/${conflictDraftId}/publish`, {});
  check('DB 冲突下发布被拒绝（422 MANIFEST_INVALID）',
    conflictPublish.status === 422 && conflictPublish.json?.error?.code === 'MANIFEST_INVALID',
    `status=${conflictPublish.status} code=${conflictPublish.json?.error?.code}`);
  const conflictRows = db.prepare('SELECT * FROM capability_versions WHERE capability_key = ? AND version = ?').all(CAP, '0.3.0');
  check('冲突版本只保留预置行，无半成品重复行', conflictRows.length === 1 && conflictRows[0].content_hash === 'seeded-conflict',
    `${conflictRows.length} 行`);
  const conflictDraftRow = db.prepare('SELECT status FROM capability_drafts WHERE id = ?').get(conflictDraftId);
  check('失败草稿仍为 draft，未被改写为 published', conflictDraftRow?.status === 'draft', conflictDraftRow?.status);
  const conflictDiskDir = path.join(tmpCaps, CAP, 'versions', '0.3.0');
  check('失败发布未写盘版本目录', !fs.existsSync(conflictDiskDir), conflictDiskDir);

  // 清理预置冲突行与草稿，避免影响持久化核对。
  db.prepare('DELETE FROM capability_versions WHERE capability_key = ? AND version = ?').run(CAP, '0.3.0');
  await call(mainBase, aliceC, 'DELETE', `/api/v1/publisher/drafts/${conflictDraftId}`);
  db.close();

  // ===== 8. 持久化：同目录重启 8815 =====
  console.log('\n--- 8. 持久化 ---');
  conflictServer.server.kill();
  await new Promise((resolve) => conflictServer.server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const restart = startServer(PORT_B);
  servers.push(restart);
  mainBase = `http://127.0.0.1:${PORT_B}`;
  await waitHealth(mainBase);
  const aliceB = await login(mainBase, demoToken('alice'));
  const bobB = await login(mainBase, demoToken('bob'));

  const detailB = await call(mainBase, aliceB, 'GET', `/api/v1/publisher/capabilities/${CAP}`);
  const versionsB = detailB.json?.data?.versions ?? [];
  check('重启后版本历史仍为两条', versionsB.length === 2, JSON.stringify(versionsB.map((item) => item.version)));
  const b010 = versionsB.find((item) => item.version === '0.1.0');
  const b020 = versionsB.find((item) => item.version === '0.2.0');
  check('重启后 0.1.0 哈希不变', b010?.content_hash === hash010, `before=${hash010} after=${b010?.content_hash}`);
  check('重启后 0.2.0 哈希不变', b020?.content_hash === hash020, `before=${hash020} after=${b020?.content_hash}`);
  check('重启后两版本均无 content_conflict',
    b010?.content_conflict === false && b020?.content_conflict === false,
    JSON.stringify([b010?.content_conflict, b020?.content_conflict]));
  check('重启后生命周期为 published', detailB.json?.data?.lifecycle?.state === 'published', detailB.json?.data?.lifecycle?.state);
  const eventsB = (detailB.json?.data?.events ?? []).map((item) => item.action);
  check('重启后事件仍在', ['draft.created', 'version.published', 'capability.unpublished', 'capability.republished'].every((action) => eventsB.includes(action)),
    JSON.stringify(eventsB));
  const draftsB = detailB.json?.data?.drafts ?? [];
  check('重启后 0.4.0 草稿仍在且为 draft',
    draftsB.some((item) => item.id === draft040Id && item.status === 'draft'),
    JSON.stringify(draftsB.map((item) => `${item.version}:${item.status}`)));

  const bobFeedbackB = await call(mainBase, bobB, 'GET', '/api/v1/feedback');
  check('重启后 bob 反馈记录仍在',
    (bobFeedbackB.json?.data?.items ?? []).some((item) => item.message === '不传 version，服务端写已获取版本'),
    `${(bobFeedbackB.json?.data?.items ?? []).length} 条`);

  const snapshot010B = snapshotDir(rootDir, { isRoot: true });
  check('重启后 0.1.0 文件内容未变',
    [...snapshot010.entries()].every(([rel, hash]) => snapshot010B.get(rel) === hash),
    `before=${snapshot010.size} after=${snapshot010B.size}`);

  // ===== 阶段 C：临时 people 副本给 bob 加发布 scope，校验草稿归属 =====
  console.log('\n--- 1. 补：草稿归属（bob 临时具备发布 scope） ---');
  restart.server.kill();
  await new Promise((resolve) => restart.server.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 仅改临时 people.json 副本；清空 tokens 让下次启动按新副本重新播种 scope。
  const peoplePath = path.join(tmpData, 'people.json');
  const people = JSON.parse(fs.readFileSync(peoplePath, 'utf8'));
  const bobRow = people.find((item) => item.id === 'bob');
  if (!bobRow.scopes.includes('capability:publish')) bobRow.scopes.push('capability:publish');
  fs.writeFileSync(peoplePath, JSON.stringify(people, null, 2));
  {
    const dbC = new DatabaseSync(path.join(tmpData, 'capcloud.db'));
    dbC.prepare('DELETE FROM tokens').run();
    dbC.close();
  }

  const stageC = startServer(PORT_C);
  servers.push(stageC);
  mainBase = `http://127.0.0.1:${PORT_C}`;
  await waitHealth(mainBase);
  const bobC = await login(mainBase, demoToken('bob'));
  const bobPublisherList = await call(mainBase, bobC, 'GET', '/api/v1/publisher/capabilities');
  check('临时副本加 scope 后 bob 可进入发布者列表 200', bobPublisherList.status === 200, `status=${bobPublisherList.status}`);

  const bobGetDraft = await call(mainBase, bobC, 'GET', `/api/v1/publisher/drafts/${draft040Id}`);
  check('bob 读 alice 草稿 → 403 DRAFT_FORBIDDEN',
    bobGetDraft.status === 403 && bobGetDraft.json?.error?.code === 'DRAFT_FORBIDDEN',
    `status=${bobGetDraft.status} code=${bobGetDraft.json?.error?.code}`);
  const bobPutDraft = await call(mainBase, bobC, 'PUT', `/api/v1/publisher/drafts/${draft040Id}`, { note: 'bob 试图改 alice 草稿' });
  check('bob 改 alice 草稿 → 403 DRAFT_FORBIDDEN',
    bobPutDraft.status === 403 && bobPutDraft.json?.error?.code === 'DRAFT_FORBIDDEN',
    `status=${bobPutDraft.status} code=${bobPutDraft.json?.error?.code}`);
  const bobPublishDraft = await call(mainBase, bobC, 'POST', `/api/v1/publisher/drafts/${draft040Id}/publish`, {});
  check('bob 发布 alice 草稿 → 403 DRAFT_FORBIDDEN',
    bobPublishDraft.status === 403 && bobPublishDraft.json?.error?.code === 'DRAFT_FORBIDDEN',
    `status=${bobPublishDraft.status} code=${bobPublishDraft.json?.error?.code}`);
} catch (error) {
  console.error('P3-PUBLISHER TEST ERROR', error);
  console.error(error?.stack ?? String(error));
  for (const entry of servers) console.error(entry.logs().slice(-1500));
  process.exitCode = 1;
} finally {
  for (const entry of servers) {
    try { entry.server.kill(); } catch {}
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  await Promise.allSettled(servers.map((entry) => entry.exited));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmpData, { recursive: true, force: true });
      fs.rmSync(tmpCaps, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

// ---------- 9. 回归：运行既有 P3 能力中心测试（自带隔离），原样记录 ----------
console.log('\n--- 9. 回归：tests/p3-capabilities.mjs ---');
const regressionEnv = { ...process.env };
delete regressionEnv.CAPCLOUD_DATA_DIR;
delete regressionEnv.CAPCLOUD_CAPABILITIES_DIR;
const regression = spawn(process.execPath, ['--import', './tests/test-bootstrap.mjs', 'tests/p3-capabilities.mjs'], {
  cwd: ROOT,
  env: regressionEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let regressionLogs = '';
regression.stdout.on('data', (chunk) => { regressionLogs += chunk.toString(); });
regression.stderr.on('data', (chunk) => { regressionLogs += chunk.toString(); });
const regressionCode = await new Promise((resolve) => regression.once('exit', resolve));
console.log(regressionLogs.trim());
check(`回归 p3-capabilities.mjs 退出码 0（exit=${regressionCode}）`, regressionCode === 0, `exit=${regressionCode}`);

const failed = results.filter((item) => item.status === 'fail');
const skipped = results.filter((item) => item.status === 'skip');
const passed = results.filter((item) => item.status === 'pass');
console.log(`\n${passed.length}/${results.length} checks passed, ${failed.length} failed, ${skipped.length} skipped`);
if (failed.length > 0) {
  console.error('FAILED:', failed.map((item) => `${item.name} (${item.detail})`).join(' | '));
  process.exitCode = 1;
}
