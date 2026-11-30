# Agent Task Delegate

这是独立的本机 stdio MCP 服务。使用 Node.js 内置模块，运行 `npm test` 验证。
SQLite 负责跨进程任务状态。服务层编排任务，执行器负责 Codex 会话，通知适配器负责回执投递。
`scripts/agy-lead.mjs` 使用 AGY CLI 持续输入模式，将同一领队会话的待收回报串入独立轮次。验收时核对会话 ID、任务终态、投递回执及同一 `worker_id` 的 Codex 会话复用。
旧桥接仓库独立维护。复用的 MIT 代码保留许可证，修改传输时核对不确定投递路径。
单个源文件上限 500 行。App 模式的执行会话必须可在 Codex App 的指定项目中找到。后台任务按账本中的确切会话 ID 恢复。
运行状态和密钥不得进入仓库。工作日志追加至 `WORKLOG.md`。
