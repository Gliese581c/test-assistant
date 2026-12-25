---
name: module-concurrency-workflow
description: 在 test-assistant 中按业务许可模块改造日常/常驻并发与轮播，或处理内置 headless-shell、冷登录超时与并发公平性时使用。包含已实测的模块口径、并发不变量、常见缺陷和验收清单。
---

# 许可模块并发与常驻轮播交付流程

## 何时使用

需求出现“按功能模块分组宏/账号/并发”“常驻按周期轮播”“把浏览器随包内置”或“大量账号登录/加载超时”时，先读本技能，再按 [OpenPencil 前端设计流程](../openpencil-frontend-design/SKILL.md) 出 UI 稿，最后开发。规则与当前事实全文见 [模块并发规则](../../../docs/module-concurrency.md)。

## 1. 先拿真实口径，不猜模块

- “功能模块”以 目标系统「功能目录」页筛选下拉的 `功能模块`（`listModuleKeys` 的 `moduleKey`）为准；本系统是 4 个：模块 A `module_a`、模块 B `module_b`、模块 C `module_c`、模块 D `module_d`。不是按控制器/业务菜单拆成几十个模块。
- 宏归属优先看动作库历史 `license_packages` 与功能目录页聚合明细；未标记宏不要强行算“已确认”，按建议归类并在 UI 标「待复核」。当前 161 宏日常计数 44/27/16/74（6 个待复核），常驻校准 G0/P0/P1 50 宏计数 16/8/5/21。数据落地：工作区 `local-data/module-catalog.json` → `simulation_modules.py`。
- P2 只进日常；常驻只用已校准 G0/P0/P1，每模块至少 2 宏；隔离写入实验保持原样。

## 2. 分清两套并发，避免语义打架

- `模块并发 N`：只限制同一模块同时“执行宏”的账号数（模块活动 `BoundedSemaphore(N)`）。
- `在线槽/全局并发槽`：Worker BrowserPool 最大会话数；要求“指定账号全部在线”时，常驻启动必须把槽自动抬到在线账号数（≤64），停止/失败恢复原值。因 N ≤ 模块账号数，在线槽 ≥ 模块并发合计；不要把全局槽写成等于 N 合计。
- 账号只属一个模块；账号与 N 合计各≤64；常驻沿用日常样本时锁定账号与模块归属，仅 N 和宏可调；指定样本旧数据缺失 `modules` 时不能硬沿用。

## 3. 调度与登录可靠性的实测坑

- 配置抽屉每次 `render()` 都会重建 DOM：若 `.drawer-panel` 仍有入场动画，每次点步进器都会重播 `drawer-in` 造成整页闪烁；配置抽屉须禁用重播动画（`.drawer-panel.card-config-drawer { animation: none; }`），数字输入在 change/Enter 应用并保持焦点。模块账号人数做成可编辑步进器/输入（0=不启用，自动从可模拟账号池补齐且跨模块唯一，减人钳制并发≤人数），保留指定账号入口；三卡下部用 `sparkBarsV4` 图形并让 `.scn-spark-bar { flex:1 1 0 }` 铺满（不要放文字模块列表）。详见 docs/module-concurrency.md「界面验收要点」。
- 模块“指定账号”面板批量选人：入口必须放在配置抽屉展开的账号选择面板里（搜索框同行“上传 Excel / 粘贴名单”），不是“管理账号”抽屉；按账号或姓名识别（账号优先、姓名唯一；重名/未找到只计数），后端只读 `POST /api/accounts/match`，前端仅替换本模块草稿选择、跳过已属其他模块/不可模拟账号、并发自动钳制并支持撤销；无匹配报错保留原选择。需求定位有歧义时先用 OpenPencil 出确认稿再开发。
- **公平性**：不要用全局线程池 + 账号线程占用线程后等待模块信号量；FIFO 会让第一个模块饿死后续模块。用“每模块最多 N 个在池 + 全局槽轮转准入”的调度，且槽只包住宏执行。
- **暂停/停止**：登录闸门前后、宏执行前检查 stop/pause；否则 stop 后等待闸门的账号会继续冷登录，暂停后等待模块名额的账号会继续启动宏。队列准入暂停期间最多完成登录，不产生宏活动。
- **冷登录闸门独立**：共享单 headless-shell + 新 BrowserContext 冷启动高并发会超线性变慢。登录用独立 `BoundedSemaphore(2)`，与模块活动 N 无关；瞬态错误释放闸门后再退避 2–5 秒、最多总尝试 2 次、重开干净会话；认证/验证码/权限/填表不重试。耗尽才 `needs_attention`。
- **恢复账号**：先 join/退出旧 worker 再重置状态；恢复走 0–60 秒短重入重新登录，不能沿用旧等待；启动失败回滚全局槽。
- **轮播节奏**：每账号登录后首轮 0–60 秒错峰，活动完成后独立均匀随机 29–31 分钟再抽 1 个所属模块宏，连续不重复；不要让一个全局 tick 同时唤醒所有账号。

## 4. 加载超时不要只加大超时

- 根因往往不是选择器错误：`Page.loadEventFired` 只是入口资源末尾，SPA 登录表单在 hydration 后才出现；20 个全新 Context 同时冷登录会把 45 秒、20 秒预算吃光。
- `session.ts::navigate`：`loadEventFired` 超时转为 2 秒有界 `Runtime.evaluate` 读取 `{url,title,readyState}`；已提交且 interactive/complete 即继续，否则抛可重试 `Page.readyState:`；`about:blank` 防误判。
- `runner.py::_login_code`：从 goto 前计单一 75000ms 表单就绪总预算，稳定前缀 `LOGIN_FORM_NOT_READY`；瞬态白名单只认加载/表单/CDP/明确网络超时。`Invalid InterceptionId` 仅精确 `-32602` 匹配时静默，保留域拦截。
- 已观测的非阻塞限制：模块活动会话失效/挑战只隔离账号人工恢复；日常暂停期间已准入账号可能完成冷登录但宏仍等待恢复。

## 5. 内置 chrome-headless-shell

- 原生 payload 不能带运行日志：排除 `debug.log`/`chrome_debug.log` 后 292 文件 / 280,324,007 字节；exe SHA-256 `2D8F2ABAD1A0F2998AAF861967C374D4AAD6A104916B8794318760ED35DB772F`；必须保留 `LICENSE.headless_shell` 与 `ABOUT`。
- 放 `build/browser/chromium_headless_shell-1223`（ignored）→ `build-electron.ps1` 校验后复制到 `desktop/resources/browser` → `extraResources` 到 `win-unpacked/resources/browser`；`main.cjs` 注入 `TEST_ASSISTANT_BUNDLED_BROWSER_ROOT`；Worker 无头优先 `source=bundled`，有头跳过。
- 改 `launcher.ts` 后完整构建必须带 `-RebuildBackend`，否则 onedir 内是旧 Worker。不要用旧的 `TestAssistant.zip`（人工快照且含运行数据/凭据）；完整构建才重建干净 zip，`-SkipInstaller` 不更新安装包/zip。构建前确保旧应用进程已退出。
- 实测（2026-12-24）：完整构建约 13 分钟；安装包约 209.6 MB，zip 约 286.5 MB（506 entries，无运行数据），win-unpacked 内置浏览器 292 文件/280,324,007 B。实机冒烟需确认 `/api/diagnostics` 的 `browser.source=bundled` 且 executable 位于 `resources/browser/`，安装向导正常出现。

## 6. 最小验证矩阵

| 层次 | 命令/重点 |
|---|---|
| 后端专项 | `python -m pytest apps/assistant/tests/test_modules.py apps/assistant/tests/test_resident.py apps/assistant/tests/test_simulation_api.py -q`；覆盖公平、stop/pause、K=2、重试/不重试、29–31min、槽恢复、样本锁定、恢复账号 |
| 浏览器内核 | `node --test packages/execution/browser-core/test/navigate-readiness.test.mjs packages/execution/browser-core/test/browser-diagnostics.test.mjs`；慢子资源/未提交/redirect/stale 静默/bundled 优先 |
| 前端 | `node --test scripts/tests/workbench-v4.test.mjs` + 隔离 mock/Chromium 实测 1440/1100/390、payload、唯一归属与上限、焦点陷阱/Esc、0 console error |
| 聚合 | `pnpm check`（verify/typecheck/Node/Python）；本次交付记录为 80 Node + 76 Python |
| 桌面 | `powershell -ExecutionPolicy Bypass -File scripts/build-electron.ps1 -RebuildBackend`；核对 `resources/browser` 292 文件、安装包/zip、实际启动 `win-unpacked` 后用 `/api/diagnostics` 查 `source=bundled` 与日志，再验安装向导/清理 `_MEI*` 与运行数据 |

## 7. 协作与安全

- 先设计后开发：默认在现有设计稿/页面上做增量迭代（iterative refinement / incremental redesign），不另起一版；只有现有结构无法承载或用户明确要求重设计时才新建页面。使用真实模块名/计数、live lint errors 0/warnings 0；再按互斥文件 ownership 并行派工。
- 给后端/调度派独立只读审查者，用假时钟/屏障复现公平性、停止、暂停、恢复账号等竞态；本次 4 个并发缺陷由审查复测在提交前抓出。
- 前端 mock 必须使用真实后端 `catalog.scenarios` 集合：本次 mock 自造 `resident-active` 场景，掩盖了真实后端无该场景导致常驻卡片/开始按钮被禁用的问题，最终由打包真实页面冒烟发现并修复。最终验收必须用真实完整页面与 `/api/diagnostics`。
- 安全边界：目标系统 仅授权只读页面；不打印/写密码、账号凭据、员工姓名；不把 seed 凭据或运行数据送人；真实写实验、真实大规模常驻压测不在自动验收中执行。
- 文档预算极紧：新增事实优先写入 `docs/module-concurrency.md`/`docs/packaging.md`，再同步预算内文档并跑 `pnpm verify`。
