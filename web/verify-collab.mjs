import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8802';
const OUT = process.env.CWX_OUT ?? 'D:/Users/xianyu/Desktop/系统8/cwx-sandbox/shots';
const [A, B, C] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });

const errors = [];
const results = [];

const browser = await chromium.launch({
  executablePath: process.env.CWX_CHROME ?? 'D:/DevCache/playwright-cache/chromium-1248/chrome-win64/chrome.exe',
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
page.on('pageerror', (err) => errors.push(String(err)));

const shot = async (name) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
};
const check = (label, ok) => { results.push(`${ok ? 'PASS' : 'FAIL'} · ${label}`); };

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: '填入 Alice' }).click();
await page.getByRole('button', { name: '登录' }).click();
await page.waitForSelector('nav', { timeout: 15000 });
check('登录成功', true);

/* ---------- 工作 A：完整闭环 ---------- */
await page.goto(`${BASE}/collab?workspace=${A}`, { waitUntil: 'networkidle' });
await page.waitForSelector('.cwx-stage', { timeout: 15000 });
await shot('01-协作工作空间-已验证');
check('过程按步骤分段', (await page.locator('.cwx-stage').count()) >= 4);
check('成员列出生产与验证 Agent', (await page.locator('.cwx-member').count()) >= 3);

await page.locator('.cwx-card').first().click();
await page.waitForSelector('.cwx-section');
await shot('02-执行详情');
const detailText = await page.locator('.cwx-side').innerText();
check('执行详情含输入/产物/指令/记录', ['输入与上下文', '产物', '消息与指令', '执行记录'].every((t) => detailText.includes(t)));

await page.locator('.cwx-card.is-handoff').first().click();
await shot('03-交接详情');
const handoffText = await page.locator('.cwx-side').innerText();
check('交接详情含控制权与携带产物', handoffText.includes('控制权') && handoffText.includes('携带的产物版本'));

await page.locator('.cwx-card.is-verification').first().click();
await shot('04-验证工作台');
const verifyText = await page.locator('.cwx-side').innerText();
check('验证工作台含核对项与绑定版本', verifyText.includes('核对项') && verifyText.includes('绑定的产物版本'));

/* ---------- 工作 B：执行中 ---------- */
await page.goto(`${BASE}/collab?workspace=${B}`, { waitUntil: 'networkidle' });
await page.waitForSelector('.cwx-stage');
await shot('05-协作工作空间-执行中');
check('顶部说明正在发生什么', (await page.locator('.cwx-now').innerText()).includes('正在执行'));

await page.locator('.cwx-card').first().click();
const side = page.locator('.cwx-side');
await side.getByRole('button', { name: '暂停', exact: true }).click();
await page.waitForTimeout(900);
await shot('06-运行已暂停');
check('暂停后运行状态为已暂停', (await side.innerText()).includes('已暂停'));
await side.getByRole('button', { name: '恢复', exact: true }).click();
await page.waitForTimeout(900);
check('恢复后回到执行中', (await side.innerText()).includes('执行中'));

await page.getByRole('button', { name: '派发这一步' }).first().click();
await page.waitForSelector('.wsx-dialog');
await shot('07-派发对话框');
const dialogText = await page.locator('.wsx-dialog').innerText();
check('派发对话框保留四项判断', ['能力匹配', '权限', 'Runtime', '你的确认'].every((t) => dialogText.includes(t)));
await page.getByRole('button', { name: '取消' }).click();

await page.locator('.cwx-member-hit').nth(1).click();
await shot('08-Agent工作身份');
const agentText = await page.locator('.cwx-side').innerText();
check('Agent 详情含身份/运行位置/能力权限', ['身份', '运行位置', '能力与权限'].every((t) => agentText.includes(t)));

/* ---------- 工作 C：交接待接收 → 写入结论 → 退回生产 ---------- */
await page.goto(`${BASE}/collab?workspace=${C}`, { waitUntil: 'networkidle' });
await page.waitForSelector('.cwx-stage');
await shot('09-交接待接收');
check('交接待接收时顶部说明等待接收', (await page.locator('.cwx-now').innerText()).includes('接收指令'));

await page.getByRole('button', { name: '写入验证结论' }).first().click();
await page.waitForSelector('.wsx-dialog');
await page.locator('.wsx-dialog .wsx-field select').first().selectOption('fail');
const rows = page.locator('.cwx-row');
await rows.nth(0).locator('input').nth(0).fill('促销节奏与库存风险齐全');
await rows.nth(0).locator('input').nth(1).fill('promo.md 表格第 2-3 行');
await page.getByRole('button', { name: '添加核对项' }).click();
await rows.nth(1).locator('input').nth(0).fill('门店陈列建议已给出');
await rows.nth(1).locator('select').selectOption('fail');
await rows.nth(1).locator('input').nth(1).fill('全文未出现陈列建议');
await page.locator('.wsx-dialog textarea').fill('缺门店陈列建议，退回补齐。');
await shot('10-写入验证结论');
await page.getByRole('button', { name: '写入验证结论' }).last().click();
await page.waitForTimeout(1200);
check('验证结论写入后出现验证卡片', (await page.locator('.cwx-card.is-verification').count()) >= 1);
await shot('11-验证未通过');

await page.getByRole('button', { name: '退回生产 Agent' }).first().click();
await page.locator('.cwx-return textarea').fill('补齐门店陈列建议，保留现有节奏与风险口径。');
await shot('12-退回生产');
await page.getByRole('button', { name: '确认退回并重新派发' }).click();
await page.waitForTimeout(1500);
check('退回后打开重新派发对话框', (await page.locator('.wsx-dialog').count()) >= 1);
await shot('13-退回后重新派发');
await page.getByRole('button', { name: '取消' }).click();

await page.setViewportSize({ width: 1100, height: 900 });
await page.waitForTimeout(500);
await shot('14-1100宽');

await browser.close();

console.log(results.join('\n'));
console.log(`console errors: ${errors.length}`);
for (const err of errors.slice(0, 8)) console.log('  !', err);
