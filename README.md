# capcloud · 能力云 V1

云端按权限发能力，员工用自己的 Agent 取，自己把结果交回来。云端不控制员工电脑，不托管 Agent，不强制 Runtime。

**当前状态：本地可运行原型。** 知识检索、知识入库、Token 生命周期、结果回传和文件夹同步 CLI 已打通；TLS/公网、第二个真人试用、Codex 真实接入尚未完成。

## 跑起来

```powershell
cd D:\Users\xianyu\Desktop\系统8\capcloud
npm install
npm start
```

默认地址：

- MCP：`http://127.0.0.1:8787/mcp`
- 健康检查：`http://127.0.0.1:8787/health`
- 上传 API：`http://127.0.0.1:8787/api/uploads/*`

跑测试：

```powershell
npm test
```

单项：

```powershell
npm run test:smoke
npm run test:token
npm run test:sync
```

## 已实现

### 知识检索

- FTS5 trigram 全文索引；中文短于 3 字走 LIKE 兜底。
- 本地词法向量 `local-hash-trigram-v1`，不是语义模型；`note` 会明确写 `lexical, not semantic`。
- 关键词、向量、混合三种模式；混合用 RRF（k=60）。
- 先按 `kb_docs` 的 company/team/person 权限过滤，再检索；未授权片段不返回。
- 返回来源、标题、段落、集合、可见性、版本、片段、分数、命中方式、分页。

### 知识入库

```powershell
node src/ingest.mjs <file-or-dir> --visibility company|team|person `
  [--team <team>] [--owner <person>] [--collection <name>] `
  [--title <title>] [--dry-run]
```

- 支持 `.md`、`.txt`、文本型 `.pdf`；PDF 用 `pdf-parse` 的 `PDFParse`。
- 写入 `data/knowledge/<collection>/<slug>-<hash8>.md`，带 frontmatter。
- 同内容 hash 去重；入库后自动重建索引。
- 已知边界：扫描件/图片 PDF 没有 OCR；PDF 版式复杂时抽取质量会下降。

### Token 生命周期

```powershell
node src/token.mjs issue --person alice --label "Alice laptop" --ttl 30
node src/token.mjs list
node src/token.mjs revoke --id <token-id>
node src/token.mjs audit --limit 20
```

- 数据库只存 SHA256，不存明文。
- 支持签发、过期、吊销、最后使用、使用次数、失败次数、审计。
- 每个 token 每分钟最多 120 次请求（`CAPCLOUD_RATE_LIMIT` 可调）。
- 当前演示 token 是静态初始凭证，只适合本地演示。

### 结果回传

MCP `sync_result` 仍支持小文本产物（单文件 <=1MB）。

文件夹/多文件/分块上传走 CLI：

```powershell
node src/sync.mjs --run .\run `
  --task "这次干了什么" --agent codex `
  --token <token> --visibility private|team|company `
  [--acceptance pass|fail|not_run] [--checklist "项1,项2"] `
  [--summary "..."] [--capability-pack solo-to-team@0.2.0] `
  [--url http://127.0.0.1:8787]
```

- 递归扫描文件夹，忽略 `.git`、`node_modules`、`.capcloud`。
- 文件按 256KB 分块上传，服务端按 offset 拼接；offset 不符返回 409，客户端可续传。
- 上传端、服务端各算一次 SHA256，完成时校验文件数量、大小、Hash。
- 结果默认 `private`；可选 `team` / `company`。
- 上传成功只代表文件完整，不等于业务验收合格。

## 接到 Claude Code

```powershell
$env:CAPCLOUD_TOKEN = "<本地演示 token>"
claude mcp add --transport http capcloud http://127.0.0.1:8787/mcp --header "Authorization: Bearer $env:CAPCLOUD_TOKEN"
```

或临时用一行 JSON（把 `<token>` 换成 `data/people.json` 里对应人的 `demo_token`）：

```powershell
claude -p "..." --mcp-config '{"mcpServers":{"capcloud":{"type":"http","url":"http://127.0.0.1:8787/mcp","headers":{"Authorization":"Bearer <token>"}}}}' --strict-mcp-config
```

## 接到 Codex

```powershell
$env:CAPCLOUD_TOKEN = "<本地演示 token>"
codex mcp add capcloud --url http://127.0.0.1:8787/mcp --bearer-token-env-var CAPCLOUD_TOKEN
```

Codex 要能读到 `CAPCLOUD_TOKEN`。只在当前 PowerShell 窗口设置时，重开窗口后要重设。

## 演示身份

| 人 | 团队 | token | 用途 |
| --- | --- | --- | --- |
| Alice | content | 本地 `data/people.json` 的 `demo_token` | 看内容团队知识、写自己的记忆、交团队结果 |
| Bob | content | 本地 `data/people.json` 的 `demo_token` | 和 Alice 同团队，能看团队结果，不能看 Alice 私人记忆 |
| Carol | sales | 本地 `data/people.json` 的 `demo_token` | 销售团队，看不到内容团队知识/结果 |

演示明文只放在本地 `data/people.json`，该文件已被 `.gitignore` 排除；仓库里不保存演示 Token。上线前必须换掉。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `whoami` | 当前人、团队、scope |
| `memory_read` / `memory_write` | 按人隔离的个人记忆 |
| `knowledge_search` | 先 ACL 过滤，再返回知识片段；带来源 |
| `skill_list` / `skill_get` | 取能力包、技能正文、验收清单 |
| `standard_get` | 取验收标准 |
| `sync_result` | 员工主动交结果；可见范围 private/team/company |
| `result_search` | 按权限查结果 |

## solo-to-team 能力包

位置：`capabilities/solo-to-team/`

- `manifest.json`：能力包清单
- `instructions.md`：只保留派收核方法，不搬 16 席/6 群
- `checklists/acceptance.md`：验收清单
- `skills/`：四支原技能正文
- `source/`：完整原仓库副本（去掉 `.git`），查原文档、模板、建队台时用

## 测试覆盖

- MCP 冒烟：19/19，覆盖身份、记忆隔离、知识 ACL、关键词/向量/混合检索、分页、PDF 入库可检索、技能包、验收标准、结果回传与结果 ACL。
- Token 生命周期：4/4，覆盖签发、验证、吊销、过期、审计。
- Token 限流：2/2，覆盖超限拒绝和失败次数累计。
- 同步 CLI：3/3，覆盖文件夹递归、分块上传、空文件、SHA256、结果落盘。

`npm test` 会串行跑这三组。测试数量不等于业务成熟度。

## 现在的边界

- 向量是词法哈希，不是语义模型；vector-only 对“内容团队 SOP”会命中 `company/security.md`，已知弱召回。
- 还没有真实 embedding provider；没有语义召回之前不要宣称“语义检索达标”。
- 上传会话在内存里，服务重启后未完成上传会丢；断点续传目前是同一进程内。
- 结果只按文件落盘并写 SQLite，还没有版本管理、删除/更新语义。
- Token 没有密钥轮换、IP 绑定、设备绑定；限流是单进程内存计数。
- 没有 TLS；本地原型只监听 `127.0.0.1`。云端部署要放反向代理后面。
- 没有强制接入、没有心跳、没有云端抓取。员工不接，Agent 仍能本地干活。
- System6 代码没有搬入；Codync 没有接运行时；MCP Inspector、MCP Servers、Anthropic Skills 只在 `vendor` 里做参考。

## 下一步

1. 接真实 embedding provider，补语义召回评测。
2. 上传会话落盘，补跨进程断点续传和过期清理。
3. 用 Claude Code 和 Codex 跑同一业务任务，按验收清单做跨 Agent 对比。
4. 找第二个真人独立走完接入、取知识、用技能、交结果。
5. 做 TLS、反向代理、公网安全审查后再开放公网。
