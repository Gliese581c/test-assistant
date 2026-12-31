# 功能模块并发与常驻轮播

当前工作台的日常只读活跃、常驻活跃按通用功能模块目录的功能模块下拉（`moduleKey` 字典）组织宏、账号与并发；隔离写入实验 `/write-lab` 不参与模块配置。

> 下表为**内置初始版本**的模块与宏数据；导入动作数据包后，模块目录、归属、校准/待复核标记与常驻可用宏以活动资产版本为准（见 [动作资产中心](action-assets.md)），账号归属与运行前并发配置规则不变。

## 模块与宏归属

| 功能模块（页面原名） | 模块码 | 日常只读（全部） | 常驻已校准 G0/P0/P1 |
|---|---|---:|---:|
| 模块 A | `module_a` | 44 | 16 |
| 模块 B | `module_b` | 27 | 8 |
| 模块 C | `module_c` | 16 | 5 |
| 模块 D | `module_d` | 74 | 21 |
| 合计 | | 161 | 50 |

- 155 个宏由动作库历史 `license_packages` 与功能模块目录聚合明细确认；6 个未映射宏按建议归类并在界面标「待复核」：模块 A 2（ACT-0034 P1、ACT-0182 P2），模块 D 4（ACT-0104、ACT-0274、ACT-0091、ACT-0153，均 P2）。
- 内置版本数据源：工作区 `local-data/module-catalog.json`；静态映射在 `apps/assistant/src/test_assistant/simulation_modules.py`（`LICENSE_MODULES`/`MACRO_MODULE`/`CALIBRATED_MACRO_IDS` 与 helper）；导入后由活动资产运行时接管。
- `GET /api/sim/catalog` 新增顶层 `modules[]`（`id/name/order/macroIds/calibratedMacroIds/reviewMacroIds`）与 `moduleLimits={maxAccounts:64,maxConcurrencyTotal:64}`；`macros.enabled[]` 附 `licenseModuleId/licenseModule/moduleReview`。`GET /api/accounts` 每项附 `eligible`。

## 配置模型与约束

- 日常/常驻各自按模块保存 `{moduleId, macroIds[], userIds[], concurrency}`；同一账号可加入多个模块；账号池按去重账号≤64；每模块并发 N 为 1..len(userIds)，各模块 N 合计≤64。
- 配置抽屉每模块显示「账号人数」步进器/数字输入：增大时从可模拟账号池按顺序自动补齐（可复用其他模块账号，按去重账号≤64），减小时移除末尾账号并自动将并发 N 钳制到不超过人数；0 人表示该模块不启用且不进入请求。仍保留「指定账号 ›」手工精确选择，人数始终等于 userIds 长度；日常/常驻卡片与控制条的账号人数、并发合计可点击进入模块设置。详情抽屉/运行面板展示模块明细。
- 展开某模块的「指定账号 · 模块名」面板后，搜索框右侧提供「上传 Excel」「粘贴名单」批量选人：按账号或姓名识别（账号优先，姓名需唯一匹配；重名/未找到只计数），不可用账号跳过；其他模块已选账号仍可复用；仅替换本模块草稿选择并把并发 N 钳制到不超过人数，支持撤销最近一次批量选择；点「应用配置」才生效，不修改授权账号清单或其他模块。
- `POST /api/accounts/match` 为只读匹配接口：文件请求 `{filename, contentBase64}`（.xlsx/.xls/.csv/.tsv，≤5 MB）或粘贴请求 `{content}`（≤5 MB），返回 `{matchedUserIds, matchedCount, rowCount, duplicateCount, ambiguousCount, missingCount}`，不返回密码、不改账号文件。
- 日常允许四个模块的全部只读宏（含 P2）；`POST /api/sim/runs`（`scenarioId=daily-readonly`）新增 `modules` payload，若带 `modules` 则按契约校验；同一账号只建一个参与者与一个浏览器会话，合并其所属模块的宏计划（每模块按强度档随机抽取）；执行时每个宏步骤按实际所属模块的 N 信号量限并发，保留模板/停留/熔断/重试/暂停逻辑；兼容无 `modules` 的旧 payload。
- 常驻只用已校准 G0/P0/P1 50 宏；每个启用模块至少 2 个已校准宏；`POST /api/resident/runs` 自定义模式传 `modules`，沿用日常样本传 `{accountSource:"daily-sample",dailyRunId?,modules:[{moduleId,macroIds,concurrency}]}`，账号与模块归属（可跨模块重叠）由后端从最近完成日常样本锁定，去重账号>64 或账号失效拒绝（单账号单会话）。
- 常驻旧无 `modules` payload 保留兼容路径；新前端始终使用模块 payload。

## 调度语义

### 日常只读活跃
- 每模块并发 N 用逐步信号量限制同时执行该模块宏的账号数；账号可跨模块复用，同一账号单会话执行合并后的模块计划；去重账号与各模块 N 合计均≤64。
- 模块感知调度：账号按首个所属模块进入准入队列，槽在主模块间公平轮转，避免一个模块占满线程；执行合并计划时每个宏步骤再获取实际所属模块的 N 信号量。
- 冷登录使用独立 `BoundedSemaphore(2)`，只包住新账号会话打开与登录，不占用模块活动并发；仅对白名单瞬态超时（`Page.loadEventFired: timeout`、`Page.readyState:`、`LOGIN_FORM_NOT_READY:`、CDP 临时断开/明确网络超时）在释放闸门后等待 2–5 秒重试 1 次（总尝试 2 次，重新开干净会话）；认证、验证码/权限、填表/提交失败不重试；重试期间不标 `failed`，耗尽才标失败。
- `stop`/暂停在登录准入前后和宏执行前检查：停止后不会发起新登录或新宏；暂停期间完成在途宏后，等待中的账号不会启动新的宏（可能已准入并完成冷登录，但不产生活动）。

### 常驻活跃
- 每个去重账号在常驻账号池中注册，可属于多个模块；**模块并发 N 同时限制同时登录的账号数与同时执行的宏数**：`BoundedSemaphore(N)` 限制同时执行的宏，每批每个模块按自己的账号列表与轮转游标最多选 N 个账号，因此同一模块同时登录的账号数不超过 N；账号不提前登录、不跨批次长期在线。每批只登录本批被选中的账号，任务完成后保持在线至下一批开始前；下一批开始前先释放上一批仍在线账号的会话（退出登录）并置为等待，再登录本批账号；同一账号同批被多模块选中只登录一次。启动时常驻在线槽自动抬升到 `max(原设置, 去重账号池大小)`（≤64；各模块 N 合计≤64），完成/停止/失败恢复原值；侧栏常驻运行中显示自动匹配。停止/完成时关闭全部会话。
- **批次调度**：账号池轮完一整遍后任务自动结束。每批开始时按配置顺序对每个启用模块，用该模块自己的账号列表与轮转游标各取 N 个账号（N 即该模块 concurrency，合计即批次账号数；批次开始时按需登录）；同一账号属于多个模块且同批被多个模块选中时，在同一批次内依次执行各模块的 1 个已校准宏；每次宏从当前模块的已校准宏中随机选 1 个，同一账号连续两次不重复同一宏。未被本批选中的账号不登录；上一批账号保持在线至下一批开始前退出登录。
- **批次节律**：启动后随机 0–60 秒错峰开始第 1 批并只登录本批账号；之后按**批次开始时间**间隔独立均匀随机 24–36 分钟（30±6 分钟）开下一批；若上一批超过间隔仍未结束，则等该批全部完成后按已到期的开始时间立即开下一批。每批所有被选账号的活动结束（成功或普通失败）后本轮批次结束，不堆积下一轮。
- **完成条件**：每个去重账号至少在已完成的批次中参与 1 次（进入批次并结束活动，成功或普通失败均计入已轮过）；登录失败/需处理且尚未参与任何批次的账号不算已轮过，任务保持运行等待人工恢复或停止；某账号在批次内于登录后遇到挑战/登录失效并转需处理时，计入该批已参与，不再进入后续批次。当所有去重账号都已轮过后，任务自动置为 `completed`，关闭全部会话并恢复原全局在线槽。
- 冷登录独立闸门 K=2，排队含 0–300ms 抖动；瞬态失败释放闸门后退避 2–5 秒并最多总尝试 2 次；耗尽才标 `needs_attention`；非瞬态立即标需处理。正常账号登录成功后在本批内保持在线（任务完成后继续在线至下一批开始前退出登录），不占活动并发。
- 手动恢复账号：重置错误与尝试计数、等待旧 worker 线程退出后重新走登录队列；恢复后进入等待，批次选中时重新登录并执行，任务完成后在线至下一批开始前退出登录，并回到所属模块的批次轮转（未轮过的账号会在后续批次被选中；已轮过的账号不影响任务结束进度；不保证立即执行）。暂停只阻止新批次开始与批次内待开始任务的派发，保留上一批在线会话与批次倒计时；继续后继续批次等待/在途；停止/关闭应用释放全部会话并恢复原全局槽。
- 快照 `nextDueAt` 对待批次账号（含上一批任务完成后仍在线账号）表示下一批开始时间；`config` 记录 `schedulingMode:"batch"`、`batchSize`（各模块 N 合计）、`intervalRangeMs`（模块常驻为 24–36 分钟）；审计活动明细含 `batchSeq`。
- `store.py` 为 `sim_run_users`/`resident_accounts` 增量迁移 `module_id/module_name`；快照/审计/列表返回模块字段与 `modules` 摘要（含 `online/executing/waiting/concurrency`）；运行 `config.modules` 含账号/模块归属、宏与并发。

## 浏览器加载与登录容错

- `packages/execution/browser-core/src/browser/session.ts::navigate`：`Page.loadEventFired` 超时不再直接失败；以主帧导航提交 + 2 秒有界 `Runtime.evaluate` 的 `{url,title,readyState}` 判定，`interactive/complete` 且已提交返回；未提交/不可求值抛可重试的 `Page.readyState:` 错误。`about:blank` 不当作非空导航提交。
- `runner.py::_login_code`：从 `goto` 前计时单一 75000ms 登录表单就绪总预算，超时抛稳定前缀 `LOGIN_FORM_NOT_READY`；保留填表/提交/离开登录页校验与脱敏；`is_transient_login_error(message)` 为调度端提供瞬态白名单。
- `session.ts` 仅精确识别 `-32602` + `Invalid InterceptionId` 为旧文档导航取消的清理竞态，直接静默；其他拦截错误继续告警，不关闭域策略拦截。

## 内置浏览器与日志

- Windows x64 `chrome-headless-shell` 完整内置（`win-unpacked/resources/browser/chromium_headless_shell-1223/`）；`desktop/main.cjs` 注入 `TEST_ASSISTANT_BUNDLED_BROWSER_ROOT`；Worker 无头优先 bundled，再人工环境变量/Playwright 缓存/系统浏览器；有头不使用仅无头 shell。完整构建必须带 `-RebuildBackend`。
- 详细打包/校验/体积/许可/诊断日志见 `docs/packaging.md`。

## 界面验收要点

- 配置抽屉重渲染（步进/人数、并发、宏选择）不得重播入场动画：`.drawer-panel.card-config-drawer { animation: none; }`；连续快速点击步进器与 Enter 输入应保持焦点、滚动位置与数据一致，无闪烁。
- 指定账号面板的批量选人入口与粘贴区内联展开在面板内部（不弹新模态、不改「管理账号」抽屉）；三态见 `designs/preview-account-selector-*.png`；无可用匹配时内联报错并保留原选择，撤销恢复上一次本模块账号与并发。
- 三张卡片下部恢复旧版 spark bars 图形并铺满卡片内宽（`.scn-spark-bars` 宽 100%，条 `flex:1 1 0`）；模块文字明细放在配置抽屉与运行面板；1440×900 无纵向溢出，390px 无横向溢出。

## 已知边界

- 6 个「待复核」宏按文档建议归类，运行时页面实际扣减许可未实测；上线前建议用各模块真实许可账号只读校准。分组依据是宏对应后台动作的许可归属，不是页面路由运行时许可计费实测。
- 新模块常驻活动遇到服务端会话过期/登录失效时进入需处理，由人工恢复后等待后续批次重新登录并回到批次轮转，不自动无限重登；`_looks_like_login_error` 较宽，可能将含登录/401 的普通业务错误交由人工确认。
- 常驻默认按批次开始间隔 30±6 分钟（24–36 分钟）调度；每批各模块各取 N 个账号（合计即批次账号数），轮完账号池一整遍自动结束；同模块同时执行宏不超过 N，批次内的共享账号依次执行各模块任务。同时登录的账号数受并发 N 约束：每批每模块最多 N 个选中账号登录，上一批会话在下一批登录前释放；单批同时登录账号数不超过该批去重账号数（模块账号列表相同时等于 N）。单进程共享 headless-shell 的 64 并发容量需在真实授权环境逐级压测。

## 验证入口

- `apps/assistant/tests/test_modules.py`（模块目录/映射/日常模块计划/并发公平/登录闸门/停止暂停/重试）、`test_resident.py`（常驻批次调度/30±6min 间隔/各模块 N 轮转/账号池轮完自动完成/K2/槽恢复/样本/恢复账号/并发 N 限登录与执行/任务后在线至下一批开始前退出/上一批退出后登录下一批）、`test_simulation_api.py`（旧兼容 API）。
- `packages/execution/browser-core/test/navigate-readiness.test.mjs`、`browser-diagnostics.test.mjs`、`scripts/tests/workbench-v4.test.mjs`、`scripts/tests/desktop-main-navigation.test.mjs`、`apps/assistant/tests/test_runner.py`。
- 设计稿与预览：`designs/module-concurrency-design.fig`、`designs/preview-module-*.png`；生成脚本在 `local-data/design-scripts/build_module_design.py`。
