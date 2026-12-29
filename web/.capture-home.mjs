import { chromium } from '@playwright/test';
import fs from 'node:fs';

const out = 'D:/Users/xianyu/Desktop/系统8/capcloud/artifacts/homepage-rework';
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, locale: 'zh-CN' });

await page.goto('http://127.0.0.1:8801/');
await page.getByRole('button', { name: '填入 Alice' }).click();
await page.getByRole('button', { name: '登录', exact: true }).click();
await page.getByRole('heading', { name: '工作台' }).waitFor();
await page.getByRole('link', { name: 'solo-to-team' }).first().waitFor();
await page.waitForTimeout(7000);
await page.screenshot({ path: `${out}/after-home.png`, fullPage: true });

await page.getByRole('textbox', { name: '全局能力搜索' }).fill('solo');
await page.locator('.home-result-group').first().waitFor();
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/search-solo.png`, fullPage: true });

await page.getByRole('textbox', { name: '全局能力搜索' }).fill('zzzz-no-match');
await page.getByText('没有匹配结果').waitFor();
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/search-empty.png`, fullPage: true });

await page.setViewportSize({ width: 1280, height: 900 });
await page.goto('http://127.0.0.1:8801/');
await page.getByRole('heading', { name: '工作台' }).waitFor();
await page.getByRole('link', { name: 'solo-to-team' }).first().waitFor();
await page.waitForTimeout(7000);
await page.screenshot({ path: `${out}/after-home-1280.png`, fullPage: true });

await browser.close();

