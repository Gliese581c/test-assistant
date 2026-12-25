# AGENTS.md — 文档规范

本文件补充 `test-assistant` 的文档规则；仓库级规则见 [`../AGENTS.md`](../AGENTS.md)。

- `../AGENTS.md`：常驻规则与入口，保持简短。
- `architecture.md`：当前运行时、模块职责、数据流与边界。
- `development.md` / `testing.md`：运行参数、账号接入、验证命令与覆盖矩阵。
- `decisions.md`：当前有效决策索引；理由与取舍归档在 `.agents/notes/`。
- 包/应用 `README.md`：所属模块的职责、接口、配置与限制。

写作规则：只写当前事实；段落不手工折行；相对链接必须存在；不把已移除的测试、LLM、工作流、证据、报告能力写回当前文档。文档预算见 `scripts/doc-budgets.json`。

`pnpm verify:docs` 检查相对链接、LF、单个末尾换行与预算；`pnpm verify:notes` 检查 Agent Note；反例自测在 `scripts/tests/`。
