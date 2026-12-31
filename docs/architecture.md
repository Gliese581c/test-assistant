# 架构地图

当前交付是**本地多用户浏览器操作模拟 MVP**：顶部导航为**轨迹模拟 `/`**（三卡：日常 161 宏(P2 可开关)/常驻 G0-P1 50 宏/隔离写入仅 `/write-lab` 合成对象）、**动作资产中心 `/actions`**（宏目录/标准动作字典/功能模块/导入与版本）与**运行审计 `/audit`**（轨迹模拟+常驻任务→账号→业务步骤/活动）。目标探索隐藏、旧 `/console*` 308 → `/`；规划/标准/可执行 API 与历史数据保留。每账号独立 BrowserContext、随机停留、双层日志、并发可调；写入/副作用不绑定真实系统。

## 运行时

```text
本机浏览器 ──HTTP──▶ Python 控制面 apps/assistant
                      ├─ accounts.py         Excel/CSV/TSV 账号解析与本地读写
                      ├─ standard_actions.py 标准动作 JSON 校验与来源指纹
                      ├─ simulation.py       启动时随机画像/G0-P0 业务宏节律/暂停/报告/审计聚合
                      ├─ resident.py        常驻活跃调度（功能模块/30±6min 批次/每模块 N/登录闸门/在线槽恢复）
                      ├─ runner.py           账号/登录/会话/动态并发/目标与原子轨迹/动作收集
                      ├─ planner.py / llm.py 只读 LLM 规划（无步数上限）与 Gateway 配置/探针
                      ├─ atomic_actions.py   可执行动作抽样与公开脱敏视图
                      ├─ store.py            SQLite：运行/双层日志/atomic/版本化标准库/sim_*
                      ├─ server.py           本机 API、静态页（/ 轨迹模拟、/actions 动作库、/audit 运行审计）
                      └─ worker_client.py    stdio JSON-RPC 与 browser.action 通知
                                │
                                ▼
                  TS Worker packages/execution/worker
                      ├─ BrowserPool    默认 2 槽（1–64），setMaxSessions 热更新
                      ├─ WorkerService  会话绑定/dwell/repl.eval/action.run 重放与页面恢复
                      ├─ CellRepl       持久 TypeScript REPL
                      ├─ browser-helpers 语义动作、脱敏、atom、evaluate 软失败、clickText、dwell
                      └─ dwell.ts       uniform/lognormal 抽样
                                │
                                ▼
                  内嵌 execution/browser-core（CDP/导航/求值/AX/域策略）
```

## 数据流

1. 账号由账号抽屉维护；运行按配置自动登录，失败关闭并脱敏；`login off` 只打开未登录会话；会话 API 保留。
2. 目标/批量运行（界面隐藏，仅 API）由 `LlmPlanner` 无步数上限规划只读 REPL；`browser.action` 按服务端 `sessionId→run/step/user` 归属写 `browser_actions`，不信任通知自报身份。仅 `exportable=true`（llm_planner）且成功的非填写类动作带合法 `atom` 时，按规范化载荷 SHA-256 指纹写 `atomic_actions`。
3. `POST /api/runs/atomic` 每账号无放回抽可执行动作并打乱，`action.run` 逐动作重放；失败留痕但继续，首错汇总 `failed`；重放仅恢复记录 `pageUrl`，不恢复前序点击/展开/筛选状态。
4. **一次性轨迹模拟**：`POST /api/sim/runs` 只使用已授权账号，不读取画像文件；启动时按 seed 为本次参与账号随机分配 5 类画像，一次运行内固定。可按模块指定可重叠的 `userIds`，或按 `userCount` 无放回抽账号（全量需 `confirmAll`；同 seed 可复现）；`macroIds` 可限定卡片可用宏（至少 1；日常卡最多 161 个只读宏，写入卡限 166 个隔离写入宏且需 `confirmWrites:true`）。仅选中账号建 backing `runs`；`SimulationService` 用 `min(maxBrowsers,档位上限,人数)` 个线程调 `_run_logged_step` 执行模板宏（`meta.source=simulation`、`exportable=false`），不调 LLM、不写 atomic 池；节拍由档位/画像/seed 等决定；瞬时只读错误按策略重试/熔断，策略/预设落 `sim_settings`/`sim_presets`；写入不自动重试/自愈。
5. 控制与常驻：一次性 `pause/resume/stop` 在动作边界停在途/继续/收尾释放会话（人工验证暂停需 `confirmed:true`），验证码/MFA 先标 `waiting_manual` 再全局暂停，`skip` 跳过阻塞账号。常驻按批按需登录（并发 N 限登录账号与执行宏；仅本批账号登录，任务完成后续在线至下批开始前退出登录）；每批每模块 N 个账号、间隔 30±6 分钟；同批多模块依次各 1 宏、不连续重复；轮完自动完成并释放会话、恢复在线槽；冷登录闸门≤2、瞬态重试1次；瞬时失败只记当轮，认证/挑战耗尽才暂停，恢复后回轮转；与一次性互斥，暂停保留会话与倒计时，停止/关闭释放；细节见 [模块规则](module-concurrency.md)。审计合并 `/api/sim/runs` 与 `/api/resident/runs` 并支持类型筛选；`sim_*` 与 backing `runs`/`step_logs`/`browser_actions` 同步写入。
6. 标准库启动/`POST /api/standard-actions/sync`：`standard_actions.py` 严格校验 JSON，`import_standard_library` 在单事务中导入完整新 set、复核行数并切 active；旧版本仅 inactive 保留；不删除 `atomic_actions`。`GET /api/standard-actions` 只读活动版本，支持 q/nature/type/module/limit/offset、facets 与 syncError。

## 目录与职责

| 路径 | 职责 |
|---|---|
| `apps/assistant/src/test_assistant/config.py` | 回环、数据目录、Worker/白名单、并发默认/显式标记、账号/登录/dwell、标准动作源路径（env 可覆盖） |
| `apps/assistant/src/test_assistant/accounts.py` | CSV/TSV/Excel 解析、别名、去重与本地读写（密码不公开） |
| `apps/assistant/src/test_assistant/simulation.py` | 启动时随机画像/指定账号、G0/P0/P1+P2 只读宏、写入宏目录、模板/策略/并发与暂停、快照与 JSON/CSV 报告、一次性审计聚合 |
| `apps/assistant/src/test_assistant/resident.py` | 常驻活跃：按功能模块按批次登录、30±6min 分批轮转（每模块各取 N 个账号、轮完自动结束）、并发 N 限登录与执行宏、冷登录闸门/重试、挑战隔离、在线槽恢复、快照与审计 |
| `apps/assistant/src/test_assistant/runner.py` | 账号/登录/会话/动态并发、目标/批量/原子轨迹、`_run_logged_step`、通知与日志归属 |
| `apps/assistant/src/test_assistant/planner.py` / `llm.py` | 只读规划静态校验/提示/无步数预算；Gateway、本地配置与探针；忽略旧 `maxSteps` |
| `apps/assistant/src/test_assistant/atomic_actions.py` | 可执行动作无放回抽样与公开视图 |
| `apps/assistant/src/test_assistant/standard_actions.py` | 标准动作 JSON 加载与严格校验、SHA-256 |
| `apps/assistant/src/test_assistant/action_assets.py` / `action_asset_runtime.py` / `script_guard.py` | 版本化动作资产、导入校验/差异/回滚、模块维护、活动运行时与脚本安全；见 [动作资产中心](action-assets.md) |
| `apps/assistant/src/test_assistant/store.py` | `runs`/`step_logs`/`browser_actions`/`atomic_actions`、版本化标准表、`action_asset_versions`/活动指针、`sim_*`、常驻表 |
| `apps/assistant/src/test_assistant/server.py` | 本机 API：账号/会话/运行/标准/可执行动作/模型/并发 + `/api/sim/*`、`/api/resident/*`（启动/暂停/继续/停止/恢复账号/审计）；静态路由 `/`、`/actions`、`/audit`、`/write-lab` |
| `apps/assistant/src/test_assistant/web/` | `index.html/styles.css/app.js/workbench-v4.js/actions-center.js`：三卡工作台与配置抽屉、动作资产中心（四页签/导入向导/版本）、运行审计 |
| `packages/execution/worker/src/` | Worker 池/会话/dwell/action.run、CellRepl、browser helpers、浏览器瘦内核 |
| `scripts/`、`apps/assistant/tests/`、`packages/execution/*/test/` | 文档门禁与验证 |

## 数据模型与边界

- **轨迹模拟（`sim_*`）**：`sim_runs` 存场景/强度/人数/seed/status/config（含 `macroIds`/`accountSource`，模块模式另有 `modules`）；`sim_run_users` 存账号/分层/模块/backing run/状态/计数；`sim_run_steps` 存宏/步骤/状态/耗时/失败分类等详情；`sim_settings`/`sim_presets` 存策略与自定义场景。报告仅聚合；审计按任务展示账号姓名/角色与业务步骤（不返回密码/浏览器动作/原始载荷）。日常卡 161 只读宏（G0/P0/P1 50 + P2 111；P2 未逐条核对后台方法）；常驻只用 G0/P0/P1 已校准 50 宏；隔离写入仅本机 `/write-lab` 合成对象、需 `confirmWrites`、不自动重试/LLM 自愈。
- **常驻活跃（`resident_*`）**：`resident_runs` 存标题/状态/起止/config（模块配置/摘要、账号来源、dailyRunId、池大小、并发槽原值与临时提升、随机种子、间隔、schedulingMode/batchSize）；`resident_accounts` 存账号/画像层/模块/backing run/状态/下一批开始时间/最近宏与结果/累计成功失败；`resident_activities` 存每轮活动（随机宏、起止时间、耗时、状态、失败原因、detail 含 batchSeq）。一次启动对应一个“常驻活跃”审计任务（轮完自动完成或手动停止），结束后保留历史。
- **标准动作**：420 条业务方法字典，版本化软退役；`ACT-xxxx` 按调用量排序。标准不可执行，无参数契约/回滚，写删/副作用/导出均不能据此运行。
- **动作资产版本**：`action_asset_versions` 存 `builtin`/`import`/`rollback` 快照，活动指针决定运行时；详见 [动作资产中心](action-assets.md)。
- **可执行动作**：仅 LLM 目标运行成功的非填写类只读动作；公开 API 不返回载荷；同步标准/旧版本退役不清空；旧 provisional 标准不再显示，但可执行池/历史 `atomId` 保留。
- **双层日志**：`step_logs` 业务步骤；`browser_actions` 语义动作（不含 fill 值/evaluate 表达式/text 返回/按键）；dwell 记录种子与采样；模拟步骤 `detail.source=simulation`，浏览器动作日志用于报告计数。
- **安全/隐私/限制**：只监听回环、无鉴权；高频账号/失败原文不进入日志/报告，随机画像只在本次运行记录与聚合报告；挑战识别仅基于错误文本；业务宏不点击写/删/导出/下发；一次性重试仅瞬时只读错误，验证码/定位失败不重试，熔断停用该宏后续；常驻活动会话失效/挑战隔离需人工恢复；166 写入仅经 `confirmWrites` 在本机 `/write-lab` 合成对象执行回读，不写真实目标系统；一次性只读未知失败可由 LLM 只读自愈；真实目标系统 常驻容量/写入待验证；并发受全局并发槽/模块 N 限制；CellRepl 受限子进程非强敌意沙箱，Worker 无 CPU/RSS 看门狗。
- 影响评估见工作区 `local-data/action-impact-notes.md`；模拟设计见 `local-data/simulation-design.md`。
