import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:8802';
const OUT = process.env.CWX_OUT ?? 'D:/Users/xianyu/Desktop/系统8/cwx-sandbox/shots';
const [A] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });

const errors = [];
const results = [];
const check = (label, ok) => { results.push(`${ok ? 'PASS' : 'FAIL'} · ${label}`); };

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

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: '填入 Alice' }).click();
await page.getByRole('button', { name: '登录' }).click();
await page.waitForSelector('nav', { timeout: 15000 });

await page.goto(`${BASE}/collab?workspace=${A}`, { waitUntil: 'networkidle' });
await page.waitForSelector('.cwx-stage');
await page.getByRole('button', { name: '进入交付工作空间' }).first().click();
await page.waitForSelector('.dwx');
await shot('20-交付工作空间-默认');

const leftText = await page.locator('.dwx-left').innerText();
check('交付清单列出产物与验证覆盖', leftText.includes('这次交什么') && leftText.includes('验证已覆盖这一版'));
check('验证结论含核对项与依据', leftText.includes('通过') && leftText.includes('依据'));

// 部分接受：取消一个产物
const boxes = page.locator('.dwx-pick input');
const total = await boxes.count();
await boxes.nth(1).uncheck();
await page.waitForTimeout(800);
check('取消勾选后提交按钮按剩余产物计数', (await page.getByRole('button', { name: /提交交付/ }).innerText()).includes(`${total - 1} 个产物`));
await boxes.nth(1).check();
await page.waitForTimeout(600);

// 审阅第二个产物（CSV 表格）
await page.locator('.dwx-item-hit').nth(1).click();
await page.waitForTimeout(500);
check('CSV 产物以表格审阅', (await page.locator('.dwx-table').count()) >= 1);
await shot('21-交付-审阅表格产物');

// 直接改稿 → 验证结论失效
await page.locator('.dwx-item-hit').nth(0).click();
await page.waitForTimeout(400);
await page.getByRole('button', { name: '直接改稿' }).click();
const editor = page.locator('.dwx-editor-area');
await editor.fill(`${await editor.inputValue()}\n\n补充：报价口径以最新客户确认为准。\n`);
await page.getByRole('button', { name: '保存为新版本' }).click();
await page.waitForTimeout(1500);
const afterEdit = await page.locator('.dwx-left').innerText();
check('改稿后验证结论标记为过期', (await page.locator('.dwx-head').innerText()).includes('结论已过期') && afterEdit.includes('产物在验证之后被改过'));
check('改稿后产物不再标为已覆盖', afterEdit.includes('验证后改过'));
check('改稿后要求重新验证可用', await page.getByRole('button', { name: '要求重新验证' }).isEnabled());
await shot('22-交付-改稿后结论过期');

// 要求重新验证 → 交接发起
await page.getByRole('button', { name: '要求重新验证' }).click();
await page.waitForTimeout(1800);
const afterHandoff = await page.locator('.dwx-left').innerText();
check('重新验证后提示已发起交接等待接收', afterHandoff.includes('已发起交接'));
check('重新验证后按钮不再可重复点击', !(await page.getByRole('button', { name: '要求重新验证' }).isEnabled()));
await shot('23-交付-已要求重新验证');

// 明确覆盖并提交
await page.locator('.dwx-left .wsx-select').nth(0).selectOption('team');
await page.locator('.dwx-left .wsx-select').nth(1).selectOption('pass');
await page.locator('.dwx-left textarea').nth(0).fill('我逐项看过：口径一致，报价与风险都写清了。');
const overrideBox = page.locator('.dwx-override input');
if (await overrideBox.count() > 0) await overrideBox.check();
await page.getByRole('button', { name: /提交交付/ }).click();
await page.waitForTimeout(2000);
const afterSubmit = await page.locator('.dwx-left').innerText();
check('提交后出现交付结果说明', afterSubmit.includes('这次交付已落盘'));
check('提交后交付记录带覆盖标记', afterSubmit.includes('覆盖了验证'));
await shot('24-交付-已提交');

// 撤回
const revokeBtn = page.getByRole('button', { name: '撤回这次交付' }).first();
if (await revokeBtn.count() > 0) {
  await revokeBtn.click();
  await page.waitForTimeout(1500);
  check('撤回后交付标记为已撤回', (await page.locator('.dwx-left').innerText()).includes('已撤回'));
  await shot('25-交付-已撤回');
}

// 退回生产 Agent 路径
await page.getByRole('button', { name: '退回生产 Agent' }).first().click();
await page.locator('.dwx-return textarea').fill('报价口径需要补一句最新客户确认。');
await page.getByRole('button', { name: '确认退回' }).click();
await page.waitForTimeout(1800);
check('退回后打开重新派发对话框', (await page.locator('.wsx-dialog').count()) >= 1);
await shot('26-交付-退回后重新派发');
await page.getByRole('button', { name: '取消' }).click();

// 1100 宽
await page.setViewportSize({ width: 1100, height: 900 });
await page.waitForTimeout(500);
await shot('27-交付-1100宽');

await browser.close();
console.log(results.join('\n'));
console.log(`console errors: ${errors.length}`);
for (const err of errors.slice(0, 8)) console.log('  !', err);
