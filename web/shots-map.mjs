import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.SHOT_BASE ?? 'http://127.0.0.1:8805';
const OUT = process.env.SHOT_OUT;
const WS = process.env.SHOT_WS ?? 'ws_2694350449c148';
const DLV = process.env.SHOT_DLV ?? 'dlv_e64c3197f3aa44';
const CAP = process.env.SHOT_CAP ?? 'sales-brief';
if (!OUT) throw new Error('SHOT_OUT required');
fs.mkdirSync(OUT, { recursive: true });

const pages = [
  ['01-home', '/'],
  ['02-work', '/work'],
  ['03-workspace', `/work/${WS}`],
  ['04-deliveries', '/deliveries'],
  ['05-delivery-detail', `/deliveries/${DLV}`],
  ['07-knowledge', '/knowledge'],
  ['09-memory', '/memory'],
  ['10-experience', '/experience'],
  ['13-data', '/data'],
  ['18-collab-messages', '/collab?view=messages'],
  ['19-collab', '/collab'],
  ['24-capabilities', '/capabilities'],
  ['26-capability-detail', `/capabilities/${CAP}`],
  ['27-capability-update', `/capabilities/${CAP}/update`],
  ['28-verifications', '/verifications'],
  ['31-agents', '/agents'],
  ['34-agent', '/agent'],
  ['36-identity', '/identity'],
  ['40-audit', '/audit'],
  ['41-settings', '/settings'],
];

const browser = await chromium.launch({
  executablePath: process.env.CWX_CHROME ?? 'D:/DevCache/playwright-cache/chromium-1248/chrome-win64/chrome.exe',
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: '填入 Alice' }).click();
await page.getByRole('button', { name: '登录' }).click();
await page.waitForSelector('nav', { timeout: 20000 });

const out = [];
for (const [name, path] of pages) {
  try {
    await page.goto(BASE + path, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
    const h = await page.evaluate(() => document.body.scrollHeight);
    out.push({ name, path, height: h, ok: true });
  } catch (e) {
    out.push({ name, path, ok: false, error: String(e).slice(0, 160) });
  }
}
await browser.close();
fs.writeFileSync(`${OUT}/_index.json`, JSON.stringify({ base: BASE, pages: out, consoleErrors: errors }, null, 1));
console.log(out.map((r) => `${r.ok ? 'OK ' : 'ERR'} ${r.name}${r.ok ? ' h=' + r.height : ''}`).join('\n'));
console.log('console errors: ' + errors.length);
