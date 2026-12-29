import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(here, '..', 'evidence', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const PASSWORD_OF: Record<string, string> = { alice: 'alice123', bob: 'bob123', carol: 'carol123' };

async function login(page: import('@playwright/test').Page, personId: string) {
  await page.goto('/');
  await page.getByLabel('账号').fill(personId);
  await page.getByLabel('密码').fill(PASSWORD_OF[personId]);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '你现在要完成什么？' })).toBeVisible();
  await expect(page.locator('.s8-agent-chip')).not.toContainText('检测连接');
}

test.describe('System8 生产力工作空间', () => {
  test('从工作入口到交付、画布与数据引用的真实闭环', async ({ page }) => {
    test.setTimeout(120_000);
    const stamp = Date.now();
    await login(page, 'carol');
    await expect(page.getByText('继续上次的工作')).toBeVisible();
    await expect(page.locator('.skeleton')).toHaveCount(0);
    await expect(page.locator('.home-cap-row').first()).toBeVisible();
    // 同一份 E2E 数据库会被其他规格写入真实的 Agent 回传记录，分两种真实状态校验：
    // 无回报时显示「未配置」，有回报时显示回报明细与「已配置」。
    const agentStateBlock = page.locator('.home-agent-state');
    if (await agentStateBlock.count() === 0) {
      await expect(page.locator('.home-runtime-state').first()).toContainText('已配置');
    } else {
      await expect(agentStateBlock).toContainText('未配置');
    }
    await page.screenshot({ path: path.join(SHOTS, 'v1-home-empty.png'), fullPage: false });

    const goal = `客户沟通简报 E2E-${stamp}：把 12 月 6 日与王先生的沟通整理成一页销售简报，写清需求、异议和下一步。`;
    await page.getByLabel('描述你要完成的工作').fill(goal);
    await page.getByRole('button', { name: '添加能力', exact: true }).click();
    const capDialog = page.getByRole('dialog', { name: '选择能力' });
    await expect(capDialog).toBeVisible();
    await capDialog.locator('.home-picker-row').filter({ hasText: 'sales-brief' }).click();
    await expect(page.getByText('sales-brief').first()).toBeVisible();
    await page.getByRole('button', { name: '开始工作' }).click();

    await expect(page).toHaveURL(/\/work\/ws_/);
    const wsId = page.url().split('/work/')[1];
    await expect(page.locator('.ws-title-input')).toHaveValue(new RegExp(`客户沟通简报 E2E-${stamp}`));
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'brief.md' })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-workspace-empty.png'), fullPage: false });

    const brief = [
      '# 客户沟通简报',
      '',
      `E2E-${stamp}`,
      '',
      '## 客户',
      '王先生',
      '',
      '## 需求',
      '希望先看一版脱敏样例，再决定数据迁移方案。',
      '',
      '## 异议',
      '担心迁移周期与历史数据完整度。',
      '',
      '## 下一步',
      '下周一 14:00 前给出一版样例，并约下一次沟通。',
    ].join('\n');
    const editor = page.getByLabel('编辑产物 brief.md');
    await editor.fill(brief);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('已保存到云端')).toBeVisible();

    await page.getByRole('button', { name: '添加', exact: true }).click();
    const inputDialog = page.getByRole('dialog', { name: '添加输入' });
    await inputDialog.getByLabel('名称').fill('12-06 客户沟通记录');
    await inputDialog.getByLabel('内容').fill('客户关心交付周期，担心数据迁移风险；希望先看一版样例，下周一下午再沟通。');
    await inputDialog.getByRole('button', { name: '加入工作' }).click();
    await expect(page.locator('.ws-input-name').filter({ hasText: '12-06 客户沟通记录' })).toBeVisible();

    await page.reload();
    await expect(page.getByLabel('编辑产物 brief.md')).toHaveValue(new RegExp(`E2E-${stamp}`));
    await expect(page.locator('.ws-input-name').filter({ hasText: '12-06 客户沟通记录' })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-workspace.png'), fullPage: false });
    const workspaceOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(workspaceOverflow, 'workspace overflow at 1440').toBeFalsy();

    await page.getByRole('button', { name: '提交交付', exact: true }).first().click();
    const submitDialog = page.getByRole('dialog', { name: '提交交付' });
    await expect(submitDialog.locator('.ws-check-row').filter({ hasText: 'brief.md' })).toBeVisible();
    await submitDialog.getByRole('button', { name: '提交交付', exact: true }).click();
    const doneDialog = page.getByRole('dialog', { name: '交付已接收' });
    await expect(doneDialog).toBeVisible();
    await expect(doneDialog.getByText('已写入交付中心')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-submitted.png'), fullPage: false });
    await doneDialog.getByRole('link', { name: '查看证据与接受决定' }).click();
    await expect(page.getByText('证据核验')).toBeVisible();
    await expect(page.getByText('PASS').first()).toBeVisible();
    await expect(page.locator('.dlv-markdown')).toContainText('客户');
    await expect(page.locator('.toast')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, 'v1-delivery-evidence.png'), fullPage: false });

    await page.goto(`/work/${wsId}`);
    await expect(page.locator('.ws-title-input')).toBeVisible();
    await expect(page.locator('.ws-inspector-block').filter({ hasText: '当前进度' })).toContainText('本轮已提交');
    await expect(page.locator('.ws-plan-row.is-next')).toHaveCount(0);

    const editorV2 = page.getByLabel('编辑产物 brief.md');
    await editorV2.fill(`${brief}\n\n## 版本 2\n补充：给出脱敏样例的时间与负责人。`);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('已保存到云端')).toBeVisible();
    await page.getByRole('button', { name: '提交新版本', exact: true }).first().click();
    const submitDialogV2 = page.getByRole('dialog', { name: '提交交付' });
    await submitDialogV2.getByRole('button', { name: '提交交付', exact: true }).click();
    const doneDialogV2 = page.getByRole('dialog', { name: '交付已接收' });
    await expect(doneDialogV2).toBeVisible();
    await doneDialogV2.getByRole('link', { name: '查看证据与接受决定' }).click();
    await expect(page.getByRole('heading', { name: '交付已接收' })).toHaveCount(0);
    await expect(page.locator('.dlv-version-select')).toHaveCount(1);
    await expect(page.locator('.dlv-head-actions')).toContainText('回到工作空间编辑');
    await page.getByRole('button', { name: '与上一版比较' }).click();
    const compareDialog = page.getByRole('dialog', { name: '版本比较' });
    await expect(compareDialog).toBeVisible();
    await expect(compareDialog.locator('.dlv-compare-col')).toHaveCount(2);
    await expect(compareDialog.locator('.dlv-compare-text').nth(1)).toContainText('版本 2');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'v1-delivery-compare.png'), fullPage: false });
    await compareDialog.locator('.dialog-actions').getByRole('button', { name: '关闭', exact: true }).click();

    await page.goto(`/collab?workspace=${wsId}`);
    await expect(page.getByRole('heading', { name: '执行画布' })).toBeVisible();
    await expect(page.getByRole('button', { name: '已提交，不可重新执行' })).toBeDisabled();
    await expect(page.locator('.collab-notice')).toContainText('本轮已提交');
    const composeNode = page.locator('.collab-node').filter({ hasText: 'sales-brief' }).first();
    await composeNode.click();
    const nodeTitle = `起草简报 E2E-${stamp}`;
    await page.locator('#node-title').fill(nodeTitle);
    await page.getByRole('button', { name: '保存计划' }).click();
    await expect(page.locator('.collab-dirty')).toHaveText('计划已保存');
    await page.reload();
    await expect(page.locator('.collab-node').filter({ hasText: nodeTitle })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-collab.png'), fullPage: false });

    await page.goto('/data');
    await expect(page.getByRole('heading', { name: '数据空间' })).toBeVisible();
    await expect(page.locator('.data-row').first()).toBeVisible();
    await page.locator('.data-row').first().click();
    await expect(page.locator('.data-preview-title')).toBeVisible();
    await page.getByRole('button', { name: '质量检查', exact: true }).click();
    await expect(page.locator('.data-quality-status')).toContainText('/5');
    await page.screenshot({ path: path.join(SHOTS, 'v1-data-quality.png'), fullPage: false });
    await page.getByRole('button', { name: '创建数据产品', exact: true }).click();
    const productDialog = page.getByRole('dialog', { name: '创建数据产品' });
    await expect(productDialog).toBeVisible();
    await productDialog.getByRole('button', { name: '创建为工作', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '数据产品已建立' })).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'v1-data-product.png'), fullPage: false });
    await page.getByRole('button', { name: '留在数据空间', exact: true }).click();
    await page.screenshot({ path: path.join(SHOTS, 'v1-data.png'), fullPage: false });
    await page.getByRole('button', { name: '加入工作' }).click();
    const addDialog = page.getByRole('dialog', { name: '加入工作' });
    await addDialog.locator('select').selectOption(wsId);
    await addDialog.getByRole('button', { name: '加入', exact: true }).click();
    await page.goto(`/work/${wsId}`);
    await expect(page.locator('.ws-input-name').filter({ hasText: /知识：/ })).toBeVisible();

    await page.goto('/');
    await expect(page.locator('.home-work-card').first()).toBeVisible();
    await expect(page.locator('.home-work-card').first()).toContainText(`E2E-${stamp}`);
    await expect(page.locator('.home-cap-row').first()).toBeVisible();
    await expect(page.locator('.home-data-item').first()).toBeVisible();
    // 头部连接提示只表示「是否存在历史主动回报」，同一 E2E 库中其他规格可能已写入回报记录。
    await expect(page.locator('.s8-agent-chip')).toContainText(/Agent (未配置|已配置)/);
    await page.screenshot({ path: path.join(SHOTS, 'v1-home.png'), fullPage: false });

    await page.goto(`/work/${wsId}`);
    const deliveryRow = page.locator('.ws-delivery-row').first();
    page.once('dialog', (dialog) => dialog.accept());
    await deliveryRow.getByRole('button', { name: '撤回', exact: true }).click();
    await expect(deliveryRow).toHaveClass(/is-revoked/);
    await expect(page.locator('.ws-status')).toHaveText('草稿');
    await expect(page.locator('.toast')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, 'v1-delivery-revoked.png'), fullPage: false });
  });

  test('能力发现：选择能力直接建立真实工作', async ({ page }) => {
    await login(page, 'carol');
    await page.goto('/capabilities');
    await expect(page.getByRole('heading', { name: '能力发现' })).toBeVisible();
    const card = page.locator('.caps-card').filter({ hasText: 'sales-brief' }).first();
    await expect(card).toBeVisible();
    await expect(page.getByText('GET /api/v1/capabilities')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, 'v1-capabilities.png'), fullPage: false });
    await card.getByRole('link', { name: /sales-brief/ }).click();
    await expect(page.locator('.cap-use-rail')).toBeVisible();
    await expect(page.getByRole('heading', { name: /用 sales-brief 产出一份可交付结果/ })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-capability-detail.png'), fullPage: false });
    await page.goto('/capabilities');
    await expect(page.getByRole('heading', { name: '能力发现' })).toBeVisible();
    await card.getByRole('button', { name: '在工作中使用' }).click();
    await expect(page).toHaveURL(/\/work\/ws_/);
    await expect(page.locator('.ws-title-input')).toHaveValue(/sales-brief/);
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'brief.md' })).toBeVisible();
  });

  test('协作画布：节点派发、暂停阻塞与重跑状态真实落库', async ({ page }) => {
    test.setTimeout(90_000);
    await login(page, 'carol');
    await page.getByLabel('描述你要完成的工作').fill(`协作状态检查 E2E-${Date.now()}`);
    await page.getByRole('button', { name: '开始工作' }).click();
    await expect(page).toHaveURL(/\/work\/ws_/);
    const wsId = page.url().split('/work/')[1];
    await page.goto(`/collab?workspace=${wsId}`);
    await expect(page.getByRole('heading', { name: '执行画布' })).toBeVisible();
    const inputNode = page.locator('.collab-node').filter({ hasText: '准备输入' }).first();
    await inputNode.click();
    await page.getByRole('button', { name: '派发到本地执行' }).click();
    const drawer = page.getByRole('dialog', { name: '节点交接任务书' });
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.locator('.collab-ws-status')).toHaveText('进行中');
    await expect(inputNode).toContainText('执行中');
    await page.getByRole('button', { name: '暂停' }).click();
    await expect(page.locator('.collab-ws-status')).toHaveText('已暂停');
    await expect(inputNode).toContainText('阻塞');
    await page.screenshot({ path: path.join(SHOTS, 'v1-collab-paused.png'), fullPage: false });
    await page.getByRole('button', { name: '从失败处重跑' }).click();
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.locator('.collab-ws-status')).toHaveText('进行中');
    await expect(inputNode).toContainText('执行中');
  });

  test('空工作空间：没有产物时先创建，不显示假编辑器', async ({ page }) => {
    await login(page, 'alice');
    await page.getByLabel('描述你要完成的工作').fill(`整理本周销售数据 E2E-${Date.now()}，输出可复核的分析结论。`);
    await page.getByRole('button', { name: '开始工作' }).click();
    await expect(page).toHaveURL(/\/work\/ws_/);
    await expect(page.getByText('中央生产区还没有产物')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-workspace-no-artifact.png'), fullPage: false });
    await page.getByRole('button', { name: '新建产物', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建产物' });
    await dialog.getByRole('button', { name: '创建并打开' }).click();
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'brief.md' })).toBeVisible();
    const editor = page.getByLabel('编辑产物 brief.md');
    await expect(editor).toBeVisible();
    await editor.fill(`手工创建产物也应推进当前进度 E2E-${Date.now()}。`);
    await expect(page.locator('.ws-plan-meta').filter({ hasText: '正文已保存 · 提交时一并确认' })).toBeVisible();
  });

  test('空状态：新身份没有工作，也能开始', async ({ page }) => {
    await login(page, 'bob');
    await expect(page.getByText('还没有工作。')).toBeVisible();
    await expect(page.getByText(/在上面写清目标/)).toBeVisible();
    await expect(page.locator('.skeleton')).toHaveCount(0);
    const bobAgentState = page.locator('.home-agent-state');
    if (await bobAgentState.count() === 0) {
      await expect(page.locator('.home-runtime-state').first()).toContainText('已配置');
    } else {
      await expect(bobAgentState).toContainText('未配置');
    }
    await page.screenshot({ path: path.join(SHOTS, 'v1-home-empty-bob.png'), fullPage: false });
  });

  test('失败状态：工作列表读取失败时说明原因，不伪造数据', async ({ page }) => {
    await login(page, 'bob');
    await page.route('**/api/v1/workspaces', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'TEST_FAILURE', message: '工作列表测试失败' } }),
    }));
    await page.reload();
    await expect(page.getByText('工作列表读取失败。检查服务后重试。')).toBeVisible();
    await expect(page.getByRole('button', { name: '重试', exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-home-failure.png'), fullPage: false });
  });

  test('桌面与平板无横向溢出，移动端保留主要操作', async ({ page }) => {
    await login(page, 'carol');
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(overflow, `home overflow at ${width}`).toBeFalsy();
    }
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(page.getByRole('button', { name: '开始工作' })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'v1-home-mobile.png'), fullPage: false });
    await page.getByRole('button', { name: '打开主导航' }).click();
    await expect(page.locator('.s8-drawer')).toHaveClass(/is-open/);
    await expect(page.locator('.s8-drawer')).toHaveCSS('transform', 'none');
    await page.screenshot({ path: path.join(SHOTS, 'v1-mobile-nav.png'), fullPage: false });
    await page.locator('.s8-drawer').getByText('协作', { exact: true }).click();
    await expect(page).toHaveURL(/\/collab/);
    await expect(page.locator('.s8-drawer')).not.toHaveClass(/is-open/);

    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto('/');
    await page.getByLabel('描述你要完成的工作').fill(`平板协作面板检查 E2E-${Date.now()}，确认右栏可按需打开。`);
    await page.getByRole('button', { name: '开始工作' }).click();
    await expect(page).toHaveURL(/\/work\/ws_/);
    await expect(page.locator('.ws-title-input')).toBeVisible();
    await expect(page.locator('.ws-inspector')).toBeHidden();
    await page.getByRole('button', { name: '协作面板' }).click();
    await expect(page.locator('.ws-inspector')).toBeVisible();
    await expect(page.locator('.ws-inspector')).toHaveCSS('position', 'fixed');
    await page.screenshot({ path: path.join(SHOTS, 'v1-workspace-tablet-panel.png'), fullPage: false });
    await page.locator('.ws-inspector').getByRole('button', { name: '收起', exact: true }).click();
    await expect(page.locator('.ws-inspector')).toBeHidden();
  });
});
