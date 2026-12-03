import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const people = JSON.parse(fs.readFileSync(path.resolve(here, '..', '..', 'data', 'people.json'), 'utf8')) as Array<{
  id: string;
  demo_token: string;
}>;
const tokenOf = (id: string) => people.find((person) => person.id === id)?.demo_token ?? '';

const SHOTS = path.resolve(here, '..', 'evidence', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

test.describe.configure({ mode: 'serial' });

let resultId = '';
let issuedToken = '';

async function login(page: import('@playwright/test').Page, personId: string) {
  await page.goto('/');
  await page.getByLabel('Agent Token').fill(tokenOf(personId));
  await page.getByRole('button', { name: '建立会话' }).click();
  await expect(page.getByRole('heading', { name: '工作台' })).toBeVisible();
}

test('匿名请求与错误 Token 都被服务端拒绝', async ({ page, request }) => {
  const anon = await request.get('/api/v1/overview');
  expect(anon.status()).toBe(401);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /用 Agent Token 进入/ })).toBeVisible();
  await page.getByLabel('Agent Token').fill('cc_not_a_real_token');
  await page.getByRole('button', { name: '建立会话' }).click();
  await expect(page.getByRole('alert')).toContainText(/Token 无效/);
  await page.screenshot({ path: path.join(SHOTS, '01-login.png'), fullPage: true });
});

test('登录后工作台来自真实 API', async ({ page }) => {
  await login(page, 'alice');
  await expect(page.locator('.page-title')).toHaveText('工作台');
  await expect(page.getByText('能力与知识台账')).toBeVisible();
  await expect(page.getByText('可见能力包')).toBeVisible();
  await expect(page.getByText('最近交付')).toBeVisible();
  const body = await page.locator('body').innerText();
  expect(body.toLowerCase()).not.toContain('mock');
  expect(body).not.toContain('提升工作效率');
  await page.screenshot({ path: path.join(SHOTS, '02-workbench.png'), fullPage: true });
});

test('能力获取写入服务端并在刷新后保留', async ({ page, request }) => {
  await login(page, 'alice');
  await page.goto('/capabilities/solo-to-team');
  await expect(page.getByRole('heading', { name: 'solo-to-team', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '获取能力包' }).click();
  await expect(page.getByText(/已获取 solo-to-team@0.2.0/)).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: '放弃获取' })).toBeVisible();
  const detail = await page.request.get('/api/v1/capabilities/solo-to-team');
  const payload = await detail.json();
  expect(payload.data.status.acquired).toBeTruthy();
  await expect(page.getByText('安装发生在你的电脑上')).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, '03-capability-detail.png'), fullPage: true });
});

test('知识检索返回 ACL 过滤结果并可追溯源文件', async ({ page }) => {
  await login(page, 'alice');
  await page.goto('/knowledge');
  await page.getByLabel('检索词').fill('内容团队 SOP');
  await expect(page.getByRole('link', { name: '内容团队 SOP' }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('link', { name: '内容团队 SOP' }).first().click();
  await expect(page.locator('.page-title')).toHaveText('内容团队 SOP');
  await expect(page.getByText(/team-content\/content-sop\.md/)).toBeVisible();
  await expect(page.getByText('完整内容哈希')).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, '04-knowledge-doc.png'), fullPage: true });
});

test('记忆写入落盘、刷新可读、删除生效', async ({ page }) => {
  await login(page, 'alice');
  await page.goto('/memory');
  await page.getByRole('button', { name: '新建记忆' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Key/).fill('e2e-memory-key');
  await dialog.getByLabel('内容').fill('这条记忆由 Playwright 写入，刷新后仍应存在。');
  await dialog.getByLabel(/标签/).fill('e2e, 持久化');
  await dialog.getByRole('button', { name: '写入服务端' }).click();
  await expect(page.getByText('e2e-memory-key', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('e2e-memory-key', { exact: true })).toBeVisible();
  const row = page.locator('.memory-row').filter({ hasText: 'e2e-memory-key' });
  await row.getByRole('button', { name: '删除' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page.getByText('e2e-memory-key', { exact: true })).toHaveCount(0);
});

test('浏览器上传真实产物，服务端重算哈希并入库', async ({ page, request }) => {
  await login(page, 'alice');
  await page.goto('/deliveries/new');
  await page.getByLabel(/Run ID/).fill('web-e2e-01');
  await page.getByLabel('任务').fill('Playwright 真实上传闭环');
  await page.getByLabel('Agent / Runtime').fill('playwright');
  await page.getByLabel(/摘要/).fill('由 E2E 上传的 markdown 产物，用于核验证据矩阵。');
  await page.getByLabel('Agent 自报验收').selectOption('pass');
  await page.getByLabel('验收备注').fill('产物可打开');
  await page.setInputFiles('input[type=file]', {
    name: 'report.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# E2E 产物\n\n这是一次真实上传，服务端会重新计算哈希。\n', 'utf8'),
  });
  await expect(page.getByText('待上传')).toBeVisible();
  await page.getByRole('button', { name: '上传并提交' }).click();
  await expect(page).toHaveURL(/\/deliveries\/alice(%3A|:)web-e2e-01/, { timeout: 25_000 });
  resultId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
  await expect(page.getByText('证据核验')).toBeVisible();
  const integrity = page.locator('.evidence-row').filter({ hasText: '文件完整性' });
  await expect(integrity).toContainText('PASS');
  const artifactText = await (await page.request.get(`/api/v1/results/${encodeURIComponent(resultId)}/artifacts/0`)).text();
  expect(artifactText).toContain('这是一次真实上传');
  await page.screenshot({ path: path.join(SHOTS, '05-delivery-detail.png'), fullPage: true });
});

test('接受决定与共享范围写入后证据矩阵更新', async ({ page }) => {
  await login(page, 'alice');
  await page.goto(`/deliveries/${encodeURIComponent(resultId)}`);
  await expect(page.getByRole('heading', { name: 'Playwright 真实上传闭环' })).toBeVisible();
  await page.getByRole('button', { name: '接受', exact: true }).click();
  await expect(page.getByText(/接受决定已更新为/)).toBeVisible();
  const decisionRow = page.locator('.evidence-row').filter({ hasText: '接受决定' });
  await expect(decisionRow).toContainText('PASS');
  await page.reload();
  await expect(page.locator('.evidence-row').filter({ hasText: '接受决定' })).toContainText('PASS');

  await page.getByLabel('共享范围').selectOption('team');
  await page.getByRole('button', { name: '更新共享范围' }).click();
  await expect(page.getByText(/共享范围已改为/)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('共享范围')).toHaveValue('team');
});

test('Token 签发只显示一次并可撤销', async ({ page, request }) => {
  await login(page, 'alice');
  await page.goto('/identity');
  await page.getByRole('button', { name: '签发 Agent Token' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('名称').fill('e2e-token');
  await dialog.getByRole('button', { name: '签发', exact: true }).click();
  await expect(dialog.getByText('只显示这一次', { exact: true })).toBeVisible();
  issuedToken = (await dialog.locator('.token-value').innerText()).trim();
  expect(issuedToken).toMatch(/^cc_[0-9a-f]{64}$/);
  await dialog.getByRole('button', { name: '我已保存，关闭' }).click();
  const row = page.locator('.token-row').filter({ hasText: 'e2e-token' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认撤销' }).click();
  await expect(page.locator('.token-row').filter({ hasText: 'e2e-token' })).toContainText('已撤销');
  const list = await (await page.request.get('/api/v1/tokens')).text();
  expect(list).not.toContain(issuedToken);
  await page.screenshot({ path: path.join(SHOTS, '06-identity-tokens.png'), fullPage: true });
});

test('吊销后的 Token 立即无法建立会话', async ({ request }) => {
  const loginAttempt = await request.post('/api/v1/session', {
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    data: { token: issuedToken },
  });
  expect(loginAttempt.status()).toBe(401);
});

test('跨身份访问被服务端拒绝：同团队可见，他团队不可见', async ({ browser }) => {
  const bobCtx = await browser.newContext();
  const bob = await bobCtx.newPage();
  await login(bob, 'bob');
  await bob.goto('/deliveries');
  await expect(bob.getByText('Playwright 真实上传闭环')).toBeVisible();
  await bobCtx.close();

  const carolCtx = await browser.newContext();
  const carol = await carolCtx.newPage();
  await login(carol, 'carol');
  await carol.goto('/deliveries');
  await expect(carol.getByText('Playwright 真实上传闭环')).toHaveCount(0);
  const denied = await carol.request.get(`/api/v1/results/${encodeURIComponent(resultId)}`);
  expect(denied.status()).toBe(404);
  await carolCtx.close();

  const anonCtx = await browser.newContext();
  const anonPage = await anonCtx.newPage();
  const anonymous = await anonPage.request.get(`/api/v1/results/${encodeURIComponent(resultId)}`);
  expect(anonymous.status()).toBe(401);
  await anonCtx.close();
});

test('Agent 连接页的诊断是真实请求', async ({ page }) => {
  await login(page, 'alice');
  await page.goto('/agent');
  await page.getByRole('button', { name: '匿名探测' }).click();
  const card = page.locator('.card').filter({ hasText: '匿名探测结果' });
  await expect(card).toContainText('401');
  await expect(card).toContainText('YES');
  await page.screenshot({ path: path.join(SHOTS, '07-agent.png'), fullPage: true });
});

test('设置页如实列出未实现边界', async ({ page }) => {
  await login(page, 'alice');
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '已声明边界' })).toBeVisible();
  await expect(page.getByText('未实现').first()).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, '08-settings.png'), fullPage: true });
});
