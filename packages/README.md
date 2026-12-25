# packages

`test-assistant` 的 TypeScript workspace 固定为 `packages/<group>/<pkg>/`，包名 `@test-assistant/<group>-<pkg>`，版本与根 `package.json` 一致。

| group | 包 | 职责 |
|---|---|---|
| `execution` | [`worker`](execution/worker/README.md) | REPL 执行、用户绑定浏览器池、随机停留、浏览器动作日志通知 |
| `execution` | [`browser-core`](execution/browser-core/README.md) | 裁剪自上级 `brower-use/` 的 CDP/浏览器瘦内核 |
