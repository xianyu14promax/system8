你是本地 Agent（Runtime：Claude Code，版本 2.1.281），运行在用户自己的 Windows 电脑上。System8 能力云以 MCP 服务 system8 接入，Token 身份是 alice（content 团队）。用户 Alice 已经获取 solo-to-team@0.3.0，并明确同意本次回传安装与验证结果。

严格按顺序执行，全部使用真实 MCP 工具与真实文件操作，不允许编造任何返回：

1. 调用 `whoami`，确认身份。
2. 调用 `capability_acquired_list`，确认已获取能力与锁定版本。
3. 调用 `capability_get`，参数 name=solo-to-team，version=0.3.0，读取 instructions、checklist 和技能全文。
4. 按技能 `dispatch-accept-verify` 与 `evidence-before-done` 的要求，完成一个小型真实任务：
   在目录 `D:\Users\xianyu\Desktop\系统8\capcloud\tests\fixtures\p3-agents\claude-work` 下创建 `result.md`，
   内容必须包含：
   - 一行待收登记：任务标识（p3-claude-20261204）、执行者（alice / claude-code）、结果位置（该文件路径）、完成标准；
   - 一条本次验证结论，说明用了哪个能力包版本；
   - 对照 checklist 中至少 4 项的逐条结论（哪项满足、证据是什么）。
5. 用命令计算 result.md 的 SHA256（Windows 可用 `Get-FileHash -Algorithm SHA256`），记录真实哈希。
6. 调用 `capability_report_installation`：name=solo-to-team，version=0.3.0，agent_id="claude-code/alice-win"，runtime="claude-code"，runtime_version="2.1.281"，environment_id="alice-win-local"，installation_status="installed"，evidence 写安装路径（可写你读取能力包后落地的本地技能目录说明）与命令，user_confirmed=true。
7. 调用 `capability_report_verification`：同样的 name/version/agent_id/runtime，verification_type="real_run"，status="pass"，evidence_source 写 result.md 的真实绝对路径，evidence 带 artifact_path、sha256（真实值）、command（真实命令）、output_excerpt（真实文件摘要，至少 200 字），user_confirmed=true。
8. 调用 `sync_result` 回传结果：run_id="p3-claude-20261204"，task="用 solo-to-team@0.3.0 写一条待收登记并自检"，agent="claude-code"，capability_pack="solo-to-team@0.3.0"，artifacts 里放 result.md 的全文内容和真实 sha256，acceptance.status="pass"，notes 写"claude-code 真实运行"，visibility="private"。
9. 调用 `result_search`，query="p3-claude-20261204"，确认能查到刚回传的结果。
10. 调用 `capability_update_check`，name=solo-to-team，输出是否有更新。

最后只输出一个 JSON 对象，字段：
{"agent":"claude-code","tool_steps":[...每一步工具名与关键返回值摘要...],"run_id":"p3-claude-20261204","artifact_path":"...","sha256":"...","install_report_id":"...","verification_id":"...","result_search_hit":true/false,"update_available":true/false,"notes":"..."}

任何一步失败，照实写失败原因与错误码，不要跳过或假装成功。
