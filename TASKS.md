# 第一版任务

- [x] 接通 SQLite 任务账本、队列、身份和 MCP 拉取接口。
- [x] 接通可见 Codex 会话、回报、连续领任务与再次唤醒。
- [x] 接通 Antigravity、Codex 通知和 Claude Code Channels 接口。
- [x] 补齐安装说明、自动测试、Codex 和 Antigravity 派单验收及 Codex 截图。
- [x] 实测 Codex 与 Antigravity 回推，验证 Claude Channels 协议。Claude 在线验收留待模型可用后进行。
- [x] 建立并公开 GitHub 仓库。

## 后台执行

- [x] 增加执行模式、既有队列迁移和后台进程。
- [x] 验证后台续派、失败回报、Cindy 回传及 App 路径。
- [x] 通用派单默认使用后台模式，显式可见要求继续使用 App。

## AGY 领队

- [x] 在原 AGY 会话接收 Codex 终态回报，按同一 `worker_id` 续派，并提供会话任务查询。
- [x] 实机验收首派、两次回传、同一 Codex 会话续派及重开 AGY 会话后的任务查询。
