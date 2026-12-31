# @test-assistant/execution-worker

`test-assistant` 的 TypeScript 浏览器执行服务：Python 控制面经 stdio NDJSON JSON-RPC 调用，负责用户绑定会话、持久 REPL、随机停留与浏览器动作日志。

## 已实现

- `src/main.ts`：JSON 行请求/响应；另发出无 `id` 的 `{"method":"browser.action","params":{...}}` 通知，stdout 只写协议 JSON，诊断走 stderr。
- `src/pool/browser-pool.ts`：通用槽位池，默认 2（`TEST_ASSISTANT_MAX_BROWSERS`，1–64 由 Python 校验），FIFO、失败释放、幂等关闭；`setMaxSessions(limit)` 热更新：提高唤醒等待者，降低不关闭活跃会话，释放到低于新上限后继续放行。
- `src/pool/worker-service.ts`：`pool.setMaxSessions` 校验 1–64 并返回状态；`captureAtoms` 收集非填写类成功动作的内部重放载荷；`action.run` 执行原子动作，必要时恢复页面等待正文，失败返回 `{ok:false,error}`；`session.open` 可选 `userId`/`role`/`dwell`/`dwellSeed`；同一 `userId` 同时仅一个会话（`USER_ALREADY_OPEN`），回显 `userId/role/dwell`。默认共享无头 Chrome，每会话独立 BrowserContext、artifactDir、CellRepl；`TEST_ASSISTANT_HEADLESS=0` 用可见 Chrome。`session.park` 保留上下文/登录态、释放页面与 REPL；`repl.eval`/`action.run` 自动恢复（REPL 变量不保留）；池状态标 `parked:true`。
- `src/repl/dwell.ts`：`uniform`（minMs/maxMs）与 `lognormal`（medianMs/sigma/minMs/maxMs）策略校验、mulberry32 种子抽样，输出 `{ms,seed,sampleIndex,distribution}`；无效参数报 `INVALID_PARAMS`。
- `src/repl/browser-helpers.ts`：`goto/evaluate/title/url/text/click/hover/dblclick/press/select/fill/waitFor/waitForSelector/screenshot/ax/observe/sleep/dwell`。每个语义动作经 `onAction` 产出 `{ts,action,target,ok,durationMs,detail?}`；成功动作（不含 `fill/select/press`）在 `captureAtoms` 开启时另带内部 `atom`（类型、参数、动作前 `pageUrl`），公开 detail 脱敏；`evaluate` 抛错返回 `null`；`clickText` 支持下拉触发器等控件，遮挡时尝试其他点位，菜单晚渲染重试约 1.65 秒。URL 去凭据/查询/片段；`fill` 记值长度、`evaluate` 记表达式长度、`text` 记结果长度、`press` 不记按键、`select` 记长度。交互动作（`goto/click/dblclick/hover/fill/select/press`）成功后按 dwell 策略抽样等待并记 `dwell`；也可显式 `browser.dwell(label?)`，未配置抛错。
- `src/kernel/session-kernel.ts`：内嵌瘦内核会话适配；browser-core 提供 Chrome 探测/共享 BrowserContext/CDP/导航/求值/AX/截图/域策略。

## JSON-RPC

请求 `{id,method,params}` → `{id,ok:true,result}` 或 `{id,ok:false,error:{code,message}}`。错误码含 `INVALID_REQUEST`、`METHOD_NOT_FOUND`、`INVALID_PARAMS`、`SESSION_NOT_FOUND`、`USER_ALREADY_OPEN`、`POOL_CLOSED`、`INTERNAL_ERROR`。

- `ping`、`pool.status`（会话视图可含 `userId/role/url/parked`）、`pool.setMaxSessions {maxSessions}`（1–64 整数，立即生效并返回状态）。
- `session.open {policy?,userId?,role?,dwell?,dwellSeed?}` → `{sessionId,headless,artifactDir,userId?,role?,dwell?}`；`dwell` 回显策略与 seed。
- `session.park {sessionId}` → `{parked:true}`：保留上下文/登录态，释放页面与 REPL；仍占池槽，`close`/`shutdown` 才销毁。
- `session.close {sessionId}`、`shutdown`。
- `repl.eval {sessionId,code,reset?}` → `CellResult`（已 park 先自动恢复）；`repl.cancel {sessionId,reason?}`。
- `action.run {sessionId,action}` → `{ok:true}`/`{ok:false,error}`；`action` 为 `browser.action` 成功动作的 `atom` 载荷。支持 goto/evaluate/title/url/text/click/clickText/hover/dblclick/waitFor/waitForSelector/screenshot/ax/observe/sleep；非 goto/sleep 动作若 `pageUrl` 与当前 URL 不同会先静默导航回该页，再经 `browser.*` 执行并写日志；已 park 先自动恢复。

## 边界

- 共享一个 Chrome 进程、每用户一个 BrowserContext；不是进程级隔离，不持久化用户 profile。
- CellRepl 运行于受限子进程（Node permission、堆/输出上限、超时/取消终止并重建），非强敌意沙箱；Worker 无 CPU/RSS 看门狗。
- 截图 helper 仍写 PNG 到会话 artifact 目录，但没有证据入库/报告功能。
- 仅授权测试环境与可信脚本使用；不做目标站点自动登录、验证码绕过、文件上传下载或 CUA。
