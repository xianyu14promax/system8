import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

/**
 * P4.2/P4.3 浏览器 E2E：生产 Agent → 独立验证 Agent → 用户确认提交。
 *
 * 本地 Runtime 用真实 REST 协议回传（POST /results + POST /runs/:id/report），
 * 与本地 Agent 的行为一致；不调用任何产品内置 mock。
 */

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

test('多 Agent 协作闭环：派发四检、执行回传、独立验证、提交绑定版本、改版失效', async ({ page }) => {
  test.setTimeout(150_000);
  const stamp = String(Date.now()).slice(-6);
  const producerRuntime = `local-codex-${stamp}`;
  const verifierRuntime = `local-claude-${stamp}`;

  await login(page, 'carol');

  // 1. 从真实工作入口创建工作
  await page.getByLabel('描述你要完成的工作').fill(`P4.2 多 Agent 闭环 E2E-${stamp}：整理客户王先生的交付要求，产出一页简报与明细。`);
  await page.getByRole('button', { name: '开始工作' }).click();
  await expect(page).toHaveURL(/\/work\/ws_/);
  const wsId = page.url().split('/work/')[1];

  // 2. 输入材料
  await page.getByRole('button', { name: '添加', exact: true }).click();
  const inputDialog = page.getByRole('dialog', { name: '添加输入' });
  await inputDialog.getByLabel('名称').fill('客户沟通记录');
  await inputDialog.getByLabel('内容').fill('客户关心交付周期，担心数据迁移风险；希望先看一版样例，下周一交付。');
  await inputDialog.getByRole('button', { name: '加入工作' }).click();
  await expect(page.locator('.ws-input-name').filter({ hasText: '客户沟通记录' })).toBeVisible();

  // 3. 登记生产 Agent 与验证 Agent（不同身份、不同 Runtime）
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const contextDialog = page.getByRole('dialog', { name: '编辑工作上下文' });
  await expect(contextDialog).toBeVisible();
  await contextDialog.getByRole('button', { name: '添加 Agent' }).click();
  await contextDialog.getByRole('button', { name: '添加 Agent' }).click();
  const rows = contextDialog.locator('.ws-agent-editor-row');
  await rows.nth(0).locator('input').first().fill('本地起草 Agent');
  await rows.nth(0).getByPlaceholder('例如 local-codex').fill(producerRuntime);
  await rows.nth(1).locator('input').first().fill('独立验证 Agent');
  await rows.nth(1).locator('select').first().selectOption('verifier');
  await rows.nth(1).getByPlaceholder('例如 local-codex').fill(verifierRuntime);
  await contextDialog.getByRole('button', { name: '保存上下文' }).click();
  await expect(contextDialog).toHaveCount(0);
  await expect(page.locator('.ws-agent-row')).toHaveCount(2);

  // 4. 准备上下文
  await page.getByRole('button', { name: '标记准备就绪' }).click();
  await expect(page.locator('.ws-context-ready')).toContainText('上下文已准备');

  // 5. 协作画布：Agent 身份从上下文迁移成真实 Actor
  await page.goto(`/collab?workspace=${encodeURIComponent(wsId)}`);
  await expect(page.locator('.collab-agent-row')).toHaveCount(2);
  await expect(page.locator('.collab-agent-row').first()).toContainText('离线');

  // 6. 未上报心跳时 Runtime 判断为离线，派发按钮不可用
  await page.locator('#collab-dispatch-node').selectOption('step-compose');
  await expect(page.locator('[data-check="runtime_available"]')).toContainText('RUNTIME_OFFLINE');
  await expect(page.getByRole('button', { name: '派发到本地 Agent' })).toBeDisabled();

  // 7. 两个 Agent 各自上报心跳（本地 Runtime 主动上报，不是云端推测）
  await page.getByRole('button', { name: `为 本地起草 Agent 登记心跳` }).click();
  await page.getByRole('button', { name: `为 独立验证 Agent 登记心跳` }).click();
  await expect(page.locator('.collab-agent-row').filter({ hasText: '本地起草 Agent' })).toContainText('在线');

  // 8. 四检：能力、权限、Runtime 已就绪，只差用户同意
  await expect(page.locator('[data-check="capability_match"].is-ok')).toHaveCount(1);
  await expect(page.locator('[data-check="permission"].is-ok')).toHaveCount(1);
  await expect(page.locator('[data-check="runtime_available"].is-ok')).toHaveCount(1);
  await expect(page.locator('[data-check="user_assent"].is-block')).toHaveCount(1);
  await page.locator('#collab-confirm-assent').check();
  await expect(page.locator('[data-check="user_assent"].is-ok')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '派发到本地 Agent' })).toBeEnabled();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, 'p42-dispatch-gate.png'), fullPage: false });

  // 9. 派发（真实实例 + 命令），重复派发幂等
  await page.getByRole('button', { name: '派发到本地 Agent' }).click();
  await expect(page.locator('.collab-run-row')).toHaveCount(1);
  const runId = await page.locator('.collab-run-row').first().getAttribute('data-run');
  expect(runId).toBeTruthy();
  await page.locator('#collab-confirm-assent').check();
  await page.getByRole('button', { name: '派发到本地 Agent' }).click();
  await page.waitForTimeout(400);
  await expect(page.locator('.collab-run-row')).toHaveCount(1);

  // 10. 本地 Runtime 回传真实产物并报告实例完成
  const resultId = await page.evaluate(async ({ wsId: id, producer, stamp: suffix }) => {
    const response = await fetch('/api/v1/results', {
      method: 'POST',
      headers: { 'x-system8-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({
        run_id: `local-p42-${suffix}`,
        task: 'P4.2 本地生产 Agent 回传',
        agent: producer,
        summary: '按工作上下文起草一页简报与明细',
        artifacts: [
          { name: 'brief.md', content: `# 客户沟通简报\n\n- 客户：王先生\n- 关心：交付周期、数据迁移风险\n- 下一步：下周一交付样例\n` },
          { name: 'brief.csv', content: 'item,owner,status\n样例,售前,待发\n' },
        ],
        acceptance: { status: 'not_run', checklist: [], notes: '等待独立验证' },
        visibility: 'private',
        workspace_id: id,
        origin: 'workspace',
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(payload));
    return payload.data.id;
  }, { wsId, producer: producerRuntime, stamp });

  await page.evaluate(async ({ wsId: id, runId: run, result }) => {
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(run)}/report`, {
      method: 'POST',
      headers: { 'x-system8-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ result_id: result, note: '本地 Runtime 回传 2 个产物' }),
    });
    if (!response.ok) throw new Error(JSON.stringify(await response.json()));
  }, { wsId, runId, result: resultId });

  // 本地 Agent 的 REST 回传不经过页面状态：页面靠协作查询轮询感知，先不刷新验证自动更新
  await expect(page.locator('.collab-run-row').first()).toContainText('已完成', { timeout: 15_000 });
  // 再刷新确认状态不是前端内存，而是真实持久化
  await page.reload();
  await expect(page.locator('.collab-run-row').first()).toContainText('已完成', { timeout: 15_000 });

  // 11. 交接给独立验证 Agent：新增验证实例与 artifact.verify 命令
  await page.getByRole('button', { name: '交接给验证 Agent' }).click();
  await expect(page.locator('.collab-run-row')).toHaveCount(2);
  const verifyRunId = await page.locator('.collab-run-row').first().getAttribute('data-run');
  await expect(page.locator('.collab-run-row').first()).toContainText('独立验证 Agent');
  await expect(page.locator('.collab-run-row').first()).toContainText('待接收');

  // 12. 本地验证 Agent 接收命令（控制权交接被接受）
  await page.locator('.collab-command-row').filter({ hasText: 'artifact.verify' }).getByRole('button', { name: '确认接收' }).click();
  await expect(page.locator('.collab-run-row').first()).toContainText('执行中');
  await expect(page.locator('.collab-handoff-line')).toContainText('accepted');

  // 13. 验证 Agent 写入结论：绑定产物版本，生产 Agent 无法自证
  await page.locator('.collab-run-row').first().getByRole('button', { name: '写入验证结论' }).click();
  const drawerButton = page.locator('button').filter({ hasText: '写入验证结论' }).last();
  await page.locator('#verify-checklist').fill('简报包含交付周期与迁移风险 · brief.md 第 3-5 行\n明细只含样例与状态，无客户手机号 · brief.csv');
  await page.locator('#verify-note').fill(`E2E 独立验证 · ${stamp} · 两个产物版本与交接清单一致`);
  await drawerButton.click();
  await expect(page.locator('.collab-run-row').first()).toContainText('结论：pass', { timeout: 15_000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'p42-runs-verified.png'), fullPage: false });

  // 14. 工作空间显示验证结论与绑定版本
  await page.goto(`/work/${wsId}`);
  await expect(page.locator('#ws-verification-block')).toContainText('已通过');
  await expect(page.locator('#ws-verification-block .ws-verification-manifest')).toContainText('brief.md v1');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'p42-workspace-verified.png'), fullPage: false });

  // 15. 提交：交付绑定验证记录
  await page.locator('.ws-foot').getByRole('button', { name: '提交交付' }).click();
  const submitDialog = page.getByRole('dialog', { name: '提交交付' });
  await expect(submitDialog).toBeVisible();
  await expect(submitDialog.locator('#submit-verification')).toContainText('已通过');
  await submitDialog.getByRole('button', { name: '提交交付' }).click();
  await expect(page.getByRole('dialog', { name: '交付已接收' })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, 'p42-delivery-bound.png'), fullPage: false });
  await page.getByRole('button', { name: '留在工作' }).click();

  // 16. 改版后验证失效：提交被拦住，需要用户明确覆盖
  const editor = page.getByLabel('编辑产物 brief.md');
  await editor.fill(`# 客户沟通简报\n\n- 客户：王先生\n- 关心：交付周期、数据迁移风险、培训安排\n- 下一步：下周一交付样例\n`);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('#ws-verification-block')).toContainText('结论已过期');
  await page.locator('.ws-foot').getByRole('button', { name: '提交新版本' }).click();
  const staleDialog = page.getByRole('dialog', { name: '提交交付' });
  await expect(staleDialog.locator('#submit-verification')).toContainText('结论已过期');
  await expect(staleDialog.getByRole('button', { name: '提交交付' })).toBeDisabled();
  await expect(staleDialog.locator('#submit-override-verification')).toBeVisible();
  await staleDialog.locator('#submit-override-verification').check();
  await expect(staleDialog.getByRole('button', { name: '提交交付' })).toBeEnabled();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, 'p42-stale-submit.png'), fullPage: false });
  await staleDialog.getByRole('button', { name: '取消' }).click();

  // 17. 刷新后验证状态与实例仍在
  await page.reload();
  await expect(page.locator('#ws-verification-block')).toContainText('结论已过期');
});
