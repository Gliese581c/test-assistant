---
name: pre-push-checks
description: 在提交或推送前根据本次实际改动面选择最小且足够的检查集，报告真实退出码、通过与未验证项。修改代码、脚本、文档或准备交付时使用。
---

# Pre-push checks

## 原则

- 先看实际改动面，不反射性全量跑；拿不准或涉及跨层/仓库级规则时升级到聚合检查。
- 只报告本轮真实运行过的命令和结果。未运行的检查写“未验证”，不要声称通过。
- 若命令因权限/环境失败，先读错误并修复真实原因；不能通过跳过测试、改断言为假或伪造输出收工。

## 选择表

| 改动路径/内容 | 至少运行 |
|---|---|
| 仅 Markdown、README、docs、Agent Note | `pnpm verify:docs`，Agent Note 同时 `pnpm verify:notes` |
| 仅 `scripts/verify-*.mjs`、`scripts/lib/`、门禁测试 | `pnpm verify` 与 `pnpm test:ts` |
| TypeScript 包/`tsconfig*.json` | `pnpm typecheck` 与 `pnpm verify:workspace`；若触及门禁或公共行为加相关测试 |
| Python `apps/assistant/` | `pnpm test:py`；若改包元数据/入口同时 `pnpm verify:workspace` |
| `package.json`、`pnpm-workspace.yaml`、包目录结构 | `pnpm verify:workspace`、`pnpm typecheck`（若涉及 TS） |
| `.agents/notes/` 或文档预算 `scripts/doc-budgets.json` | `pnpm verify:notes` 或 `pnpm verify:docs` |
| Windows/Electron 打包、启动器、安装器 | `pnpm verify:packaging`，并读 `windows-desktop-packaging` 技能 |
| 用 OpenPencil 设计/优化前端页面 | 读 `openpencil-frontend-design` 技能；`pnpm openpencil lint` 须 errors 0 / warnings 0；前端改动运行 `pnpm check` 并做真实桌面尺寸/交互回归 |
| 跨多个区域、规则变更、准备交付/合并 | `pnpm check`（聚合） |

## 交付前自检

1. 对照需求与实际改动，确认没有漏掉调用方、测试、文档与决策记录。
2. 确认没有提交密钥、真实凭据、运行数据或依赖目录；文档只写当前事实，没实现的能力不写成已实现。
3. 运行所选检查并保留真实输出摘要；若失败先修复，再重跑受影响范围。
4. 最终报告列出：改动文件/结果、运行过的命令与结果、明确未验证项、剩余风险。
