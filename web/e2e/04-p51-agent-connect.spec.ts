import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

/**
 * P5.1 Agent 连接 E2E：发现真实客户端（PATH 上的 claude/codex/hermes/opencode）、
 * 预览差异、确认写入隔离 HOME、真实 MCP 握手、刷新后持久化、断开移除条目。
 *
 * 所有配置写入都发生在 web/e2e/.data/home，不触碰用户真实 HOME。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(here, '.data');
const HOME = path.join(DATA, 'home');
const SHOTS = path.resolve(here, '..', 'evidence', 'screenshots');
const people = JSON.parse(fs.readFileSync(path.resolve(here, '..', '..', 'data', 'people.json'), 'utf8'));
const carolToken: string = people.find((person: { id: string }) => person.id === 'carol').demo_token;

const PASSWORD_OF: Record<string, string> = { alice: 'alice123', bob: 'bob123', carol: 'carol123' };

async function login(page: import('@playwright/test').Page, personId: string) {
  await page.goto('/');
  await page.getByLabel('账号').fill(personId);
  await page.getByLabel('密码').fill(PASSWORD_OF[personId]);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '你现在要完成什么？' })).toBeVisible();
}

test('Agent 连接：发现 → 差异预览 → 写入 → 真实 MCP 握手 → 刷新持久化 → 断开', async ({ page }) => {
  test.setTimeout(200_000);
  fs.mkdirSync(SHOTS, { recursive: true });
  await login(page, 'carol');
  await page.goto('/agents');

  await expect(page.getByRole('heading', { name: 'Agent 连接' })).toBeVisible();
  const rail = page.getByRole('tablist', { name: 'Agent 客户端' });
  await expect(rail.getByRole('tab').filter({ hasText: 'Claude Code' })).toBeVisible({ timeout: 30_000 });
  await expect(rail.getByRole('tab').filter({ hasText: 'Codex CLI' })).toBeVisible();
  await expect(rail.getByRole('tab').filter({ hasText: 'Hermes Agent' })).toBeVisible();

  // 选中 Claude Code 并确认未写入状态
  await rail.getByRole('tab').filter({ hasText: 'Claude Code' }).click();
  await expect(page.locator('.agent-detail-name')).toHaveText('Claude Code');
  await expect(page.locator('.agent-detail-head')).toContainText('已安装 · 未连接');

  // V1.1：11 项能力矩阵必须逐个声明 supported/partial/unsupported/unverified
  await expect(page.locator('.agent-cap-row')).toHaveCount(11);
  await page.getByText('能力矩阵', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, 'p51-agent-capabilities.png') });

  // 差异预览：必须出现 system8 条目与环境变量占位，不能出现明文 token
  await page.getByRole('button', { name: '预览写入差异' }).click();
  const diff = page.locator('.agent-diff');
  await expect(diff).toBeVisible();
  await expect(diff).toContainText('"system8"');
  await expect(diff).toContainText('${SYSTEM8_TOKEN}');
  await expect(diff).not.toContainText(carolToken);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(SHOTS, 'p51-agent-connect-diff.png'), fullPage: true });

  await page.getByRole('button', { name: '确认写入并备份' }).click();
  await expect(page.locator('.agent-detail-head')).toContainText('配置已写入', { timeout: 40_000 });

  // 真实落盘：system8 写入，用户的 user-owned 条目保留
  const claudeFile = path.join(HOME, '.claude.json');
  const config = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  expect(config.mcpServers.system8.url).toContain('/mcp');
  expect(config.mcpServers['user-owned']).toBeTruthy();
  expect(fs.readdirSync(HOME).some((name) => name.startsWith('.claude.json.system8-backup-'))).toBeTruthy();

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(SHOTS, 'p51-agent-connect-configured.png'), fullPage: true });

  // 刷新后状态持久化（不是前端内存）
  await page.reload();
  await expect(page.locator('.agent-detail-head')).toContainText('配置已写入', { timeout: 40_000 });

  // 任务级授权：未授权不能握手；授予后按钮才可用
  await page.getByRole('button', { name: '授予权限' }).click();
  await expect(page.getByRole('button', { name: '更新授权' })).toBeVisible({ timeout: 20_000 });

  // 真实 MCP 握手：whoami 必须返回 carol
  await page.getByLabel('用于 MCP 握手的 Token（仅本次请求使用，不保存）').fill(carolToken);
  await page.getByRole('button', { name: 'MCP 真实握手' }).click();
  await expect(page.locator('.agent-diag-line')).toContainText('whoami=carol', { timeout: 20_000 });
  await expect(page.locator('.agent-detail-head')).toContainText('已验证', { timeout: 40_000 });

  // 真实客户端回读：Claude Code 进程自己读取这条配置并连上 System8 MCP
  await page.getByRole('button', { name: '让客户端回读' }).click();
  await expect(page.getByText('客户端回读：Claude Code 已真实连通 system8')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.agent-diag-log')).not.toContainText(carolToken);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(SHOTS, 'p51-agent-connect-verified.png'), fullPage: true });

  // 断开：移除 system8，保留用户条目，状态回到未连接
  await page.getByRole('button', { name: '断开（移除条目）' }).click();
  await expect(page.locator('.agent-detail-head')).toContainText('已断开', { timeout: 40_000 });
  await page.screenshot({ path: path.join(SHOTS, 'p51-agent-connect-disconnected.png'), fullPage: true });
  const after = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  expect(after.mcpServers.system8).toBeUndefined();
  expect(after.mcpServers['user-owned']).toBeTruthy();
});

