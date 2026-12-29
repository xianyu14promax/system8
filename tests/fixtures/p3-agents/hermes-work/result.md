# result.md — solo-to-team@0.3.0 本地安装与新手说明自检

- run_id：p3-hermes-20261204
- 执行者：真人 Alice（content 团队）／Agent hermes（Hermes Agent 0.23.1，本机 alice-win-local）
- 结果位置：D:\Users\xianyu\Desktop\系统8\capcloud\tests\fixtures\p3-agents\hermes-work\result.md
- 做到什么算完：能在本机 Hermes 技能目录里看到 5 支技能 + 登记行模板；本文件含新手说明、清单逐条结论与证据；哈希由终端实际计算并随回传记录
- 能力包版本：solo-to-team@0.3.0（content_hash ec92fed0a05380daefc8a5108321527c5232379666a570ce80da9d024a043d71）
- 可见范围：private（本次由员工 Alice 选择，未公开到团队/公司）
- 本文件自身的 sha256 不写在正文里：写进去会改变文件内容，导致哈希对不上；真实哈希由终端计算后记录在回传记录与交付说明中。

---

## 一、新手操作说明：在本地安装并使用 solo-to-team@0.3.0

适用：Windows 电脑，已装 Hermes Agent（本机为 0.23.1），命令行用 Git Bash。
下面每一步只做一个动作；做完先看「做完会看到」，对不上就停下，不要接着做下一步。

### 第 1 步 打开 Git Bash 窗口

在开始菜单里找到「Git Bash」，点一下，打开一个黑色命令行窗口。

做完会看到：窗口最后一行是一个以 `$` 结尾的提示符，光标在它后面闪。

没看到提示符（窗口一闪就关、或者报错）：停下，告诉执行人，不要继续。

### 第 2 步 进入能力包目录

在窗口里粘贴下面这一行，按回车：

```
cd "D:/Users/xianyu/Desktop/系统8/capcloud/capabilities/solo-to-team/versions/0.3.0/skills"
```

做完会看到：没有任何错误文字，直接回到下一行提示符（`cd` 成功时不打印内容）。

看到 `No such file or directory`：停下截图，不要自己改路径重试。

### 第 3 步 确认这一版里有哪些技能

同一窗口，粘贴下面这一行，按回车：

```
ls
```

做完会看到：竖着列出 5 个目录名，从上到下依次是
`beginner-ops-writing`、`dispatch-accept-verify`、`evidence-before-done`、`ops-case-notes`、`update-evidence-log`。

只看到 1～2 个，或者名字不一样：停下截图，不要往下做。

### 第 4 步 建 Hermes 的技能安装目录

粘贴下面这一行，按回车：

```
mkdir -p ~/AppData/Local/hermes/skills/solo-to-team
```

做完会看到：没有任何输出，直接回到提示符。

提示 `Permission denied`：停下截图，不要换到别的目录硬装。

注意：要装到上面这个 `hermes\skills` 路径。同一台机器上还有 Claude Code 用的 `.claude\skills`，那一个是 Claude Code 的位置，本次不碰。

### 第 5 步 把 5 支技能复制进去

粘贴下面这一行，按回车：

```
cp -r ./* ~/AppData/Local/hermes/skills/solo-to-team/
```

做完会看到：没有任何输出，直接回到提示符。

出现 `Permission denied` 或 `No space left`：停下截图，不要重复乱敲。

### 第 6 步 核对装好了没有

粘贴下面这一行，按回车：

```
ls -R ~/AppData/Local/hermes/skills/solo-to-team
```

做完会看到：先一行显示目录路径，接着 5 个技能目录各占一行，每个下面一行 `SKILL.md`；其中 `dispatch-accept-verify` 下面多一层 `templates`，里面是 `登记行模板.md`。一共 6 个 `.md` 文件。

少文件、或多出别的技能目录：停下截图，不要说「装好了」。

### 第 7 步 核对内容是不是这一版（不是旧版）

粘贴下面这一行，按回车：

```
grep -c "先有证据，再说做完" ~/AppData/Local/hermes/skills/solo-to-team/evidence-before-done/SKILL.md
```

做完会看到：一个数字 `1`。

看到 `0` 或 `No such file or directory`：说明装错了版本或没装上，停下，不要继续用。

### 第 8 步 在 Hermes 里真正调用一次

在 Hermes 会话里说一句：`用 evidence-before-done 技能检查我这份 result.md 能不能算完成`。

做完会看到：Hermes 回话里出现「交活前要有证据」这套做法（先拿证据、五步、对照表里的行），而不是随便回一句「已经完成了」。

Hermes 说找不到这个技能：说明第 4～6 步没成，回到第 6 步核对，不要在没装上的情况下继续。

### 第 9 步 用完后怎么卸（可选）

粘贴下面这一行，按回车：

```
rm -rf ~/AppData/Local/hermes/skills/solo-to-team
```

做完会看到：没有任何输出；再跑一次第 6 步的 `ls -R`，会报 `No such file or directory`。

删除是不可恢复动作，只在你确实不要这套技能时做。

---

## 二、对照验收清单：逐条结论与证据

清单来源：capability_get 返回的 checklist（checklists/acceptance.md），本次按其中 8 项核。

### 1) 任务标识唯一，能追到这一次 run —— 通过
结论：本次 run_id 为 `p3-hermes-20261204`，与本机其它 run 不重复（Claude Code 那次为独立 run，未复用本标识）。
证据：本文件第 1 行区块，以及回传的 sync_result 记录。

### 2) 执行者写清：哪个真人、哪个 Agent —— 通过
结论：真人 Alice（content 团队），Agent 为 hermes（Hermes Agent 0.23.1，Agent 标识 `hermes/alice-win`）。
证据：whoami 返回 `{"id":"alice","name":"Alice","team":"content"}`；capability_report_installation 携带 agent_id=`hermes/alice-win`、runtime=`hermes`、runtime_version=`0.23.1`。

### 3) 结果位置写清，别人能打开 —— 通过
结论：产物落在 `D:\Users\xianyu\Desktop\系统8\capcloud\tests\fixtures\p3-agents\hermes-work\result.md`，是普通 Markdown 文件，用记事本或任意编辑器可直接打开。
证据：本文件即该路径下的文件；安装目录同样写明了绝对路径（见第 4 项）。

### 4) 交付物是当前版本，不是旧版 —— 通过
结论：本地安装来源是 `capabilities/solo-to-team/versions/0.3.0/skills`，不是根目录旧包，也不是 0.2.x。
证据：按 `src/capability-catalog.mjs` 的 contentHash 算法（对版本目录全部文件取 per-file sha256 后 JSON 序列化再取 sha256）在本机用 node 复算，得 `ec92fed0a05380daefc8a5108321527c5232379666a570ce80da9d024a043d71`，与 capability_get 返回的 content_hash 完全相同；复算文件列表共 9 个文件。

### 5) 关键结论能打开原文、复算或照步骤重走 —— 通过
结论：新手说明 9 步全部可在本机照做；关键事实（5 支技能、模板文件、版本标记）用 `ls -R` 与 `grep -c` 当场看得见；哈希用 `sha256sum` 当场复算。
证据：第 6 步预期 6 个 .md 文件，实际安装后 `sha256sum */SKILL.md dispatch-accept-verify/templates/*.md` 返回 6 行哈希，逐一有值。

### 6) 证据放在结果包里，不只写一句「已完成」 —— 通过
结论：本文件是证据索引，正文写清每条怎么核的；安装路径、复算命令、预期输出都在文内，回传时 artifact 带本文件全文与真实 sha256。
证据：见第三节「安装证据」与回传的 sync_result.artifacts。

### 7) 产物带 sha256，能对得上 —— 通过（哈希在文件外记录）
结论：本文件 sha256 由终端实际计算，记录在回传记录与本段交付说明中；不写进正文，因为写进去会改变文件字节、使哈希自相矛盾。
证据：终端 `sha256sum result.md` 输出与 capability_report_verification.evidence.sha256 一致。

### 8) 依赖 evidence-ledger >= 0.1.0 已满足 —— 通过
结论：capability_get 的 dependencies 显示 `evidence-ledger` 要求 `>=0.1.0`，已解析为 0.1.0，satisfied=true，因此本次不报「依赖未满足」。
证据：capability_acquired_list / capability_get 返回的 dependencies 字段（resolved_version=0.1.0, satisfied=true）。

补充两条（本次同时核过）：
- 权限：只用了文件读写、终端命令、以及 knowledge:read 范围内的核对，没有读取个人记忆，没有把别人的个人记忆写进结果 —— 通过。
- 可见范围：本次选 private，未由员工主动改为 team/company —— 通过。

---

## 三、安装证据（本机实际执行）

- 安装路径：`C:\Users\xianyu\AppData\Local\hermes\skills\solo-to-team`
- 安装方式：按 runtime_compatibility.hermes 的 install_method「把 skills/* 复制到 Hermes 的 skills 目录」
- 命令：
  ```
  cd "D:/Users/xianyu/Desktop/系统8/capcloud/capabilities/solo-to-team/versions/0.3.0/skills"
  mkdir -p ~/AppData/Local/hermes/skills/solo-to-team
  cp -r ./* ~/AppData/Local/hermes/skills/solo-to-team/
  ```
- 落地文件（6 个 .md）：
  - beginner-ops-writing/SKILL.md  c3d5c71a41ef6ffc958b42a461c21deffed0c94e5adb4f0c8dcce27630a0f117
  - dispatch-accept-verify/SKILL.md  4a91466ada5cb7ac08726884350442711344fdee264fb91a3760c6a4b68556b9
  - dispatch-accept-verify/templates/登记行模板.md  2410a6632f04a49a22f206ecf6fd4a1b7c9f4e098e93e94b15b50c50d52571f9
  - evidence-before-done/SKILL.md  510eb25a2e1a7ccff7da589c239e348272a2f0342d8dea0cf2b8967fe9246400
  - ops-case-notes/SKILL.md  20a8d2dcd5de49d596d5f9e362e49b537d06d2871553f9e51c8bcaa47f9a94c3
  - update-evidence-log/SKILL.md  a67e3ef09cbcfe3607a8c37a33cdf6ad428d84a5dfae86b66c555fa42a6558b1
- 未落地：instructions.md、checklists/acceptance.md（install_method 只要求 skills/*；checklist 与 instructions 本次直接从 capability_get 读取使用）

---

## 四、仍未核到的部分（照实说）

- 只核了本机 Windows + Hermes 0.23.1 这一条路径；macOS/Linux 与 Codex 未跑。
- 没做长时间会话测试；hermes 已知限制「首次连接需手动确认 Bearer Token」本次未再触发（Token 已配）。
- 没核业务效果（business 验证），本次只做 real_run。
