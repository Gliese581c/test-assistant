# Changelog

本项目采用语义化版本（SemVer），每个可发布快照以 annotated git tag `vX.Y.Z` 标记。发布时 tag 去掉 `v` 必须与根目录 `package.json`、`desktop/package.json`、`desktop/package-lock.json`、`apps/assistant/pyproject.toml`、`test_assistant.__version__`、`packages/execution/*/package.json` 与 `BROWSER_CORE_VERSION` 完全一致；安装器版本、外层引导器名称与发布资产名由构建脚本按该版本动态生成，不再在 NSIS 或 wrapper 中硬编码。`pnpm version:check` / `scripts/release-version.mjs --tag vX.Y.Z` 执行门禁；已发布 tag 不移动、不重写，变更追加到本文件顶部。

## [v0.2.0] - 2026-12-25

### 自动更新与发布

- 新增桌面自动更新：启动后静默识别 GitHub Releases 最新稳定版本，也可手动检查；有新版本时展示版本说明，用户确认后下载并流式校验 SHA-256，验证通过才交给安装引导器；空闲时安装、保留本机账号/配置/数据库，失败不执行下载物。更新交互以工作台设计稿为准。
- 新增 `.github/workflows/release.yml`：推送稳定 tag `v*` 后由 GitHub 托管 Windows runner 校验 tag 与全部版本清单、运行 `pnpm check`、获取固定 Chrome for Testing 148.0.7778.96 / `chromium_headless_shell-1223` 并校验哈希与文件清单、以 `-RebuildBackend -CleanRelease` 构建，随后校验干净产物、生成 `SHA256SUMS.txt` 和 CHANGELOG 发布说明，先上传 draft、核对资产数量与大小后再发布为 latest；已发布 release 重跑明确失败不覆盖。
- 公开 Release 为空白包：不包含真实账号/密码、`config.local.json`/API 密钥、员工画像或内部action-library；构建脚本 `-CleanRelease` 不复用本地 seed/local-data，产物门禁拒绝非空 seed、运行数据库/日志、Electron 运行目录及旧构建产物。首次使用由用户在本机导入自己的账号与获准资源。
- 发布资产：`TestAssistant-Setup-0.2.0.exe`（每用户安装/自动更新用）、`TestAssistant.zip`（便携 zip，唯一变化是顶层目录改为小写连字符 `test-assistant/`）、`SHA256SUMS.txt`；产品显示名、中文 exe、安装目录、AppId 与 userData 路径保持兼容。

### 升级提示

- `0.1.0` 不包含桌面自动更新代码，且旧便携 zip 顶层为 `win-unpacked/`；`0.1.0` 用户需手动下载并安装一次 `0.2.0`（或解压新版便携包），之后版本才可使用自动更新。原地升级保留 `%APPDATA%\UserOperationAssistant` 下的已有数据。

### 质量与兼容

- 版本统一为 `0.2.0`；新增版本单一来源校验、干净发布产物校验与发布元数据测试。CI 修复 Python 依赖安装（固定 `pytest/openpyxl/xlrd`，构建额外固定 PyInstaller）。
- 模块化日常/常驻并发、29–31 分钟常驻轮播、统一登录/加载就绪与故障修复继续沿用此前未发布变更。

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
