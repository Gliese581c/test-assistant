# Agent Note: Park idle resident sessions while keeping their BrowserContext

Status: implemented

## Context

常驻模块活跃为每个去重账号保留一个已登录会话。历史实现让每个会话的页面 target 与 REPL 子进程一直存活；64 账号场景下 64 个 renderer 与 64 个 REPL 子进程同时驻留，真实目标 SPA 单页面约 300 MB private，轻则占满内存，重则触发频繁换页。批次调度每批只使用少量账号，多数会话在等待下一批期间完全空闲。

## Decision

常驻模块会话的“在线”状态由 BrowserContext 承载，而不是由页面 renderer 承载：

- 账号登录成功后与每批任务结束后调用 Worker `session.park`：读取并记住当前页面 URL，关闭页面 target 释放 renderer，释放 REPL 子进程；BrowserContext 与 Python 侧会话记录、`_authenticated`、在线槽位保持不动。
- 下一次 `repl.eval` / `action.run` 自动在同一 BrowserContext 内重建页面 target（先回到上次 URL）并重新拉起 REPL 运行时；页面重建后重新启用 CDP Fetch 域名策略拦截。
- 常驻模块在恢复会话后先检查当前 URL：若落到登录页（服务端会话过期），用同一会话自动重新登录 1 次；失败或任务执行期间遇到挑战/登录失效仍进入需处理。
- 停止/完成时仍走 `session.close` 销毁 BrowserContext 与池槽位；一次性模拟、隔离写入、旧版常驻与普通会话 API 不调用 park，行为不变。

## Alternatives Considered

- 每批结束关闭整个会话、下批重新登录：能降到同样量级，但每批都要重新走登录闸门，慢且改变“账号持续在线”语义。
- 仅做 GC / `Page.setWebLifecycleState('frozen')`：实测真实页面 renderer 内存只降约 7%，无效。
- 直接用 `--max-old-space-size` 压缩 V8 堆：真实页面内存瓶颈主要是页面整体而非单纯 JS 堆，且可能让页面 OOM；未采用。

## Consequences

- 空闲时只保留共享 Chrome 进程、每会话轻量 BrowserContext 与应用本体；单批峰值页面数等于该批去重账号数。真实目标实测单页面 park 后 renderer private 约从 320 MB 降到共享 about:blank 的 18 MB，REPL 子进程约 37 MB 也随之释放。
- 同一 BrowserContext 的 cookie 与 localStorage 跨 park/resume 保留，sessionStorage 与 REPL 变量不保留；常驻宏为独立脚本，不依赖二者；若目标依赖 sessionStorage 鉴权，恢复时会被登录页 URL 检查捕获并自动重登。
- 池状态可显示 `parked`；诊断与关闭逻辑兼容已 park 会话。
- 依赖浏览器在空闲期不丢失会话 cookie（同一 Chrome 进程内的会话 cookie 保留）；应用重启本来就需要重新登录。

## Verification

- 真实授权账号 + 真实目标只读验证：登录后关闭网页 target，同一 BrowserContext 重开保持登录态（无密码框、cookie 与 localStorage 在），全新 context 会跳转登录页；实际 `runner.park_session` 后 renderer 从 2 → 1（private 341 → 18 MB）、REPL 子进程 1 → 0，下一次 eval 自动恢复且 URL/登录状态保持。
- `packages/execution/browser-core/test/shared-browser.test.mjs`：park/resume 后 cookie/localStorage 保留、sessionStorage 丢失、域名策略仍生效、parked 状态可关闭。
- `packages/execution/worker/test/browser-integration.test.mjs`：`session.park` RPC、池状态 `parked`、`repl.eval`/`action.run` 自动恢复、park 后关闭。
- `packages/execution/worker/test/repl.test.mjs`：`CellRepl.park()` 后重新 execute 得到全新运行时。
- `apps/assistant/tests/test_resident.py`：常驻登录后与批次后 park、会话保持在线、恢复页面为登录页时自动重登并完成任务、结束后清理会话；`test_modules.py` / `test_simulation_api.py` 既有日程模拟与旧版常驻回归保持通过。
