# Changelog

本项目采用语义化版本（SemVer），每个可发布快照以 annotated git tag `vX.Y.Z` 标记。发布时 tag 去掉 `v` 必须与根目录 `package.json`、`desktop/package.json`、`desktop/package-lock.json`、`apps/assistant/pyproject.toml`、`test_assistant.__version__`、`packages/execution/*/package.json` 与 `BROWSER_CORE_VERSION` 完全一致；安装器版本、外层引导器名称与发布资产名由构建脚本按该版本动态生成，不再在 NSIS 或 wrapper 中硬编码。`pnpm version:check` / `scripts/release-version.mjs --tag vX.Y.Z` 执行门禁；已发布 tag 不移动、不重写，变更追加到本文件顶部。

## [v0.6.0] - 2026-12-31

### 体验优化

- 常驻活跃运行期间，空闲账号的页面会自动收起，只保留登录状态；需要执行任务时再自动恢复，明显减少浏览器进程数量和内存占用。
- 空闲页面恢复后如发现登录已过期，会先自动重新登录一次；重新登录失败才进入需处理，不再直接中断该账号。
- 收起与恢复由系统自动完成，批次节奏、账号在线状态与原有操作方式保持不变。

### 其他变更

- 停止或完成常驻任务时仍会关闭全部账号的浏览器会话，并恢复原来的并发槽设置。

## [v0.5.0] - 2026-12-30

### 新增功能

- 常驻活跃改为按批次执行：每批按各功能模块的并发数各取对应数量的账号，批次开始间隔约 30±6 分钟；未被本批选中的账号保持在线待命。
- 常驻账号池轮完一整遍后任务自动结束，并关闭浏览器会话、恢复原在线槽位。

### 体验优化

- 多个模块共享同一账号时，该账号可在同一批次内依次执行各模块的只读动作，同时保持同一账号连续两次不重复同一动作。
- 常驻的配置说明与运行面板已改为批次节奏说明，包括批次账号数、下一批倒计时与自动结束提示。

### 问题修复

- 仅登录失败、尚未参与任何批次的账号不再被算作已轮过，任务会保持运行等待处理；已参与批次的账号计入轮转进度，恢复账号后重新登录并回到批次轮转。

## [v0.4.0] - 2026-12-29

### 新增功能

- 目标地址配置新增「附加允许域名」：可手动填写登录、鉴权、网关或插件所在域名，保存到本机并立即用于后续新建会话。
- 自动更新下载支持断点续传：取消下载、网络中断或应用重启后，重新下载会从已保留的部分继续；服务端不支持续传时自动从头下载。

### 体验优化

- 更新下载提示会说明断点续传；取消下载会保留已下载部分，重试时继续使用。

### 其他变更

- 允许域名每行一个，可省略 `https://`，支持 `*.example.com` 通配一个子域；不接受路径、查询或账号密码，端口不参与匹配，最多 64 个。
- 生效白名单由内置默认项、手动填写的允许域名、启动参数/环境变量追加项与当前目标源站组成；切换目标地址后旧目标源站不再自动保留。
- 存在运行中的任务时不能修改目标地址或允许域名；保存后已有浏览器会话会关闭，后续新建会话使用新配置。

## [v0.3.0] - 2026-12-29

### 新增功能

- 新增「动作资产中心」：可导入脱敏动作数据包，校验并预览差异后应用，还能按版本恢复或撤销，并集中管理宏、标准动作字典与功能模块。
- 同一账号可在多个功能模块中使用，无需为每个模块重复录入。
- 可在页头直接配置目标地址并保存到本机，运行中修改会被拒绝。

### 体验优化

- 开始模拟时才为账号随机分配画像；新配置默认保持空白，需手动选择账号后再启动。
- 动作资产中心在无数据时提供导入引导与示例数据包。

### 问题修复

- 恢复模块配置中的账号人数步进器与输入框，并修复账号列表读取短暂失败时已保存的模块账号被清空的问题。
- 修复日常模拟强度选择不正确的问题。

### 其他变更

- 公开版仍为空白包：不预置真实账号、密码、密钥或业务数据，请在本机导入已获授权的账号与资源。

## [v0.2.0] - 2026-12-25

### 新增功能

- 安装版支持自动更新：有新版本时先展示版本说明，确认后下载，校验通过后在空闲时安装。
- 日常只读活跃、常驻活跃支持按功能模块设置账号和并发上限；常驻活动按 29–31 分钟节律轮播已校准的只读宏。

### 体验优化

- 启动后静默检查更新，不打断使用；也可在“版本与更新”中手动检查。
- 更新会保留本机账号、配置和数据库；下载文件校验失败时不会执行安装。

### 问题修复

- 改进登录与页面加载的就绪检测，减少页面响应较慢时的启动失败。

### 其他变更

- 公开版为空白包：不预置真实账号、密码、密钥或业务数据，请在本机导入已获授权的账号与资源。
- `0.1.0` 用户需先手动安装一次 `0.2.0`，之后才可使用自动更新；升级会保留原有账号、配置和本地数据库。
- 发布资产包括 `TestAssistant-Setup-0.2.0.exe` 安装包、`TestAssistant.zip` 便携包（顶层目录 `test-assistant/`）与 `SHA256SUMS.txt` 校验文件；应用显示名、安装位置与数据目录保持兼容。

## [Unreleased]

### 新增与加固（2026-12-23 后续）

- P2 长尾只读：从优先级工作簿生成 111 个 P2 只读页面探查宏；新增 `p2-longtail-readonly` 场景。默认模块级路由映射，未逐条核对 目标系统 后台 controller/method，上线前需校准。
- 隔离写入类业务操作：166 个核心写入动作宏仅在本地 `/write-lab` 合成对象实验室通过真实浏览器 UI 执行新增/修改/修订/检出检入/删除并回读；启动必须 `confirmWrites=true`，不自动重试、不自动 LLM 自愈，不连接真实目标系统 或下游。真实无头 Chrome 冒烟 166/166 通过。
- 只读宏 LLM 自愈：定位/未知失败且已配置 LLM 时，每宏每模拟最多一次生成修复脚本，经 `validate_readonly_cell` 校验后在当前会话重试并缓存复用；审计写入 `sim_run_steps.detail_json.selfHeal`，策略 `selfHeal` 可关闭。
- CellRepl 子进程隔离：受限子进程（Node `--permission`、最小环境、堆上限约 256MiB、输出上限）执行；超时/取消终止并重建，同步死循环可被抢占；浏览器能力经显式 IPC 代理；阻止 Node 内置模块/宿主逃逸访问。
- 新增 `docs/simulation-safety.md` 说明边界；README、架构、助手与 Worker README 同步更新。

### 验证

- `pnpm check` 通过：TS 48、Python 48，workspace/docs/notes/packaging 门禁全部通过（含 LLM 自愈单测/模拟集成、隔离写入 confirmWrites 与 URL 替换、CellRepl 超时/逃逸测试）。

## [v0.1.0] - 2026-12-23

### 模拟台核心

- 本地多用户浏览器操作模拟 MVP：每个账号绑定独立浏览器会话，随机停留支持 `uniform`/`lognormal`，业务步骤与浏览器动作双层日志写入本机 SQLite（`operations.sqlite`）。
- 标准动作库（420 条，含读写属性与版本激活）与轨迹模拟 G0/P0/P1 共 50 个只读业务宏；支持分层抽样/自定义配额、seed 复现、pause/stop、瞬时错误重试与重复失败熔断、策略与预设。
- LLM 目标导向只读规划模式（可选，需本机配置）与无步数上限的人工监督运行；默认不调用 LLM，不写业务数据。

### 桌面端与安装包

- Windows 单文件 exe：`dist/test-assistant.exe`（PyInstaller onefile，独立便携使用）。
- Electron 桌面壳：Electron 33.4.11 + Python/Node onedir 后端（`test-assistant.exe` + `_internal`，不做运行期自解压）；原生启动器 `用户操作模拟台.exe` 清除继承的 `ELECTRON_RUN_AS_NODE`，受限会话自动追加 `--no-sandbox`；主进程按可写性选择 userData（`%APPDATA%\UserOperationAssistant`，回退到程序同目录 `UserOperationAssistantData` 等）并记录 `backend.log`。
- NSIS 安装包：每用户安装到 `%LOCALAPPDATA%\Programs\UserOperationAssistant`，创建桌面/开始菜单快捷方式与卸载项；外层 PyInstaller 引导器为内层 NSIS 提供相邻可写 `TEMP/TMP`，规避受限环境的 `NSIS Error: Error writing temporary file`。
- 安装包仍为本地个人构建：内置本地 `accounts.local.tsv` 与 `config.local.json`（seed），未做代码签名；**禁止直接外发**，外部分发前需移除 seed 并重新构建。
- 桌面端与图标优化：全幅桌面工作台、1100×690/1280×800 紧凑尺寸 CTA 首屏可见、焦点/选区/滚动保持、键盘快捷键（Alt+1–3、Ctrl+Enter、Esc）、应用内确认/命名弹层、目标地址外部链接、可点外关闭的导出菜单；“轨迹光标”新应用图标用于 Web、启动页、桌面/安装器 ico。
- OpenPencil 流程固化：`pnpm openpencil` 零依赖 MCP 安全客户端（每命令关闭会话、不输出 token、lint 0 warnings 0 交付门槛）；详见 `.agents/skills/openpencil-frontend-design/SKILL.md` 与 `.agents/notes/implemented/process/2026-12-23-openpencil-frontend-workflow.md`。

### 验证与门禁

- `pnpm check` 通过：workspace/docs/notes/packaging 门禁、TypeScript 46 项测试、Python 41 项测试；新增 `verify:packaging` 检查 BOM、ignore 边界、启动器环境清理、userData 回退、TEMP wrapper 与 onedir 打包约定。
- 2026-12-23 受限会话（继承 `ELECTRON_RUN_AS_NODE=1`）实启新版启动器：窗口出现，`health=True`、账号 176、LLM 已配置、标准动作 420、可模拟 166、只读宏 50。安装器外层在正常 TEMP 下可进入安装向导。
- 过程复盘：[2026-12-23 Windows 打包返工复盘](.agents/notes/implemented/process/2026-12-23-windows-packaging-retrospective.md)；打包说明：[docs/packaging.md](docs/packaging.md)。

### 本机构建产物（未提交，仅本机）

- 安装包：`desktop/release/TestAssistant-Setup-0.1.0.exe`，126,516,280 字节（约 120.7 MB），构建时间 2026-12-23 14:58。
- SHA-256：`DA424EFA543D7327752C1D6631E21DCA1C02EF249336F36B908EADEECA468672`。
- 免安装入口：`desktop/release/win-unpacked/用户操作模拟台.exe`（启动器；同目录 `用户操作模拟台-electron.exe` 为真正 Electron 程序）。

### 已知限制

- 登录验证码/MFA 与凭证过期未处理；真实授权账号验证仅覆盖只读场景。
- 部分 P1 宏只是同模块只读页映射，尚未逐条核对后台 controller/method；标准动作库当前不可直接执行。
- 真实交互式 Windows Explorer 下完整点击安装向导尚未自动化；安装器与启动器未做代码签名，SmartScreen 可能提示。
- LLM 目标模式无步数上限，需要人工监督；GitHub 推送受网络影响时本地提交可能暂时领先远端。
