# Agent Note: 收敛为多用户浏览器操作模拟 MVP

Status: implemented

## Context

早期 `test-assistant` 面向自动化测试：LLM 对抗探索、候选发现复核、证据与报告、verified/candidate 经验回放。业务方的真实目标是让多个业务账号像人工一样操作内部系统，以替代重复人工操作；MVP 只需要每个浏览器代表一个用户、随机停留分布、带用户归属的业务步骤与浏览器动作两层日志。测试、工作流资产、证据报告和 LLM 路径不仅不是当前需求，还会增加复杂度与误导。

## Decision

- 保留 Python 控制面 + TS Worker + 内嵌 browser-core 的进程与浏览器底座，移除测试/LLM/证据/报告/工作流代码与默认路径。
- Worker 以 `userId` 绑定会话并拒绝同一用户重复打开；每用户一个独立 BrowserContext/REPL，共享无头 Chrome 进程。
- 随机停留只实现 uniform 与 lognormal 分布，会话级 seed，可自动在交互动作后生效也可 `browser.dwell()`；抽样连同动作写入日志。
- 两层日志持久化到新的 `operations.sqlite`：`step_logs` 与 `browser_actions`；Python 用自己的会话上下文归属用户，不信任 Worker 上报的 userId。
- 账号通过 CSV/TSV 导入，密码只保存在本地忽略文件且不出现在 API/日志；目标地址可配置（默认 `https://app.example.invalid/index`）。账号有密码且 login 启用时，会话第一次运行自动执行“登录目标系统”步骤，成功后会话内复用，失败脱敏并停跑；该流程已由本地模拟登录页真 Chrome E2E 验证，真实目标系统 账号登录尚待提供账号后验证。
- 运行按 API 临时提交的 steps 执行，不保存为工作流资产；执行失败即停，REPL 返回内容/console 输出不落库。

## Alternatives Considered

- 在原测试助理上继续加用户与停留功能：会留下 LLM 设置、报告、证据、经验表等无关路径和误导 UI，旧 `assistant.sqlite` schema 也与新运行模型冲突，因此重写控制面与界面并更换数据库文件名。
- 为每个用户启动独立 Chrome 进程：隔离更强但 30 会话内存代价高；现有共享进程 + 独立 BrowserContext 已验证 localStorage/Cookie 隔离，先满足逻辑用户隔离。
- 只做显式 `browser.sleep(ms)`：是固定延时，不是随机分布；自动停留放在交互动作成功后并在日志中单列 `dwell`，可审计且脚本无需手写等待。
- 把浏览器 helper 原始参数直接入日志：可能泄露密码/业务数据；改为只记目标/长度/耗时，并脱敏 URL。

## Consequences

- 正面：范围清晰、界面与 API 只有账号/会话/运行/日志；随机停留可复现；两层日志可通过 runId/sessionId/stepIndex 关联到具体用户。
- 负面/边界：共享浏览器进程不是 OS 级进程隔离；账户 profile 不持久跨会话；CellRepl 仍非防逃逸沙箱，无自动重启看门狗；自动登录按可配置 URL 选择器与路径判定实现，验证码/MFA、密码过期、会话中途失效、上传下载等未实现，真实目标站点登录待实测。
- 数据：默认最多 2 个并发会话可配置到 64；内存上限仍需按真实 SPA 校准。密码文件位于 `.test-assistant/` 已忽略目录，自定义外部路径需自行保护。
- 对旧决策：D-001–D-016（测试/UAT、LLM 对抗探索、证据报告、经验固化等）不再描述当前产品；本 Note 与 `docs/decisions.md` 的 M-001–M-008 为当前基线。

## Verification

- 已运行：`pnpm typecheck`；`node --test` 下 `dwell-actions.test.mjs`、`browser-helpers.test.mjs`、`worker-process.integration.test.mjs`；Python 单元测试与真实 HTTP/Chrome 端到端 `test_mvp_e2e.py`。E2E 验证两用户 localStorage 隔离、自动 dwell seed/抽样、两层日志归属、密码/fill 值不入日志以及响应不含 report/evidence/experiences。
- 待目标账号到位后验证：真实目标业务系统的自动登录、表单选择器与业务操作脚本、真实站点上的停留节奏与并发内存；该验证不属于当前代码测试。
