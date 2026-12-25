# AGENTS.md — packages

本文件补充 `packages/` 子树；仓库级规则见 [`../AGENTS.md`](../AGENTS.md)。

- 包位于 `packages/<group>/<pkg>/`，group 是纯容器；清单见 [`README.md`](README.md)。
- 包名 `@test-assistant/<group>-<pkg>`，`private: true`、`type: module`，版本与根一致；`package.json` 必须声明 `main: lib/index.js`、`types: lib/types/index.d.ts`、`files` 包含 `src`。
- 每包必须有 `README.md`、`package.json`、`tsconfig.json` 与 `src/index.ts`；README 说明职责、边界、接口与限制。
- TypeScript 使用 strict ESM，包内相对导入带 `.ts` 后缀；在 RPC、配置等外部边界验证输入。
- 当前只保留 `execution/worker` 与 `execution/browser-core`，服务三项 MVP：用户会话隔离、随机停留、双层日志。不要重新引入测试、LLM、工作流、证据或报告能力；上游参考目录只读，不引入 Playwright。
