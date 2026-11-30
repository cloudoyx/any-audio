# WorkBuddy Bridge · 页面通道

给右侧边栏内置浏览器打开的本地 HTTP 服务。第一刀只做两件事：**安全边界**与**地址稳定性**，不承载剪辑台功能。

## 运行

```
node workbuddy/bridge/main.mjs
```

启动后向 stdout 打一行 JSON（`url / port / token / skipped`），并把同样的信息写进 `<dataDir>/bridge-address.json`（权限 600）。

**一个工作区一个服务。** 工具侧按工作区路径哈希分目录（`<pluginData>/bridges/<hash>/`），每个目录一份地址文件；不同任务各起各的服务、各拿各的地址，互不复用。启动用文件锁串行化，两个任务同时要地址也只会各起一个。

环境变量：

| 变量 | 作用 |
|---|---|
| `ANYAUDIO_BRIDGE_DATA` | 数据目录（地址文件、示例媒体都写这里） |
| `ANYAUDIO_BRIDGE_PORT_BASE` | 首选端口，默认 47600 |
| `ANYAUDIO_BRIDGE_ROOTS` | 允许暴露给页面的额外根目录，用 `;` 分隔 |

## 真剪辑台

`GET /editor` 打开真实剪辑台：工程列表 → 打开工程 → 多轨时间轴与波形。数据走 `/api/dsh-any-audio/*`，与 DSH 版前缀一致，前端零改动。

构建独立包（React 打进来，不依赖宿主）：

```
node workbuddy/bridge/build-editor.mjs
```

产物是 `public/editor.js`。工作区根由 `ANYAUDIO_BRIDGE_ROOTS` 指定，剪辑台只会打开这些目录下的工程。

## 安全约定

- 只监听 `127.0.0.1`。
- **不接受任何路径参数**。媒体只能通过服务端登记的标识 `m_<16 位十六进制>` 获取；每次解析都重新 `realpath` 并校验仍在允许根内。
- 接口走请求头令牌 `x-anyaudio-token`；媒体走查询串 `?t=`——`<audio>` / `<video>` 无法自定义请求头。
- 页面响应会种一个 `HttpOnly; SameSite=Strict` 的会话 Cookie，同源 fetch 与媒体元素自动携带；因此剪辑台前端不需要改一行代码就能通过校验。请求头、查询串、Cookie 三种带法都接受。
- 令牌每次启动重新生成，比较用 `timingSafeEqual`。
- 校验 `Host`（防 DNS 重绑定）与 `Origin`（非本页一律 403）。
- 从不下发 `Access-Control-Allow-Origin`；页面带 CSP（`default-src 'none'` 起）。
- `/health` 是刻意的例外：不带数据、不下发 CORS，但允许跨源读状态码，页面跨端口重连要靠它。

## 地址稳定性

- 端口从 47600 起，被占用就顺延到 47609；同一个占用者还在时，重启后仍落在同一端口。
- 整段都被占用时报 `NO_FREE_PORT`，不会静默换到未知端口。
- 页面每 2 秒一次心跳；连续两次失败显示「与本地服务断开」并提供「重新连接」，后者在端口区间内探测并在找到后跳转。

## 已知边界

- 跨端口重连只能判断「这个端口有人在听」，判断不了「这个端口是我们的服务」；同端口被别的返回 200 的服务占用时会误跳。
- 本目录不验证物理出声，只验证音频管线与媒体路由可用。
