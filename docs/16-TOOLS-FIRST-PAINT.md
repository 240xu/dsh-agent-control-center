# Tools 页首屏：从 5.5 s 降到 90 ms

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

## 问题

Tools 页首屏要等 `tools.list` 完成，而该调用把两件成本完全不同的事绑在一起：

| 部分 | 成本 | 说明 |
|---|---|---|
| 注册表视图 | ~150 ms | `tools.getAll()` + agents/presets 视图，纯内存 |
| 历史调用统计 | 3.9–5.4 s（冷） | 扫 25 个会话的 `tool/call`、`tool/result`，受 5 s 时间预算约束 |

用户看到的却是「整页 Loading 5.5 秒」，尽管列表 150 ms 就能画出来。

## 改法

页面发**两个并行请求**，各自渲染：

1. `tools.list({ includeHistory: false })` → 注册表 + 三层状态（注册/可见/可调用）；一到就画。
2. `tools.list({ includeHistory: true })` → 历史徽标、错误分布、会话计数；到了再替换内容。

未到达时页面显示一条说明（`tools.historyLoading`），而不是把整页按住。两个请求共享服务端的注册表缓存，历史折叠还有 60 s 记忆化（v0.4.1 起），所以第二个请求基本不重复扫描。

## 实测（accverify，12 模块，357 个会话）

| 指标 | 改前 | 改后 |
|---|---|---|
| 首屏（出现工具行） | 5,561 ms（接受脚本） / 4,125 ms（MutationObserver） | **90 ms** |
| 历史块填充 | 同首屏 | 3,970 ms（不阻塞） |

测量方式：`MutationObserver` 记录 `data-acc-page="tools"` 后第一次出现工具行按钮的时间戳，避开了轮询脚本自身的往返开销（此前用 100 ms 轮询测出的 4.1 s 主要是测量误差）。

## 保留的契约

- 首屏请求**完全不读会话**：新增单测 `tools.list: the registry view answers without reading sessions at all` 让 `listSessions` 直接抛错、并断言 `readSession` 零调用。
- 历史不可用时（`includeHistory:false` 或没有 `sessionQuery`）行状态显示 `unavailable`/`unknown`，绝不显示 0。
- 刷新按钮会同时重取两份数据（`refresh:true` 绕过缓存与历史记忆化）。
