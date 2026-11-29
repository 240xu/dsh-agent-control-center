# 模块 K · 会话导出（Session export）

> 只读。不存在删除、归档、续跑或上传路径。

## 行为

把**一个**会话的时间线导出成可带走的文本：

- `markdown`：标题 + 元信息（session id、cwd、创建/更新时间）+ 逐条时间线（`## User` / `## Assistant` / `### Tool call: <name>` / `> Result ...`），token 用量放在折叠块里。
- `json`：`{version:1, session:{…}, events:[…]}`，每条含 `seq/at/type/role/…`。

字节上限：默认 **256 KiB**，硬上限 **1 MiB**（超出范围直接 `bad_request`，不静默截断）。

## 截断语义

事件**逐条追加**，在下一个事件会越界前停止：

- `truncated` 标明发生了截断；`omittedEvents` 是省略的事件数；
- **绝不返回半个事件**——Markdown 不会停在代码围栏中间，JSON 永远可 `parse`；
- 响应里 `bytes` 是实际输出字节，`totalBytes` 是不截断时的完整大小。

## 安全与隐私

- 工具结果只保留 `isError` 与有界预览（默认 600 字符），不输出原始大 payload；
- 消息内容里的 ``` 会被转义，避免破坏 Markdown 结构；
- token 只输出**计数**（input/output/cache read/cache write），不输出 prompt 原文中的密钥；共享脱敏函数仍会处理 `sk-…` 一类前缀；
- 不读取、不修改宿主文件；导出在内存里完成，下载走浏览器 `Blob`。

## API

- `export.diagnostics()` → 能力、格式、上限与 `policy`（`readOnly/writesSessionLog/deletesSessions/archivesSessions/externalNetwork`）。
- `export.sessions({limit, query})` → 可供导出的会话列表（标题、更新时间、事件数、是否归档）。
- `export.summary({id})` → 计数（events/user/assistant/toolCalls/toolResults/toolErrors/errors）与两种格式的估算字节。
- `export.session({id, format, maxBytes, includeToolResults})` → 导出正文。

## 真机观察（accverify，2026-11-29）

- 一个 19,345 事件的会话：`export.summary` 报 443 用户消息 / 2,470 助手消息 / 2,674 工具调用 / 14 错误；估算 Markdown 3.35 MB、JSON 5.40 MB。
- 同会话按默认 256 KiB 导出：6.2 s，输出 262,069 B，`truncated:true`，省略 12,623 个事件。

## 限制

- 会话很大时导出必然截断，且耗时随事件数增长（上例 6.2 s）；没有流式或分页导出。
- 只导出本插件能读到的会话（`sessionQuery.readSession`）；不可读时会 `available:false` + 原因。
- 宿主侧若有原生导出能力则本模块会标注 `source:'host'` 并复用；当前版本实测宿主未暴露可直接复用的公开导出方法，因此 `source:'plugin'`，渲染由本模块完成。
