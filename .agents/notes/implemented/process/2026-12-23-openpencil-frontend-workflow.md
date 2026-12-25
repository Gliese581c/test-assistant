# Agent Note: OpenPencil MCP 前端设计流程固化

Status: implemented

## Context

2026-12-23 使用 live OpenPencil（0.18，`http://127.0.0.1:7600/mcp`）完成桌面端工作台与整体交互优化时，出现了多轮与界面目标无关的返工；其中大部分会随着下一次前端设计再次出现：

- **MCP 会话泄漏**：临时 Python 客户端每个命令都 `initialize`，但未 `DELETE /mcp`。OpenPencil 默认上限 10 个活跃会话，很快返回 503 `Too many active MCP sessions`；随后自动化服务进程活着但 7600 无监听，只能以旧进程环境重启服务并等待桌面应用重连。
- **调用入口混淆**：`get_authoring_reference` 等 MCP 侧工具用 `/rpc tool` 直调得到 `Unknown tool`；CLI 连到 Home tab 报 `selected tab is Home, not a document`，需先激活文档。
- **设计构造与 lint 脱节**：首版 3 张画板有 194 条 recommended warning（161 条 `min-text-size` <12px + 33 条 `touch-target-size` <24px；还混入空字符串 1px 占位文本）；逐条修不现实，改为在生成器里统一约束字号与 chip/select-mark 尺寸后重渲染，才达到 errors 0 / warnings 0。另发现 0.18 中 `w="hug"` 用在 Text/Frame 上会把标签/头部撑出画板，改为自动宽度或显式宽度。
- **保存路径/文件授权不清**：MCP `save_document` 写未授权新路径返回 `forbidden path`；手工重启自动化服务时若保留 `OPENPENCIL_MCP_CONSENT=stdio` 而 stdio 已关闭，保存返回 `The app that answers file questions closed the server's standard input`。`openpencil export -f fig` 在 app mode 不可用；最终用“保存到已授权工作副本 → headless `openpencil eval` 删除旧页 → 得干净 .fig”的路线。
- **实现验收靠临时手工**：需要在 Electron UA 下逐档量布局、逐项验证焦点/键盘/弹层，且不能通过真实运行真实账号来测 UI；没有沉淀成统一入口和清单时，每次都要重新摸索。

## Decision

1. 新增项目技能 [openpencil-frontend-design](../../../skills/openpencil-frontend-design/SKILL.md)：规定先预检/激活文档、参数化生成新页、零警告构造规则、授权保存与 `snapshot` 清理、真实 Electron 尺寸/交互验收、故障恢复和交付清单。
2. 新增零依赖客户端 [openpencil.mjs](../../../../scripts/openpencil.mjs) 并暴露 `pnpm openpencil`：每个命令只创建一个 MCP 会话并在 `finally` 中 `DELETE /mcp`；认证 token 仅从 discovery 读取且从不输出；提供 `doctor`、`docs`、`tools`、`activate`、`eval`、`render`、`lint`、`call`、`rpc`、`snapshot`。`lint` 默认 errors/warnings 非零即 exit 1，`--allow-warnings` 仅限诊断，不能作为交付状态。
3. `AGENTS.md` 常驻规则加入“用 OpenPencil 设计/优化前端前先读技能、用脚本、以 live lint 0/0 与真实桌面尺寸/交互回归收尾”；`pre-push-checks` 增加对应检查行；`docs/development.md` 给出快捷入口。
4. [openpencil.test.mjs](../../../../scripts/tests/openpencil.test.mjs) 使用假 MCP/RPC 服务覆盖：每命令关闭会话（含工具报错路径）、lint 对 warning/error 的退出码、token 不泄漏、`render` 参数与 UTF-8 JSX、`activate` RPC；加入 `pnpm test:ts`。`verify-workspace` 把技能与脚本列为必需文件，防止后续清理误删。
5. 本决策固化流程与安全默认值，不修改产品功能范围；不新增运行时依赖，不把 OpenPencil 服务端、账号或凭据写入仓库。

## Alternatives Considered

- **只写一份 README/复盘**：依赖记忆，会话必须关闭、lint 必须 0/0、保存前需看授权路径等约束仍会被忘记；因此同时落地技能、可执行客户端、规则入口和回归测试。
- **让每个命令直接打 HTTP、不维护会话**：MCP 协议要求 initialize、notifications/initialized、tools/call 在同一 session，且不关闭会占满上限；封成一个客户端是唯一稳定做法。
- **把 `.opencil-mcp` 下的 token 或文件路径写死进脚本/文档**：会泄漏认证信息且换机即失效；discovery 文件自动解析端口与 token，环境变量覆盖路径/端口。
- **自动杀掉或重启桌面应用来修复 503**：可能丢失用户未保存设计；503 由脚本保证不再产生，其他客户端的空闲会话由服务端 15 分钟回收，手工重启仅作为最后手段且只重启自动化子进程。
- **把 headless CLI 默认 lint 当编辑器检查**：规则集不同，会制造大量无关 warning；脚本固定走 MCP `lint` + `recommended` preset，与编辑器“检查”口径一致。

## Consequences

- 后续 agent/人可直接运行 `pnpm openpencil doctor` 与 `lint`，不必再临场写 discovery/token/session 代码；泄漏会话和“先夸设计、后发现 194 警告”的问题被自动化挡住。
- `pnpm openpencil` 默认只读/设计/检查；`render`、`eval` 等写操作仍需显式调用。`snapshot` 依赖本机已安装的 `openpencil` CLI（当前 0.14.0）；缺失时给出明确错误，不回退到手工乱改 .fig。
- 仍不能自动化：OpenPencil 应用内的文件另存为授权对话框、Electron 安装器 GUI 向导、真实 Explorer 会话与真实目标系统 任务运行；这些在技能中列为人工/真实环境验收项。
- 若 OpenPencil 升级导致 discovery 路径、MCP 工具名或 lint 规则变化，先更新脚本与假服务测试，再更新技能；不要把版本差异伪装成环境问题。

## Verification

- `node --test scripts/tests/openpencil.test.mjs`：6 项通过（假服务记录到每个成功/失败命令都 `DELETE` 了会话、token 未出现在输出、warning/error 退出码符合预期）。
- 本机 live OpenPencil 0.18：`pnpm openpencil doctor` 通过并显示 `MCP session closed after one command`；`docs` 列出 4 个页面；`lint --document-id tab-2 --page-id 1841403582:151` 输出 `errors=0 warnings=0` 且 exit 0；连续 `doctor` 仍通过。
- `snapshot` 对 `live-saved.fig`（4 页）生成只含“桌面端优化 · 2026-12-23”的单页文件（753 节点），无弃用警告。
- `pnpm verify:docs`、`pnpm verify:notes`、`pnpm verify:workspace` 与 `pnpm test:ts` 验证规则入口、技能链接和测试接入；完整 `pnpm check` 作为交付前聚合检查。
- 尚未验证：其他操作系统上的 OpenPencil discovery 路径与真实 OpenPencil 0.18 之外的版本；安装器/Explorer GUI 仍属外部人工验收。
