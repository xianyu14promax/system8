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
}

async function startWork(page: import('@playwright/test').Page, goal: string) {
  await page.getByLabel('描述你要完成的工作').fill(goal);
  await page.getByRole('button', { name: '开始工作' }).click();
  await expect(page).toHaveURL(/\/work\/ws_/);
  return page.url().split('/work/')[1];
}

test.describe('System8 P4.1 真实工作上下文与多产物', () => {
  test('业务对象、生产/验证 Agent 与结构化 Agent 上下文真实持久化', async ({ page }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    await login(page, 'carol');
    const wsId = await startWork(page, `P4.1 上下文 E2E-${stamp}：整理客户王先生的交付要求，输出一页可交接简报。`);

    await page.getByRole('button', { name: '添加', exact: true }).click();
    const inputDialog = page.getByRole('dialog', { name: '添加输入' });
    await inputDialog.getByLabel('名称').fill('客户沟通记录');
    await inputDialog.getByLabel('内容').fill('客户关心交付周期，担心数据迁移风险；希望先看一版样例。');
    await inputDialog.getByRole('button', { name: '加入工作' }).click();
    await expect(page.locator('.ws-input-name').filter({ hasText: '客户沟通记录' })).toBeVisible();

    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const contextDialog = page.getByRole('dialog', { name: '编辑工作上下文' });
    await expect(contextDialog).toBeVisible();
    await contextDialog.getByLabel('类型', { exact: true }).fill('客户');
    await contextDialog.getByLabel('名称').fill('王先生');
    await contextDialog.getByLabel('业务标识').fill('customer-wang-p41');
    await contextDialog.getByLabel('Runtime / Agent 标识').fill('local-codex-p41');
    await contextDialog.getByLabel('Runtime 类型').fill('codex');
    await contextDialog.getByRole('button', { name: '添加 Agent' }).click();
    await contextDialog.getByRole('button', { name: '添加 Agent' }).click();
    const agentRows = contextDialog.locator('.ws-agent-editor-row');
    await agentRows.nth(0).getByPlaceholder('local-codex').fill('local-codex-p41');
    await agentRows.nth(1).getByPlaceholder('local-codex').fill('local-claude-p41');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'p41-context-editor.png'), fullPage: false });
    await contextDialog.getByRole('button', { name: '保存上下文' }).click();
    await expect(contextDialog).toHaveCount(0);
    await expect(page.locator('.ws-business-name')).toHaveText('王先生');
    await expect(page.locator('.ws-agent-row')).toHaveCount(2);
    await expect(page.locator('.ws-agent-row').filter({ hasText: '本地生产 Agent' })).toBeVisible();
    await expect(page.locator('.ws-agent-row').filter({ hasText: '独立验证 Agent' })).toBeVisible();

    await page.getByRole('button', { name: '标记准备就绪' }).click();
    await expect(page.locator('.ws-context-ready')).toContainText('上下文已准备');
    await expect(page.locator('.ws-status')).toHaveText('上下文就绪');
    await page.reload();
    await expect(page.locator('.ws-context-ready')).toContainText('上下文已准备');
    await expect(page.locator('.ws-business-name')).toHaveText('王先生');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'p41-context-ready.png'), fullPage: false });

    await page.getByRole('button', { name: 'Agent 上下文' }).click();
    const agentContext = page.getByRole('dialog', { name: '交给本地 Agent 的上下文' });
    await expect(agentContext).toBeVisible();
    await expect(agentContext.locator('.ws-context-summary-cell').filter({ hasText: '业务对象' })).toContainText('客户 · 王先生');
    await expect(agentContext.locator('.ws-context-summary-cell').filter({ hasText: '输入' })).toContainText('1 项');
    await expect(agentContext.locator('.ws-context-agent-row')).toHaveCount(2);
    await expect(agentContext.locator('.ws-context-json-preview')).toContainText('"schema_version": 1');
    await expect(agentContext.locator('.ws-context-json-preview')).toContainText('"business"');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'p41-agent-context.png'), fullPage: false });
    await agentContext.getByRole('button', { name: '关闭', exact: true }).click();

    await page.goto(`/work/${wsId}`);
    await expect(page.locator('.ws-context-ready')).toContainText('上下文已准备');
  });

  test('多产物切换、类型预览、版本历史与恢复不删除旧快照', async ({ page }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    await login(page, 'carol');
    await startWork(page, `P4.1 多产物 E2E-${stamp}：同时产出 JSON 数据、HTML 预览与 Markdown 说明。`);
    await expect(page.getByText('中央生产区还没有产物')).toBeVisible();

    await page.getByRole('button', { name: '新建产物', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建产物' });
    await dialog.getByLabel('文件名').fill('analysis.json');
    await dialog.getByLabel('类型').selectOption('json');
    await dialog.getByLabel('初始内容').fill('{"total":1}');
    await dialog.getByRole('button', { name: '创建并打开' }).click();
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'analysis.json' })).toBeVisible();

    const editor = page.getByLabel('编辑产物 analysis.json');
    await expect(editor).toHaveValue('{"total":1}');
    await editor.fill('{"total":2}');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('已保存到云端')).toBeVisible();
    await editor.fill('{"total":3}');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.locator('.ws-editor-foot')).toContainText('版本 v3');

    await page.getByRole('button', { name: /历史 v3/ }).click();
    const history = page.getByRole('dialog', { name: '版本历史 · analysis.json' });
    await expect(history).toBeVisible();
    await expect(history.locator('.ws-history-row')).toHaveCount(3);
    await history.locator('.ws-history-row').filter({ hasText: 'v1' }).click();
    await expect(history.locator('.ws-history-col-title').first()).toContainText('历史版本 v1');
    await expect(history.locator('.ws-history-compare')).toContainText('{"total":1}');
    await page.waitForTimeout(4500);
    await page.screenshot({ path: path.join(SHOTS, 'p41-artifact-history.png'), fullPage: false });
    page.once('dialog', (confirm) => confirm.accept());
    await history.getByRole('button', { name: '恢复为当前' }).click();
    await expect(history).toHaveCount(0);
    await expect(page.getByLabel('编辑产物 analysis.json')).toHaveValue('{"total":1}');
    await expect(page.locator('.ws-editor-foot')).toContainText('版本 v4');
    await expect(page.locator('.ws-artifact-row').filter({ hasText: 'analysis.json' })).toContainText('v4');

    await page.locator('.ws-artifact-tab.is-add').click();
    const htmlDialog = page.getByRole('dialog', { name: '新建产物' });
    await htmlDialog.getByLabel('文件名').fill('preview.html');
    await htmlDialog.getByLabel('类型').selectOption('html');
    await htmlDialog.getByLabel('初始内容').fill('<h1>P4.1 多产物预览</h1><p>HTML 在无脚本沙箱中渲染。</p>');
    await htmlDialog.getByRole('button', { name: '创建并打开' }).click();
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'preview.html' })).toBeVisible();
    await page.locator('.ws-artifact-tab').filter({ hasText: 'preview.html' }).click();
    await expect(page.getByLabel('编辑产物 preview.html')).toBeVisible();
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await expect(page.locator('.ws-html-preview iframe')).toBeVisible();
    await expect(page.locator('.ws-preview-note')).toContainText('无脚本沙箱');
    await page.waitForTimeout(4500);
    await page.screenshot({ path: path.join(SHOTS, 'p41-multi-artifact.png'), fullPage: false });
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'analysis.json' })).toBeVisible();
  });

  test('关联真实执行记录会导入文本产物并标记来源', async ({ page }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    await login(page, 'alice');
    const wsId = await startWork(page, `P4.1 执行导入 E2E-${stamp}：接收本地 Agent 回传的多产物。`);
    const runId = `local-p41-e2e-${stamp}`;
    const synced = await page.evaluate(async ({ runId: id }) => {
      const response = await fetch('/api/v1/results', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
        body: JSON.stringify({
          run_id: id,
          task: '本地 Agent 回传 P4.1',
          agent: 'local-producer-p41',
          summary: 'E2E 本地运行时回传',
          artifacts: [
            { name: 'agent-report.md', content: `# 本地 Agent 回传\n\nE2E-${id}\n` },
            { name: 'agent-table.csv', content: 'name,value\nA,1\nB,2\n' },
          ],
          acceptance: { status: 'not_run', checklist: [], notes: '等待独立验证' },
          visibility: 'private',
        }),
      });
      const body = await response.json();
      return { status: response.status, id: body?.data?.id, runId: body?.data?.run_id };
    }, { runId });
    expect(synced.status).toBe(201);
    expect(synced.runId).toBe(runId);

    await page.reload();
    await page.getByRole('button', { name: '关联执行记录' }).click();
    const linkDialog = page.getByRole('dialog', { name: '关联执行记录' });
    await expect(linkDialog).toBeVisible();
    await linkDialog.locator('#link-result').selectOption(String(synced.id));
    await linkDialog.getByRole('button', { name: '关联到节点' }).click();
    await expect(linkDialog).toHaveCount(0);
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'agent-report.md' })).toBeVisible();
    await expect(page.locator('.ws-artifact-tab').filter({ hasText: 'agent-table.csv' })).toBeVisible();
    await page.locator('.ws-artifact-tab').filter({ hasText: 'agent-report.md' }).click();
    await expect(page.locator('.ws-artifact-source-badge')).toContainText('本地 Agent');
    await expect(page.locator('.ws-artifact-source-badge')).toContainText('local-producer-p41');
    await expect(page.locator('.ws-editor-foot')).toContainText('执行');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'p41-execution-import.png'), fullPage: false });

    await page.goto(`/work/${wsId}`);
    await expect(page.locator('.ws-execution-row')).toContainText('导入 2 个');
  });
});

