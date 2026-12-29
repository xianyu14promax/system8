# 已退役的 E2E 规格（2026-12-07）

这四个规格写于「工作台」还是首页的年代，断言首页标题为「工作台」、首页带「找能力 / 本地 Agent / 最近使用与交付」分区，以及能力发现页使用 `.records .record` 列表结构。

P4.x 把首页重构为「工作入口」（标题「你现在要完成什么？」），能力页改为卡片结构，发布者入口移入侧栏。旧规格与当前产品语义不再对应，继续运行只会给出假失败，因此以 `.spec.ts.legacy` 后缀保留源码、不参与 Playwright 收集。

当前覆盖这些场景的规格：
- 新首页/工作入口、工作空间、协作画布、数据空间：`../productivity.spec.ts`
- P4.1 结构化工作上下文与多产物：`../p41-workspace.spec.ts`
- P4.2 多 Agent 协作与独立验证：`../p42-collaboration.spec.ts`

待办：按新路由重写能力发现/发布者生命周期的浏览器回归（当前由 REST 套件 `tests/p3-capabilities.mjs`、`tests/p3-publisher-feedback.mjs` 覆盖）。
