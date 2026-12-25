# AGENTS.md

`test-assistant`（目录名沿用）现在是**本地多用户浏览器操作模拟 MVP**：一个账号绑定一个隔离浏览器上下文，交互动作后按可复现的随机停留分布等待，并记录“用户业务步骤”和“浏览器动作”两层日志。它是业务操作模拟工具，不是测试平台、工作流平台或报告系统。

## 命令（在仓库根 `test-assistant/` 下）

```sh
pnpm start        # 启动本地控制台，默认 http://127.0.0.1:8765
pnpm check        # 文档/工作区门禁 + strict 类型检查 + TS/Python 测试
```

## 当前边界

- 只保留三项核心能力：每用户独立浏览器会话、随机停留分布、双层日志（业务步骤与浏览器动作都带用户归属）。
- 不做工作流资产、证据库、报告、LLM 规划/对抗探索、测试场景或 CUA；不要把这些能力重新引入默认路径。
- Python 控制面负责账号、运行与 SQLite；TypeScript Worker 只执行用户绑定会话与 REPL 浏览器动作。
- 凭据仅保存在本机被忽略的账号文件；密码不回显、不进日志和报告。脚本打印敏感值或页面内容前应自行评估风险。
- CellRepl 不是防逃逸沙箱；只对授权测试环境与可信脚本开放。

## 修改前阅读

- 当前运行时与职责：[docs/architecture.md](docs/architecture.md)。
- 运行、账号格式与配置：[README.md](README.md)。
- 开发验证：[docs/development.md](docs/development.md)、[docs/testing.md](docs/testing.md)。
- 决策理由：[.agents/notes/README.md](.agents/notes/README.md)。

## 常驻规则

1. 新行为必须先服务三项 MVP 能力；额外的编排、报告、工作流和自动修复不进入当前范围。
2. 修改跨进程边界时校验输入；TypeScript strict、ESM、相对导入带 `.ts`；禁止空 catch 吞错。
3. 新逻辑配测试；文档只写当前事实，改动完成前运行覆盖改动的检查。
4. 不提交凭据、运行数据库、截图产物或依赖目录。
5. Windows/Electron 打包、启动器或安装器改动：先读 [.agents/skills/windows-desktop-packaging/SKILL.md](.agents/skills/windows-desktop-packaging/SKILL.md) 并运行 `pnpm verify:packaging`；按真实入口与受限/普通两种环境验收，不拿合成路径代替。
6. 用 OpenPencil 设计或优化前端/桌面端页面：先读 [.agents/skills/openpencil-frontend-design/SKILL.md](.agents/skills/openpencil-frontend-design/SKILL.md)，使用 `pnpm openpencil` 安全客户端；设计 live lint 必须 errors 0 / warnings 0，并按技能做真实尺寸与交互回归。

7. 公开仓库保密（强制）：每次提交、推送、打 tag 或发布前，先按 [.agents/skills/confidentiality-review/SKILL.md](.agents/skills/confidentiality-review/SKILL.md) 审查本轮完整差异与图片；真实人员信息、凭据、内部域名、公司标识、业务系统/模块名称一律不得公开，无法确认时停止提交。

8. 编写或更新 Release notes 前，先按 [.agents/skills/release-notes/SKILL.md](.agents/skills/release-notes/SKILL.md)：只把用户视角内容写进 `CHANGELOG.md` 目标版本，GitHub Release 与更新弹窗复用同一正文。
