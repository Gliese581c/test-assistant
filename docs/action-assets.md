# 动作资产中心：导入、模块与版本

`/actions` 现为动作资产中心，保留顶部「轨迹模拟 / 动作库 / 运行审计」导航；管理可执行宏、标准动作字典、功能模块与数据版本。页面分为四个分段页签：宏目录、标准动作字典、功能模块、导入与版本；右上角为「导入数据包」与「导出当前配置（后续）」，「导出当前配置」暂未实现。

## 界面与状态

- **宏目录**：只读宏卡片目录（写入宏不进入），支持搜索、场景/批次/模块/待复核筛选与分页；每项展示批次、模块、校准/待复核、动作库绑定与脚本行数，详情抽屉可读取完整 `script`。
- **标准动作字典**：活动版本动作库的表格与详情抽屉，支持 `q/nature/actionType/module/binding` 筛选与分页；状态分为已绑定只读宏、已绑定写入宏、仅字典、仅宏。
- **功能模块**：左侧模块列表可拖拽或键盘上/下移；右侧可编辑名称、说明、颜色与模块内只读宏，模块标识创建后不可改。新建/保存/取消、未保存离开确认、跨模块移动确认、删除前宏引用检查均在前端完成；写入宏不参与。
- **导入与版本**：当前版本摘要、导入入口、版本历史、恢复版本与撤销本次导入。
- **导入向导**（四步大尺寸模态）：选择 `.zip`（≤64 MB、脱敏确认）→ 校验（阻断错误表与警告）→ 差异预览（`replace_all`/`merge`、变化概览、逐类差异、宏脚本行级 diff、将移除清单与确认）→ 应用（事务与自动快照）与结果页（查看宏目录/功能模块/变更记录/撤销本次导入）。
- **运行中**：`GET /api/action-assets` 的 `runningTasks` 汇总一次性模拟、隔离写入实验与常驻任务（含暂停/等待人工处理）；运行中禁用导入、版本恢复与撤销并提示先停止任务；只读浏览可用，不自动中断任务。
- **空状态**：无动作资产时提供「导入脱敏数据包」「下载格式样例」入口；样例包和格式说明也可从 `GET /api/action-assets/sample`、`GET /api/action-assets/format` 获取。

## 数据包格式 v1.0

单个 ZIP（≤64 MiB），根目录或单层目录中包含 5 个 UTF-8 JSON 文件；只允许规定的文件，拒绝路径穿越、符号链接、重复条目与超限内容：

- `manifest.json`：`schemaVersion=1.0`、`kind=test-assistant-action-pack`、`packId/name/version`、`macroFormat=script`、`defaultImportMode=replace_all`、`restoreScope=[actionLibrary, modules, macros, scenarios]`、`counts`、`files`、四个数据文件的 `checksums`（SHA-256）、`desensitized=true`。缺少文件、计数/校验和不一致、`desensitized` 不为 `true` 等均阻断。
- `modules.json`：`schemaVersion` 与 `modules[{id, name, order, description, color}]`；颜色取 `blue/teal/purple/orange/green/pink`。
- `action-library.json`：沿用标准动作库 schema 1.0，通过 `standard_actions.validate_standard_library`；脱敏包的名称/业务域/controller/人员与统计使用占位或归零值。
- `macros.json`：`schemaVersion=1.0`、`macroMode=script`、`macros[]`，每个宏带完整可执行 `script`。只读宏带 `moduleId`（必须指向包内模块）、`actionId`、`batch`（G0/P0/P1/P2）、`kind=read`、`readOnly=true`、`method`、`calibrated`、`review`；P2 可带 `actionType/route`。写入宏 `batch=write`、`kind=write`、`readOnly=false`、`requiresIsolation=true`、`requiresConfirm=true`、无 `moduleId`，脚本只能访问本机 `/write-lab`（支持现有 `__WRITE_LAB_URL__` 占位符）。
- `scenarios.json`：`schemaVersion=1.0`、`scenarios[{id, version, title, tag, profiles, description, highlights, recommendedUsers, defaultIntensity, macroIds, requiresWrite}]`；`macroIds` 必须全部存在且读写类型一致。

导入前校验：ZIP 安全解包与大小限制、JSON/Schema、manifest counts/checksums、动作库校验、ID 唯一、模块/动作/宏/场景引用、脚本非空与语法（`script_guard.py` 用 Node `vm.Script` 仅解析不执行，附 Python 词法兜底）、只读护栏（复用 `validate_readonly_cell`/`validate_model_cell`，拦截宿主/网络/DOM 写入/写操作点击）、写入仅本机 `/write-lab` 与隔离标记。阻断错误组织为 `位置 / 资产类型 / 问题 / 建议`（可带宏 ID、脚本行号）；非阻断警告包括待复核宏、动作字典无绑定宏（仅字典）、宏未命中动作（仅宏）以及 `replace_all` 下将移除的包外本地项（在差异预览列出）。

## 版本与事务语义

- 首次启动无活动版本时，由内置宏/模块/场景与既有标准动作快照创建 `kind=builtin` 初始版本；之后重启不会重建或覆盖已有导入版本。
- 每次成功导入在单个 SQLite 事务中写入新版本并切换 active；校验/确认失败或运行中 409 不产生版本、不改变当前资产与历史。版本号形如 `vYYYY.MM.DD-NNN`；失败上传保留可重试的 upload 记录（过期/已应用后失效）。
- 默认 `replace_all` 按包完全还原四类资产；`merge` 仅按 ID 更新/新增包内资产，保留包外本地项，`remove=0`。每类概览 `total=add+update+same`（包侧条目数），`remove` 单列包外移除项。
- **可回滚**：导入版本记录 `undoTargetVersionId` 指向上一个活动版本。恢复任一非当前版本会新生成 `kind=rollback` 版本（`undoTargetVersionId=null`），不覆盖历史；当前版本恢复返回 409。
- 当前活动版本的模块维护立即写回该版本并生效；版本被后续导入/回滚取代后其快照冻结。恢复历史版本恢复其冻结快照，不携带之后对其他版本的修改。
- 导入/回滚/恢复期间若有运行中任务返回 409；任务启动时持有当时资产快照，继续按旧宏执行。模块维护允许在运行中调用，只影响后续新任务。
- 只随包恢复动作库、模块、宏（含脚本与校准/复核标记）与场景宏集合；**不覆盖**模板、策略、预设、强度定义、账号与随机画像、并发/事件配置、登录方式、目标地址、LLM 配置/Key、`runtime.local.json`、历史审计/日志。

## 运行时与数据模型

- 新增 `action_assets.py`（校验/差异/版本/模块/上传）、`action_asset_runtime.py`（不可变活动资产运行时）、`script_guard.py`；`store.py` 增加 `action_asset_versions`（快照 JSON 与元信息）和活动指针；`server.py` 暴露 `/api/action-assets*`。
- `/api/sim/catalog`、一次性模拟、常驻活跃与隔离写入实验全部改读活动运行时；catalog 新增 `assetVersion`。模块内已校准宏参与常驻、各场景 `macroIds` 与写入宏按活动版本更新；旧内置常量保留兼容。
- 模块维护接口：`POST /api/action-assets/modules`、`PUT /api/action-assets/modules/{id}`（可带最终 `macroIds` 与 `confirmMoves`）、`PUT /api/action-assets/modules/order`、`DELETE /api/action-assets/modules/{id}`。缺失的归属变为未分配（catalog 中无模块），写入宏不可分配；模块有宏时删除返回 409。
- 主要 API：`GET /api/action-assets`、`GET /api/action-assets/macros/{id}`、`GET /api/action-assets/dictionary`、`GET /api/action-assets/versions`、`POST /api/action-assets/import/validate`（原始 zip 上传）、`GET /api/action-assets/import/{uploadId}/preview?mode=`、`POST .../apply`、`POST /api/action-assets/versions/{versionId}/restore`、`GET /api/action-assets/sample` 与 `/format`。截至实现，上述错误外壳沿用 `{error:{code,message}}`，超 64 MiB 上传返回 HTTP 413 `BODY_TOO_LARGE`，其余坏包多为 200 `valid=false`。

## 安全边界与限制

- 数据包格式与校验只证明结构、语法与静态安全策略，不证明脱敏充分性；真实旧版迁移包需先人工脱敏并经授权复核。打包进应用资源的样例仅含脱敏示例宏（只读脚本访问不可解析示例域，写入只访问本机合成实验室），不等同于真实旧版宏集合。
- 导入脚本不会在校验通过后立即执行；实际运行仍受 Worker 的只读/写入隔离与确认约束；写入宏不自动重试/LLM 自愈；真实目标系统的写入/删除/导出/副作用继续不执行。
- 搜索/筛选/脚本详情等界面只读；本版本未实现「导出当前配置」脱敏包（按钮为后续占位）。上传临时记录有过期清理，真实超大包/长时间运行仍需在目标机器观察内存与耗时。
