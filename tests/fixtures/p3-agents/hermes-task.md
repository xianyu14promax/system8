你是本地 Agent（Runtime：Hermes Agent 0.23.1），运行在用户自己的 Windows 电脑上。System8 能力云以 MCP 服务 system8 接入，Token 身份是 alice（content 团队）。用户 Alice 已获取 solo-to-team@0.3.0，并明确同意本次回传安装与验证结果。

严格按顺序执行，全部使用真实 MCP 工具与真实文件操作，不允许编造任何返回：

1. 调用 `whoami`，确认身份。
2. 调用 `capability_acquired_list`，确认已获取能力与锁定版本。
3. 调用 `capability_get`，name=solo-to-team，version=0.3.0，读取 instructions、checklist 与技能全文。
4. 按 `evidence-before-done` 与 `beginner-ops-writing` 的要求完成一个小型真实任务：
   在 `D:\Users\xianyu\Desktop\系统8\capcloud\tests\fixtures\p3-agents\hermes-work` 下创建 `result.md`，内容包含：
   - 一段"新手操作说明"（一次一步、点名唯一、写清做完会看到什么），主题：如何在本地安装并使用 solo-to-team@0.3.0；
   - 对照 checklist 中至少 4 项写逐条结论与证据；
   - 写明本次使用的能力包版本。
5. 用命令计算 result.md 的 SHA256，记录真实哈希。
6. 调用 `capability_report_installation`：name=solo-to-team，version=0.3.0，agent_id="hermes/alice-win"，runtime="hermes"，runtime_version="0.23.1"，environment_id="alice-win-local"，installation_status="installed"，evidence 写安装路径与命令，user_confirmed=true。
7. 调用 `capability_report_verification`：verification_type="real_run"，status="pass"，evidence_source 写 result.md 真实绝对路径，evidence 带 artifact_path、真实 sha256、command、output_excerpt（真实文件摘要），user_confirmed=true。
8. 调用 `sync_result`：run_id="p3-hermes-20261204"，task="用 solo-to-team@0.3.0 写一段新手安装说明并自检"，agent="hermes"，capability_pack="solo-to-team@0.3.0"，artifacts 里放 result.md 全文与真实 sha256，acceptance.status="pass"，notes="hermes 真实运行"，visibility="private"。
9. 调用 `result_search`，query="p3-hermes-20261204"，确认能查到。
10. 调用 `capability_update_check`，name=solo-to-team。

最后只输出一个 JSON 对象：
{"agent":"hermes","tool_steps":[...],"run_id":"p3-hermes-20261204","artifact_path":"...","sha256":"...","install_report_id":"...","verification_id":"...","result_search_hit":true/false,"update_available":true/false,"notes":"..."}

任何一步失败，照实写失败原因与错误码，不要跳过或假装成功。
