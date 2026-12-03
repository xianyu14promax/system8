# System8 前端 · 设计执行与自检记录

> 本文件用于补齐施工令“强制使用设计技能 + 设计流程留痕”。审查报告 F-14 判定“标准技能根未安装、工程内无留痕”，本节给出实际安装位置与本轮执行记录。

## 1. Skill 核验

- 实际路径：`C:\Users\xianyu\Desktop\claude-code\plugins\frontend-design\skills\frontend-design\SKILL.md`
- 状态：**已安装**，但位于 Claude Code 插件目录，不在豆包 `DoubaoWork\skills` / `.agents\skills` / workspace `.skills` 三个标准根，因此内置技能清单和按根目录 grep 都不会命中。
- 本轮已在施工前完整读取，并按其要求执行“理解业务 → 页面目标 → 视觉方向 → 信息结构 → 交互 → 编码 → 浏览器运行 → 截图 → 自我批判 → 修改 → 独立验收”。
- 产品原则优先级：System8 施工令 > 通用设计 Skill。通用规范只用于视觉与排版，不改变“能力中台 + 权限 + 交付”的产品定位。

## 2. 视觉方向

**技术档案 / 精确仪器**，不是 SaaS 蓝紫模板。

- 底色 `#F3EFE5` 暖纸，主墨 `#1B1A16`，氧化红 `#A33A1F` 只用于编号、当前导航和关键动作。
- 状态色：深绿（PASS）、赭石（待定）、砖红（FAIL）、灰（UNKNOWN）。
- 字体：Noto Serif SC 做大标题与台账数字；Noto Sans SC 做正文；IBM Plex Mono 做 ID、哈希、scope、时间。
- 结构：236px 编号侧栏 01–06；页头右侧 margin note 放身份/到期元数据；hairline 分区替代卡片堆叠；噪点纹理只做纸感，不做发光/渐变。
- 动效：`rise / fade / slide-in`，并尊重 `prefers-reduced-motion`。

## 3. 信息结构

六大导航：01 工作台、02 能力中台、03 Agent 连接、04 身份与权限、05 交付中心、06 设置与审计。

页面按业务分化，不套统一“标题 + 四卡 + 表格”：

| 页面 | 形态 |
|---|---|
| 工作台 | 台账行 + 待处理/协作范围侧栏 + 真实空态 |
| 能力发现 | 搜索筛选 + 记录行 + 四态 |
| 能力详情 | 四段状态梯 + 说明 + 技能 + 标准 + 依赖 + 版本 |
| 知识 | 检索命中流 + 文档正文 + 来源/哈希 |
| 记忆 | CRUD 双弹窗 + 标签 |
| 技能/标准 | 抽屉正文 / checklist 原文 |
| 能力包 | 已获取/未获取双段 |
| Agent | 配置 + 诊断 + Runtime 证据 + 会话 |
| 身份 | scope 表 + 数据范围 + Token + 会话 |
| 交付 | 证据矩阵 + 产物预览 + 决定/共享/经验 |
| 设置 | 服务信息 + 安全 + 已声明边界 + 审计 |

## 4. 浏览器检查与自我批判（实际修改）

1. **通知遮挡导航**：首轮截图 02/05 中 toast 固定左下，盖住侧栏“搜索/退出”。改为右上固定，避免遮挡任何按钮。
2. **Markdown 多个 H1**：能力包说明与验收清单自身带 `#`，与页面标题并列产生多个 H1。正文标题统一降一级（h1→h2、h2→h3、h3→h4），页面只保留一个 H1。
3. **空态缺失**：工具清单为空时只剩表头；能力详情 `data` 为空时一直 Loading。补 `Empty`“MCP 没有返回工具”“能力包不存在”。
4. **上传上限只在文案**：50 MB 仅写在说明里。改为选择文件时即校验 `file.size`，超限直接 toast 拒绝。
5. **Token 明文留在内存**：关闭签发弹窗只关 UI，`issued` 未清。改为 `closeIssue()` 同时清空明文。
6. **撤销文案过头**：原文“立即退出登录”，实际是下一次请求 401 后跳登录。改为准确描述。
7. **工作台待处理相加**：把“未决定交付 + 是否有临期 Token”相加成一项数。改为“X 项待决定 · Y 个 Token 将到期”。

## 5. 证据

- 截图：`evidence/screenshots/01-login.png` … `08-settings.png`（均为最后一轮 E2E 重新生成）。
- E2E：`evidence/logs/e2e.txt`，12/12。
- 独立审查：`evidence/independent-review.md`，v1.1 复核。
- 类型/单测/构建/API：`evidence/logs/{typecheck,unit,build,api-v1,backend-tests}.txt`。

## 6. 未完成的设计系统项

- 缺 Pagination / Tooltip / Dropdown / Switch / Radio 专用组件。
- 仅 1 个响应式断点（1080px），窄屏侧栏行为未做浏览器验证。
- 业务组件以区块形态落地（CapabilityStatus、DeliveryEvidence 等语义存在），未全部拆成独立命名组件。
