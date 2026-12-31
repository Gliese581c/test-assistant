# @test-assistant/execution-browser-core

`test-assistant` 内嵌的浏览器瘦内核，裁剪自工作区参考库 `brower-use/` 并做 strict 类型化；不引入 Playwright 或 DSH。

## 能力

- `src/browser/launcher.ts`：Chrome/Chromium 探测，headless 优先 `chrome-headless-shell`（`TEST_ASSISTANT_CHROME_PATH` 可覆盖），隔离临时 profile、启动与清理。
- `src/cdp/connection.ts`：零依赖 CDP WebSocket 客户端，带超时与事件订阅。
- `src/browser/session.ts`：`TsBrowserSession` 单会话导航/求值/PNG 截图；`SharedBrowser` 在一个 Chrome 进程内用 `Target.createBrowserContext` / `createTarget` 为每个会话提供独立 BrowserContext 与页面，关闭时销毁；`navigate` 与 CDP Fetch 请求阶段按域策略拦截并失败关闭；覆盖子资源、fetch/XHR、导航与重定向，不覆盖 WebSocket/popup。`session.park()` 关闭页面 target 但保留 BrowserContext（cookie/localStorage 等）并停止策略拦截，`session.resume(url?)` 在同一 context 新建页面、恢复策略拦截并可选重新加载 `url`；用于空闲会话释放 renderer 内存。
- `src/observe/ax.ts`：读取并压缩 Accessibility 树（role/name/ignored/properties）。
- `src/policy/domain.ts`：允许/禁止域匹配（`*.domain`，端口不参与）与 URL 判定。

## 接口

```ts
import { SharedBrowser, getAxTree, summarizeAxTree } from '@test-assistant/execution-browser-core';
const host = await SharedBrowser.open({ headless: true, chromiumSandbox: 'auto' });
const first = await host.newSession({ allowedDomains: ['http://127.0.0.1:*'] });
const second = await host.newSession({ allowedDomains: ['http://127.0.0.1:*'] });
await first.navigate('http://127.0.0.1:3000/');
const ax = summarizeAxTree(await getAxTree(first));
await first.close(); await second.close();
```

## 边界

- 无动作目录、录制、下载/上传、Cookie/storageState、GIF/视频/HAR、Gmail、扩展、看门狗等上游功能；语义动作在 Worker 的 browser-helpers。
- 不持久化用户 profile，不负责并发槽位（由 Worker `BrowserPool` 管理），不提供证据/报告。
- 已知内存基线：30 个静态页共享上下文会话约 2.81GB 进程树 RSS；真实 SPA 与长稳需按部署环境实测。目录内报告已随 MVP 精简移除，历史数据不再作为当前产品文档。
- 策略守卫忽略域模式中的端口；只用于授权测试环境。
