# Agent Notes

Agent Notes 保存代码与当前文档无法承载的持久决策理由。路径格式 `{lifecycle}/{class}/yyyy-mm-dd-topic-title.md`；`lifecycle` 为 `proposed/implemented/rejected/archived`，`class` 为 `feature/bug-fix/simplification/architecture/process/testing`。

每个活动 Note 前三行固定为标题、空行、`Status: <lifecycle>`；正文至少包含 `## Context`、`## Decision`、`## Alternatives Considered`、`## Consequences`、`## Verification`。已采纳决策用现在时，写清已验证与待验证。

当前有效基线：[多用户浏览器操作模拟 MVP](implemented/architecture/2026-12-18-multi-user-operation-mvp.md)。早期测试助手/LLM 探索笔记已不再适用并移除，理由在新 Note 中保留摘要。

Windows 桌面打包返工与防复发规则：[2026-12-23 复盘](implemented/process/2026-12-23-windows-packaging-retrospective.md)。
OpenPencil MCP 前端设计流程：[2026-12-23 固化](implemented/process/2026-12-23-openpencil-frontend-workflow.md)。
- 三卡工作台与常驻活跃：[2026-12-24 实现](implemented/feature/2026-12-24-resident-active-three-card-workbench.md)。
- 常驻活跃空闲会话 park 与按需恢复：[2026-12-31 实现](implemented/architecture/2026-12-31-park-idle-resident-sessions.md)。
