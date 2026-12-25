# Agent Note: 功能模块并发、29–31 分钟常驻轮播与内置浏览器

Status: implemented

## Context

- 用户要求按 目标系统 真实“功能模块”而非路由/控制器分组：日常与常驻都要能指定每模块宏、账号和并发；常驻改为每账号约 30 分钟随机执行所属模块宏；`chrome-headless-shell` 随免安装目录/安装包分发。
- 用户另报告 20 账号冷启动常驻出现 18 个 `Page.loadEventFired: timeout`，日常 3 人出现“登录页未出现或账号输入框未找到”。诊断确认根因是共享单 headless-shell 下 20 个全新 Context 同时冷登录，叠加 navigate 把 load 事件当硬门槛；`Invalid InterceptionId` 只是噪声。

## Decision

- 功能模块取 目标系统「功能目录」页 `功能模块`（`moduleKey` 字典）4 项：模块 A、模块 B、模块 C、模块 D。`simulation_modules.py` 固化 161 宏映射（155 confirmed，6 个未映射按建议标注待复核）；日常计数 44/27/16/74，常驻已校准 G0/P0/P1 50 宏计数 16/8/5/21；P2 只进日常。
- 配置模型：每个模块 `{moduleId, macroIds, userIds, concurrency}`；同一配置账号只属一模块；账号与模块并发 N 合计各≤64；N≤模块账号数。日常按强度步数从模块宏随机无放回抽样，使用模块感知公平准入（每模块最多 N 个执行名额，全局槽轮转），不再用全局线程池占线程等模块信号量。
- 常驻：全部指定账号在线；`BoundedSemaphore(N)` 只限制同时执行宏；每账号登录后首轮 0–60 秒错峰，活动完成后独立均匀随机 29–31 分钟再执行 1 个所属模块随机宏且连续不重复。启动自动抬升全局槽到在线账号数（≤64），停止/失败恢复；沿用样本锁账号与模块，人工恢复先 join 旧 worker 再短重入。
- 登录可靠性：冷登录独立 `BoundedSemaphore(2)` 与活动并发分离；瞬态白名单（加载/表单/CDP/明确网络超时）释放闸门后退避 2–5 秒、总尝试 2 次、重开干净会话；认证/验证码/权限不重试；仅耗尽才标需处理。日常/常驻在准入与执行前检查 stop/pause。
- 浏览器内核与登录脚本：`session.ts::navigate` 对 load 超时回退到主帧提交 + 2 秒有界 `Runtime.evaluate` 读取 `readyState`；`runner.py::_login_code` 单一 75000ms 表单总预算与 `LOGIN_FORM_NOT_READY` 前缀，导出 `is_transient_login_error`；仅精确 `-32602 Invalid InterceptionId` 静默，保留域策略。
- Windows x64 headless-shell 清洁载荷（292 文件/280,324,007 B，剔除 debug 日志，保留许可）通过 `build/browser` → `build-electron.ps1` 校验/复制 → `desktop/resources/browser` → Electron `extraResources` 进入安装包与 win-unpacked；`main.cjs` 注入 `TEST_ASSISTANT_BUNDLED_BROWSER_ROOT`，Worker 无头优先 `bundled`；完整构建才重建干净 zip，必须 `-RebuildBackend`。

- 指定账号面板批量选人（2026-12-24 用户反馈）：仅在模块配置抽屉展开的账号选择面板内新增「上传 Excel」「粘贴名单」，不是账号管理抽屉；按账号或姓名识别（账号优先、姓名需唯一；重名/未找到只计数），后端只读 `POST /api/accounts/match`（文件 contentBase64 或粘贴 content，≤5MB，返回 matchedUserIds/计数，不改账号清单）；前端只替换本模块草稿选择、跳过已属其他模块/不可模拟账号、并发 N 自动钳制≤人数，支持撤销最近一次批量选择；无可用匹配内联报错并保留原选择。OpenPencil 三态设计已确认并更新文案（10 板 2560 节点，lint 0/0）。

## Alternatives Considered

- 用 22 个页面路由或 60+ 技术 module 分组：被用户否决，不能对应真实许可口径。
- 只加大登录超时至 90/120 秒：会让 20 个冷登录继续同时压单进程，尾部仍越线；采用限流+重试+就绪语义修正。
- 通过每模块独立线程池或全局线程池等待模块信号量：FIFO 会饿死后续模块；采用模块感知名额/全局槽轮转。
- 只把旧人工 zip 当便携包：旧 zip 含运行数据库/seed 凭据且无浏览器，不可分发；由完整构建重建干净 zip。

## Consequences

- 常驻全局浏览器槽按在线账号数匹配，可能大于各模块并发 N 合计（N 只限同时执行）；产品文案/侧栏分开显示「模块并发合计」「在线账号/全局槽」。
- 6 个待复核宏属建议归属（基础 2、业务 4），许可扣费/实际权限仍需用各模块真实许可账号只读校准。
- 已知非阻塞：模块常驻活动遇到服务端会话过期/登录失效进入需处理由人工短重入恢复，不自动无限重登；日常暂停期间已准入账号可能完成冷登录但不产生宏活动。
- 旧无 `modules` payload 保留兼容；新前端只发模块 payload；旧库自动增量迁移 `module_id/module_name`。
- 完整构建需先退出旧应用；内置未签名浏览器可能触发企业安全策略；包含本地 seed 的安装包/zip 禁止直接外发。

## Verification

- `pnpm check`：工作区/文档/Note/打包门禁、strict TS、Node 86 测试与 Python 77 测试通过（详见验收日志）。
- 独立只读审查用假时钟/屏障复现并复测修复：模块 FIFO 饿死、stop 后等待闸门继续登录、暂停后等名额继续启动宏、resume_account 旧 worker 未退卡 starting；相关 31 项后端测试通过。
- 真实浏览器 mock 验收：1440/1100/390、三卡/抽屉/运行面板/payload、焦点陷阱与 Esc 返回、0 console error；设计文件 `designs/module-concurrency-design.fig` live lint 0/0。
- 最终完整构建（`-RebuildBackend`）成功：安装包 209,604,428 B（2026-12-24 16:30:16），zip 286,489,291 B（506 entries，含浏览器、无运行数据），win-unpacked 内置浏览器 292 文件/280,324,007 B。
- 指定账号面板批量选人真实验收：前端专项 21 项通过；隔离 source backend + Chrome 合成账号（含重名/不可模拟/已属其他模块/不存在）验证 Excel 上传、粘贴（账号与姓名混合）、结果计数、仅替换本模块、并发钳制、撤销、无匹配保留原选择、Esc 仅收起粘贴区、Ctrl+V/Ctrl+Enter/读取剪贴板、390px 无溢出、0 console error；后端匹配新增 API/单元测试通过。
- 最终产物实机冒烟：正常启动无 `startup failed`；`/api/diagnostics` 为 `worker.ok=true`、`browser.source=bundled` 且可执行文件位于 `resources/browser/`；backend.log 有会话头/Worker 预检/bundled root，launcher.log 生成；真实单账号日常模块只读运行 `completed`、1/1 步成功、无登录超时错误；Chrome 真实页面三卡/日常抽屉/常驻抽屉/诊断弹层/Esc 焦点返回/1440&390 无横向溢出/0 console error；安装向导标题出现。
- 用户反馈迭代：配置抽屉新增每模块账号人数步进/输入（0停用、自动补齐、并发钳制、保留指定账号）；卡片/控制条统计可点击打开设置；配置抽屉禁用重播动画消除步骤点击闪烁；三卡下部统一 spark bars 并 flex 铺满。`workbench-v4.test.mjs` 15 项、全量 80 Node + 76 Python 通过；真实完整页面验收连续 32 次点击无闪烁、1440/410/390 无溢出、0 console error。
- 最终打包实机冒烟（指定账号批量选人）：打开日常模块配置→指定账号面板可见上传Excel/粘贴名单与隐藏 file input→粘贴不存在账号报错且原选择不变→粘贴一个可模拟空闲账号→结果条「已匹配并选中1人」且本模块选择变化→撤销恢复，1460/390 溢出0、0 console error、非GET仅两次只读 /api/accounts/match；后端 API 匹配账号成功、缺失计数正确、账号清单不变且不回显原始值；zip 内含新前端且无运行数据，安装向导正常出现。
- 整合回归教训：mock catalog 自造 `resident-active` 曾掩盖真实后端无该场景导致常驻卡片/按钮被禁用；最终断言基于真实场景集合。
