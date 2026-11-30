# WORKLOG

## 2026-11-28 03:58 UTC 建立 Agent Task Delegate

- 完成内容：独立的 stdio MCP 服务，SQLite 记录任务和回报，Codex 在可见会话中顺序领任务并可再次唤醒。增加 Codex、Antigravity、Claude Code 通知适配器。
- 涉及资源：`lib/`、`scripts/`、Antigravity 插件配置、`README.md`、`TASKS.md`。
- 验证结果：`npm test` 8/8，`agy plugin validate .` 退出码 0。Codex 同会话实测返回 42、56、19。Antigravity 原生 MCP 实测派单并拉取 42。Codex 首条通知已进入发起会话。
- 证据：原始账本 `~/.local/share/agent-task-delegate/tasks.sqlite`，实际截图 `~/.local/share/agent-task-delegate/evidence/codex-smoke.png`。
- 未决：Claude 通道暂无在线模型。Cindy 通过本机 stdio 验收，原生工具注册待宿主开放。

## 2026-11-28 04:00 UTC 核实 Antigravity 收件及 Codex 忙碌队列

- 完成内容：Antigravity CLI 从原生 PreInvocation 收到 Q13 短通知。Codex app-server 拒绝接管活跃写入会话时，经队列回传，保持原会话运行。
- 验证结果：Antigravity 任务 `a89ada2e-44eb-4285-9c89-c975cda0d59f` 为 `done/submitted`，收件方确认 `63 − 21 = 42`。Codex 队列验收通知 `ATD-0358-1` 和 `ATD-0358-2` 均进入原会话。8 项测试通过。
- 证据：`~/.local/share/agent-task-delegate/evidence/antigravity-notification.txt`。即时 Antigravity agentapi 需要宿主提供本机路由，CLI 此次实测走会话钩子。

## 2026-11-28 04:07 UTC 接入 Cindy 原会话回报

- 完成内容：`scripts/cindy.mjs` 派单并生成 Cindy 接力任务的参数。接力任务通过 `send_to_session` 将完整结果回报给原会话。
- 涉及资源：`scripts/cindy.mjs`、`test/cindy.test.mjs`、`README.md`。
- 验证结果：`npm test` 10/10。独立 Codex App 执行任务 `093ff84b-e105-4082-a2f7-c90083033063` 得 `42`，原会话忙碌时回传收到 `queued` 回执。截图为 `~/.local/share/agent-task-delegate/evidence/cindy-relay.png`。
- 未决：本次发起会话使用 GPT，Gemini 替换主模型未单独实测。

## 2026-11-28 04:13 UTC 公开仓库并切换本机默认派单入口

- 完成内容：公开仓库，保留 main 上的 Cindy 原会话回传实现。本机默认派单、续派和回推切换到 Agent Task Delegate。
- 涉及资源：GitHub 仓库可见性、本机 Codex MCP、Antigravity 插件与协作指引。
- 验证结果：GitHub 返回 public，main 含 Cindy 回传提交。新插件启用，旧插件停用。自动测试 10/10。
- 未决事项：无。

## 2026-11-28 04:23 UTC 实现后台 Codex 执行模式

- 完成内容：通用队列默认后台运行，App 可见会话可显式选择。升级前的 App 队列沿用原模式，本机强制可见的目录配置在运行状态目录。
- 涉及资源：`lib/executors/codex/headless.mjs`、`scripts/headless.mjs`、任务账本、模式配置和 Cindy 回报。
- 验证结果：后台与 App 各两条实机任务返回 42、56，均由各自同一会话续派。Cindy 后台验收回报 42，原会话返回 queued。13 项测试通过。
- 未决事项：无。

## 2026-11-28 08:35 UTC 支持显式网络与 SSH 沙箱权限（`network` 参数）

- 完成内容：为 `delegate_task` 新增可选布尔参数 `network`（默认 `false`），持久化到 `workers.network` 并在 `request_id` 重试与 `worker_id` 续派时校验一致；App 与后台执行器在 `network: true` 时显式配置并核验 `sandbox_workspace_write.network_access=true` / `networkAccess: true` 且关闭 `features.network_proxy`（避免代理拦截私有网段 SSH），保持文件系统 `workspace-write` 隔离；`delegate_task` 同步认领 App 唤醒状态并由 `drain()` 保障优雅收尾。
- 涉及资源：`lib/service/{tools,delegation}.mjs`、`lib/ledger/store.mjs`、`lib/executors/codex/{session,headless}.mjs`、`scripts/mcp.mjs`、`test/{delegation,headless}.test.mjs`、`README.md` 与全局 `SKILL.md`。
- 验证结果：`npm test` 15/15 通过，`agy plugin validate .` 通过并重装本机插件。
- 未决事项：待实机验证 Codex App 带 `network: true` 执行 `4090-25692` 远程任务 `3.0`。

## 2026-11-29 21:20 UTC 修复 Cindy 长任务结论回报

- 完成内容：用绑定原会话的 Cindy 脚本自动化持续查终态并按回执落账，补接旧任务，更新 Antigravity 正常结束事件。
- 涉及资源：`scripts/cindy*.mjs`、委派账本、`lib/notify/push.mjs`、本机已装 Antigravity 钩子、调用说明和测试。
- 验证结果：Codex App 验收任务 `5a0863ee` 回报 42，Cindy 无模型开销，原对话队列实收一条；后续轮次无重复。
- 未决事项：Cindy 拒绝向插件引擎原会话投递，已暂停该调度；`424f76c5` 与 `0f2ec102` 的补接记录保留。

## 2026-11-30 04:18 UTC 约束 Codex 禁自委派、禁止委派方轮询并更新 App 会话命名

- 完成内容：Codex 宿主仅暴露 `next_task`/`report_result` 且服务端拒绝 Codex 身份调用 `delegate_task`；执行器提示词与工具说明明确要求派单方不轮询、Codex 完成或遇决策问题立即回传；Codex App 会话命名改为 `委派｜<任务描述，不超过16字符>｜<前缀>`。
- 涉及资源：`lib/ledger/store.mjs`、`lib/executors/codex/{session,headless}.mjs`、`lib/service/{delegation,tools}.mjs`、`scripts/mcp.mjs`、`test/delegation.test.mjs`、`README.md`、全局 `SKILL.md` 与 `AGENTS.md`。
- 验证结果：`npm test` 18/18 通过，本机 Antigravity 插件已重装校验。
- 未决事项：仓库含前序未提交的 Cindy 脚本自动化改动，待一并确认后提交。

## 2026-11-30 15:28 UTC 接通 AGY 领队与 Codex 回报

- 完成内容：AGY 持续输入终端根据账本唤醒原领队会话。领队用 `list_tasks` 恢复上下文，验收后可续派给原 Codex 会话。
- 涉及资源：`scripts/agy-lead.mjs`、委派账本、AGY MCP 工具与通知适配器、`README.md`。
- 验证结果：20 项测试通过。AGY 1.5.20 实机首派及续派返回 42、56，均为 `done/submitted`，Codex 会话相同。重新打开原 AGY 会话查到两条回执。
- 未决事项：原生 Antigravity 会话的即时投递仍取决于宿主路由。实机验收使用后台 Codex 模式。
