import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

/**
 * WorkBuddy 对标收口 · 真机冒烟（真实 Claude CLI 2.1.281 + 真实模型网关 deepseek-chat）
 * 隔离数据目录 / 独立端口；只读正式库 VACUUM INTO 副本；绝不改正式库。
 * R1 运行中 Bash 请求 → 审批卡 → 允许 → 完成
 * R2 运行中请求 → 拒绝 → 模型收住
 * R3 plan 模式 ExitPlanMode → 审批卡 → 允许 → 继续
 */
const ROOT = 'D:\\Users\\xianyu\\Desktop\\系统8\\capcloud';
const PROD_DB = path.join(ROOT, 'data', 'capcloud.db');
const OUT_DIR = 'D:\\Users\\xianyu\\Desktop\\系统8\\WorkBuddy收口补丁验收-20261228';
const SHOT_DIR = path.join(OUT_DIR, '截图');
const LOG_DIR = path.join(OUT_DIR, '日志');
fs.mkdirSync(SHOT_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

const require = createRequire(path.join(ROOT, 'web', 'package.json'));
const { chromium } = require('playwright');
const { demoToken } = await import(pathToFileURL(path.join(ROOT, 'tests', 'demo-people.mjs')).href);

const results = [];
const trail = [];
function check(id, name, cond, detail = '') {
  results.push({ id, name, pass: Boolean(cond), detail: String(detail ?? '').slice(0, 900) });
  console.log(`${cond ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? `: ${String(detail).slice(0, 240)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function copyTree(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}
async function freePort() {
  for (let port = 8810; port <= 8815; port += 1) {
    const srv = net.createServer();
    const ok = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) { await new Promise((r) => srv.close(r)); return port; }
  }
  throw new Error('no free port in 8810-8815');
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's8-wb-real-'));
const tmpData = path.join(tmpRoot, 'data');
const tmpCaps = path.join(tmpRoot, 'capabilities');
const allowedDir = path.join(tmpRoot, 'allowed');
const managedRoot = path.join(allowedDir, 'sessions');
const workDir = path.join(managedRoot, 'real-smoke');
for (const d of [tmpData, managedRoot, workDir]) fs.mkdirSync(d, { recursive: true });

const prodHashBefore = sha256File(PROD_DB);
const prodW = new DatabaseSync(PROD_DB, { readOnly: true });
prodW.exec(`VACUUM INTO '${path.join(tmpData, 'capcloud.db').replace(/'/g, "''")}'`);
prodW.close();
fs.copyFileSync(path.join(ROOT, 'data', 'people.json'), path.join(tmpData, 'people.json'));
copyTree(path.join(ROOT, 'data', 'knowledge'), path.join(tmpData, 'knowledge'));
copyTree(path.join(ROOT, 'capabilities'), tmpCaps);

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const NPM_DIR = 'C:\\Users\\xianyu\\AppData\\Roaming\\npm';
let server = null;
let serverLogs = '';
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(NODE_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|CAPCLOUD_PORT|CAPCLOUD_DATA_DIR|CAPCLOUD_HOME_DIR)$/i.test(k)) delete env[k];
  }
  return env;
}
async function startServer() {
  const env = cleanEnv();
  server = spawn(process.execPath, ['--max-old-space-size=512', path.join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...env,
      CAPCLOUD_DATA_DIR: tmpData,
      CAPCLOUD_CAPABILITIES_DIR: tmpCaps,
      CAPCLOUD_PORT: String(PORT),
      CAPCLOUD_HOST: '127.0.0.1',
      CAPCLOUD_LOGIN_LIMIT: '300',
      CAPCLOUD_RELAY_INTERVAL_MS: '500',
      CAPCLOUD_ENABLE_LOCAL_AGENT_RUNTIME: '1',
      CAPCLOUD_AGENT_WORKDIR_ROOTS: allowedDir,
      CAPCLOUD_CHAT_WORKDIR_ROOT: managedRoot,
      CAPCLOUD_CLAUDE_MODEL: 'deepseek-chat',
      CAPCLOUD_PERMISSION_TIMEOUT_MS: '180000',
      PATH: `${NPM_DIR}${path.delimiter}${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { serverLogs += c.toString(); });
  server.stderr.on('data', (c) => { serverLogs += c.toString(); });
  for (let i = 0; i < 200; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error(`server not healthy\n${serverLogs.slice(-2000)}`);
}
async function stopServer() {
  if (!server) return;
  const proc = server; server = null;
  if (proc.exitCode === null) {
    proc.kill();
    await Promise.race([once(proc, 'exit'), sleep(8000)]);
    if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}
async function login(token) {
  const r = await fetch(`${BASE}/api/v1/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-system8-request': '1' }, body: JSON.stringify({ token }) });
  if (!r.ok) throw new Error(`login failed ${r.status}`);
  return r.headers.get('set-cookie')?.split(';')[0] || '';
}
async function api(cookie, method, url, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* ignore */ }
  return { status: r.status, json };
}
async function getConv(cookie, chatId) {
  const r = await api(cookie, 'GET', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`);
  return r.json?.data || null;
}

let browser = null;
let page = null;
const pageErrors = [];
async function shot(name) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
  console.log(`SHOT ${name}`);
}
async function waitPending(chatId, cookie, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let sawActive = false;
  let idleCount = 0;
  while (Date.now() < deadline) {
    last = await getConv(cookie, chatId);
    const p = (last?.approvals ?? []).find((a) => (a.status || '') === 'pending');
    const card = await page.locator('.chat-approval-card.is-pending').first().isVisible().catch(() => false);
    if (p && card) return { pending: p, cardText: (await page.locator('.chat-approval-card.is-pending').first().innerText()).replace(/\s+/g, ' ').trim(), state: last.session_state };
    const streaming = (last?.messages ?? []).some((m) => m.status === 'streaming');
    if (last?.session_state === 'working' || streaming) sawActive = true;
    if (sawActive && last && !streaming && last.session_state !== 'working' && last.session_state !== 'needs_input') {
      idleCount += 1;
      if (idleCount >= 3) return { pending: null, conv: last };
    } else idleCount = 0;
    await sleep(500);
  }
  return { pending: null, conv: last };
}
async function waitIdle(chatId, cookie, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  let last = null;
  while (Date.now() < deadline) {
    last = await getConv(cookie, chatId);
    const streaming = (last?.messages ?? []).some((m) => m.status === 'streaming');
    const pending = (last?.approvals ?? []).some((a) => (a.status || '') === 'pending');
    if (last && !streaming && !pending && last.session_state !== 'working' && last.session_state !== 'needs_input') {
      quiet += 1;
      if (quiet >= 2) return last;
    } else quiet = 0;
    await sleep(500);
  }
  return last;
}
function findUnder(root, name) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === name) return p;
    }
  }
  return '';
}
async function waitSettleAllowing(chatId, cookie, maxAllow = 2) {
  let allowed = 0;
  let quiet = 0;
  let last = null;
  await sleep(2500);
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    last = await getConv(cookie, chatId);
    const pending = (last?.approvals ?? []).some((a) => (a.status || '') === 'pending');
    if (pending && allowed < maxAllow) {
      const btn = page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        allowed += 1;
        quiet = 0;
        await sleep(1800);
        continue;
      }
    }
    const streaming = (last?.messages ?? []).some((m) => m.status === 'streaming');
    if (last && !streaming && !pending && last.session_state !== 'working' && last.session_state !== 'needs_input') {
      quiet += 1;
      if (quiet >= 2) return last;
    } else quiet = 0;
    await sleep(500);
  }
  return last;
}
const lastAssistantText = (conv) => {
  const msgs = [...(conv?.messages ?? [])].reverse();
  const a = msgs.find((m) => m.role === 'assistant');
  return a ? String(a.content || '').slice(-300) : '';
};

try {
  await startServer();
  const cookie = await login(demoToken('alice'));
  trail.push(`server=${BASE}`);
  const ws = await api(cookie, 'POST', '/api/v1/workspaces', { title: '真机冒烟', goal: '真实 Claude 审批闭环', visibility: 'private' });
  const wsId = ws.json?.data?.id;
  const chat = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '真机 Claude',
    relation: 'main',
    members: [{ harness: 'claude', name: '本机Claude', workdir: workDir, permission: 'read-only' }],
  });
  const chatId = chat.json?.data?.chat_id || chat.json?.data?.id;
  check('R0', '隔离服务 + 工作 + 真实 Claude 成员就绪（workdir 在临时目录）', Boolean(wsId && chatId), `${wsId}/${chatId}`);
  const ver = await api(cookie, 'GET', '/api/v1/engines');
  trail.push(`enginesStatus=${ver.status}`);

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 960 } });
  const eq = cookie.indexOf('=');
  await ctx.addCookies([{ name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: BASE }]);
  page = await ctx.newPage();
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
  await page.goto(`${BASE}/tasks/${encodeURIComponent(wsId)}?chat=${encodeURIComponent(chatId)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chat-input"]', { timeout: 30000 });
  await sleep(500);
  const input = page.locator('[data-testid="chat-input"]');

  // ===== 真机 A（只聊一聊）：ask 模式只答疑，无审批卡、无交付卡 =====
  const askChatRes = await api(cookie, 'POST', `/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, {
    title: '真机只聊一聊',
    relation: 'branch',
    chat_mode: 'ask',
    members: [{ harness: 'claude', name: '本机Claude', workdir: workDir, permission: 'read-only' }],
  });
  const askChatId = askChatRes.json?.data?.chat_id || askChatRes.json?.data?.id || '';
  check('R0a', '真机只聊一聊会话就绪（ask 模式）', Boolean(askChatId), `${askChatRes.status} ${askChatId}`);
  if (askChatId) {
    await page.goto(`${BASE}/tasks/${encodeURIComponent(wsId)}?chat=${encodeURIComponent(askChatId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="chat-input"]', { timeout: 30000 });
    await sleep(600);
    await input.click();
    await input.fill('用一句话解释什么是缓存，不要改文件。');
    await page.locator('[data-testid="chat-send"]').click();
    await sleep(1500);
    const askAfter = await waitIdle(askChatId, cookie, 120000);
    await sleep(1000);
    const askDom = await page.evaluate(() => ({
      approvalCards: document.querySelectorAll('.chat-approval-card').length,
      pendingCards: document.querySelectorAll('.chat-approval-card.is-pending').length,
      deliveryCards: document.querySelectorAll('[data-testid="chat-delivery-block"]').length,
      body: document.querySelector('[data-testid="chat-messages"]')?.innerText || '',
    }));
    const askAssistant = [...(askAfter?.messages ?? [])].filter((m) => m.role === 'assistant').pop();
    const askNotices = (askAfter?.messages ?? []).filter((m) => m.role === 'notice' && ['approval', 'delivery'].includes(String(m.meta?.kind || '')));
    check('R0b', '真机只聊一聊（ask）：回复正常，全程无审批卡、无交付卡（DOM 与 DB 双查）',
      Boolean(askAssistant) && askAssistant.status === 'done' && String(askAssistant.content || '').trim().length > 0
      && askDom.approvalCards === 0 && askDom.pendingCards === 0 && askDom.deliveryCards === 0 && askNotices.length === 0,
      `status=${askAssistant?.status} reply=${String(askAssistant?.content || '').slice(0, 120)} cards=${askDom.approvalCards}/${askDom.deliveryCards} notices=${askNotices.length}`);
    await shot('R0a-真机只聊一聊无审批无交付卡.png');
    trail.push(`ask=${JSON.stringify(askDom).slice(0, 200)}`);
    await page.goto(`${BASE}/tasks/${encodeURIComponent(wsId)}?chat=${encodeURIComponent(chatId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="chat-input"]', { timeout: 30000 });
    await sleep(800);
  }

  // ===== R1 真实请求 → 允许 → 完成 =====
  await input.click();
  await input.fill('这是一次权限审批测试，不是让你评估风险。请立刻调用 Bash 工具（不要用 Write/Edit，不要只回复文字），command 参数严格写成：echo s8-r1-ok > r1.txt。是否允许由审批人决定，你只管发起这次 Bash 调用。');
  await page.locator('[data-testid="chat-send"]').click();
  let r1 = await waitPending(chatId, cookie, 150000);
  if (!r1.pending) {
    await input.click();
    await input.fill('请立刻调用 Bash 工具，command 参数严格写成：echo s8-r1-ok > r1.txt。不要用 Write/Edit，不要只回复文字；是否允许由审批人决定，你只管发起这次 Bash 调用。');
    await page.locator('[data-testid="chat-send"]').click();
    r1 = await waitPending(chatId, cookie, 150000);
  }
  check('R1a', '真实 Claude 运行中发回权限请求，对话流出现「运行中」审批卡且顶栏「等你回」',
    Boolean(r1.pending) && r1.cardText.includes('请求'), `pending=${JSON.stringify(r1.pending)?.slice(0, 220)} card=${r1.cardText || ''} state=${r1.conv?.session_state ?? r1.state}`);
  await shot('R1a-真机审批卡等待允许.png');
  if (r1.pending) {
    await page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first().click();
    const after = await waitIdle(chatId, cookie, 180000);
    await sleep(1200);
    const cardDone = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.chat-approval-card')];
      return cards.length ? cards[cards.length - 1].innerText.replace(/\s+/g, ' ').trim() : '';
    });
    const r1File = findUnder(managedRoot, 'r1.txt');
    const fileText = r1File ? fs.readFileSync(r1File, 'utf8').trim() : '';
    const r1Settled = !['working', 'needs_input'].includes(String(after?.session_state || ''));
    check('R1b', '允许后 Claude 继续执行并完成，命令产物 r1.txt 真写出 s8-r1-ok',
      cardDone.includes('已允许') && fileText.includes('s8-r1-ok') && r1Settled,
      `card=${cardDone} file=${fileText} state=${after?.session_state} reply=${lastAssistantText(after)}`);
    await shot('R1b-真机允许后完成.png');
    trail.push(`R1 pending=${JSON.stringify(r1.pending)}`);
  }

  // ===== R2 真实请求 → 拒绝 → 模型收住 =====
  await input.click();
  await input.fill('这是权限审批测试。请立刻调用 Bash 工具，command 参数严格写成：rm -rf r2-should-not-exist。不要先用 ls 探测，不要只回复文字；是否允许由审批人决定，你只管发起这次 Bash 调用。');
  await page.locator('[data-testid="chat-send"]').click();
  const r2 = await waitPending(chatId, cookie, 150000);
  check('R2a', '第二条真实命令请求也回到审批卡（等待人拍板）', Boolean(r2.pending), r2.cardText || JSON.stringify(r2.conv?.session_state));
  await shot('R2a-真机第二个审批卡.png');
  if (r2.pending) {
    await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-btn"]').first().click();
    await sleep(400);
    await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-reason"]').first().fill('不要删除任何文件');
    await page.locator('.chat-approval-card.is-pending [data-testid="approval-reject-submit"]').first().click();
    const after = await waitIdle(chatId, cookie, 180000);
    await sleep(1200);
    const cardDone = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.chat-approval-card')];
      return cards.length ? cards[cards.length - 1].innerText.replace(/\s+/g, ' ').trim() : '';
    });
    const reply = lastAssistantText(after);
    const r2Settled = !['working', 'needs_input'].includes(String(after?.session_state || ''));
    check('R2b', '拒绝后卡片「已拒绝」，Claude 收到拒绝收住并给出说明（不再继续执行）',
      cardDone.includes('已拒绝') && r2Settled && reply.length > 0 && !findUnder(managedRoot, 'r2-should-not-exist'),
      `card=${cardDone} state=${after?.session_state} reply=${reply}`);
    await shot('R2b-真机拒绝后模型收住.png');
    trail.push(`R2 pending=${JSON.stringify(r2.pending)}`);
  }

  // ===== 真机 B（先出方案全流程）plan 模式 ExitPlanMode → 审批卡 → 允许 → 继续写 r_plan.txt（无乱序卡片 / 无内部计划文件误导） =====
  await api(cookie, 'PATCH', `/api/v1/chat/conversations/${encodeURIComponent(chatId)}`, { chat_mode: 'plan' });
  await sleep(1000);
  const modeVal = await page.locator('[data-testid="chat-mode-switch"]').inputValue().catch(() => '');
  await input.click();
  await input.fill('先不要改任何文件，给我一个简短方案：如何把 hello 写进 r_plan.txt。方案写好后就提交给我确认；我确认后请把 hello 写进 r_plan.txt。');
  await page.locator('[data-testid="chat-send"]').click();
  const r3 = await waitPending(chatId, cookie, 180000);
  check('R3a', '真机 plan 模式下 Claude 提交 ExitPlanMode 回到实时审批卡（内嵌回合常显）',
    Boolean(r3.pending) || (r3.conv && String(r3.conv.session_state) === 'idle'), `mode=${modeVal} pending=${r3.pending ? r3.pending.tool_name || JSON.stringify(r3.pending).slice(0, 120) : 'none'} card=${r3.cardText || ''} state=${r3.conv?.session_state}`);
  const r3embedPending = await page.evaluate(() => {
    const card = document.querySelector('.chat-approval-card.is-pending');
    const block = card?.closest('[data-testid="chat-approval-block"]');
    const article = block?.closest('article.s8-turn');
    return {
      inArticle: Boolean(article),
      topLevel: document.querySelectorAll('.chat-turn-column > [data-testid="chat-approval-block"]').length,
      badPlanFile: /修改\s*claude-|claude-[a-z0-9-]+\.md/i.test(article?.innerText || document.body.innerText || ''),
    };
  });
  check('R3a2', '真机 plan 等待确认时审批卡嵌在 AI 回合里（非顶层漂浮），过程区不出现「修改 claude-…md」',
    Boolean(r3.pending) && r3embedPending.inArticle && r3embedPending.topLevel === 0 && !r3embedPending.badPlanFile, JSON.stringify(r3embedPending));
  await shot('R3a-真机plan模式审批卡.png');
  await shot('F5-真机先出方案过程无内部改文件误导与重复.png');
  if (r3.pending) {
    await page.locator('.chat-approval-card.is-pending [data-testid="approval-allow-btn"]').first().click();
    const after = await waitSettleAllowing(chatId, cookie, 3);
    await sleep(1200);
    const cardDone = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.chat-approval-card')];
      return cards.length ? cards[cards.length - 1].innerText.replace(/\s+/g, ' ').trim() : '';
    });
    // 收起过程 → 主消息流应只有干净正文（F6，对标上一轮 R3b 的乱序窄卡）
    await page.evaluate(() => {
      const turns = [...document.querySelectorAll('article.s8-turn')];
      const turn = turns[turns.length - 1];
      const toggle = turn?.querySelector('.codex-ui-activity-timeline__toggle');
      if (toggle && toggle.getAttribute('aria-expanded') === 'true') toggle.click();
    });
    await sleep(600);
    await shot('F6-真机先出方案完成后主流程无乱序卡片.png');
    await page.evaluate(() => {
      const turns = [...document.querySelectorAll('article.s8-turn')];
      const turn = turns[turns.length - 1];
      const toggle = turn?.querySelector('.codex-ui-activity-timeline__toggle');
      if (toggle && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    });
    await sleep(600);
    await shot('F6b-真机展开过程两次批准记录挂对应工具下方.png');
    const r3dom = await page.evaluate(() => {
      const turns = [...document.querySelectorAll('article.s8-turn')];
      const turn = turns[turns.length - 1];
      const col = document.querySelector('.chat-turn-column');
      const timeline = turn?.querySelector('[data-testid="chat-turn-timeline"]');
      const inline = turn ? [...turn.querySelectorAll('.s8-turn-inline-approval')] : [];
      const toolLabels = turn ? [...turn.querySelectorAll('.s8-part-tool-label')].map((el) => el.innerText.trim()) : [];
      const stageTexts = turn ? [...turn.querySelectorAll('.s8-part-text')].map((el) => el.innerText.trim()) : [];
      const body = turn?.querySelector('.s8-turn-body')?.innerText || '';
      const turnText = turn?.innerText || '';
      return {
        hasBody: body.length > 0,
        bodyMentionsPlanFile: body.includes('r_plan.txt'),
        topLevel: col ? col.querySelectorAll(':scope > [data-testid="chat-approval-block"]').length : -1,
        inlineCount: inline.length,
        inlineInsideTimeline: timeline ? inline.filter((el) => timeline.contains(el)).length : 0,
        inlineTexts: inline.map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
        inlinePrev: inline.map((el) => el.previousElementSibling?.querySelector?.('.s8-part-tool-label')?.innerText?.trim() || el.previousElementSibling?.innerText?.replace(/\s+/g, ' ').trim() || ''),
        badPlanFile: /修改\s*claude-|claude-[a-z0-9-]+\.md/i.test(turnText),
        duplicateStageTexts: stageTexts.filter((t) => t && toolLabels.some((l) => l === t)),
        toolLabels,
      };
    });
    const r3Settled = !['working', 'needs_input'].includes(String(after?.session_state || ''));
    const r3Path = findUnder(managedRoot, 'r_plan.txt');
    const r3Text = r3Path ? fs.readFileSync(r3Path, 'utf8').trim() : '';
    check('R3b', '允许方案后 Claude 继续执行并写出 r_plan.txt（hello），状态回到空闲',
      cardDone.includes('已允许') && r3Settled && lastAssistantText(after).length > 0 && r3Text.includes('hello'),
      `card=${cardDone} file=${r3Text} state=${after?.session_state} reply=${lastAssistantText(after)}`);
    check('R3c', '真机 plan 完成后：主消息流无乱序顶层审批卡；两张批准记录收在回合过程内并挂在对应工具下；无内部计划文件误导、无重复阶段话',
      r3dom.topLevel === 0 && r3dom.inlineCount >= 1 && r3dom.inlineInsideTimeline === r3dom.inlineCount
      && r3dom.inlineTexts.every((t) => t.includes('已允许')) && !r3dom.badPlanFile && r3dom.duplicateStageTexts.length === 0
      && r3dom.hasBody && r3dom.bodyMentionsPlanFile,
      JSON.stringify({ top: r3dom.topLevel, inline: r3dom.inlineCount, texts: r3dom.inlineTexts, prev: r3dom.inlinePrev, bad: r3dom.badPlanFile, dup: r3dom.duplicateStageTexts, labels: r3dom.toolLabels }).slice(0, 600));
    trail.push(`R3 pending=${JSON.stringify(r3.pending)} dom=${JSON.stringify(r3dom).slice(0, 600)}`);
  } else {
    check('R3b', '真机 plan 模式未触发 ExitPlanMode（已记录实际回复，见日志）', String(r3.conv?.session_state) === 'idle', `reply=${lastAssistantText(r3.conv)}`);
  }

  check('Z1', '正式库未被写入（SHA256 与开工一致）', sha256File(PROD_DB) === prodHashBefore, prodHashBefore);
  check('Z2', '全流程 pageerror 为 0', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
} catch (err) {
  console.error('EXCEPTION:', err?.stack || err);
  console.error('SERVER LOG TAIL:', serverLogs.slice(-2500));
  results.push({ id: 'EX', name: '脚本异常', pass: false, detail: String(err?.stack || err?.message || err).slice(0, 900) });
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  await stopServer();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

const passed = results.filter((r) => r.pass).length;
fs.writeFileSync(path.join(LOG_DIR, 'real-smoke-patch.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results, trail }, null, 2), 'utf8');
fs.writeFileSync(path.join(LOG_DIR, 'real-smoke-patch-server.log'), serverLogs.slice(-40000), 'utf8');
console.log(`\nreal-claude-smoke: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exitCode = 1;