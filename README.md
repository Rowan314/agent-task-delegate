# Agent Task Delegate

把已经获准的任务交给 Codex。支持本机 stdio MCP 的 Agent 可以派单、等待或查询结果，也可以向同一个 Codex 执行会话续派。执行会话按顺序领取任务、回报，然后待命。

## 安装

需要 Node.js 22.13+、本机 Codex CLI 和 Codex App。Codex App 中须已添加目标项目，Codex daemon 须在运行。所有客户端应共用同一个本机用户和账本。

在仓库目录运行：

```sh
codex app-server daemon start
codex mcp add agent-task-delegate --env AGENT_TASK_DELEGATE_HOST=codex -- "$(command -v node)" "$PWD/scripts/mcp.mjs"
```

如果启动 Codex CLI 的宿主设置了不同的 `CODEX_HOME`，请在 **Codex App 对应的 CLI 配置**中注册。服务默认使用本机 `~/.codex` 的 daemon，可通过 `AGENT_TASK_DELEGATE_CODEX_HOME` 指定同一 App 的其他配置根目录。

其他 stdio 客户端将 `command` 设为 Node 可执行文件的绝对路径，将 `args` 设为一个元素的数组，元素为本仓库的 `scripts/mcp.mjs` 绝对路径。通用客户端如果需要跨进程续派，给这个客户端设置独立且固定的 `AGENT_TASK_DELEGATE_CLIENT_ID`（UUID）。Codex 和 Antigravity 使用宿主会话身份。

Antigravity 安装：

```sh
agy plugin install .
```

Codex 与 Antigravity 使用宿主许可的身份和投递通道。Antigravity 插件钩子登记调用会话，并将本机连接凭据单独保存在权限受限的短期路由文件中。普通 stdio 注册可以派单和拉取。原会话有可用连接时可即时推送，连接凭据缺失时在 Antigravity 下一次模型调用前，或正常结束本轮时，送达已经完成的任务通知。

Claude Code 可以使用同一组拉取工具。启用 [Claude Code Channels](https://code.claude.com/docs/en/channels-reference) 时，按下列方式注册并在交互会话中加载本地开发 Channel：

```sh
claude mcp add --scope user --transport stdio agent-task-delegate --env AGENT_TASK_DELEGATE_HOST=claude -- "$(command -v node)" "$PWD/scripts/mcp.mjs"
claude --dangerously-load-development-channels server:agent-task-delegate
```

Claude Channels 接口已通过本地协议测试，当前没有 Claude 模型在线实测。Cindy 验收通过本机 stdio 客户端完成，原生工具列表的注册取决于 Cindy 宿主是否开放本机 stdio 配置。

## 派单和续派

| 工具 | 用法 |
| --- | --- |
| `delegate_task` | 提供 `request_id`（UUID）、`title`、`instructions`、可核查的 `authorization_ref`、已登记的本机项目绝对路径 `cwd`，以及可选的 `access`（默认 `read`，显式写入用 `write`）。 |
| `get_result` | 按 `task_id` 查询状态、执行会话、回报和推送状态。 |
| `wait_result` | 等待最多 45 秒，超时返回当前状态。 |
| `next_task` | 已绑定的 Codex 会话领取下一项，或重取当前正在执行的任务。 |
| `report_result` | 已绑定的 Codex 会话提交 `status`、`summary`、`files` 和 `verification`，随后再次领取。 |

- 一次派单返回任务 ID 和 `worker_id`。同一委派方带该 `worker_id`、相同目录和访问范围、新 `request_id` 即可续派。重试原请求时复用原参数和 `request_id`。
- 任务状态为 `queued → running → done / blocked / failed`。无法启动时可从 `queued` 直接进入 `blocked`。
- 回报落账后即可拉取。推送只含任务 ID、状态和一句简要结论。 `submitted` 表示目标传输接收了通知，`unconfirmed` 表示无法核实，完整结果始终可查。
- 委派方需写明用户授权和允许范围。执行者核对授权，读取模式用只读沙箱，写入模式只配置已登记的项目根为可写范围。任务内容和回报中禁止放密钥。
- 账本保存在 `~/.local/share/agent-task-delegate/tasks.sqlite`。本机 stdio 服务器应只注册到受信任的客户端。通用客户端和 Claude 的任务 ID 可用于重连后拉取结果，请当作私有收据保存。
- 保持至少一个 MCP 客户端连接，以便调度排队任务。Antigravity 和 Claude 的通知发往原会话。Codex 在委派会话空闲时直接接收通知，繁忙或 daemon 暂不可用时由本机队列保存。
- 正常路径经 app-server 创建 `vscode` 来源的 Codex 会话，执行前校验项目目录、`gpt-6.2-sol`、`high`、标准速度和沙箱。遇到创建接口明确不兼容时，macOS 可尝试原生深链初始化会话。执行阶段要求 daemon 可核实配置。不确定回执会保留已知的会话 ID 并报告阻塞。

## 验证

```sh
npm test
node scripts/smoke.mjs "<Codex App 已登记的项目根目录>" "<用户批准只读验收的出处>"
```

实机验收提交两条仅计算常数的任务，核对结果、回报证据、顺序和会话 ID。设置 `AGENT_TASK_DELEGATE_SMOKE_WAKE=1` 会在待命后补派第三项。实机验收会在 Codex App 中保留执行会话。

部分 Codex 传输和协议代码来自 [Antigravity–Codex Bridge](https://github.com/Rowan314/antigravity-codex-bridge)，许可证见 [LICENSE](LICENSE)。
