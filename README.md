# Agent Task Delegate

AGY 负责拆单、验收和汇总，Codex 执行已获授权的任务并回报。借鉴 Cindy Orca 的 Lead/Worker 协作，领队收到派单回执后可以结束本轮，Codex 回报会启动同一个 AGY 会话的新一轮。后续派单可复用同一个 Codex 会话。项目也提供 Cindy、Claude Code 和普通 MCP 客户端入口。后台执行是默认模式，也可让执行任务显示在 Codex App 侧边栏。

## 安装

需要 Node.js 22.13+ 和已登录的本机 Codex CLI。使用 App 模式时还需要 Codex App 已登记目标项目，并启动 Codex daemon。客户端与执行进程使用同一个本机用户和账本。

在仓库目录运行：

```sh
codex mcp add agent-task-delegate --env AGENT_TASK_DELEGATE_HOST=codex -- "$(command -v node)" "$PWD/scripts/mcp.mjs"
```

App 模式启动前运行 `codex app-server daemon start`。如果启动 Codex CLI 的宿主设置了不同的 `CODEX_HOME`，请在 **Codex App 对应的 CLI 配置**中注册。服务默认使用本机 `~/.codex` 的 daemon，可通过 `AGENT_TASK_DELEGATE_CODEX_HOME` 指定同一 App 的其他配置根目录。

其他 stdio 客户端将 `command` 设为 Node 可执行文件的绝对路径，将 `args` 设为一个元素的数组，元素为本仓库的 `scripts/mcp.mjs` 绝对路径。通用客户端如果需要跨进程续派，给这个客户端设置独立且固定的 `AGENT_TASK_DELEGATE_CLIENT_ID`（UUID）。Codex 和 Antigravity 使用宿主会话身份。

从仓库目录安装 AGY 插件：

```sh
agy plugin install .
```

## 用 AGY 领队协作

在要工作的目录启动领队终端，再输入任务和授权范围。`--model` 可选，使用 `agy models` 列出的模型 ID。

```sh
node /绝对路径/agent-task-delegate/scripts/agy-lead.mjs --model gemini-4-neon-high
```

可以直接输入「请作为领队。授权 Codex 在当前目录只读检查现有测试，指出缺少的关键覆盖。收到 Codex 回报后，核对证据并汇总」。写入或联网需要把对应的授权与范围写清楚。

1. AGY 用 `delegate_task` 派单，回执提供任务 ID 和 `worker_id`。同一目录里相互依赖的改动可通过同一 `worker_id` 串行续派。输入任务可以继续排队，Codex 独立执行。
2. Codex 完成、失败或遇到待决策事项后，将结果写入本机账本。领队终端把待收结果送进原 AGY 会话，AGY 用 `get_result` 核对执行会话、终态、文件和验证证据，再汇报或续派。
3. 在终端输入 `/exit` 后，可在原工作目录用 `--resume <终端显示的 AGY 会话 ID>` 恢复。已派任务继续执行，恢复后自动处理待收回报。用 `list_tasks` 可核对最近 30 项任务及回执。遇到 `unconfirmed` 时，用 `get_result` 核对结果和原对话历史。

领队终端运行 AGY 的持续输入模式，只为该进程配置本插件的三个 MCP 工具许可。AGY 决定是否派单以及如何验收。服务核实宿主会话，复用现有 Codex 执行器。SQLite 按会话记录任务和待收回报，回传进程逐轮投递并保存回执。标准输入关闭时，终端会处理已接收的输入并等当前会话的待收回报处理完再退出。长任务可在 `tmux` 中运行。

### 原生 Antigravity 会话

可直接在原生会话中调用同样的派单工具。插件钩子登记会话身份，短期路由凭据保存在权限受限的文件中。若宿主提供可用的本机 `agentapi` 连接，服务向原会话推送。缺少连接时，通知在该会话下一次模型调用前或正常结束本轮时交付。要让空闲的 AGY CLI 在收到结果后自动发起下一轮，请使用上面的领队终端。

## Claude Code

Claude Code 可以使用同一组拉取工具。启用 [Claude Code Channels](https://code.claude.com/docs/en/channels-reference) 时，按下列方式注册并在交互会话中加载本地开发 Channel：

```sh
claude mcp add --scope user --transport stdio agent-task-delegate --env AGENT_TASK_DELEGATE_HOST=claude -- "$(command -v node)" "$PWD/scripts/mcp.mjs"
claude --dangerously-load-development-channels server:agent-task-delegate
```

Claude Channels 接口已通过本地协议测试，当前没有 Claude 模型在线实测。

## 从 Cindy 委派并回报给原对话

Cindy 的本机脚本自动化每分钟检查一次账本。Codex 提交完成、阻塞或失败的结果后，自动化用 `sessions.dispatch` 将完整回报发给原对话。检查过程无需调用模型，可覆盖数小时的任务。原对话忙碌时，Cindy 将回报排队。

1. 调用 `cindy_helper.get_current_session_id` 获取原对话 ID。
2. 运行 `node scripts/cindy.mjs setup <原会话 ID>` 生成调度参数。先用 Cindy `schedule_list` 按返回的名称查询。没有同名自动化时用 `schedule_create` 创建（绑定当前会话时改用 `bindToCurrentSession: true`，同时移除 `targetSessionId`），并用 `schedule_get` 核对绑定和状态。后续续派复用同一原对话的自动化。创建回执不明确时先查询。既有自动化已暂停时，应先核实暂停原因。
3. 在 Cindy 的本机执行环境运行 `node /绝对路径/agent-task-delegate/scripts/cindy.mjs delegate`，通过标准输入传 JSON。字段与 `delegate_task` 一致，额外传入 `cindy_session_id`。续派传回原来的 `worker_id`。保留 `request_id` 供原样重试，以及 `task.id` 供查询。
4. 原对话可以结束本轮。回报包含任务 ID、结论、改动文件和验证结果。可用 `node scripts/cindy.mjs get <任务 ID>` 手动查询（包括升级前的任务）。账本的 `submitted` 表示 Cindy 已接收或排队。

补接旧任务时，先核对发起对话的派单记录和任务 ID，确认该终态尚未送达，再在该对话建立同一自动化并运行 `node scripts/cindy.mjs follow <原会话 ID> <任务 ID>`。这也适用于从 Cindy 内的 Antigravity 发出、仍在运行的任务。补接只登记回报目标，不重新启动执行。Cindy 当前拒绝向 Antigravity 等插件引擎会话跨任务投递（`UNSUPPORTED_CAPABILITY`）。遇到该回执时保留账本结果，暂停反复失败的调度，在原会话用 `get` 查询。

发起示例：

```json
{
  "cindy_session_id": "从 Cindy 宿主查询得到的原会话 ID",
  "title": "只读验证",
  "cwd": "/绝对路径/已登记的Codex项目",
  "access": "read",
  "mode": "headless",
  "authorization_ref": "用户明确批准此验证的会话或消息",
  "instructions": "需执行的任务和验收条件"
}
```

当原会话正在运行时，Cindy 会排队并在之后投递。自动化以绑定的 Cindy 对话为唯一投递目标。外部执行实例使用项目约定的 Codex 配置。

## 派单和续派

| 工具 | 用法 |
| --- | --- |
| `delegate_task` | 由非 Codex 宿主提供 `request_id`（UUID）、`title`、`instructions`、可核查的 `authorization_ref`、本机工作目录绝对路径 `cwd`，以及可选的 `mode`（`headless` 或 `app`）、`access`（默认 `read`，显式写入用 `write`）和 `network`（默认 `false`，需 SSH 或网络访问时设为 `true`）。派单后无需轮询，等待 Codex 自动回传。 |
| `get_result` | 收到回传通知后按 `task_id` 查询状态、执行会话、完整回报和推送状态；不要循环轮询。 |
| `list_tasks` | AGY 领队可查看本会话最近 30 项任务，恢复上下文时查找 `worker_id`、执行会话和回执。 |
| `wait_result` | 仅用于脚本或验收场景的短时等待（最多 45 秒）；对话中请勿循环轮询。 |
| `next_task` | 已绑定的 Codex 会话领取下一项，或重取当前正在执行的任务。 |
| `report_result` | 已绑定的 Codex 会话在完成任务或遇到需要决策的新问题时立即提交 `status`、`summary`、`files` 和 `verification`，系统自动回传原会话，随后再次领取。 |

- 仅非 Codex 宿主可派单（`AGENT_TASK_DELEGATE_HOST=codex` 仅暴露 `next_task` 与 `report_result`，且服务端拒绝 Codex 身份调用 `delegate_task`）。Codex 收到用户任务时直接执行即可。
- 一次派单返回任务 ID 和 `worker_id`。同一委派方带该 `worker_id`、相同目录和访问范围、新 `request_id` 即可续派。续派沿用创建时的执行模式。重试原请求时复用原参数和 `request_id`。
- 任务状态为 `queued → running → done / blocked / failed`。无法启动时可从 `queued` 直接进入 `blocked`；执行中遇到需要人工决策的新问题时，Codex 立即回报 `blocked`（说明待决策点与选项）并自动回传。
- 委派方派单后结束本轮。回报落账后由对应宿主通道投递。AGY 领队终端的 `submitted` 表示收到对应 AGY 回合的成功回执。其他宿主的 `submitted` 表示对应传输接收了通知。`unconfirmed` 表示投递回执无法核实，任务终态和完整结果仍可查询。
- 委派方需写明用户授权和允许范围。执行者核对授权，读取模式用只读沙箱，写入模式把工作目录作为可写范围。任务内容和回报中禁止放密钥。
- 账本保存在 `~/.local/share/agent-task-delegate/tasks.sqlite`。本机 stdio 服务器应只注册到受信任的客户端。通用客户端和 Claude 的任务 ID 可用于重连后拉取结果，请当作私有收据保存。
- App 模式需要至少一个 MCP 客户端连接来调度排队任务。后台模式的独立进程会继续完成队列并写入账本。回报按各宿主的投递能力交付原会话。
- App 模式经 app-server 创建 `vscode` 来源的 Codex 会话，侧边栏命名为 `委派｜<不超过16字符的任务描述>｜<worker前8位>`，执行前校验项目目录、`gpt-6.2-sol`、`high`、标准速度和沙箱。遇到创建接口明确不兼容时，macOS 可尝试原生深链初始化会话。执行阶段要求 daemon 可核实配置。不确定回执会保留已知的会话 ID 并报告阻塞。

## 选择执行模式

- `headless`：本机工作目录存在即可派单。调度器通过 `codex exec --json` 取得会话 ID、完成事件和结构化回报，按准确的会话 ID 续派。进程异常退出时，正在执行的任务会得到失败或阻塞记录，队列暂停以便核对工作目录。
- `app`：使用已登记的 Codex App 项目根目录。执行会话出现在侧边栏，可在 App 中查看执行过程。升级前已有队列保持这个模式。

可在任务状态目录的 `settings.json` 设置默认模式和必须可见的项目根目录。例如：

```json
{
  "defaultMode": "headless",
  "appRoots": ["/绝对路径/要求可见会话的项目根目录"]
}
```

`appRoots` 覆盖这些目录及其子目录。显式要求在相关目录使用后台模式会得到错误。切换模式时新建队列，原队列保留原有会话和任务记录。

## 验证

```sh
npm test
AGENT_TASK_DELEGATE_SMOKE_MODE=headless node scripts/smoke.mjs "<本机工作目录>" "<用户批准只读验收的出处>"
```

实机验收提交两条仅计算常数的任务，核对结果、回报证据、顺序和会话 ID。设置 `AGENT_TASK_DELEGATE_SMOKE_WAKE=1` 会在待命后补派第三项。用 `AGENT_TASK_DELEGATE_SMOKE_MODE=app` 可验收在侧边栏显示的会话。

部分 Codex 传输和协议代码来自 [Antigravity–Codex Bridge](https://github.com/Rowan314/antigravity-codex-bridge)，许可证见 [LICENSE](LICENSE)。
