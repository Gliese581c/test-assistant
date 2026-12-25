# Agent Note: Windows 桌面打包返工复盘与防复发规则

Status: implemented

## Context

复盘窗口为 2026-12-22 至 2026-12-23 11:31（+08:00），范围是本项目从单文件 Windows exe 到 Electron 桌面安装包的打包与启动链路，证据来自 `git log`、`git reflog`、会话任务树、构建日志、用户反馈与最终代码。期间没有 `git revert`/`git reset` 回滚，也没有改写历史；返工全部以新增修复提交和重建产物发生。

关键事实：

- 打包相关提交 5 个：`f7438a6`（单文件 exe）、`f72a8be`（Electron 首版）、`53ee5cd`（TEMP 引导器）、`cdcad89`（onedir 后端）、`d98b0ce`（原生启动器与数据目录回退）。Electron 首版后的 3 个提交全是修复。
- 用户实际踩到的发布级故障 3 轮：NSIS `Error writing temporary file`、应用点不开（onedir 修复）、仍然点不开（受限会话启动修复）。前两轮修复时仓库检查与合成的 Electron 冒烟均为绿，说明检查没有覆盖真实启动路径。
- 内层 NSIS 至少重建 5 次（其中 4 次为约 4 分钟的 LZMA 全量压缩）；Electron 目录/asar 多次重打包；PS1/NSI 的 UTF-8 BOM 问题重复出现；GitHub 网络失败导致本地最终领先远端 3 个提交、未推送。

### 事件与代价

| 事件 | 直接原因 | 处理与返工 | 共享根因 |
|---|---|---|---|
| 首次单 exe 资源缺失 | Windows PowerShell 5.1 把无 BOM 的脚本按 ANSI 读取，中文资源路径乱码 | 加 UTF-8 BOM 后重建；**重写 `build-exe.ps1` 时再次丢失 BOM**，onedir 后端 `_internal/resources` 为空，标准动作库告警后才修复并重建 | C 构建契约、D 冒烟未断言资源 |
| PyInstaller onefile 临时目录失败 | 后台子进程不能使用默认 TEMP；先加 `--runtime-tmpdir .`；Electron 启动时解压到 `%APPDATA%\UserOperationAssistant` 仍失败并留下半成品 `_MEI376242`（只有空 `PIL`） | 从单文件 exe 改为 onedir 后端（`test-assistant.exe` + `_internal`），彻底去掉后端运行期自解压 | B 隐式可写路径、A 只在工作区/合成环境验证 |
| electron-builder NSIS 失败 | 工具环境不能执行生成的 uninstaller stub，`ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`；改用自定义 NSIS 脚本时又缺 `UNINSTALLER_OUT_FILE` | 两次方案替换，最终改用 makensis 自定义脚本，后加独立引导器 | A 环境假设、C 构建链脆弱 |
| 安装器弹 `NSIS Error: Error writing temporary file` | 默认 TEMP 下最小 NSIS 安装器也失败，而 workspace TEMP 正常；NSIS 在系统 TEMP 创建临时文件被拒 | 先尝试删 MUI 页面无效，最终用 PyInstaller 引导器把内层 NSIS 解到相邻 `_MEI`，把 `TEMP/TMP` 指向该可写目录再启动；期间经历 zlib/LZMA 反复压缩与页面恢复 | A 没走真实双击路径、B TEMP 隐式依赖、C 过早做昂贵的全量构建 |
| Electron 启动报 JS 异常/EPERM | 在 `fs.mkdirSync` 之前调用 `app.setPath('userData', ...)`；手工重打 asar 还绕过 electron-builder 的 asar integrity 更新 | 调整目录创建顺序；改用 electron-builder 本地 `electronDist` 离线重打包 | A 未先做最小启动冒烟、C 手工改产物 |
| Electron 构建 `Cannot compute electron version` | 构建脚本调用 electron-builder 时工作目录在仓库根而非 `desktop`；electron-builder 多次卡在下载 Electron | `Push-Location $desktop`；优先使用本机缓存并解出 `build/electron-dist` 作为 `electronDist` | C 可复现构建 |
| 应用点不开（第一轮） | `backend.log` 只有 `starting backend`；后端单文件自解压失败，窗口永远等不到本地 URL；同时工具会话中 `ELECTRON_RUN_AS_NODE=1` 会让 Electron 按 Node 静默退出 | 切 onedir 后端、重建安装包；当时仍只在合成 userData 下验证 | A 验证环境失真、B 运行期解压、D 静默失败 |
| 仍然点不开（第二轮） | 从 DSH/受限会话点击继承 `ELECTRON_RUN_AS_NODE=1`；单实例锁在 AppData 创建失败 `Lock file can not be created! Error code: 5`，Chromium cache 也 Access Denied，旧代码直接 `app.quit()` 无窗口；`installed=False`，用户点的是 win-unpacked | 新增原生 C# 启动器：清除 `ELECTRON_RUN_AS_NODE`，受限时加 `--no-sandbox`；main.cjs 按可写性选择 userData 并回退到 exe 同目录；重建安装包 | A 环境失真、B 可写路径、D 静默退出 |
| `pnpm check` 失败 | onedir 的 `_internal` 带入 `pyreadline3` 的 CRLF `LICENSE.md`，`desktop/release` 与 `desktop/resources` 被 docs gate 扫描 | verify-docs 排除生成的 `build/`、`desktop/release/`、`desktop/resources/` | C 构建产物边界 |
| `desktop/build` 未跟踪 | 根 `.gitignore` 的 `build/` 匹配任意层级，把图标与 NSIS 脚本也忽略了 | 改成根级 `/build/`，显式保留 `desktop/build` | C 构建产物边界 |
| 测试工具卡住/残留进程 | 在工具里对 GUI 使用 `Start-Process -Wait` 且未重定向 stdio，子进程继承管道；NSIS stub 和包装脚本残留多个进程，干扰判断 | 后续用重定向/独立进程/按 PID 树清理，检查进程与日志后下结论 | D 可观测性、B 共享运行状态、自动化卫生 |
| 安全边界 | 本地 `desktop/resources/seed` 含账号文件与 `config.local.json`，构建脚本会嵌入安装包；目前仅口头提醒不可外发 | 保留 ignored 本地 seed，尚未实现默认 clean-share 模式 | E 发布/安全边界 |
| 今天导出脚本一次异常 | 把 SQLite 返回的时间字符串直接当 datetime 调用 `astimezone` | 立即改成先解析再格式化并回读校验 | 一次性脚本错误，不属于上述系统性返工 |

## Decision

结论：不是所有问题都来自一个根因，但绝大多数用户可见故障和重打包来自四条共享根因，而不是十几个互不相关的 bug：

1. **A 验证环境与真实启动路径不一致（首要）**：工具会话带有 `ELECTRON_RUN_AS_NODE=1`、受限令牌、不可写 TEMP/AppData、相对 cwd；曾用 `TEST_ASSISTANT_USER_DATA`、cleared env、`--no-sandbox` 或 workspace 路径让测试通过，误以为用户路径也可用。必须把“实际双击入口 + 实际令牌/环境变量”纳入验收，不能用合成环境替代。
2. **B 依赖隐式可写/共享位置**：TEMP、cwd、`%APPDATA%`、exe 同目录、单实例锁、Chromium cache 都被当成必然可写；一旦受限就表现成不同错误，引发 onefile→onedir、NSIS 页面→wrapper、lock→launcher、userData fallback 等反复逐层修补。应在设计阶段固定一条可写数据目录解析规则，后端不做运行期自解压。
3. **C 构建/产物边界没有自动化契约**：编码（PS1/NSI BOM）、工作目录、离线缓存、生成目录被扫描/被打包、ignore 规则过宽。靠记忆和手工命令导致同一类错误反复出现。
4. **D 静默失败与诊断不足**：`catch {}` 吞掉日志写入/复制错误，`requestSingleInstanceLock` 失败直接退出，Electron GUI stderr 不在用户可见处；同样的“点不开”需要多轮日志/进程/窗口探测才定位。
另有一条**发布/安全边界 E**（本地凭据 seed 可被打进安装包，仅靠提醒）和**外部网络因素 F**（npm/GitHub 下载和 push 不稳定，属于不可消除的外部依赖，用缓存、重试和如实报告处理，不伪装成代码根因）。

## Alternatives Considered

- 继续在每个错误上打补丁（只改 TEMP 或只改 NSIS 页面）：已证明会导致反复返工，拒绝。
- 一律用 `--no-sandbox` 或改成便携版来绕过权限：会降低普通桌面会话的 Chromium 安全边界，拒绝；只在启动器检测到受限会话时使用。
- 只写一份复盘文档/检查清单，不加自动门禁：依赖个人记忆，BOM、ignore 和启动器约束仍会再次丢失；因此同时加入 `verify:packaging` 门禁及测试。
- 全靠手工 Windows CI 验证窗口：成本高且当前环境不具备完整交互桌面，保留为人工验收矩阵，同时用静态不变量门禁兜住可确定的部分。

## Consequences

已固化的规则、自动化与技能：

- 自动门禁 `scripts/verify-packaging.mjs`（`pnpm verify:packaging`，已加入 `pnpm verify`/`pnpm check`）：强制检查 PS1/NSI BOM 和 UTF-8、必需 ignore 项、`main.cjs` 可写 userData 回退与单实例失败日志、`Program.cs` 清除 `ELECTRON_RUN_AS_NODE`/`--no-sandbox`/查找真实 Electron、构建脚本的 onedir/启动器/TEMP wrapper/运行目录清理。`scripts/tests/gates.test.mjs` 用真实 fixture 与三个负例（丢 BOM、删环境变量清理、删 ignore）证明门禁会报错。
- 新技能 `.agents/skills/windows-desktop-packaging/SKILL.md`：规定改动打包、启动器、安装器前先读，列明真实启动验收矩阵、编码/构建/清理/凭据边界。`AGENTS.md` 增加入口规则，`.agents/skills/pre-push-checks/SKILL.md` 增加 Windows/Electron 打包检查选择行。
- 代码层已落地：onedir 后端；原生启动器清除继承环境并仅在受限时加 `--no-sandbox`；`main.cjs` 数据目录探测顺序 `TEST_ASSISTANT_USER_DATA` → `%APPDATA%\UserOperationAssistant` → exe 同目录 `UserOperationAssistantData` → `%LOCALAPPDATA%\UserOperationAssistant` → `%TEMP%\UserOperationAssistant`，并记录实际 userData 与锁失败；TEMP 引导器；`-SkipInstaller` 可先做便宜的目录冒烟。
- 仍需人工/后续治理：本门禁只验证静态不变量，不能证明真实 Windows Explorer 窗口中一定可见；最终发布前需按技能里的验收矩阵在正常桌面与受限会话各启动一次。clean-share 构建模式（默认不带本地 seed/凭据）尚未实现，当前本地安装包仍含本地 seed，禁止外发。外部 GitHub push 失败应在交付中如实报告 ahead 数及未验证项。

## Verification

- 2026-12-23 受限会话（继承 `ELECTRON_RUN_AS_NODE=1`、受限令牌）启动 `desktop/release/win-unpacked/用户操作模拟台.exe`：出现“用户操作模拟台”窗口；API `health=True`、账号 176、LLM 已配置、标准动作 420、可模拟 166、只读宏 50；数据落到 `win-unpacked/UserOperationAssistantData`；测试后已清理该运行目录。
- 最终安装包（126,170,629 字节，SHA-256 `675AF60B0763238738F1D1B3F539F70EB1447E8E7DA262BBE978B31A3D0D2656`）在正常 TEMP 下约 10.8 秒显示“用户操作模拟台 安装”向导，无 NSIS Error。
- 新增门禁：`node scripts/verify-packaging.mjs` 输出 `verify-packaging: ok`；`node scripts/tests/gates.test.mjs` 6 项全通过（含 packaging gate 负例）；完整 `pnpm check` 通过（TS 40、Python 41，以及 docs/notes/workspace 门禁）。
- 未验证项：未在真实交互式 Explorer 令牌下完成全套图形安装向导（当前工具会话受限）；GitHub 推送因网络失败，`d98b0ce`、`cdcad89` 与本次过程提交均在本地未推送（ahead 3）。
