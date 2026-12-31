# 桌面自动更新（实现说明）

## 范围与策略

- 仅公开 GitHub Releases 匿名访问：`https://api.github.com/repos/Gliese581c/test-assistant/releases/latest`；不发送 token/Authorization。
- 只接受 stable `vX.Y.Z`；`draft/prerelease` 或非严格三段版本、非法/歧义资产一律失败关闭。只有远端版本数值上大于 `app.getVersion()` 才提示更新。
- 自动检查：主窗口加载后端工作台后延迟约 15 秒检查一次，之后每 24 小时一次（定时器 unref，不阻塞退出）；失败只写入状态，不弹窗、不自动下载。手动检查在 `idle/up-to-date/available/error(check)` 可立即发起；`ready/downloading/verifying/installing/checking` 不被检查覆盖。
- 下载与安装只由用户通过 UI 触发；没有静默自动下载、自动安装或自动杀活跃任务。

## 模块

| 文件 | 职责 |
| --- | --- |
| `desktop/updater/semver.cjs` | 严格 stable tag/version 解析、数值比较。 |
| `desktop/updater/release.cjs` | releases/latest 校验、精确选择 `TestAssistant-Setup-<version>.exe` 与 `SHA256SUMS.txt`、严格 checksum 解析、受控下载路径。 |
| `desktop/updater/transport.cjs` | 仅 HTTPS（生产 Node `https` 默认证书校验）；域名白名单、最多 5 次重定向、响应头超时、数据空闲超时、最大响应/下载字节数、AbortSignal、下载 Range/206 响应与 onResponse 回调；206 按剩余长度校验 Content-Length；重定向剥离凭据类头。测试可注入 request/allowHttp/allowlist。 |
| `desktop/updater/readiness.cjs` | 只读 GET `/api/resident/active`、`/api/sim/runs?limit=100`、`/api/runs?limit=200`、`/api/health`；有 resident/queued-running-paused-stopping run 或 worker pool active/waiting>0 即 busy；接口错误/超时 fail-closed。 |
| `desktop/updater/update-manager.cjs` | 状态机、检查、流式下载/断点续传/校验、取消/清理、IPC 授权后的业务逻辑、安装闸门与 wrapper spawn。 |
| `desktop/updater/ipc-security.cjs` | 仅 mainWindow.webContents 且 senderFrame.url 与当前 backendUrl 同源的调用被接受。 |
| `desktop/updater/channels.cjs`、`desktop/preload-updater.cjs` | 固定 IPC 通道白名单；contextIsolation/sandbox 不变；渲染层只能读状态、检查、下载、取消、传可选安装确认布尔。 |
| `desktop/installer_wrapper.py` | 普通安装保持原样；更新模式等待旧 Electron PID、运行内层静默安装、验证注册表/启动程序、干净环境重启或失败提示。 |

## UpdateState（所有字段始终存在，可为 null）

```text
{
  phase: 'idle'|'checking'|'up-to-date'|'available'|'downloading'|'verifying'|'ready'|'installing'|'error',
  currentVersion: string,
  latestVersion: string|null,          // 不带 v
  releaseTitle: string|null,
  releaseNotes: string|null,           // 纯文本，最多 4000 字符
  publishedAt: string|null,
  assetName: string|null,
  size: number|null,
  progress: {received:number,total:number,percent:number}|null,
  checkedAt: string|null,
  error: {code:string,message:string,context:'check'|'download'|'verify'|'install',retryable:boolean}|null,
  installBlockedReason: {code:string,message:string}|null
}
```

- `up-to-date` 时 `latestVersion` 为远端解析版本（等于或低于当前），`assetName/size` 为 null。检查失败/检查中清理发布字段；下载/安装错误保留已验证的发布展示字段与内部 manifest。
- `downloading`：`progress` 初始为已保留的 `.partial` 字节数（新下载为 0），约 150ms 节流进度；传输结束进入 `verifying`（progress 100），大小和 SHA-256 都通过并原子改名后才进入 `ready`（progress null）。
- `ready` 时 `getState()` 会刷新后端忙闲；下载完成进入 ready 前也检查 busy。忙时 `installBlockedReason={code:'BUSY',message:'请先停止运行中的任务'}`；无法确认后端状态时为 `READINESS_UNAVAILABLE`。忙不会改变 `phase='ready'`，也不会自动停止任务。

## preload API

`window.testAssistantUpdater`：`getState()`、`check()`、`startDownload()`、`cancelDownload()`、`install(confirmed?)`、`onState(listener)`（返回取消订阅函数）。`install()` 不传或传 `true` 视为用户已确认；`false` 返回 NOT_CONFIRMED；其它类型在主进程 IPC 层拒绝。所有方法不接受 URL/path/hash/版本参数。

- `check()` 返回最终（或若正在 ready/downloading 则原状态）状态。
- `startDownload()` 启动后台下载并立即返回 `downloading` 状态；进度/完成/失败通过 `onState` 广播，也可稍后 `getState()`。
- `cancelDownload()` 中止请求，保留已下载的 `.partial`，等待请求收尾后返回 `available`；失败/校验失败后可用 `startDownload()` 重试（内部 manifest 仍在时），存在 partial 时从已保留字节用 Range 续传。

## 检查/下载/校验行为

- Release API 使用 `Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`、`User-Agent: test-assistant-desktop/<version>`；资产用 `Accept: application/octet-stream`。不输出响应头、下载签名 query 或任何凭据。
- 404：`SOURCE_NOT_FOUND`，消息“检查失败：未找到更新源（仓库可能尚未公开或暂无 Release）”；绝不当作已是最新。403/429、超时、网络失败、非法 JSON/release/checksum、缺少/歧义资产各有明确简单中文错误。
- 资产下载 URL 由数值 asset id 构造为 GitHub API 资产地址，不直接用 release 中任意 URL 拼路径；重定向仅允许 GitHub API/下载/对象存储白名单域名。最终文件固定 `userData/updates/<version>/TestAssistant-Setup-<version>.exe`，临时 `.partial` 同目录；拒绝路径穿越/非精确文件名。
- 下载前按已保留 `.partial` 大小计算剩余空间（`statfs` 需不少于剩余包大小 + 64 MiB 余量，失败/不足报磁盘错误）；有 partial 时发送 `Range: bytes=<已收字节>-`：206 校验 `Content-Range` 起始与总大小后从偏移续写，200（服务端忽略 Range）截断 partial 从头下载，416 丢弃 partial 并报可重试错误。完整传输后流式读取 `.partial` 核对大小与 SHA-256（`timingSafeEqual`），全部通过才 `rename`。校验失败/哈希不符/大小超限/416 删除 `.partial`；网络中断、取消、写失败保留已收字节用于续传，零字节 partial 会清理；不把未校验文件放入最终名、不执行。
- 启动清理仅删除 `userData/updates` 下 `*.tmp`，保留可续传的 `*.partial`、已验证安装器与 `state.json`/`install-status.json`。`state.json` 仅记录 `lastCheckedAt` 与 `lastVersion`。

## 安装桥

1. 仅 `phase==='ready'` 可安装；安装前重新读取最终文件核对大小/SHA-256（失败删除损坏文件并进入 `error context='verify'`，不 spawn）。
2. 通过只读后端探测再次确认空闲；忙返回 `{ok:false,code:'BUSY',message:'请先停止运行中的任务'}`；无法确认返回 `READINESS_UNAVAILABLE`。
3. 仅用户确认后 spawn 内部验证过的 wrapper 路径（不来自渲染层），参数固定：
   `/S --wait-pid=<process.pid> --status-file=<userData>/updates/install-status.json --relaunch-temp=<userData>/temp`。
   `detached:true, stdio:'ignore', windowsHide:true, shell:false`。等待 child `spawn` 事件确认成功；失败保持 `phase='ready'`，写 `error={code:'INSTALL_SPAWN_FAILED',context:'install',retryable:true}` 并返回错误。
4. spawn 成功：`phase='installing'` 广播，约 300ms 后调用 `app.quit()`（让 IPC 响应先返回）；现有 `before-quit` 仍同步 `stopBackend()`。wrapper 从旧 Electron PID 退出后继续。

### wrapper 普通/更新模式

- Bundle 约定：内层固定 `TestAssistant-Setup-inner.exe`，另注入 `expected-version.txt`（一行 `0.7.0`）。普通模式不读取 expected-version，`TEMP/TMP=_MEIPASS`，argv 原样传给 inner，返回码保持。
- 识别并从不透传参数中剔除 `--wait-pid=<pid>`、`--status-file=<绝对路径/install-status.json>`、`--relaunch-temp=<绝对路径>`；其余如 `/S` 传 inner，更新模式缺少 `/S` 时自动补上。非法/重复/相对路径参数报错不安装。
- 更新模式：先写 `waiting` status；用 Windows `ctypes` `OpenProcess(SYNCHRONIZE)+WaitForSingleObject` 等旧 PID，最多 90000ms（已退出视为成功）；超时/API错误写 `failed` status、MessageBox、返回非0，不运行 inner，不启动旧版重复实例。
- 等待成功后写 `installing`，以 `TEMP/TMP=_MEIPASS` 运行 `[inner, ...剩余参数]`，`shell=False`；要求返回码0、HKCU `Software\Microsoft\Windows\CurrentVersion\Uninstall\UserOperationAssistant` 的 `DisplayVersion` 等于 expected、`InstallLocation\用户操作模拟台.exe` 存在。
- 成功写 `success` status，用干净环境重启：`TEMP/TMP` 优先参数 `relaunch-temp`（存在目录时），否则 `%LOCALAPPDATA%\Temp`，再否则系统 temp；绝不指回 bundle。
- 失败写 `failed` status（含 code/message/pid/expectedVersion/innerExitCode/installedVersion/installedPath/updatedAt），MessageBox 提示且不启动新版；内层已运行后的失败会尽力用干净环境重启注册表指向的现有启动器。不删除用户数据（`%APPDATA%\UserOperationAssistant` 或 fallback）。不自动回滚二进制，无代码签名。

## 打包/运行依赖

- 运行时仅 Node 内置模块与 Electron `contextBridge/ipcRenderer/ipcMain`；无新增 npm 依赖、无 electron-updater。
- 构建需把 `desktop/updater/**/*.cjs` 与 `desktop/preload-updater.cjs` 打进 app.asar `build.files`（构建 owner 已在 package 配置），并在 PyInstaller wrapper 中打包固定名 inner 与 `expected-version.txt`（构建脚本已注入）；版本来自 `desktop/package.json`（当前准备 `0.7.0`）。
- 测试入口：`node --test scripts/tests/updater.test.mjs`（含通过 Python 运行的 `desktop/tests/test_installer_wrapper.py`）。CI 的 `test:ts` 需由根配置 owner 将新测试文件加入。

## 已知未验证/风险

- 私有仓库匿名检查实测 404；真实公开 GitHub 下载/重定向尚未联网发布验收，需仓库公开并发布 stable Release 后真机验证。
- 未运行 build-electron、未实际执行 NSIS 安装/重启/PyInstaller wrapper；wrapper 纯函数/编排/真实 Windows PID 等待已单测，但完整安装链仍须隔离 Windows 环境验收：普通安装、更新成功、旧 PID 超时、安装失败/版本不符、TEMP 清理、用户数据保留、双实例。
- 无代码签名：SmartScreen/杀软风险，安装始终需用户点击；无自动二进制回滚。
- `before-quit` 保留既有 `taskkill /T /F`；安装闸门保证没有活跃任务，但完整优雅关闭后端/Chrome 属后续增强。
