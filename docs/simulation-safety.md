# 模拟安全、写入实验与自愈说明

本文记录 2026-12-23 新增的 P2 长尾只读宏、隔离写入实验、宏失败 LLM 自愈与 CellRepl 子进程加固。范围为本地模拟器与测试说明，不改变“真实目标系统 只读验证、不写真实业务数据”的生产边界。

## P2 长尾只读宏

- 目录为公开快照的通用合成示例（111 个只读动作），静态写入 `simulation_p2.py`；每个宏通过 `_read_page_macro` 导航到模块级只读页面并读取页面内容。
- 默认路由为模块级映射（按通用模块归并到只读页面），**未逐条核对 目标系统 后台 controller/method**。通用公开快照不连接真实目标系统，上述路由仅作演示。导出/下载/计算类 P2 动作也只做页面探查，不点击导出/下载按钮。
- P2 111 已并入工作台“日常只读活跃”卡（可在卡片设置中开关/逐项选择，P2 标记待校准）；`p2-longtail-readonly` 场景仅保留后端兼容。`macros.enabled` 共 161 个只读宏（G0/P0/P1 50 + P2 111）；常驻活跃只使用已校准 G0/P0/P1 50 个宏，P2 不参与；隔离写入仍仅限本机 `/write-lab` 合成对象且需 `confirmWrites`，不自动重试/LLM 自愈。

## 隔离写入类业务操作（166 宏）

- 目录为通用合成示例，共 166 个动作（新增/创建、修改/保存、修订/升版、检出/检入/取消检出、删除/移除）。每个宏都是对本地 `/write-lab` 合成对象实验室的真实浏览器 UI 操作（fill + click + localStorage 回读），覆盖 5 类写入语义。
- **不操作真实目标系统 或任何真实下游**：`write_lab_url` 仅在 `create_server` 绑定后设为 `app.base_url + '/write-lab'`；`_write_lab_allowed()` 强制 `http/https` 且 host 为 `127.0.0.1`/`localhost`/`::1` 且 path 为 `/write-lab`。场景 `write-isolated` 启动必须显式 `confirmWrites=true`；写入宏不自动重试、不触发 LLM 自愈，步骤详情标记 `isolatedSyntheticWrite`。
- 合成对象保存在当前浏览器上下文的 localStorage（每账号 BrowserContext 隔离），页面不清空其他用户数据；每次宏执行后回读对象值/版本/状态/删除结果并失败即报错。
- 已在真实无头 Chrome 中跑完 166/166 个生成宏（本地 `/write-lab`，0 失败）；后端 API 单测覆盖 confirmWrites 拒绝、URL 替换与不触达 app.example.invalid。真实目标系统 的生产写入仍不在范围；将写入绑定到真实业务系统需要另行审批、隔离测试环境、对象所有权/幂等/补偿与逐动作契约。

## 只读宏失败时的 LLM 自愈

- 仿真步骤失败且 `failureClass` 为 `locator_or_missing` 或 `unknown`、策略 `selfHeal` 为 true（默认 true）、LLM 已配置时，为该宏在该次模拟中最多请求一次修复；瞬时网络错误、权限、验证码/手动挑战与写入宏不走自愈。
- `MacroHealer`（`self_heal.py`）把宏 ID/标题/方法/原脚本、失败信息与当前页面的 url/title/正文前 1200 字送入 LLM，要求只返回 JSON `{diagnosis, confidence, code}`；`code` 通过 `validate_readonly_cell` 和 `validate_model_cell` 校验（拒绝 fetch/DOM 写/写操作按钮/process/require/动态构造函数等），拒绝空脚本、超长脚本与非法 JSON。
- 修复脚本在当前账号会话重试；若成功，结果缓存到本次模拟的 `_Control.repaired_macros`，后续步骤/账号复用并标记 `selfHealApplied`；`sim_run_steps.detail_json.selfHeal` 记录 status（repaired/failed/not_configured/rejected/llm_error/unrepaired 等）、diagnosis、confidence、model、错误与脚本 SHA-256 前 16 位。修复脚本不会自动发布为全局宏、不跨模拟持久化，需后续人工审核机制。

## CellRepl 隔离与超时

- `CellRepl` 的执行已移入专用子进程（`cell-repl-child.mjs`），由 Node 以 `--permission --allow-fs-read=<runner> --max-old-space-size=<默认 256> --disable-warning=ExperimentalWarning` 启动；只给子进程最小环境变量，禁用 `process.getBuiltinModule` 与全局 fetch/WebSocket/EventSource，并在 REPL context 中清理 Node 全局；浏览器能力通过显式 IPC 代理调用。
- 每次执行有独立超时；同步死循环、异步挂起或 cancel 时，父进程终止整个子进程并返回超时/取消错误，下次执行自动启动干净子进程（超时后不保留旧绑定；显式 reset 同样重建）。子进程 heap 由 V8 上限约束，stdout 捕获有上限。
- 边界：这是受权限模型和进程终止保护的本地执行加固，不是面向敌对代码的强沙箱；Node permission 模型不提供完整网络/侧信道隔离，仍应只运行授权脚本。Worker 进程级 CPU/RSS 看门狗尚未实现（CellRepl 子进程有堆上限和超时终止）。
- 自动测试：`repl.test.mjs` 覆盖同步死循环 150ms 超时并重建、cancel/reset、上下文逃逸尝试被拒绝、TypeScript strip 错误；worker 全套集成测试继续通过。
