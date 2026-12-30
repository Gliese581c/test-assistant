# apps/assistant

`test-assistant` 的 Python 控制面：本地多用户浏览器操作模拟 MVP，使用 Python 标准库、SQLite 与内嵌 TS Worker；账号 Excel 读取使用 `openpyxl` / `xlrd`；画像不读取文件。

## 启动

在仓库根运行 `pnpm start` 或 `python apps/assistant/run.py`，默认 `http://127.0.0.1:8765`，只允许回环地址。参数：`--port`、`--data-dir`、`--accounts`、`--dwell`、`--max-browsers`、`--allowed-domains`、`--headed`、`--verbose`。根路径 `/` 为轨迹模拟工作台，`/actions` 为动作资产中心，`/audit` 为业务视角运行审计；页面共用 `web/index.html/styles.css/app.js/workbench-v4.js/actions-center.js`（三卡工作台与配置抽屉在 `workbench-v4.js`，动作资产中心在 `actions-center.js`），账号管理在侧栏抽屉，旧 `/console*` 308 → `/` 且旧 `web/console.*` 已删除。标准动作源 `TEST_ASSISTANT_STANDARD_ACTIONS_FILE` 默认 `repo_root.parent/local-data/action-library.json`。源缺失/损坏只记录错误，不阻止启动；画像不读文件，开始只读模拟时随机分配。

## 模块

| 文件 | 职责 |
|---|---|
| `config.py` | 回环、数据目录、Worker/白名单、并发默认与显式标记、账号/dwell、标准动作源路径 |
| `accounts.py` | CSV/TSV/Excel 解析、别名、去重、数字转文本与本地读写；`Account` 不泄露密码 |
| `runner.py` | `OperationRunner`：账号增删、会话打开/登录/关闭、动态并发、目标/批量与原子轨迹、成功底层动作收集；`_run_logged_step` 返回 `stepLogId` |
| `planner.py` / `llm.py` | 只读无步数上限目标规划（每 cell 一原子动作、静态校验、执行反馈）；OpenAI-compatible 配置/探针；忽略旧 `maxSteps` |
| `atomic_actions.py` | 可执行动作无放回抽样与公开脱敏视图 |
| `standard_actions.py` | 标准动作 JSON 校验（schema/taxonomy/唯一键/调用=成功+失败/成功率占比/时间/汇总）与 SHA-256 |
| `simulation.py` | 一次性轨迹模拟：启动时随机画像、G0/P0/P1+P2 只读宏与 166 写入宏目录、模块校验/随机计划/策略暂停、快照报告与一次性审计 |
| `simulation_modules.py` | 功能模块（模块 A/B/C/D）与161只读宏映射（6个待复核按建议归类）、校准集与计数 helper |
| `action_assets.py` / `action_asset_runtime.py` / `script_guard.py` | 动作资产版本化导入/校验/差异/回滚、模块维护、活动运行时与脚本安全 |
| `resident.py` | 常驻活跃：功能模块共享归属、在线待命、30±6min 批次轮转（各模块每批取 N 个账号、轮完自动完成）、冷登录闸门/重试、异常隔离/恢复、快照/审计 |
| `store.py` | SQLite WAL：`runs`/`step_logs`/`browser_actions`、`atomic_actions`、版本化 `standard_action_sets`/`standard_actions`、`action_asset_versions`/活动指针、`sim_*`、常驻表；不物理删除旧标准、旧资产版本或运行动作 |
| `worker_client.py` / `server.py` | stdio JSON-RPC 与通知；本机 API（账号/会话/运行/动作库/轨迹模拟/常驻活跃/报告导出/并发/模型）与静态页 |

## 数据流

目标/批量/原子运行沿用原实现：Worker `browser.*` 通知按 `sessionId → run/step/user` 归属写 `browser_actions`；只有 `exportable=true`（`llm_planner`）且成功的非填写类动作带合法 `atom` 时按载荷 SHA-256 指纹进入 `atomic_actions`。`POST /api/sessions` 同步登录已有账号，失败关闭并脱敏；`POST /api/runs/atomic` 每账号无放回抽样并 `action.run` 重放，失败继续汇总。

**轨迹模拟与常驻**：模块模式下 `SimulationService.start`/`ResidentService.start` 按功能模块校验 `modules`（账号可跨模块、去重账号与并发N合计各≤64、每模块N≤指定人数）；日常每账号单会话合并所属模块宏计划并逐步按模块N限流，按每模块N名额公平调度（合计还受全局槽限制），写入卡仍走旧 `macroIds`/166隔离写入宏与 `confirmWrites`。常驻去重账号在线待命分批：每批各模块各取 N 个账号、间隔 30±6 分钟；同批多模块依次执行已校准宏、连续不重复，模块N只限同时执行；轮完账号池自动完成并关会话；冷登录≤2、瞬态重试1次，认证/挑战耗尽只暂停账号，恢复回批次轮转；启动自动匹配在线槽、结束恢复；与一次性互斥日常/常驻瞬时失败、暂停/停止与旧无modules payload兼容路径保留；写入不自动重试/LLM 自愈；详见 `docs/module-concurrency.md`。

## 标准动作库边界

`Store.import_standard_library` 单事务按 `source_sha256` 幂等导入，完整写新 set 并复核行数后切 active；旧 set 仅置 inactive 保留，失败回滚。标准动作是**不可执行字典**，没有执行绑定、参数 schema、权限/审批/回滚；读取类含导出/计算/校验也不能视为无副作用。同步只读服务器固定路径并需 JSON 请求，旧标准退役/同步不清空 `atomic_actions`。

## API

完整列表见根 [README](../../README.md)。动作资产：`/api/action-assets*`（导入/回滚、模块、字典、样例下载）；详见 [动作资产中心](../../docs/action-assets.md)。轨迹模拟：`GET /api/sim/catalog`、`GET/POST /api/sim/runs`、`GET /api/sim/runs/{id}`、`GET /api/sim/runs/{id}/audit`、`POST .../{id}/pause|resume|stop|skip`、`GET .../{id}/report/export?format=json|csv`、`GET/PUT /api/sim/settings`、`GET/POST/DELETE /api/sim/presets`。常驻：`GET /api/resident/runs`、`GET /api/resident/active`、`GET /api/resident/runs/{id}`、`POST /api/resident/runs`、`POST .../{id}/pause|resume|stop`、`POST .../{id}/accounts/{userId}/resume`、`GET .../{id}/audit`。标准：`GET /api/standard-actions`、`POST /api/standard-actions/sync`。旧控制台前端退场至 `/`；目标探索与标准/可执行动作后端 API 保持兼容，旧脚本 API 404。

## 边界与验证

- 本服务仅供本机授权操作员，无登录鉴权。随机画像结果只用于本次运行展示与聚合报告，不写回账号清单；模拟报告不含姓名/对象 ID/页面内容。运行审计只读接口按任务向业务负责人返回被模拟账号姓名/角色与业务步骤，不含密码、浏览器动作或原始技术载荷；标准动作高频账号/失败原文不进入当前界面。
- 统计/基线来自历史快照与调研工作簿，不代表实时权限、业务覆盖或质量保证；业务基线仅作对照，不能当本次实测。
- 轨迹模拟启用 G0/P0/P1 50 + P2 111 长尾只读宏；P2 为模块级路由探查（未逐条核对后台方法）；166 写入类仅在本机 `/write-lab` 合成对象实验室经 confirmWrites 执行并回读，不写真实目标系统；只读宏定位/未知失败可由 LLM 做一次只读自愈（每宏每轮）；常驻只用已校准 G0/P0/P1 50 宏、最多 64 账号；详见 [模拟安全、写入实验与自愈](../../docs/simulation-safety.md)。仍未实现：独立对象池/参数挖掘、容量基线实测/Worker CPU/RSS 看门狗、真实业务写入/导出/副作用、计划运行；真实目标系统 仅只读验证。
- `CellRepl` 运行于受限子进程（Node permission、堆/输出上限、超时/取消终止并重建），非强敌意沙箱；验证码/MFA 仅基于错误文本识别；现有登录/导出/并发/模型等后端 API 保留。
- 设计依据：工作区 `local-data/simulation-design.md`；长期影响见 `local-data/action-impact-notes.md`。
