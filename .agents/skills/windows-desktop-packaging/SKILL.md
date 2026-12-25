---
name: windows-desktop-packaging
description: 修改 Windows exe、Electron 安装包、原生启动器、userData/TEMP 回退或打包脚本前使用；按真实启动上下文验收，避免重复踩编码、权限、自解压和产物边界问题。
---

# Windows 桌面打包与启动

## 先做

- 先读 `docs/packaging.md` 与 `desktop/main.cjs`、`desktop/launcher/Program.cs`，改完运行 `pnpm verify:packaging`；交付前按改动面运行 `pnpm check`。
- 明确这次实际从哪个入口启动：Windows 资源管理器/桌面快捷方式、DSH 文件卡片/受限子进程、安装器、还是仅免安装目录。不要用合成环境的结果代替目标入口的验收结论。
- 检查真实环境变量与令牌：DSH 启动的子进程可能继承 `ELECTRON_RUN_AS_NODE=1`，且 AppData/TEMP 对受限令牌不可新建文件；普通 Explorer 启动不继承这些限制。

## 硬约束

- **后端 onedir**：Electron 使用 `scripts/build-exe.ps1 -Mode onedir`，把 `test-assistant.exe` + `_internal` 放入 `resources/backend`；不要换回单文件 PyInstaller 后端在 userData/TEMP 自解压。
- **原生启动器**：`desktop/launcher/Program.cs` 编成 `用户操作模拟台.exe`，真实 Electron 程序叫 `用户操作模拟台-electron.exe`；启动器必须清除 `ELECTRON_RUN_AS_NODE`，仅在继承该变量或默认 AppData 不可写时追加 `--no-sandbox`。不要要求用户直接点 `-electron.exe`。
- **可写数据目录**：`main.cjs` 必须在 `app.setPath('userData', ...)` 前探测可写目录，顺序为 `TEST_ASSISTANT_USER_DATA` → `%APPDATA%\UserOperationAssistant` → exe 同目录 `UserOperationAssistantData` → `%LOCALAPPDATA%\UserOperationAssistant` → `%TEMP%\UserOperationAssistant`；报告实际路径，启动失败写日志/提示，不能静默 `app.quit()`。
- **安装器 TEMP**：最终 NSIS 安装器外层是 `installer_wrapper.py` 的 PyInstaller 引导器，把内层 NSIS 解到相邻 `_MEI` 并把 `TEMP/TMP` 指向该目录；内层 NSIS 在 `desktop/resources/installer`（ignored），不要直接把裸 NSIS 当交付物。
- **编码**：`scripts/build-*.ps1`、`desktop/build/installer.nsi` 必须保留 UTF-8 BOM；`Program.cs` 用 UTF-8 BOM 并用 csc `/codepage:65001`。重写脚本后立刻检查文件头字节，不能只看编辑器显示。
- **构建命令**：electron-builder 必须在 `desktop` 目录运行；优先使用本地 Electron/NSIS 缓存；先跑 `scripts/build-electron.ps1 -SkipInstaller` 做便宜的目录/启动冒烟，再花约 4 分钟做 LZMA 内层与 wrapper。脚本负责清理 `win-unpacked/UserOperationAssistantData` 与测试 `_MEI`，不把运行数据打进安装包。
- **产物边界**：`/build/` 只忽略根构建目录（保留 `desktop/build`）；`desktop/release/`、`desktop/resources/`、`desktop/node_modules/`、`config.local.json`、`accounts.local.*` 保持 ignored。`desktop/resources/seed` 是本地凭据，不要提交；当前本地安装包含 seed，禁止外发，对外需重建不带 seed 的包。

## 验收矩阵（不能只看日志或合成目录）

1. 受限入口：继承 `ELECTRON_RUN_AS_NODE=1`/受限令牌，直接启动 `win-unpacked\用户操作模拟台.exe`；确认出现窗口标题“用户操作模拟台”，并检查回退目录 `backend.log` 的 URL、`/api/health`、账号数、标准动作 420、可模拟数、50 宏。
2. 普通入口：从资源管理器启动启动器/桌面快捷方式；确认使用 `%APPDATA%\UserOperationAssistant`（已有数据保留）。
3. 安装器：正常 TEMP 下启动 `release/TestAssistant-Setup-0.1.0.exe`，等待约 10–15 秒，确认出现“用户操作模拟台 安装”向导、无 NSIS Error；不要以 `win-unpacked` 冒烟代替安装器验证。
4. 每次 GUI/安装器自动化都重定向 stdout/stderr 或用独立进程与超时，按 PID 树清理；`Start-Process -Wait` 未重定向可能因继承句柄卡住并留下测试进程。
5. 最终报告真实通过项、未验证项、本地 ahead 提交数和禁外发风险；GitHub 网络失败不要重写/强推历史。
