import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.SHOT_BASE ?? 'http://127.0.0.1:8805';
const OUT = 'D:/Users/xianyu/Desktop/系统8/P1施工-20261213/shots/interactions';
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const ok = (label, pass, note = '') => {
  const line = `${pass ? 'PASS' : 'FAIL'} | ${label}${note ? ' | ' + note : ''}`;
  results.push(line);
  fs.appendFileSync('D:/Users/xianyu/Desktop/系统8/P1施工-20261213/shots/interactions/_verify.txt', line + '\n');
  return pass;
};

const browser = await chromium.launch({ executablePath: 'D:/DevCache/playwright-cache/chromium-1248/chrome-win64/chrome.exe' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(String(e).slice(0, 160)));

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: '填入 Alice' }).click();
await page.getByRole('button', { name: '登录' }).click();
await page.waitForSelector('nav', { timeout: 20000 });
ok('登录', true);

const body = async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ');

/* P02 行内抽屉 */
await page.goto(`${BASE}/work`, { waitUntil: 'networkidle' });
const rows = page.locator('tbody tr');
const rowCount = await rows.count();
if (rowCount > 0) {
  await rows.first().click();
  await page.waitForTimeout(500);
  const drawer = page.locator('.drawer');
  const shown = await drawer.count() > 0 && await drawer.isVisible();
  const txt = shown ? await drawer.innerText() : '';
  ok('P02 点行开抽屉', shown && txt.includes('打开工作面'), `rows=${rowCount}`);
  if (shown) await page.screenshot({ path: `${OUT}/P02-work-drawer.png` });
  await page.keyboard.press('Escape');
} else ok('P02 点行开抽屉', false, '列表无数据');

/* P03 tab 进 URL */
const wsId = await page.evaluate(async () => {
  const r = await fetch('/api/v1/workspaces', { headers: { 'X-System8-Request': '1' } });
  const j = await r.json();
  return j.data.items[0]?.id ?? j.items?.[0]?.id ?? null;
});
if (wsId) {
  await page.goto(`${BASE}/work/${wsId}`, { waitUntil: 'networkidle' });
  const stepTab = page.getByRole('tab', { name: /步骤/ }).first();
  const hasStep = await stepTab.count() > 0;
  if (hasStep) {
    await stepTab.click();
    await page.waitForTimeout(400);
    const u1 = page.url();
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const activeSteps = await page.locator('[role=tab][aria-selected=true]').first().innerText().catch(() => '');
    ok('P03 切栏写进 URL 且刷新保持', /tab=steps/.test(u1) && /步骤/.test(activeSteps), u1.split('?')[1] || '');
    const hasRefs = (await body()).includes('引用');
    ok('P03 右栏含引用面板', hasRefs);
  } else ok('P03 切栏写进 URL 且刷新保持', false, '未找到步骤 tab');
} else ok('P03 切栏写进 URL 且刷新保持', false, '无工作数据');

/* P04 交付列表抽屉 */
await page.goto(`${BASE}/deliveries`, { waitUntil: 'networkidle' });
const dRows = page.locator('tbody tr');
if (await dRows.count() > 0) {
  await dRows.first().click();
  await page.waitForTimeout(500);
  const d = page.locator('.drawer');
  const shown = await d.count() > 0 && await d.isVisible();
  ok('P04 点行开交付抽屉', shown && (await d.innerText()).includes('打开详情'));
  await page.keyboard.press('Escape');
} else ok('P04 点行开交付抽屉', false, '交付列表为空');

/* P05 六段 tab + 头部固定 */
await page.goto(`${BASE}/deliveries`, { waitUntil: 'networkidle' });
await page.locator('tbody tr a').first().click();
await page.waitForTimeout(800);
const dlv = page.url().split('/deliveries/')[1] ?? null;
if (dlv) {
  await page.goto(`${BASE}/deliveries/${dlv}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const tabs = page.locator('[role=tab]');
  const n = await tabs.count();
  const labels = n ? await Promise.all([...Array(n).keys()].map((i) => tabs.nth(i).innerText())) : [];
  ok('P05 六段式 tab', n >= 6, labels.join('/'));
  const sticky = await page.evaluate(() =>
    [...document.querySelectorAll('*')].some((el) => getComputedStyle(el).position === 'sticky' && el.getBoundingClientRect().width > 600),
  );
  ok('P05 头部主操作固定', sticky);
  const copy = await page.getByText('复制引用').count();
  ok('P05 复制引用入口', copy > 0);
  await page.screenshot({ path: `${OUT}/P05-delivery-tabs.png` });
} else ok('P05 六段式 tab', false, '无交付数据');

/* P07 知识库三栏预览 */
await page.goto(`${BASE}/knowledge`, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
const midRow = page.locator('.data-row').first();
const q = page.locator('#knowledge-q');
if (await midRow.count() > 0) {
  const before = page.url();
  await midRow.click();
  await page.waitForTimeout(800);
  const t = await body();
  ok('P07 点列表项右侧预览不跳页', page.url() === before && (t.includes('片段') || t.includes('来源')));
  await page.screenshot({ path: `${OUT}/P07-knowledge-preview.png` });
} else if (await q.count() > 0) {
  await q.fill('SOP');
  await page.waitForTimeout(1000);
  ok('P07 点列表项右侧预览不跳页', false, '文档列表为空');
} else ok('P07 点列表项右侧预览不跳页', false, '无检索框');

/* P08 文档详情属性栏 + 目录 */
const docId = await page.evaluate(async () => {
  const r = await fetch('/api/v1/knowledge/documents', { headers: { 'X-System8-Request': '1' } });
  const j = await r.json();
  return j.data?.items?.[0]?.doc_id ?? j.items?.[0]?.doc_id ?? null;
});
if (docId) {
  await page.goto(`${BASE}/knowledge/${docId}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const t = await body();
  ok('P08 右侧属性栏 + 目录锚点', t.includes('目录') && (t.includes('可见性') || t.includes('集合')), 'doc=' + docId);
} else ok('P08 右侧属性栏 + 目录锚点', false, '无文档');

/* P09 记忆就地编辑 */
await page.goto(`${BASE}/memory`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const memVal = page.getByText('直接，先结论后证据').first();
if (await memVal.count() > 0) {
  await memVal.dblclick();
  await page.waitForTimeout(500);
  const editing = await page.locator('input, textarea').evaluateAll((els) => els.some((e) => e.value && e.value.includes('直接')));
  ok('P09 双击就地编辑', editing);
  await page.keyboard.press('Escape');
} else ok('P09 双击就地编辑', false, '记忆条目未渲染');

/* P10 经验详情 */
await page.goto(`${BASE}/experience`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const expItems = page.locator('tbody tr, .exp-item, article');
if (await expItems.count() > 0) {
  await expItems.first().click();
  await page.waitForTimeout(500);
  ok('P10 点经验开详情', await page.locator('.drawer').count() > 0 || (await body()).includes('来源'));
} else {
  ok('P10 经验页渲染（当前 0 条数据，详情交互未判定）', (await body()).length > 200);
}

/* P13/P14 资产 tab */
await page.goto(`${BASE}/data`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const asset = page.locator('.data-row');
if (await asset.count() > 0) {
  await asset.first().click();
  await page.waitForTimeout(800);
  const t = await body();
  ok('P14 资产四段 tab', ['概览', '字段', '引用', '权限'].every((x) => t.includes(x)));
} else ok('P14 资产四段 tab', false, '资产列表为空（seed 无数据）');

/* P18 全部已读 */
await page.goto(`${BASE}/collab?view=messages`, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
const readAll = page.getByText(/全部已读/).first();
ok('P18 全部已读入口', await readAll.count() > 0);
if (await readAll.count() > 0) {
  await readAll.click();
  await page.waitForTimeout(500);
  const badge = await page.locator('nav [data-badge], nav .badge, header .badge').first().innerText().catch(() => '0');
  ok('P18 点全部已读角标归零', !/\d/.test(badge) || badge.trim() === '0', 'badge=' + badge.trim());
}

/* P20 谁在等 */
await page.goto(`${BASE}/collab`, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
const runCard = page.locator('.cwx-card').first();
if (await runCard.count() > 0) {
  await runCard.click();
  await page.waitForTimeout(700);
  ok('P20 运行详情有谁在等', (await body()).includes('谁在等'));
} else ok('P20 运行详情有谁在等', false, '无运行卡片');

/* P26 六段 tab + 我的权限 */
await page.goto(`${BASE}/capabilities/solo-to-team`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const capTabs = page.locator('.cap-pane-tabs [role=tab], .cap-pane-tabs button');
ok('P26 六段 tab', await capTabs.count() >= 6, 'tabs=' + await capTabs.count());
ok('P26 我的权限清单', (await body()).includes('我的权限'));
await page.screenshot({ path: `${OUT}/P26-capability-six-tabs.png` });

/* P27 两版对比 */
await page.locator('.cap-pane-tab').nth(3).click();
await page.waitForTimeout(900);
ok('P27 两版对比入口', (await body()).includes('对比两版'));
const selects = page.locator('#diff-from, #diff-to');
const sn = await selects.count();
if (sn >= 2) {
  const optsA = await selects.nth(0).locator('option').allInnerTexts();
  const optsB = await selects.nth(1).locator('option').allInnerTexts();
  await selects.nth(0).selectOption({ index: 0 });
  await selects.nth(1).selectOption({ index: optsB.length - 1 });
  await page.waitForTimeout(1200);
  const t = await body();
  const hasDiff = t.includes('技能') && (t.includes('新增') || t.includes('移除') || t.includes('不变') || t.includes('相同'));
  ok('P27 选两版出 diff', hasDiff, `A=${optsA.length} B=${optsB.length}`);
  await page.screenshot({ path: `${OUT}/P27-version-diff.png` });
} else ok('P27 选两版出 diff', false, 'select 数量=' + sn);

/* P27 版本更新页任选两版 */
await page.goto(`${BASE}/capabilities/solo-to-team/update`, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
const cmpFrom = page.locator('#cmp-from');
const cmpTo = page.locator('#cmp-to');
if (await cmpFrom.count() > 0 && await cmpTo.count() > 0) {
  await cmpFrom.selectOption({ index: 0 });
  await cmpTo.selectOption({ index: 1 });
  await page.waitForTimeout(1200);
  const tU = await body();
  ok('P27 更新页任选两版出差异', tU.includes('对比两版') && (tU.includes('新增技能') || tU.includes('移除技能') || tU.includes('哈希')), 'url=' + page.url().replace(BASE, ''));
  await page.screenshot({ path: `${OUT}/P27-update-two-versions.png` });
} else ok('P27 更新页任选两版出差异', false, '无版本下拉');

/* P28 重跑 / 转反馈 */
await page.goto(`${BASE}/verifications`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const t28 = await body();
ok('P28 重跑入口', t28.includes('重跑'));
ok('P28 转反馈入口', t28.includes('转反馈'));
const rows28 = page.locator('tbody.records tr').count();
const rerun = page.getByRole('button', { name: '重跑' }).first();
if (await rerun.count() > 0) {
  await rerun.click();
  await page.waitForTimeout(1200);
  ok('P28 点重跑提交成功', (await body()).includes('重跑已提交') || (await page.locator('tbody.records tr').count()) >= rows28);
  await page.screenshot({ path: `${OUT}/P28-rerun.png` });
}
const toFb = page.getByRole('button', { name: '转反馈' }).first();
if (await toFb.count() > 0) {
  await toFb.click();
  await page.waitForTimeout(900);
  ok('P28 转反馈跳能力页并预填', page.url().includes('capabilities/') && page.url().includes('feedback=1'), page.url().replace(BASE, ''));
  await page.screenshot({ path: `${OUT}/P28-feedback.png` });
}

/* P31/P32 能力矩阵 */
await page.goto(`${BASE}/agents`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const t31 = await body();
ok('P31/P32 连接页含能力矩阵', t31.includes('能力矩阵'));
ok('P31 运行时与心跳字段', t31.includes('运行时') && (t31.includes('心跳') || t31.includes('最近同步')));

/* P34 四步诊断 */
await page.goto(`${BASE}/agent`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const t34 = await body();
ok('P34 四步步骤条', ['配置', '握手', '凭据', '工具'].every((x) => t34.includes(x)));
ok('P34 复制诊断包', t34.includes('诊断包'));

/* P36 成员壳 */
await page.goto(`${BASE}/identity`, { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
const t36 = await body();
ok('P36 成员区壳 + 邀请', t36.includes('邀请成员') && (t36.includes('成员')));

/* P40 审计追查 */
await page.goto(`${BASE}/audit`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
const t40 = await body();
ok('P40 操作者/凭据列', t40.includes('操作者') && t40.includes('凭据'));
ok('P40 追查入口', t40.includes('追查'));
const detailBtn = page.getByRole('button', { name: '详情' }).first();
if (await detailBtn.count() > 0) {
  await detailBtn.click();
  await page.waitForTimeout(400);
  ok('P40 行展开原始记录', await page.locator('tbody pre').count() > 0);
  await page.screenshot({ path: `${OUT}/P40-audit-trace.png` });
}

/* P41 安全策略 */
await page.goto(`${BASE}/settings`, { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
const t41 = await body();
ok('P41 安全策略只读项', t41.includes('安全策略') && t41.includes('失败'));

/* 自述腔扫描 */
const banned = ['不做', 'BLOCKED', '后端没有', '暂未', '待接入'];
const quoteWords = ['边界', '口径'];
const hits = [];
const quoted = [];
for (const path of ['/', '/work', '/deliveries', '/knowledge', '/data', '/collab', '/capabilities', '/capabilities/solo-to-team', '/verifications', '/agents', '/agent', '/identity', '/audit', '/settings']) {
  await page.goto(BASE + path, { waitUntil: 'networkidle' });
  const t = await body();
  for (const b of banned) if (t.includes(b)) hits.push(`${path}:${b}`);
  for (const b of quoteWords) if (t.includes(b)) quoted.push(`${path}:${b}`);
}
ok('界面零自述腔', hits.length === 0, hits.join(','));
console.log('数据原文词（种子数据/能力包 manifest 自带）: ' + (quoted.join(',') || '无'));

await browser.close();
fs.writeFileSync(`${OUT}/_verify.txt`, results.join('\n') + `\n\npageerrors: ${errs.length}\n` + errs.join('\n'));
console.log(results.join('\n'));
console.log('\nPASS=' + results.filter((r) => r.startsWith('PASS')).length + ' FAIL=' + results.filter((r) => r.startsWith('FAIL')).length);
console.log('pageerrors=' + errs.length);
