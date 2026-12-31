# 测试与验证

## 命令

```sh
pnpm verify       # 工作区、文档链接/预算、Agent Note 格式
pnpm typecheck    # TypeScript strict
pnpm test:ts      # 门禁自测 + TS 单测/真实 Chrome Worker 测试
pnpm test:py      # Python 单测 + 真实 Worker/Chrome/HTTP 端到端
pnpm check        # 以上全部
```

> Windows 沙箱若禁止创建浏览器子进程会报 `spawn EPERM`，需在允许启动本机 Chrome 的普通终端执行，不要跳过测试。API 测试用 `port=0` 与临时数据目录，可与 8765 服务并行，不接触真实账号/源文件。

## 覆盖矩阵

| 能力/改动 | 测试 |
|---|---|
| 停留校验/种子可复现、helper 脱敏/captureAtoms/evaluate 软失败/clickText 多点重试（真实 Chrome） | `dwell-actions.test.mjs`、`browser-helpers.test.mjs`、`browser-integration.test.mjs` |
| Worker 用户绑定/通知/真实 Chrome 隔离；`action.run` 恢复页面、单动作重放、失败 `{ok:false}` 不抛；浏览器池 setMaxSessions/共享 Context/relaunch | `worker-process.integration.test.mjs`、`browser-core/test/*`、`browser-pool.test.mjs` |
| 账号 CSV/TSV/Excel 解析、重复/空行/数字转换/本地读写；手动打开同步登录、复用/关闭重开、失败关闭与凭据脱敏、llm_planner 可执行动作收集、忽略旧步数上限 | `test_accounts.py`、`test_runner.py` |
| 真实 HTTP→Python→TS Worker→Chrome：两账号隔离、停留、双层日志、用户过滤、密码/输入值不落日志、自动登录与失败脱敏 | `test_mvp_e2e.py` |
| LLM 只读静态校验/无步数预算、设置 API Key 不回显/探针、Excel 上传与批量 API、账号/并发/可执行动作/随机轨迹控制 API | `test_planner.py`、`test_llm_settings_api.py`、`test_batch_and_import_api.py`、`test_atomic_actions_api.py` |
| 标准库 loader 拒绝坏 JSON/schema/重复 ID/性质或汇总不一致/错误占比；软退役保留旧版本、不删 atomic 池；搜索/转义/筛选/分页/facets 与同步失败回退 | `test_atomic_actions_api.py` |
| 动作资产导入/回滚/模块与 `/actions` UI | `test_action_assets_api.py`、`action-assets-ui.test.mjs` |
| 轨迹模拟与常驻（FakeWorker API）：无画像文件、启动时随机画像/全量确认/宏子集/指定账号/步骤日志；暂停继续停止/验证码跳过；策略/预设/重试/熔断；快照/列表/导出；写入需 `confirmWrites`；常驻池 1–64、沿用日常样本、宏≥2、并发槽暂提/恢复、暂停保留会话/停止关闭、账号挑战隔离与恢复、常驻审计；`/console*` 308 → `/`，`/actions`、`/audit` 提供 SPA；批次30±6min/每模块N/自动完成/登录/样本 | `test_simulation_api.py`、`test_modules.py`、`test_resident.py` |
| 配置/工作区/文档/Note 门禁 | `test_config.py`、`gates.test.mjs` |

## 回归边界

- 旧控制台 `/console`、`?mode=actions`、`/console.html` 均 308 → `/`，旧前端资源已删除；目标探索隐藏但 `/api/runs` 等 API/数据保留。根 `/` 是工作台，`/actions` 动作资产中心，`/audit` 运行审计。
- 标准动作与可执行动作分表/API 与历史数据保留；动作资产中心展示活动版本（内置版本为 161 只读宏含 P2），旧界面不提供标准/可执行单跑入口。`ACT-xxxx` 不能提交 `/api/runs/atomic`；同步不物理删除旧标准或 `atomic_actions`。真实标准源与真实账号不在自动测试中被修改。
- 模拟启用 G0 5+P0 15+P1 30+P2 111 宏；工作台三卡：日常只读活跃（一次性，按模块配置人数/宏/并发，P2可开关）、常驻活跃（G0/P0/P1 50宏，池1–64，沿用样本/自定义，每批每模块 N 个、间隔30±6min、轮完即完，在线待命、空闲park，N限并发）、隔离写入实验（仅本机 `/write-lab` 合成对象，166宏5类，需选宏/账号确认）。P2 未逐条核对 controller/method；模拟步骤 `exportable=false` 不写 atomic 池；不执行真实写/删/导出/下发。

## 手工验收清单

1. 打开 `/`：全新安装三卡无写死账号、人数或宏，开始按钮禁用，侧栏显示“运行时随机分配画像”，无文件分布/日志计数；空态可切换强度。页头目标地址可配置。设置抽屉四个模块账号人数为 0、未选择宏、并发为 —；步进/输入从账号池补齐或“指定账号”精确选择，宏不默认全选；账号可跨模块，去重账号≤64、N合计≤64、常驻≥2已校准宏/P2不可选、待复核、样本锁定；取消/Esc/遮罩不保存，Tab 焦点陷阱，应用只影响当前卡并回触发控件；390px 无溢出。
2. 隔离演示页设 3 人启动：只为 3 人建会话（≤并发槽），运行页实时 KPI/并发柱/间隔/宏分布/账号状态/最近操作约 1 秒刷新；全部暂停后步数冻结并显示可继续，恢复后继续，全部停止进入已停止报告且会话释放。
3. 完成报告：账号/宏覆盖、运行内并发与真实 5 分钟滚动并发、间隔、模板/重试/熔断/画像覆盖/关注项；导出 JSON/CSV；再次运行同 seed 的账号抽样与随机画像一致。
4. 高级设置：显示 50 个 G0/P0/P1 宏与 P2/写入/副作用状态；分层配额可编辑并校验合计/上限，可恢复自动配额；重试/熔断开关与重试次数/阈值/停顿概率可调并 PUT settings 持久化；自定义预设可保存/应用/删除；容量基线仍标注待实测。
5. 异常暂停：FakeWorker 验证验证码触发全局暂停模态（停止/跳过/确认继续）；真实页面挑战识别仅基于错误文本；瞬时只读错误按策略重试，连续失败触发熔断。
6. 动作资产中心 `/actions`：四页签、向导（v1.0.0/v1.1.0/校验失败）、按包还原/合并、脚本抽屉、模块维护与版本回滚；运行审计 `/audit` 合并轨迹模拟与常驻活跃任务、筛选与刷新正常，详情按账号→活动时间线展开，不出现 browser.* 或技术参数；旧 `/console*` 跳回 `/`。
7. 真实目标系统 已验证 G0 5/P0 15/P1 30/P2 111 全部 161 个只读宏路径（2026-12-24 验证 161/161，页面加载/正文读取口径，未启用重试/LLM 自愈）；旧版 5 用户日常 25/25 步成功；未执行真实写/删/导出/下发，真实常驻容量/长期会话压力待授权环境验证。
8. 导航：仅三项 轨迹模拟 `/` / 动作库 `/actions` / 运行审计 `/audit`，品牌回 `/`，当前页激活态正确；工作台侧栏“管理账号”打开抽屉（查看、添加、删除确认、批量导入确认替换、焦点回退），不再链接旧控制台。
9. 未保存拦截：新 SPA 高级设置修改种子/配额/策略后点品牌、顶部导航或 返回工作台 均弹出“放弃未应用的更改？”；继续编辑保留输入；放弃并离开回滚到已应用基线并返回/跳转；Esc 关闭弹层。
10. 动作库/运行审计与三卡设计已落地（设计稿与预览已在此公开快照中排除）；真实验证见 [designs/README.md](../designs/README.md)。
12. 并发槽：工作台侧栏点击“并发槽 · 调整”可设 1–64；保存后写入 runtime.local.json、实时同步 Worker 池，并影响下一次模拟的 `config.concurrencyLimit`；常驻运行中显示“常驻匹配”且暂不可改，停止后恢复配置值；模块模式在线槽自动匹配账号总数（≤64）。
11. 常驻与写入（Chrome + FakeWorker 隔离预览）：日常指定 2 人完成→工作台样本卡→沿用同批开启常驻→专用面板→暂停/继续/自动完成后恢复并发槽→需处理账号确认恢复弹层；写入琥珀卡→确认弹层默认取消/Esc 取消→确认后以 `confirmWrites` 完成（166 宏 5 类 61/23/23/16/43）；/audit 类型筛选与常驻时间线正常；无控制台错误。
