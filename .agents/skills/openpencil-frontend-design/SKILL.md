---
name: openpencil-frontend-design
description: 用 live OpenPencil MCP 设计或优化本项目前端、桌面端页面时使用；在动手设计或改前端前先读本技能，避免 MCP 会话泄漏、排版与 lint 返工、保存丢失以及设计与实现脱节。
---

# OpenPencil 驱动的前端设计与交付

适用：用户要求用 OpenPencil（live MCP，默认 `http://127.0.0.1:7600/mcp`）设计/优化前端页面，或修改本仓库默认工作台、桌面端页面时。只读源码的普通前端改动可只读第 4、5 节。

## 红线

1. **一个命令一个 MCP 会话，结束必须关闭**。只通过 [openpencil.mjs](../../../scripts/openpencil.mjs)（`pnpm openpencil ...`）调用 live MCP；它会在 `finally` 中 `DELETE /mcp`。禁止临时脚本每步 `initialize` 却不关闭——OpenPencil 默认只允许 10 个活跃会话，会报 `Too many active MCP sessions`（HTTP 503）。
2. **认证 token 不得出现在输出、文档或提交中**。token 只从 `%LOCALAPPDATA%\OpenPencil\mcp.json`（或 `OPENPENCIL_MCP_DISCOVERY_PATH`）读取；不要打印 discovery 文件或进程环境。
3. **交付前 live lint 必须 `errors=0` 且 `warnings=0`**。以 `pnpm openpencil lint`（MCP `recommended` preset）为准；`info` 是建议，可保留。不得用 `--allow-warnings` 的输出作为交付状态。
4. **设计稿零警告是构造出来的，不是最后碰运气**：所有 TEXT 字号 ≥12px；chip、select-mark、可点击小控件高度 ≥24px；不得创建空文字占位节点（例如空字符串配 1px 字号）。OpenPencil 0.18 中不要给 Text/Frame 随手写 `w="hug"`——曾导致宽度失控和标签溢出；用自动宽度（不写 w）或显式宽度。
5. **默认迭代现有设计，不另起一版（iterative refinement / incremental redesign）**。已有页面、设计稿、组件和交互模式就是基线：需求变化时先在原稿/原页面上做渐进式调整，保留已确认的视觉语言、信息架构与可用交互，不为新需求重做一套全新设计。只有现有结构确实无法承载目标、或用户明确要求重设计时，才扩大改动范围，并说明为何必须改结构、复用/保留哪些旧资产。行业参考：[NN/g — Iterative Design of User Interfaces](https://www.nngroup.com/articles/iterative-design/) 推荐在同一设计上多轮迭代改进可用性，而非一次性推倒重来。
6. **先确认文档与现有基线，保留可回溯版本**。OpenPencil 可能切在 Home tab 或打开旧设计；先 `docs` 与 `activate`。优先在现有设计/工作副本上调整；不要删除或覆盖唯一的原始稿，保留旧预览/旧版本可追溯。只有现有结构无法承载或用户明确要求重设计时，才新建页面/设计稿。
7. **不要用浏览器原生弹窗或整页重渲染破坏交互**。前端改动必须保留焦点/选区/滚动；新增弹层要有默认焦点、焦点陷阱、关闭后返回触发控件；不能只做静态视觉稿不验证真实交互。

## 工具入口

```sh
pnpm openpencil --help
pnpm openpencil doctor                 # discovery / health / MCP 会话自检
pnpm openpencil docs                   # 打开文档及页面；拿 document-id / page-id
pnpm openpencil activate <doc> [--page-id <page>]  # 从 Home tab 切到目标文档
pnpm openpencil eval <doc> --file <file.js>        # live Figma 插件 API（创建页面等）
pnpm openpencil render --document-id <doc> --page-id <page> board.jsx --x 0 --y 0
pnpm openpencil lint [--document-id <doc> --page-id <page>]
pnpm openpencil call <tool> '<json>' [--document-id <doc> --page-id <page>]
pnpm openpencil tools                  # 列出 MCP 实际暴露的工具名
pnpm openpencil snapshot --source <saved-full.fig> --page '<新页面名>' --out designs/<clean>.fig
```

只读技能/工具清单：`pnpm openpencil tools`；写 JSX 前先 `pnpm openpencil call get_authoring_reference '{}'` 与 `get_codegen_prompt '{}'`。这些是 MCP 侧工具，不能用 `rpc tool` 直接调（会得到 `Unknown tool`）；通用工具一律走 `call`，底层 `/rpc` 只用于 `activate_document`、`eval`、`tool` 等 OpenPencil app 命令。

## 标准流程（按顺序）

### 1. 预检与打开目标

- `pnpm openpencil doctor` 必须通过；`pnpm openpencil docs` 找到本次文档并 `activate`。
- 若 `doctor` 报错，先看“故障恢复”再继续；不要盲试写入。
- 既有设计不适合直接改时，在 OpenPencil UI 另存工作副本或在现有文档内增量调整；先找现有设计基线，默认不另建新页，也不要删除用户正在编辑的页面。

### 2. 设计稿：在现有基线上迭代，必要时才新建画板

- 默认在现有设计稿/页面（或其工作副本）与现有生成脚本上做增量修改，复用已确认的画板、组件、布局与交互；不要为每次反馈另起一版全新设计。
- 只有现有结构确实无法承载目标或用户明确要求重设计时，才用 `eval` 建新页面：`const page = figma.createPage(); page.name = '...'; page.id;`，记录返回的 page id，并保留旧页面/旧设计可回溯。
- 把 JSX 生成器写在工作区分析目录（如 `local-data/<任务>/build_design.py`），不要一次性手写几百行无法复现的 JSX。画板命名包含尺寸与用途（如 `桌面端 · 1440×900 全幅工作台`、`桌面端 · 1100×690 紧凑工作台`、`交互优化规范`）。
- 用 `render` 分别落地画板并记录节点 ID。默认桌面稿与紧凑窗口稿至少两张；交互变化另放规范画板。
- 严格按红线 4 控制字号与触控目标；`T('', 1, ...)` 这类占位文本会触发 `min-text-size` 警告，直接不要生成。

### 3. 保存与可交付导出

- **`save_document` 只能写 OpenPencil 已授权/已存在的路径**；写入新路径常见 `forbidden path`，未保存过的文档无 path 保存会报 “has not been saved to a file yet”。先查 `%APPDATA%\net.dannote.open-pencil\file-grants.json` 或用 UI 另存为，不要反复重试未知路径。
- 若 MCP 报 `The app that answers file questions closed the server's standard input`，说明自动化服务以 `OPENPENCIL_MCP_CONSENT=stdio` 启动但 stdin 已关闭（常见于手工重启）；按“故障恢复”重启自动化服务，不要重试保存。
- 成功的 live 保存通常写回已授权工作副本（例如 `.opencil-mcp/operation-console-batch-redesign.fig`）；复制到临时位置后，用 `pnpm openpencil snapshot --source <副本> --page '<新页面名>' --out designs/<file>.fig` 去掉旧页面。
- 不要把整个旧文档直接当交付物；`snapshot` 后运行 `openpencil info <clean.fig> --json`，确认只剩目标页。
- 预览 PNG 用 live CLI：`openpencil export --document-id <doc> --page-id <page> --node <board-id> -f png -o designs/preview-....png`；同步 `designs/README.md`。

### 4. lint 与 live 状态

- 修改后运行 `pnpm openpencil lint --document-id <doc> --page-id <page>`，必须 exit 0 且 `errors=0 warnings=0`。
- live `recommended` lint 与 headless `openpencil lint file.fig` 默认规则不同：后者会报 hardcoded colors、spacing 等 warning；OpenPencil 编辑器右下角“检查”对应的是 live recommended，不要为后者额外改稿，除非用户要求。
- 最终用 MCP 读一次 UI 状态或在 OpenPencil 界面确认“检查”不再显示警告角标、文档不再有未保存标记。
- 选中最终画板并 `call zoom_to_fit '{"ids":[...]}'`，保留可见结果。

### 5. 前端与桌面端实现

- 改动前端先读 `apps/assistant/src/test_assistant/web/app.js`、`styles.css` 的现有结构（本项目沿用轻量 Apple HIG 浅色操作台，不做无关换肤）。
- Electron 页面通过 `navigator.userAgent` 含 `Electron/` 加 `html.desktop-shell`；全幅桌面模式移除网页外边距/圆角，同时不能破坏普通浏览器移动/响应式布局。
- 紧凑桌面模式以真实 **Electron 视口** 验收：至少 1440×900、1280×800、1100×690。验收 `.main` 无纵向/横向滚动且主 CTA、安全行在首屏；最小字号 12px（紧凑模式也不要为了塞下而偷偷降到 11px）。
- 每次 `render()` 更新 innerHTML 前记录焦点、输入选区、窗口/主区/侧栏滚动位置并在渲染后恢复；忙碌态焦点落到 `#main-content`；视图切换显式 `focusRequest`。
- 场景选择用 `role="radiogroup"` / `role="radio"` + 方向键；强度档支持方向键；全局 `Alt+1..3`、`Ctrl/Cmd+Enter`、`Esc`；弹层统一处理默认焦点、Tab 陷阱、Escape（后果性确认弹层不可 Esc 关闭）、关闭后返回焦点。
- 测试 UI 时**不要启动真实模拟或写入用户预设**：用取消/校验失败路径、内存 mock API、或只读 GET 页面；不得为了截图对真实员工账号发起运行。
- 构建与启动验收遵循 [windows-desktop-packaging](../windows-desktop-packaging/SKILL.md)：先 `-SkipInstaller` 做便宜目录冒烟，再全量构建；实际启动 `win-unpacked/用户操作模拟台.exe` 并核对窗口标题、内置后端 health/资源版本，测试后关闭并清掉临时 userData。

### 6. 收尾验证

- `pnpm check`（文档/工作区/笔记/打包门禁 + strict TS + TS/Python 测试）；若改了包脚本或测试配置，确认 `test:ts` 包含 `scripts/tests/openpencil.test.mjs`。
- 浏览器交互回归至少覆盖：桌面/普通 UA 模式、三档尺寸、焦点保持、方向键/Alt+1–3、Ctrl+Enter、全量确认弹层、预设命名弹层、未保存离开、导出菜单、无 console error。
- `pnpm openpencil doctor` 与 `pnpm openpencil lint ...` 再次通过；报告真实通过项与未验证项（安装器 GUI、普通 Explorer 会话、真实目标系统 运行）。

## MCP 故障恢复

- **503 `Too many active MCP sessions`**：说明有客户端泄漏会话。本仓库脚本不会泄漏；其他工具造成的会话会在 15 分钟空闲后自动清理。不要因此重启 OpenPencil（可能丢未保存设计）；可先改用 `openpencil` CLI 的只读能力，或等会话过期。
- **进程存在但 7600 无监听 / discovery 缺失 / 重连卡住**：只重启本地自动化服务，不关闭 OpenPencil 桌面端。当前已验证做法：从旧自动化服务进程环境复制配置，去掉 `OPENPENCIL_MCP_EXIT_ON_STDIN_CLOSE`、`OPENPENCIL_MCP_APP_TIMEOUT_MS`、`OPENPENCIL_MCP_CONSENT`（否则新服务 stdin 关闭时保存会失败），以 detached 方式启动 `node <npm 全局>/@open-pencil/mcp/dist/index.mjs`，等待 discovery 出现并确认 OpenPencil 应用到 7600 的连接恢复（约 30–40 秒），再用 `pnpm openpencil doctor` 验证。**不要打印/提交 token。**
- **`openpencil info/eval/tree` 报 `The selected tab is Home, not a document`**：先 `pnpm openpencil activate <doc>`（或带 `--page-id`）。
- **`forbidden path` / 保存未落盘**：见第 3 节。

## 交付清单

- 干净的 `test-assistant/designs/<task>.fig`（只含目标页）与预览 PNG；`designs/README.md` 已更新。
- `apps/assistant/src/test_assistant/web/app.js`、`styles.css` 已实现并经过真实尺寸/交互回归。
- 如有桌面端改动：`desktop/release/win-unpacked` 与 `TestAssistant-Setup-*.exe` 已重建；注明是否实际运行安装器向导。
- 报告列出：设计 lint 结果、测试命令与真实计数、桌面启动验收、未验证项与剩余风险（特别是安装包含本地 seed 时禁止外发）。
