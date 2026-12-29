# 开发与运行

## 环境

- Node.js ≥ 24、pnpm 11、Python ≥ 3.11；本机 Chrome/Edge 或 `TEST_ASSISTANT_CHROME_PATH`。
- 运行数据默认在 `.test-assistant/`（已忽略）：`operations.sqlite`、`accounts.local.tsv`、可选 `runtime.local.json`（并发设置）、`artifacts/session-N/`。标准动作源默认 `../local-data/action-library.json`（`TEST_ASSISTANT_STANDARD_ACTIONS_FILE`）；画像不读取文件；开始只读模拟时按 seed 为本次参与账号随机分配五类画像并随本次运行固定。根 `/` 是轨迹模拟工作台，`/actions` 只读业务宏动作库，`/audit` 运行审计；旧 `/console*` 308 → `/`，旧控制台前端已删除。
- 本机控制台只允许 `127.0.0.1`、`localhost` 或 `::1`。

## 启动

```sh
pnpm install
pnpm start
# 或
python apps/assistant/run.py --port 8765 --max-browsers 2 --dwell '{"type":"uniform","minMs":800,"maxMs":2500}'
```

Python 入口：`apps/assistant/run.py`（`test_assistant.cli.main`）。参数：

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `--port` | — | 默认 8765，`0` 临时端口 |
| `--data-dir` | `TEST_ASSISTANT_DATA_DIR` | 默认 `<repo>/.test-assistant` |
| `--accounts` | `TEST_ASSISTANT_ACCOUNTS_FILE` | 默认 `<data-dir>/accounts.local.tsv` |
| `--target-url` | `TEST_ASSISTANT_TARGET_URL` | 目标系统地址，默认占位地址；页头可配置并保存到 `config.local.json` 顶层 `targetUrl`（优先级：显式参数 > 环境变量 > 文件 > 默认）；来源自动加入允许域；目标配置弹层可同时维护 `allowedDomains` |
| `--login` | `TEST_ASSISTANT_LOGIN` | 自动登录选择器 JSON 或 `off`；默认匹配 目标系统 登录页占位符 |
| `--dwell` | `TEST_ASSISTANT_DWELL` | JSON 分布或 `off`；默认 uniform 800–2500ms |
| `--max-browsers` | `TEST_ASSISTANT_MAX_BROWSERS` | 并发会话上限 1–64，默认 2 |
| `--allowed-domains` | `TEST_ASSISTANT_ALLOWED_DOMAINS` | 逗号分隔，追加到回环默认白名单，并合并到目标弹层的附加允许域名 |
| `--headed` | `TEST_ASSISTANT_HEADLESS=0` | 可见 Chrome 调试，默认无头 |

Worker 环境变量仍由控制面传入：`TEST_ASSISTANT_MAX_BROWSERS`、`TEST_ASSISTANT_ARTIFACT_DIR`、`TEST_ASSISTANT_HEADLESS`、`TEST_ASSISTANT_CHROME_PATH`。

页头目标地址 chip（未配置时显示“去配置”）打开配置弹层，保存调用 `PUT /api/settings/target`（`{targetUrl, allowedDomains}`；仅传 `targetUrl` 时保留已保存的附加域名）。服务端拒绝占位/非法地址、非法允许域名与运行中修改（400/409），原子写入 `config.local.json` 并保留其它键，立即更新后续新建会话的允许域与登录目标；旧浏览器会话在保存时关闭。

配置弹层的“附加允许域名”每行一个域名或匹配模式：省略协议默认 `https://`，支持开头 `*.` 通配一个子域（如 `https://*.example.com`），不接受路径/查询/片段/账号密码，端口不参与匹配；保存到 `config.local.json` 顶层 `allowedDomains` 字符串数组。生效白名单 = 内置回环/默认项 + 手动列表 + 启动参数/环境变量追加 + 当前目标源站；切换目标地址后旧目标源站不再自动保留。登录/鉴权/插件/静态资源在其他域名时需在此补充，否则请求会被浏览器请求策略拦截。重启后文件优先于默认值，显式启动参数/环境变量仍追加。

## 账号清单接入

1. 表格（Excel 复制）或文本编辑器整理成 TSV/CSV；必需表头 `角色`、`账号`，可选 `姓名`、`密码`。英文别名见 [README](../README.md)。
2. 可通过控制台批量导入、单条“＋ 添加”增删，或把文件放到 `--accounts` 指定路径后启动/刷新导入；删除空闲账号会先关闭其会话，运行中的账号不可删除。
3. 默认保存位置在已忽略的 `.test-assistant/accounts.local.tsv`；不要提交自定义路径到版本库。
4. 账号含密码且 `login` 启用时，每个会话第一次运行会自动执行“登录目标系统”步骤（默认选择器匹配 目标系统 登录页）；成功后复用会话登录态，关闭会话后重置。换目标页面用 `--login` 覆盖选择器或 `--login off` 关闭。密码只在本机账号文件与内存中存在，不写入日志。

## 数据库

`operations.sqlite`（WAL）包含 `runs`、`step_logs`、`browser_actions`、`atomic_actions`（可执行动作，载荷不公开）、版本化 `standard_action_sets`/`standard_actions`，以及轨迹模拟 `sim_runs`/`sim_run_users`/`sim_run_steps`（关联 backing run）。旧 `action_scripts` 初始化删除；同步标准/模拟均不删旧标准或可执行动作。`step_logs.detail_json` 只保留规划思考或原子重放标记。并发设置保存在 `<data-dir>/runtime.local.json`，重启时显式 CLI/环境变量优先于保存值。

## 调试

- `--headed` 可观察 Chrome；`--verbose` 查看 HTTP/Worker 诊断。
- 失败步骤在 `GET /api/runs/{runId}` 的对应步骤 `detail.error` 中；浏览器动作日志看同响应的 `actions`。
- 控制台不再提供脚本编辑；可在“动作”页用 `/demo/expense` 产生的原子动作验证单个动作或随机组合运行。后端仍兼容 `POST /api/runs {steps/code}`（测试/底层用），这些步骤不收集为原子动作。
- LLM 目标模式需要仓库根 `config.local.json`（`llm.baseUrl/apiKey/model`，旧 `maxSteps` 字段被忽略）或 `TEST_ASSISTANT_LLM_*` 环境变量；`POST /api/runs` 传 `{userId,title,goal}` 即可，没有步数上限，模型持续规划直到 finish 或调用失败，需人工监督并核对操作日志。`GET /api/accounts` 的 `llm` 字段只含 configured/model/baseUrl 等非敏感信息，不含 Key。
- `pnpm test:ts`、`pnpm test:py`、`pnpm check` 见 [testing.md](testing.md)。

## OpenPencil 前端设计

使用 live OpenPencil（默认 `http://127.0.0.1:7600/mcp`）设计或优化页面前，先读 [openpencil-frontend-design 技能](../.agents/skills/openpencil-frontend-design/SKILL.md)。通过 [openpencil.mjs](../scripts/openpencil.mjs)（`pnpm openpencil doctor` / `lint` / `snapshot` 等）操作：每个命令自动关闭 MCP 会话、不输出 token；`pnpm openpencil lint` 必须以 errors 0 / warnings 0 结束。技术决策与本次返工事实见 [Agent Note](../.agents/notes/implemented/process/2026-12-23-openpencil-frontend-workflow.md)。

- Windows 单文件 exe 与 Electron 安装包的构建、资源布局、数据目录与注意事项见 [packaging.md](packaging.md)。
