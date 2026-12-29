# System8 生产力工作空间 V1 · 页面业务契约

日期：2026-12-06
施工范围：`capcloud` 后端工作空间域 + `capcloud/web` 新 Shell、工作入口、工作空间、能力发现、协作画布、数据空间。
契约口径：只描述**已接线并有真实持久化**的路径；旧页面与未改造页面在文末单独列出，不冒充已完成。

## 0. 总则

- 产品定位：AI 原生生产力工作空间；云端提供能力、权限、通信与结果接收，Agent 在用户自己的 Runtime 中执行。
- 云端不代跑 Agent，不做默认中央调度。工作空间记录用户主动填写的目标、输入、产物、计划、执行关联和主动提交。
- 统计、审计、Token、Runtime 状态不进入工作入口的主生产区；专业页面才展示这些信息。
- 写操作必须带 `x-system8-request: 1` CSRF 头；工作空间读写分别要求 `result:read` / `result:sync` scope。
- 工作空间仅 owner 可读写；他人访问统一 404，不泄露存在性。

## 1. 工作入口 `/`

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 直接描述目标，带着文件、知识、能力和协作设置开始一项工作；继续最近工作。 |
| 初始上下文 | 当前会话身份、最近工作列表、ACL 可见能力、知识集合、真实 Agent 连接状态。 |
| 实际操作 | 输入目标 → 可选添加文件/知识/能力/共享范围/Runtime → 开始工作；点击最近工作恢复上下文；从能力或数据开始。 |
| 真实 API | `POST /api/v1/workspaces`；`GET /api/v1/workspaces`；`GET /api/v1/capabilities`；`GET /api/v1/knowledge/search`；`GET /api/v1/agent`。 |
| 输入 / 输出 / 持久化 | 输入：标题、目标、文件文本（≤200KB）、知识引用、能力 key/version、共享范围、Runtime。输出：`workspace.id` 并跳转 `/work/:id`；工作与输入写入 SQLite。 |
| 成功 | 创建成功进入工作空间；失败保留输入并显示后端错误；空列表提供“开始工作”空态；首次登录展示示例目标但不伪造工作。 |
| 身份 / 权限 / 边界 | 只显示当前身份 ACL 内能力与知识；Agent 状态来自 `/agent` 的真实 Runtime 记录，历史回报不表示在线；不展示 Token 到期、审批数、执行次数排行。 |
| 主生产区域 | 顶部自然语言目标输入区；“继续上次的工作”与“可用能力/从数据开始”为辅助入口。 |
| 自动化测试 | `web/e2e/productivity.spec.ts`：Carol 从入口创建并完成闭环；Alice/Bob 空态；工作列表 500 失败态；1440/1024/390 无横向溢出。 |
| 验收证据 | `v1-home.png`、`v1-home-empty.png`、`v1-home-empty-bob.png`、`v1-home-failure.png`、`v1-home-mobile.png`、`v1-mobile-nav.png`。 |

## 2. 工作空间 `/work/:id`

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 在一个上下文里准备输入、选择能力、编排计划、编辑产物、关联真实执行、主动提交交付。 |
| 初始上下文 | 工作目标、要求、已有输入、能力、产物、计划、消息、执行关联、交付历史、当前 Runtime。 |
| 实际操作 | 编辑目标/要求并自动保存；添加 note/file/knowledge/capability/data 输入；新建/编辑/下载产物；自动保存 Markdown；生成交接任务书；关联执行记录；暂停/恢复；提交勾选产物。 |
| 真实 API | `GET/PUT /api/v1/workspaces/:id`；`POST/DELETE /api/v1/workspaces/:id/inputs[/:inputId]`；`POST/PUT/DELETE /api/v1/workspaces/:id/artifacts[/:artifactId]`；`PUT /api/v1/workspaces/:id/plan`；`POST /api/v1/workspaces/:id/executions`；`GET /api/v1/workspaces/:id/handoff`；`POST /api/v1/workspaces/:id/submit`。 |
| 输入 / 输出 / 持久化 | 产物 ≤1MB、输入 ≤200KB、计划 ≤30 节点且无环；产物名必须单层、拒绝路径穿越。所有编辑写 SQLite，刷新后保留；提交调用既有 `syncResult` 落盘并生成真实 result。 |
| 成功 | 保存状态显示“已保存到云端”；提交后生成 `ws-<短id>-<N>` run，交付出现在交付中心，可做 SHA256 核验；右栏“当前进度”按真实输入/产物哈希推进：所有新建产物（含手动）创建时写入 `starter_sha256`，正文改动后哈希不同才算已编辑；旧库无 starter 的产物以真实 size>0 回退。提交后显示“本轮已提交；计划中还有 N 个提交后检查节点待处理”。 |
| 失败 / 恢复 | 保存失败保留本地内容并显示“保存失败，内容仍在本地”；重复产物名 409；非法文件名 400；提交失败留在工作内可重试；错误显示后端 message。已提交工作再改状态返回 `409 WORKSPACE_SUBMITTED`，不会静默回到 active。 |
| 空态 | 无产物时中央区显示“中央生产区还没有产物”，提供“新建产物”，不显示假编辑器；无输入时提示添加原始材料。 |
| 身份 / 权限 / 边界 | 仅 owner 读写；Runtime 未登记时明确“不明确”，不伪造在线；交接任务书由服务端生成且不含 Token/本地路径；提交只包含用户勾选产物；撤回后只以未撤销交付判断“有效提交”。 |
| 主生产区域 | 三栏：264px 上下文 / 自适应编辑器 / 304px 协作与执行；中央 Markdown 编辑器是主生产区，右栏可收起；≤1080 右栏变带遮罩、可 Esc 关闭的抽屉。 |
| 自动化测试 | `productivity.spec.ts` 主闭环：创建→编辑 brief.md→刷新持久化→添加输入→提交→证据 PASS→第二版提交→版本比较；空工作空间创建产物；无产物空态；平板抽屉。 |
| 验收证据 | `v1-workspace.png`、`v1-workspace-empty.png`、`v1-workspace-no-artifact.png`、`v1-workspace-tablet-panel.png`、`v1-submitted.png`、`v1-delivery-evidence.png`。 |

## 3. 能力发现 `/capabilities`

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 找到能解决当前问题的能力，查看适用范围、Runtime、权限与真实验证记录，并直接带入工作。 |
| 初始上下文 | 当前身份 ACL 可见能力目录、类别 facet、已获取状态、安装/验证记录。 |
| 实际操作 | 搜索 / 类别筛选 / 只看已获取；打开详情；点击“在工作中使用”创建工作并带入能力；详情按“概览与版本 / 权限与获取 / 安装与验证 / 技能与反馈”四个任务分区组织，默认只展开概览。 |
| 真实 API | `GET /api/v1/capabilities?q=&category=&acquired=`；`GET /api/v1/capabilities/:name`；`GET /api/v1/capabilities/mine`；`GET /api/v1/workspaces`；`POST /api/v1/workspaces`。 |
| 输入 / 输出 / 持久化 | 输出能力卡片和真实记录；使用时创建工作，写入能力上下文与能力输入；不自动获取/安装能力。详情“正在用这个能力的工作”按 `context.capability.key` 过滤真实工作并可直接打开。 |
| 成功 / 空 / 失败 | 有结果展示能力卡；无匹配显示筛选空态；目录为空说明 ACL 原因；读取失败显示错误与重试，不伪造卡片；没有使用记录时引导“建立工作”。 |
| 身份 / 权限 / 边界 | 只展示 ACL 内能力；获取、安装、验证分开显示；“在工作中使用”不改变获取/安装状态。 |
| 主生产区域 | 搜索与类别条 + 单列能力清单；详情首屏为使用区，第二块是当前身份正在使用该能力的工作，随后才是状态与四任务分区详情；移动端 tabs 两列压缩。 |
| 自动化测试 | `productivity.spec.ts` 能力发现用例：进入页面、无 API 文案、打开详情截图、返回后点击“在工作中使用”进入工作并自动带出 brief.md。 |
| 验收证据 | `v1-capabilities.png`、`v1-capability-detail.png`。 |

## 4. 协作画布 `/collab`

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 按真实执行步骤编排工作：节点、依赖、能力、Runtime、条件、交接与独立检查。 |
| 初始上下文 | 最近工作的计划；无工作时提供默认四节点模板。 |
| 实际操作 | 拖动节点；新增/删除节点；多选依赖连线；编辑标题/类型/状态/能力/Runtime/说明/条件；关联真实 result_id 后才能标“已完成”；保存计划；选择节点派发到本地执行；暂停把 running 节点置 blocked 并保存；从失败处重跑；已提交工作禁止开始并显示锁定提示；生成单节点交接任务书。 |
| 真实 API | `GET /api/v1/workspaces/:id`；`PUT /api/v1/workspaces/:id/plan`；`PATCH/PUT /api/v1/workspaces/:id`（状态）；`GET /api/v1/workspaces/:id/handoff?step_id=`。 |
| 输入 / 输出 / 持久化 | 计划数组写回 SQLite；DAG 校验拒绝环；节点坐标与 running/blocked 状态持久化；节点 done 必须有可查询的 result_id，否则 400 STEP_EVIDENCE_REQUIRED；交接单由服务端生成。 |
| 成功 / 失败 / 恢复 | 保存后显示“计划已保存”，刷新保留；环、非法节点或 done 无证据返回 400 并显示错误；派发后节点 running、暂停后 blocked、重跑重新 running，均由 REST 断言验证。 |
| 身份 / 权限 / 边界 | 只编辑自己的工作；不提供假“运行”按钮；开始/派发只改真实计划状态并生成任务书，执行由本地 Agent 完成后关联 result_id，云端不代跑；已提交工作由前后端双重阻止回到 active。 |
| 主生产区域 | 无限画布 + 右侧节点属性检查器；检查器显示节点输入（目标/上游/材料/能力）与输出（真实执行记录），节点是真实计划对象。 |
| 自动化测试 | 主闭环中修改节点标题/说明并保存，刷新后保留；独立用例验证派发→暂停阻塞→重跑状态真实落库；移动端抽屉可进入协作；平板 1024 可打开右栏抽屉。 |
| 验收证据 | `v1-collab.png`、`v1-collab-paused.png`、`v1-workspace-tablet-panel.png`。 |

## 5. 数据空间 `/data`

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 浏览知识与已交付产物，检查来源与可见性，把数据作为输入带入工作。 |
| 初始上下文 | 当前身份可见知识文档、集合、交付产物列表。 |
| 实际操作 | Tab 切换知识/交付数据；搜索知识；按集合过滤；预览正文与来源；右栏查看来源、权限、Content hash、索引片段、血缘；选择目标工作并加入输入；对知识执行五项质量检查（正文/哈希/片段/来源/ACL）；创建数据产品并持久化为新工作 + `data-product.md`；预览/下载交付产物；右栏查看 manifest、产物哈希与验收状态。 |
| 真实 API | `GET /api/v1/knowledge/collections`；`GET /api/v1/knowledge/search`；`GET /api/v1/knowledge/documents/:docId`；`GET /api/v1/results`；`GET /api/v1/results/:id`；`POST /api/v1/workspaces/:id/inputs`；`POST /api/v1/workspaces`（含 `artifact_name`/`artifact_content`）。 |
| 输入 / 输出 / 持久化 | 输入是知识/产物引用与正文；加入后写 workspace_inputs，刷新保留。质量检查基于服务端返回的真实字段。创建数据产品写新工作与产物，正文包含来源、ACL、content hash、索引片段与使用约定，刷新后可再次打开。右栏只读展示服务端字段，不生成推断。 |
| 成功 / 失败 / 空 | 列表空态说明无可见数据；预览失败显示错误；加入失败显示原因，不假装成功；质量检查缺项显示 x/5 与逐项原因；数据产品创建失败显示后端错误；右侧未选择时提示从左侧选择。 |
| 身份 / 权限 / 边界 | 知识与结果均按 ACL/可见性过滤；不暴露他人私有交付；不将数据上传到第三方；数据产品继承当前身份可见范围，不自动提升权限。 |
| 主生产区域 | 左目录 + 中预览与数据操作 + 右数据详情；浏览是入口，质量检查与数据产品创建在同一工作区完成。 |
| 自动化测试 | 主闭环打开数据空间，预览知识正文并加入工作；刷新后输入仍在；独立断言质量检查 5/5、创建数据产品后出现可打开的工作；1440/1024/390 无横向溢出。 |
| 验收证据 | `v1-data.png`、`v1-data-quality.png`、`v1-data-product.png`。 |

## 6. 交付详情 `/deliveries/:id`（三栏产物工作区）

| 项目 | 契约 |
| --- | --- |
| 服务的用户任务 | 打开一次真实提交，核对产物内容、哈希、来源与验收状态；做出接受/拒绝决定；由提交人撤回交付。 |
| 初始上下文 | 某次真实提交的 result、产物清单、验收状态、可见性、生成 Agent、工作来源、提交时间。 |
| 实际操作 | 左栏选产物；中栏只读预览 Markdown/文本，复制/下载/核验单文件哈希；头部切换同工作有效交付版本；与上一版并排比较真实产物正文；回到工作空间编辑；右栏查看来源、完整性、质量标准、验收自报；接受或拒绝；修改共享范围；由提交人撤回。 |
| 真实 API | `GET /api/v1/results/:id`；`GET /api/v1/results/:id/verify`；`GET /api/v1/results/:id/artifacts/:index`；`GET /api/v1/workspaces/:id`（版本列表）；`POST /api/v1/results/:id/decision`；`POST /api/v1/results/:id/share`；`POST /api/v1/workspaces/:id/deliveries/:deliveryId/revoke`。 |
| 输入 / 输出 / 持久化 | 接受/拒绝与共享范围写 SQLite；撤回将 workspace_deliveries 标记 revoked_at、结果可见性转 private、工作回 draft、交付节点回 pending；版本比较只读当前与上一版真实 `result`。 |
| 成功 / 失败 / 恢复 | 哈希 PASS/FAIL 与业务验收分开；云端接收不等于质量通过；无产物显示空态；无上一版时禁用比较；接受/拒绝失败显示原因可重试；撤回后 UI 与待办只认有效交付。 |
| 身份 / 权限 | 仅可见范围内的结果；私有结果不因 URL 猜测泄露；撤回仅 owner 可执行，重复撤回 409。 |
| 主生产区域 | 左 248px 产物/来源，中自适应只读预览，右 320px 证据与接受决定；顶部多行完整标题、版本切换、提交时间、共享范围与返回工作。 |
| 自动化测试 | 主闭环提交后进入交付页，等待正文加载，验证 `证据核验` 与 `PASS`，截图；第二版提交后打开版本比较并截图；工作空间撤回后断言“已撤回”和工作状态“草稿”。 |
| 验收证据 | `v1-delivery-evidence.png`、`v1-delivery-revoked.png`、`v1-delivery-compare.png`。 |

## 7. 明确未完成 / 不在本次验收范围

- 设置、身份与权限、Agent 连接、审计日志、我的能力、验证记录、发布者工作台、交付列表仍为既有页面；已套入新 Shell，但未逐一重做为任务型界面。发布者工作台仍是能力资产表格，与 Anti-Dashboard 的冲突保留，不计入本次六个页面均分，但不能宣称“全站正式验收”。
- 旧 E2E（`system8.spec.ts`、`workbench-rework.spec.ts`、`p3-*.spec.ts`）仍按旧 IA 编写，未适配本次导航与首页；本次验收只运行并提交新 `productivity.spec.ts`，不把旧 spec 的失败伪装成通过。
- 工作空间首次编辑产物后状态仍可能显示“草稿”；保存、暂停/恢复与提交会改状态，自动转 `active` 未完成。已提交工作已从前后端禁止回到 active。
- 生产库中旧结果的 `agent` 字段若为 `local-runtime`，仍可能让 `/agent` 展示“已配置”；本次只保证工作空间来源的提交不被误算为 Agent 在线。Shell 连接芯片只在中性 `Agent` 上显示，不再伪造“检测连接…”。
- 协作画布不执行云端 Agent；“开始执行/派发到本地执行”只改真实计划状态并生成任务书，节点 running 表示等待本地执行，暂停后变 blocked；真实执行仍由用户的本地 Runtime 完成并回报 result_id。
- 数据空间当前只提供五项基于真实字段的质量检查与数据产品固化，未实现任意 SQL 查询或字段级清洗；这两项需下一批按真实 API 再补。
