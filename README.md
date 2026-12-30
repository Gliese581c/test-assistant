# 用户操作模拟 MVP（目录名沿用 test-assistant）

本地多用户浏览器操作模拟平台：**一个账号 = 一个独立浏览器会话**；支持三卡轨迹模拟工作台（日常只读活跃 / 常驻活跃 / 隔离写入实验·仅本机 `/write-lab` 合成对象）、动作资产中心、业务视角运行审计、账号管理、运行时并发配置与双层日志。顶部导航为 轨迹模拟 `/`、动作库 `/actions`、运行审计 `/audit`；目标探索隐藏，旧 `/console` 退场（目标规划等后端 API/数据保留）。

> 范围：用户级浏览器隔离、可复现随机停留、双层日志、只读轨迹探查/随机轨迹、只读 LLM 规划、版本化标准动作字典。旧测试/报告、证据库、工作流、手动脚本及旧 provisional 标准已退役。

## 快速开始

前置 Node.js ≥ 24、pnpm 11、Python ≥ 3.11、Chrome/Edge；Excel 需 `openpyxl`（`.xlsx`）与 `xlrd`（`.xls`）。

```sh
pnpm install
pnpm start
```

默认 `http://127.0.0.1:8765`；数据在 `.test-assistant/`（已忽略）：`operations.sqlite`、`accounts.local.tsv`、`runtime.local.json`、`artifacts/`。参数：`--port`、`--data-dir`、`--max-browsers`（默认 2，1–64）、`--target-url`（默认 目标系统）、`--allowed-domains`、`--accounts`、`--dwell`、`--login`、`--headed`。标准动作库可用 `TEST_ASSISTANT_STANDARD_ACTIONS_FILE` 指定，默认读父目录 `local-data/action-library.json`；画像不读文件，启动时随机分配。目标地址与允许域名可在页头配置并保存到 `config.local.json`，显式参数/环境变量优先。

## 1. 账号与登录

每账号一行，首行表头；必须 `角色` + `账号`，可选 `姓名`、`密码`（识别中英文别名）。侧栏“管理账号”打开抽屉：查看、添加、上传 `.xlsx`/`.xls`/`.csv`/`.tsv`（≤5 MB、≤5000 行）批量导入、删除空闲账号；导入替换当前清单前需确认，启动前也可放到 `--accounts` 文件。有运行中任务时删除会被拒绝（409）。密码只在本机账号文件，不进 API/日志/错误；抽屉不提供手动开关会话。

**自动登录（默认开启）**：账号有密码且启用 `login` 时，打开即同步登录并复用会话，失败关闭且脱敏；首次运行自动登录。无密码或 `login off` 只开未登录会话（`loggedIn:false`）；选择器可用 `--login`/`TEST_ASSISTANT_LOGIN` 覆盖；`fill` 只记长度。

## 2. 会话与并发浏览器数量

Worker 每账号独立 BrowserContext（Cookie/本地存储/缓存隔离）与 `CellRepl`，同一用户仅一个会话，共享一个 Chrome 进程。默认并发上限 2，可用 `--max-browsers`/`TEST_ASSISTANT_MAX_BROWSERS` 或侧栏“并发槽 · 调整”调为 1–64，立即同步 Worker 池、运行时配置与 `runtime.local.json`（优先级：显式参数 > 保存值 > 默认 2）；调低不关闭已有会话，新会话等待。

## 3. 随机停留分布

默认 `{"type":"uniform","minMs":800,"maxMs":2500}`；`--dwell`/`TEST_ASSISTANT_DWELL` 可传 JSON 或 `off`。`lognormal` 要求 0<sigma≤5、`minMs ≤ medianMs ≤ maxMs`。每会话独立种子；交互动作成功后抽样并记录 `dwell` 详情；也可显式 `await browser.dwell("阅读页面")`。

## 4. 轨迹模拟工作台（三卡）

- **日常只读活跃**：一次性，默认 32/标准；按功能模块（4 个模块共 161 只读宏，含 6 个待复核，P2 可开关）配置账号与并发；同一账号可加入多个模块，账号池去重≤64；并发 N 只限同时执行（账号可多于 N），N 合计≤64；单会话按所属模块执行宏计划；步数从模块宏随机抽取后只读访问 目标系统，不提交/导出/修改/LLM。
- **常驻活跃**：只用已校准 G0/P0/P1 共 50 宏（每模块≥2 宏，P2 不参与）；池 1–64/默认 15，沿用最近日常样本（锁账号/模块归属）或自定义。同一账号可加入多个模块且单会话在线待命，模块 N 合计≤64；按批次轮转：每批各模块各取 N 个账号、批次开始间隔 30±6 分钟、同批多模块账号依次执行各宏、连续不重复，账号池轮完一遍自动完成。启动自动匹配在线槽（≤64），结束恢复；冷登录闸门≤2、瞬态重试≤1 次；认证/挑战失败或耗尽只暂停该账号，恢复后回批次轮转。与一次性互斥；暂停保留会话，停止/关闭关闭会话且不自启。
- **隔离写入实验**：仅本机 `/write-lab` 合成对象，166 个隔离写入宏分 5 类，需先选择写入宏与账号（无默认预填）；选中后护栏/侧栏/控制条切琥珀隔离写入态，点击“开始写入实验”先显示运行前确认（默认取消、Esc 取消、确认后才建会话）。不连真实目标系统、不自动重试/LLM 自愈，每步回读并写真实双层日志。
- **策略与报告**：高级设置保留策略/预设；一次性瞬时只读错误按策略重试（≤2）、同宏熔断、验证码/MFA 暂停；每宏写双层日志。报告含覆盖/间隔/并发/成功率/重试/熔断/模板，支持 JSON/CSV 导出；详见 [功能模块并发](docs/module-concurrency.md)。

## 5. 动作库与运行审计

- **动作资产中心 `/actions`**：宏目录（只读宏，内置 G0/P0/P1+P2 共 161 个）、标准动作字典、功能模块、导入与版本四页签；支持四步导入向导（选择 `.zip` → 校验 → 差异预览 → 应用/回滚）、默认按包完全还原与次要合并更新、模块维护、版本恢复；运行中禁用导入/恢复；首次启动建立内置版本，导入后无需重启即更新 `catalog`/工作台。详见 [动作资产中心](docs/action-assets.md)。
- **运行审计 `/audit`**：展示轨迹模拟与常驻活跃任务（写入实验属于轨迹模拟任务），支持类型（全部/轨迹模拟/常驻活跃）、状态、场景、时间筛选与每 20 条加载更多。一次常驻启动 = 一个“常驻活跃”任务（账号池轮完自动完成或手动停止）；详情按任务概览 → 参与账号（状态、累计活动、最近时间、需处理）→ 账号活动时间线（实际时间、随机宏、状态、耗时、失败原因）。不显示浏览器动作或技术参数；结束后保留历史；支持手动刷新与进行中自动刷新。
- **旧入口退场**：`/console*` 统一 308 跳回 `/`，旧控制台静态文件已删除；目标探索界面隐藏，`/api/runs`、`/api/standard-actions`、`/api/atomic-actions` 等后端 API 与历史数据保留。
## Web API

| 方法与路径 | 作用 |
|---|---|
| `GET /api/accounts` · `POST /api/accounts` · `DELETE /api/accounts/{userId}` · `PUT /api/accounts` · `POST /api/accounts/import` | 账号清单、单条增删、粘贴/Excel 上传（≤5 MB） |
| `GET/POST /api/sessions` · `DELETE /api/sessions/{userId}` | 查看、打开并登录/复用、关闭账号会话 |
| `POST /api/runs {userId,title,goal}` · `POST /api/runs/batch {userIds,title,goal}` | 单账号 / 批量只读目标规划（无步数上限） |
| `GET /api/runs` · `GET /api/runs/{runId}` · `GET /api/actions?userId=` | 运行列表、运行详情与两层日志、用户动作日志 |
| `GET /api/standard-actions?q=&nature=&type=&module=&limit=&offset=` | 标准动作库（元数据、facets、分页筛选；`limit` 1–200） |
| `POST /api/standard-actions/sync` | 从服务器配置的固定 JSON 路径校验并同步标准动作库（新版本校验失败不切换） |
| `GET/POST/PUT/DELETE /api/action-assets*` | 版本化动作资产：导入校验/差异/应用/回滚、模块维护、字典与样例下载；详见 [动作资产中心](docs/action-assets.md) |
| `GET /api/atomic-actions?limit=` · `DELETE /api/atomic-actions/{id}` · `POST /api/runs/atomic` | 可执行动作列表/移出、随机组合并运行只读轨迹 |
| `GET /api/sim/catalog` · `GET /api/sim/runs` · `GET /api/sim/runs/{id}` · `GET /api/sim/runs/{id}/report/export?format=json\|csv` | 轨迹模拟场景/宏目录、账号资格与启动时随机画像、运行快照与报告导出 |
| `GET /api/sim/runs/{id}/audit` | 只读运行审计：任务概览、参与账号姓名/角色与业务步骤（不含浏览器动作） |
| `POST /api/sim/runs {scenarioId,intensity,userCount\|userIds,macroIds?,seed?,confirmAll?,confirmWrites?}` · `POST /api/sim/runs/{id}/pause\|resume\|stop\|skip` | 启动一次性只读/隔离写入场景（全量需 confirmAll；写入仅 /write-lab 且需 confirmWrites）；暂停/继续/停止/处理人工验证暂停 |
| `GET /api/resident/runs` · `/active` · `/{id}` · `/{id}/audit`；`POST /api/resident/runs` · `/{id}/{pause\|resume\|stop}` · `/{id}/accounts/{userId}/resume` | 常驻任务列表/当前快照/只读审计；启动（`accountSource` 为 daily-sample/random/specified，可带 `count`/`userIds`/`dailyRunId`/`macroIds`/`seed`）、暂停/继续/停止与确认恢复账号 |
| `PUT /api/settings/runtime {maxBrowsers}` · `GET/PUT /api/settings/llm` · `POST /api/settings/llm/test` | 并发 1–64、模型配置（Key 只写不回显）/探针；`maxSteps` 已移除并忽略旧值 |
| `GET /api/health` | Worker 健康检查与会话池状态 |

## 6. LLM 目标规划（界面隐藏，仅保留后端 API）

目标探索界面已隐藏，规划 API/历史数据保留但无默认入口。`POST /api/runs` 接受 `{userId,title,goal}`：Runner 打开账号会话并调用 `LlmPlanner`，模型返回只读 REPL 或 finish；**无步数预算或默认上限**。配置来自 `config.local.json` 或 `TEST_ASSISTANT_LLM_*`，也可在模型弹层保存 Base URL/Model/API Key 并测试连接；环境变量优先，Key 只写不回显；无硬上限需人工监督/停止。

只读边界（纵深防护，非正式沙箱）：提示词禁止保存/提交/创建/删除/修改/审核/导出、fetch/XHR、直接 API 与修改 DOM/Cookie/存储；`validate_readonly_cell` 拦截宿主/网络 API 与写 DOM/点击/赋值；`fill` 仅搜索/筛选框，`press` 仅紧接 fill 的 Enter；`clickText` 拦截写操作词。仍需最小权限账号与人工监督。

## 已移除与已知限制

- 无通用工作流/版本编排、证据库、测试报告或 CUA；手动脚本入口、动作脚本表/API 已移除。不得把标准动作历史方法名当可执行接口，更不得据此写/删/导出/下发/投料。真实目标系统 仅做登录/只读验证，未写/删业务数据；删除测试仅限本地自建对象/可执行动作移出。
- 标准动作统计是 2026-07-13—2026-12-21 历史快照，不是实时权限/能力排名；含低频/零成功/许可未标记及名册外/测试账号。性质由日志语义判定、未审计服务端源码，成功不代表无副作用，失败不代表无部分写入。
- 可执行重放只恢复页面 URL，不能恢复前序点击/展开/筛选状态；部分 `evaluate` 乱序重放可能返回空或失败，可先单独“运行”验证；失败继续后续动作并汇总为 `failed`。旧标准版本保留在 SQLite 中仅作审计/回滚，不显示于活动标准库。
- 日常卡启用 G0/P0/P1 50 + P2 111 只读宏（P2 为模块级路由探查，未逐条核对后台 controller/method）；常驻只用 G0/P0/P1 已校准 50 宏，最多 64 账号；166 写入宏仅在本机 `/write-lab` 合成对象实验室经 `confirmWrites` 执行并回读，不操作真实目标系统；一次性只读宏定位/未知失败可按策略由 LLM 做只读修复（常驻写入不自动 LLM 自愈）；真实目标系统 常驻容量/并发压力与真实业务写入待验证。详见 [模拟安全、写入实验与自愈](docs/simulation-safety.md)。
- `CellRepl` 在受限子进程（Node permission 模型、堆/输出上限）运行，超时/取消终止并重建；Worker 无 CPU/RSS 看门狗；未实现文件上传下载、iframe/shadow DOM、弹窗/新标签页；常驻的登录失效自动登录一次/验证码只暂停账号基于错误文本与现有登录流程，真实 MFA/第三方挑战与长期容量需在授权环境验证。
- 更多职责：[apps/assistant/README.md](apps/assistant/README.md)、[packages/execution/worker/README.md](packages/execution/worker/README.md)、[docs/architecture.md](docs/architecture.md)；工作区 `local-data/action-impact-notes.md` 记录长期影响与维护建议。
