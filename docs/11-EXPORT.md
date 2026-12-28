# 模块 K · 工作区打包（Workspace pack）

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 只读工作区、只写插件自有存储。没有删除会话、续跑或上传路径。
>
> **历史说明**：本文件曾记录 0.3 的「会话导出」模块（`export.*`：`export.summary` / `export.session`，把单个会话导出为 Markdown/JSON）。该模块已不存在于当前代码中，旧 API 与旧验收数字属于历史记录，不应再作为当前能力引用；当前模块 K（`lib/modules/k-workspace.js`）负责把一个**工作区**打包成可下载的 ZIP。DSH 宿主自身也提供会话导出，本插件不重复实现。

## 行为

`workspace` 模块通过宿主 `fs` 服务（`resolve` / `listDir` / `readBytes`）遍历一个工作区目录，把其中的普通文件压缩成一个 ZIP，交给浏览器下载。它回答的是「把这个会话实际用到的文件打包给我」，不读取工作区之外的路径。

- **观察根目录**：`workspace.pack.info` 从会话 header 的 `cwd` 收集最近使用的工作区根目录（最多 20 个，按最近使用时间与会话数排序）；也可以手动输入绝对路径。
- **忽略规则**：默认排除 `.git`、`.hg`、`.svn`、`node_modules`、`dist`、`build`、`out`、`.next`、`.nuxt`、`.turbo`、`.cache`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`target`、`coverage`、`.gradle`、`.idea`、`.vscode`、`.DS_Store`。保存的规则写在插件自己的 `state.json`（`settings.workspacePack.ignore`）；每行或空格分隔，精确名称或末尾 `*` 前缀匹配（不实现更复杂的 glob），最多 40 条、每条最长 64 字符，不允许包含 `/` 或 `.`/`..`；留空保存恢复默认列表。
- **上限**：文件数 5,000、总字节 256 MiB、单文件 32 MiB、目录深度 24、ZIP 条目上限 60,000。达到限制时扫描/打包会截断并如实标记 `truncated`/`skipped`，不会静默丢文件。
- **干跑扫描**：`workspace.pack.scan` 只读目录元数据，返回文件数、总字节、跳过计数（`ignored`/`other`/`oversize`/`overLimit`/`unreadable`）与是否截断，不读取文件内容。
- **后台打包**：`workspace.pack.start` 扫描后异步构建 ZIP，同一时间只允许一个任务（重复启动返回 409 冲突）；进度通过 `workspace.pack.status` 轮询（`scanning` → `ready` / `cancelled` / `failed`，含已处理文件数、已读字节、压缩包字节与错误）。取消后未完成的压缩包不可下载。
- **下载**：构建完成后，`GET /__agent-control-center/pack?token=…` 流式返回 `application/zip`（文件名 `workspace-<token 前 8 位>.zip`），`Cache-Control: no-store`。只有当前任务 `state==='ready'` 且 token 匹配时才返回 200，否则 404 `no such package`；清除或开始新任务后旧 token 失效。
- **清理**：`workspace.pack.cancel` 停止运行中的任务；`workspace.pack.clear` 删除最近压缩包文件并清除就绪状态（保留进度记录）。

## API

- `workspace.summary()` → 根目录数量、最近根目录、会话数、最近任务摘要与上限。
- `workspace.pack.info()` → `{ roots:[{path,sessions,lastUsedAt}], ignore:[…], defaults:[…], limits:{files,bytes,fileBytes,depth}, job }`。
- `workspace.pack.scan({root, ignore?})` → `{ ok, root, files, bytes, skipped, truncated, limits, ignore }`；不读文件内容。
- `workspace.pack.setIgnore({ignore})` → `{ ignore }`（写入插件设置并审计）。
- `workspace.pack.start({root, ignore?})` → `{ ok, token, state }`；后台构建，同一时间一个任务。
- `workspace.pack.status()` → `{ job }`（无任务时为 `null`）。
- `workspace.pack.cancel()` → `{ ok, cancelled }`；`workspace.pack.clear()` → `{ ok }`。
- `GET /__agent-control-center/pack?token=<job.token>` → ZIP 二进制下载（同前缀路由的宿主来源信任/鉴权先执行；HTTP 层只做委派，token 与任务状态由模块校验）。

## 安全与隐私

- **读取走宿主 `fs` 服务**：`fs.resolve(root)` 解析目标，`fs.listDir` 遍历、`fs.readBytes` 读取（单文件强制 32 MiB 上限）；不绕过宿主访问工作区之外的文件，不跟随 `..` 或非文件条目。
- **只写插件自有存储**：压缩包写入 `$DSH_HOME/dsh-agent-control-center/tmp/pack-<token>.zip`（临时文件原子落盘），不修改工作区，不写宿主配置或会话日志。
- **不启动子进程**：压缩使用 Node 内建 `zlib` 的 `deflateRawSync` 与插件自带的 `ZipWriter`（`lib/core/zip.js`），不调用系统 `zip` 命令。
- **下载受控**：`/pack` 与 `/api` 共用宿主来源信任判定；插件不自行判断 Host/Origin；token 是本次任务由时间派生的标识，不匹配即 404。
- **审计**：`workspace.pack.setIgnore`、`workspace.pack.start` 只记录计数/根路径等元数据，不记录文件内容；清除/取消按需记录。

## 限制

- 忽略规则只支持精确名称与末尾 `*` 前缀匹配；不支持嵌套路径模式或 `!` 取反。
- 打包会先把每个文件读入内存再压缩，因此受插件运行进程内存与单文件 32 MiB 限制；一次只允许一个任务。
- 压缩包只在插件 tmp 目录、当前任务就绪期间有效；服务重启或开始新任务后需重新打包。
- 只读取宿主 `fs` 服务能解析和列出的普通文件；不可读条目计入 `skipped.unreadable`，不会让整个扫描失败。
- 若宿主未提供 `fs` 服务（`resolve`/`listDir`/`readBytes` 缺失），模块为 `BLOCKED`，`workspace.pack.*` 返回明确不可用原因。
