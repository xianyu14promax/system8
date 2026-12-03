# System8 前端 · 独立审查报告

- 审查对象：`D:\Users\xianyu\Desktop\系统8\capcloud`（git 仓库根），前端 `capcloud\web`，后端 `src\*`、`tests\*`
- 审查基线：分支 `master`，HEAD `070b87d`（2026-12-02 21:00:26 +0800，`baseline: capcloud 0.2.0 single-user agent loop`）
- 版本：**v1.1（整改复核轮）**。v1.0 首轮审查 2026-12-03 22:20–23:00；v1.1 复核 22:42–22:52。
- 审查性质：只读。未修改任何功能代码，未执行 git 提交 / reset / clean / push，未运行 build / E2E / 截图（按施工侧要求避免再次争用），本轮仅阅读源码与已留存日志。
- 证据来源标注：`【复跑】`=本审查亲自执行（仅 v1.0 轮的 api-v1 / npm test / vitest / tsc / build）；`【源码】`=直接阅读源码定位；`【日志】`=只读施工侧留存日志并逐条核对；`【外部】`=未复跑，引用外部记录。

---

## 0. 总体结论（v1.1）

**评级：READY_FOR_ACCEPTANCE_WITH_GOVERNANCE_ITEM（可验收，仅余工程治理项）**
功能实现 **PASS** ／ 测试证据 **PASS** ／ 工程治理 **OPEN（F-01，需用户批准）** ／ 能力契约 **BLOCKED（F-05，后端 manifest 无字段）**。

**三项条件的关闭状态：**

| 条件 | 状态 | 本轮核对依据 |
|---|---|---|
| ① E2E 独占重跑 12/12 | **已关闭** | `web\evidence\logs\e2e.txt` 末尾 `12 passed (28.8s)`，逐条 `ok 1..12`，无 failed / not run；`web\evidence\screenshots\01..08` 全部时间戳 22:40:59–22:41:13，晚于该轮启动，确认为该轮重生成 |
| ② 鉴权负向三件套 + 会话期内吊销 | **已关闭** | `tests/api-v1.mjs` 新增 `:100-101` 伪造 Origin 403、`:192-193` 非 owner 改共享 403 SHARE_NOT_OWNER、`:199-200` 跨团队 decision 403 DECISION_NOT_ALLOWED、`:208-209` scope 不足 403 SCOPE_DENIED、`:211-218` 会话期内吊销 401、`:197-198` company 跨团队可见 200；`logs\api-v1.txt` = **39/39** |
| ③ `web/` 纳入 git + 清备份残留 | **仍 OPEN** | 属需用户批准的收口动作，本审查不做 |

**是否可作为最终验收入口：可以，且已具备"功能 + 证据"双闭环。** 现在挡在正式签署前面的不是代码质量，而是两件性质不同的事：F-01 需要用户批准才有版本基线（否则"验收的是哪份代码"无法举证），F-05 是后端 manifest 契约缺口（前端已如实声明 BLOCKED，未伪造）。

结论一句话：**条件 1–2 已关闭，条件 3（git 收口）待用户批准，F-05 保持 BLOCKED；除此之外，这套前端可以按"验收通过"签署。**

---

## 1. 逐维度结论表

| # | 审查维度（施工令口径） | 结论 | 关键依据 |
|---|---|---|---|
| 1 | 是否存在 Mock 冒充生产 / 静默回退 | **PASS** | `web/src` 全量 grep `mock\|fixture\|faker\|假数据`：仅命中 `lib/__tests__/api.test.ts:26-40`（单测桩）与 `Memory.tsx:73` 空态说明；`lib/api.ts:49-56` 失败即抛 `ApiError`，无本地兜底 |
| 2 | 是否只改前端状态、无真实持久化 | **PASS** | 8 个写 mutation 全部 `invalidateQueries` 回读（`queries.ts:213-283`）；`api-v1.mjs` 记忆/获取/决定/共享均服务端回读；E2E `:58-62` reload + API 复核 |
| 3 | 装饰性统计 / 虚构数量·评分·成功率·验证状态 | **PASS（已修复 F-09）** | 计数全部取自接口；`Workbench.tsx:67` 已改为 `{undecided} 项待决定 · {expiring_7d} 个 Token 临期`，不再把布尔位加进计数 |
| 4 | 按钮是否真实调 API 并产生业务变化 | **PASS（F-06/F-08 已修）** | 全部写操作挂 mutation/refetch；`DeliveryNew.tsx:45-49` 已加 `file.size > 50MB` 预校验并 toast 拒绝；`Identity.tsx:27-30` `closeIssue()` 统一 `setIssued(null)` |
| 5 | 权限是否只在后端校验（前端隐藏不算） | **PASS** | `api.mjs:144-159` session→person 服务端派生；`:161-168` requireScope；`:171-187` CSRF 头 + Origin 同源；`sessions.mjs:63-68` 每次请求回查 token 撤销/过期；前端不提交身份 |
| 6 | 鉴权负向测试覆盖 | **PASS（本轮关闭）** | `api-v1.mjs:100-101/192-193/197-200/208-209/211-218`；39 项中含 7 条鉴权负向 + 1 条 company 正向可见；`logs\api-v1.txt` 39/39 |
| 7 | 能力"发布/获取/安装/验证"严格区分、无证据不冒充 | **PASS** | `api.mjs:326-327` `installed|verified: null`；`types.ts:65-66` 钉死；`Capabilities.tsx:96-107`、`CapabilityDetail.tsx:78-89` 明示"无证据通道/不给绿色"；`api-v1.mjs:112` 断言 never claims installed |
| 8 | 交付证据六项是否分开判定 | **PASS** | 后端 `api.mjs:495-532` 六项独立 status；前端 `DeliveryDetail.tsx:166-173` 逐行独立 Pill；`goal` 固定 `unknown`（`:527-531`）并明示不可替代（`DeliveryDetail.tsx:177`） |
| 9 | Token 只回显一次、撤销立即失效 | **PASS（F-06/F-07 已修）** | 列表无明文字段（`types.ts:218-229`）；`api-v1.mjs:189/192` 断言；`sessions.mjs:64-67` tokenDead 即删会话；文案已改为"**下一次请求**会返回 401"（`Identity.tsx:305`），与实际一致 |
| 10 | 跨身份 / 跨共享范围 404·401 | **PASS** | ACL `store.mjs:219-226`（owner/company/team，team 取 payload.team）；`api-v1.mjs` 同队取私有 404、跨人记忆 404、他队取 team 交付 404、company 跨队 200；E2E `:181-190` |
| 11 | 错误与空状态是否真实 | **PASS（F-10/F-11 已修）** | `Tools.tsx:51-52` 新增 `Empty`"MCP 没有返回工具"；`CapabilityDetail.tsx:23` 新增 `Empty`"能力包不存在…已被下线或无权访问"；三态（空/载/错）齐备 |
| 12 | AI 自述式宣传文案 | **PASS** | 全 `web/src` grep `赋能\|一站式\|致力于\|旨在\|全面提升\|助力\|智能化` **零命中**；lede 均为边界声明 |
| 13 | 设计系统是否统一 | **PARTIAL** | `app.css:11-39` token 完整；仍缺 Pagination / Tooltip / Dropdown / Switch 专用组件，仅 1 个响应式断点（`app.css:1725`）（F-16） |
| 14 | 页面是否套同一模板 | **PARTIAL** | 外壳统一（PageHead+Section+HubTabs）但形态分化：知识=检索命中流、记忆=CRUD 双弹窗、技能/标准=抽屉/原文、能力包=双段列表、经验=卡片流、交付=证据矩阵+产物预览 |
| 15 | 测试证据可信度 | **PASS（本轮关闭）** | `package.json:9` 已改为 `node tests/run-isolated.mjs && node tests/api-v1.mjs`；`logs\backend-tests.txt` 末尾 39/39；api-v1 39/39、vitest 14/14、tsc 0、build 0、E2E 12/12 |
| 16 | 工程状态可追溯（分支/HEAD/diff） | **OPEN（F-01）** | `git status` 仍是 `?? web/`，HEAD `070b87d`；待用户批准收口 |
| 17 | 施工令"强制使用前端设计技能" | **FAIL（不可验证）** | `frontend-design` 在三个本地技能根均未安装，`capcloud/web` grep 0 命中；工程内无"已报告缺失"留痕（F-14） |
| 18 | 是否会变成中央调度 / 员工管理后台 | **PASS** | `Agent.tsx:41`"不控制你的电脑…云端不调度本地 Runtime"；`Workbench.tsx:154-158` 不推断在线状态、无排名；`Deliveries.tsx:114` 明示非任务看板；`Settings.tsx:84` 明示不把群组成员关系当权限 |

> 合规声明：五档 PASS / FAIL / PARTIAL / NOT RUN / BLOCKED 中，v1.0 的 E2E **NOT RUN** 已关闭为 PASS；F-05 记 **BLOCKED**（后端无字段，前端已声明）；F-01 记 **OPEN**（待批准），未用"通过"掩盖。

---

## 2. 发现清单（v1.1 状态）

### 2.1 已关闭（本轮整改核对，逐项见源码/日志）

| 编号 | 原问题 | 关闭证据 |
|---|---|---|
| **F-02** | E2E 现状 5 passed / 1 failed / 6 not run，"12/12"无日志 | `logs\e2e.txt`：`ok 1..12` 全绿 + `12 passed (28.8s)`；截图 01–08 时间戳 22:40:59–22:41:13 为该轮产物 |
| **F-03** | 鉴权负向零覆盖 | `api-v1.mjs:100-101` 跨源写 403、`:192-193` SHARE_NOT_OWNER、`:199-200` DECISION_NOT_ALLOWED、`:208-209` SCOPE_DENIED、`:211-218` 吊销后会话 401；`logs\api-v1.txt` 对应 7 条 PASS |
| **F-04** | 根 `npm test` 不含 api-v1 | `package.json:9` `node tests/run-isolated.mjs && node tests/api-v1.mjs`；`logs\backend-tests.txt` 末尾 `39/39 checks passed`（22:41:46） |
| **F-06** | 关闭签发弹窗未清明文 | `Identity.tsx:27-30` `closeIssue = () => { setIssueOpen(false); setIssued(null); }`，弹窗关闭统一清空 |
| **F-07** | "撤销后立即退出登录"文案与行为不符 | `Identity.tsx:305` 已改为"撤销后，**下一次请求**会返回 401 并退出登录"，与 `sessions.mjs:63-68` + `api.ts:51-53` 的实际链路一致 |
| **F-08** | 50MB 上限前端零校验 | `DeliveryNew.tsx:45-49` `incoming.filter(f => f.size > 50*1024*1024)` → toast 拒绝并过滤，超出者不入队 |
| **F-09** | 待处理计数混口径 | `Workbench.tsx:67` 拆为"`{undecided} 项待决定`" + "`{expiring_7d} 个 Token 临期`" |
| **F-10** | Tools 无空态 | `Tools.tsx:51-52` 新增 `Empty title="MCP 没有返回工具"`，并说明"不是加载失败" |
| **F-11** | 能力详情无数据仍渲染 Loading | `CapabilityDetail.tsx:23` 新增 `Empty title="能力包不存在"`（已下线或无权访问），加载态与空态分离 |

### 2.2 仍开放 / 阻塞

**F-01｜前端全部成果未纳入版本控制（工程治理，需用户批准）** `【源码】`
`git status` 仍显示 `## master` + `?? web/`，HEAD 停在 `070b87d`（12-02 baseline）；`src/store.mjs.before-p2r-case`、`tests/run-id-safety.mjs.before-p2r-case` 备份残留仍在。
影响：无 diff 可审、无回滚点、"验收对应哪份代码"无法举证。
处理：需用户批准后提交一轮可审 commit（建议同时把 `web/evidence/logs` 与截图纳入同一 commit 或作为附注），并删除两个 `.before-p2r-case` 文件。**本审查不执行该动作。**

**F-05｜能力 manifest 契约缺口（BLOCKED）** `【源码】`
`CapabilityDetail.tsx:127-151` 缺 inputs / outputs / dependencies / 权限要求 / 使用示例 / 验证记录；Runtime 仅"实测交付历史"侧证，无声明式兼容矩阵。前端用 notice 如实声明"manifest 只有 name/version/description/visibility/skills/checklist，不能伪造依赖关系"。
定性：**BLOCKED**（后端 `Capabilities` manifest 无这些字段，前端无法凭空生成）。施工令要求"缺能力时标记 BLOCKED 并协调"，此处做法正确；补齐需后端先扩契约。
提示：现有"如实声明缺口"的写法是加分项，下一轮补字段时不要退化成占位卡片。

**F-14｜强制设计技能不可验证** `【源码】`
`frontend-design` 在 `C:\Users\xianyu\DoubaoWork\skills`、`C:\Users\xianyu\.agents\skills`、workspace `.skills` 均未安装；`capcloud/web` 与根目录报告 grep 该技能名 0 命中。
定性：流程合规项 FAIL，不影响产品可用性。建议在交付说明里补一行"设计技能缺失 → 改用设计 token + 自定义组件体系"，把事实写实。

### 2.3 未关闭但不阻塞（低）

| 编号 | 问题 | 位置 | 说明 |
|---|---|---|---|
| F-12 | 标准勾选框语义易误读 | `Standards.tsx:47` | `[x]` 来自 `api.mjs:119` 对源文 markdown 的解析，非验收结论；lede `:18` 已降歧，建议行内加注 |
| F-13 | 403 仅 toast，已加载数据继续展示 | `DeliveryDetail.tsx:82-93,113-115`；`queries.ts:26` 只认 401 | 非安全问题（数据本就可见），缺"无权操作"只读态 |
| F-15 | Cookie `secure: false` | `api.mjs:202-208` | 本机 http 原型合理，`Settings.tsx:44` 已声明非生产形态 |
| F-16 | 组件体系不完整 | 缺 Pagination / Tooltip / Dropdown / Switch / Radio；仅 `app.css:1725` 一个断点 | 施工令 §11 组件清单未全覆盖 |
| F-17 | 交付列表无分页 | `queries.ts:131-140` 固定 `limit=60` | 超过 60 条静默截断 |
| F-18 | 证据矩阵两项为常量 pass | `api.mjs:497-500`（received）、`:509-513`（source） | received 合理；source 属"标签式结论"，建议回读 payload 提交身份 |
| F-19 | E2E 依赖静态 demo_token | `e2e/system8.spec.ts:7-11` | 演示凭据便利，与真实签发/撤销并存，不构成 Mock，但需在证据说明写明 |
| F-20 | 测试残留目录 | `web/e2e/.data2`、`.data3`、`data/results/alice/sync-test-*` | 建议清理后重跑干净基线 |

### 2.4 v1.1 新增观察（非缺陷，属断言精度）

**N-01｜跨源拒绝的断言只校验状态码，未校验错误码。** `api-v1.mjs:100-101` 断言 `status === 403` 即通过；但 `logs\api-v1.txt:4` 记录的 body 是 `{"code":-32000,"message":"Invalid Origin: evil.example"}`，不是 `api.mjs:180` 定义的 `ORIGIN_REJECTED`。说明该请求先被上游 Origin 守卫（不在 `src/` 内，疑为 MCP 传输层防护）拦下，`api.mjs` 自己的 Origin 分支未被这条用例执行到。
判断：**安全属性成立**（确实 403 拒绝了跨源写），但断言精度不足。建议改 `check(... status === 403 && json?.error?.code === 'ORIGIN_REJECTED')`，或明确写"两层任一拒绝均可"。

---

## 3. 验证命令与结果（v1.1）

### 3.1 本审查亲自复跑（v1.0 轮，`【复跑】`）

| 命令（工作目录） | 退出码 | 结果 |
|---|---|---|
| `node --version` | 0 | v22.23.2 |
| `node tests\api-v1.mjs`（当时 30 项） | 0 | 30/30 checks passed |
| `npm test`（当时仅 run-isolated） | 0 | PASS，`[isolated] PASS: temp data dir removed` |
| `node node_modules\vitest\vitest.mjs run` | 0 | 14 passed (3 files) |
| `node node_modules\typescript\bin\tsc --noEmit` | 0 | 无输出，通过 |
| `node node_modules\vite\bin\vite.js build` | 0 | `✓ built in 4.16s`，`index-DZDn0aU4.js 317 kB` |
| `node node_modules\@playwright\test\cli.js test` | **1** | 未执行成功：8796 端口被占用（与施工侧并发），非用例失败 |

### 3.2 本轮只读核对（未复跑，`【日志】【源码】`）

| 项目 | 证据 | 核对结论 |
|---|---|---|
| 后端 API | `logs\api-v1.txt`（4172 B，22:38:33） | **39/39**，新增 8 条见 §2.1 F-03 |
| 根 npm test | `package.json:9` + `logs\backend-tests.txt`（18622 B，22:41:46） | 链路已含 api-v1，末尾 **39/39** |
| E2E | `logs\e2e.txt`（1658 B，22:41:17） | `ok 1..12` + **12 passed (28.8s)**，无 failed / not run |
| 截图 | `screenshots\01..08` | 22:40:59–22:41:13，逐张晚于 E2E 启动，属该轮重生成 |
| 单测 | `logs\unit.txt`（22:41:49） | 14 passed (3 files) |
| 构建 | `logs\build.txt`（200978 B，22:40:47） | 本轮成功构建产物（字体子集占体积主体） |
| 端口残留 | v1.0 结束时 `Get-NetTCPConnection -LocalPort 8796` | 无监听；本轮未启动任何服务，无新增残留 |

> 说明：按施工侧要求，本轮**未**执行 build / E2E / 截图，因此以上为"日志 + 源码"双重核对，不是复跑。上次并发争用（`dist\assets` ENOTEMPTY、`test-results\.playwright-artifacts-*` ENOENT）已不再出现，`e2e.txt` 为干净基线。

---

## 4. 专项核对（摘要，结论未变的部分从略）

- **Mock**：无。`api.ts:49-56` 抛错即止；E2E 的 `.data` 是隔离库（`e2e/start.mjs:22-25` 每轮 wipe 重拷）。
- **真实持久化**：获取/放弃（`api.mjs:345-352`）、记忆（`:418-431`）、决定（`:555-566`）、共享（`:568-580`）、上传（`:609-634` + `uploads.mjs:148-153` 哈希不符 422）、Token（`:648-670`）、会话撤销（`:250-255`）、诊断（`:728-745`）。
- **权限在后端**：`webAuth`（`api.mjs:144-159`）、`requireScope`（`:161-168`）、CSRF+Origin（`:171-187`）、`lookupSession` 回查（`sessions.mjs:52-85`）；前端不提交身份。**本轮已用 7 条负向用例证明其生效**（此前只有代码证据）。
- **能力四态**：`installed|verified` 在类型与接口层是 `null`，无任何"已安装/已验证"绿灯路径。
- **交付六项**：received / integrity / source / standard / decision / goal 独立输出，前端逐行渲染，goal 恒 `unknown`。
- **Token**：明文仅签发响应一次；列表不含明文；吊销后会话下一次请求即 401（本轮有断言 `api-v1.mjs:211-218`）。
- **跨身份**：owner / company / team 三档 ACL，team 比对提交人团队而非群组关系（`store.mjs:219-226`）。

---

## 5. 设计系统与页面形态（未变）

Token 完整（`app.css:11-39`），布局统一（`Shell.tsx:56-107`，六大导航 01–06），配色为暖纸底 + 朱红强调的编辑排版风；缺 Pagination / Tooltip / Dropdown / Switch / Radio 与多断点（F-16）；页面外壳统一但业务形态分化（维度 14）。F-11/F-10 修复后，详情页与工具页的空态已补齐，这是本轮产品感提升最明显的一处。

---

## 6. 测试强度评估（v1.1）

| 层次 | 数量 | 判断 |
|---|---|---|
| 后端 `api-v1.mjs` | **39 项**（原 30 + 9） | 主链强 + 鉴权负向已成组：跨源 403、share 403、decision 403、scope 403、吊销 401、私有 404、跨人记忆 404、company 正向 200 |
| 根 `npm test` | run-isolated（6 脚本）+ api-v1 | 一条命令覆盖 MCP/CLI/run-id/限流/检索 + Web 会话通道 |
| vitest | 14 项（全部 mock fetch） | 只证明客户端解包/纯函数，不证明服务端行为（定位正确，不作为闭环证据） |
| Playwright | 12 用例（serial / workers 1 / retries 0） | 强 4（`:58-62`、`:118-119`、`:157-158`、`:163-167`），中 6，弱 2（`:42-48` 只查文案、`:204-210` 只查"未实现"字样） |

剩余测试空洞（不阻塞，进下一轮）：E2E 侧"记忆删除后 DB 回读""共享范围变更 DB 回读"仍只到 UI 层；经验模块（`/experiences`、`/results/:id/experience`）无测试；登录限流 429 未覆盖；chunk 错配/超大文件未测。

---

## 7. 遗留与下一步

**验收前（需用户决策）**
1. F-01：批准并执行 git 收口——提交 `web/`、删除两个 `.before-p2r-case`、记录 commit SHA 与本轮证据清单。

**下一轮（不阻塞验收）**
2. F-05：后端 manifest 扩 `inputs/outputs/dependencies/runtime/permissions/examples`，前端再补能力详情对应区块（当前 BLOCKED 状态保持，不伪造）。
3. 补 E2E 的 DB 回读（记忆删除、共享范围）、经验模块用例、429 限流、chunk 错配。
4. 组件补齐 Pagination / Tooltip / Dropdown / Switch 与 ≥2 断点；交付/审计列表加分页。
5. F-13 加 403 只读态；F-18 把 `source` 改为真实身份比对；F-12 给标准勾选框加行内注释；N-01 提高跨源断言精度。
6. 清理 `web/e2e/.data2`、`.data3`、`data/results/alice/sync-test-*` 与陈旧 `tests/last-run.txt`。
7. F-14 在交付说明中留一行"设计技能缺失 → 采用设计 token + 自定义组件体系"，补流程留痕。

---

## 8. 结论（v1.1）

首轮判定的三项条件，**① E2E 12/12 与 ② 鉴权负向覆盖已经关闭**：`e2e.txt` 全绿 28.8s 且截图同轮重生成；`api-v1.mjs` 新增跨源 403、SHARE_NOT_OWNER 403、DECISION_NOT_ALLOWED 403、SCOPE_DENIED 403、吊销后会话 401、company 跨队可见 200，日志 39/39；根 `npm test` 已串上 api-v1，F-04 关闭。四类低危项（F-06 明文残留、F-07 文案过头、F-08 50MB 空校验、F-09 计数混口径、F-10/F-11 空态）也已按实现修复并逐条核对到行号。

**只剩两件事，性质都不是"代码没做好"**：
- **F-01 git 收口（OPEN，需用户批准）**——没有它，"验收的是哪份代码"无法举证；这是签署前唯一必须由用户拍板的动作。
- **F-05 manifest 契约缺口（BLOCKED）**——后端没有 inputs/outputs/dependencies/runtime 字段，前端据实声明、没有伪造，属正确的 BLOCKED 姿势，需后端先扩契约。

因此：**评级 READY_FOR_ACCEPTANCE_WITH_GOVERNANCE_ITEM。除 git 收口与 manifest 契约外，这套前端可以按"验收通过"签署；F-14（设计技能缺失无留痕）与 F-16/F-17 等低危项作为下一轮迭代，不影响本次验收结论。**

---

### 附：证据索引

- 前端：`web/src/App.tsx`、`app/Shell.tsx`、`components/*`、`lib/{api,queries,types,format,sha256}.ts`、`pages/*.tsx`（20 页）、`styles/app.css`
- 后端：`src/api.mjs`、`src/sessions.mjs`、`src/tokens.mjs`、`src/store.mjs`、`src/uploads.mjs`、`src/verify-result.mjs`
- 测试：`tests/api-v1.mjs`（39 项）、`tests/run-isolated.mjs`、`web/e2e/system8.spec.ts`、`web/e2e/start.mjs`、`web/src/lib/__tests__/*`
- 日志：`web/evidence/logs/{api-v1,backend-tests,unit,build,e2e}.txt`
- 截图：`web/evidence/screenshots/01..08`（22:40:59–22:41:13，与本轮 E2E 同批）
