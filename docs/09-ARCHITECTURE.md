# 架构说明（Host 半区 + Client 半区）

> 本文描述**当前代码**的结构与不变量，事实来源是 `index.js`、`lib/**`、`src/client/**`、`package.json`、`cordis.patch.yml`。
> 行为规格与宿主能力依据见 [01-CONTRACT.md](01-CONTRACT.md)、[05-ACCEPTANCE-EVIDENCE.md](05-ACCEPTANCE-EVIDENCE.md)；
> 面向用户的操作步骤见 [07-GUIDE.md](07-GUIDE.md)。
> 验收基线：DSH `0.2.2-rc.5` / `0.2.3-alpha.3`，Node `v24.22.2`，`profile=web` 与隔离的 `accverify` profile；当前版本 `0.41.1`。

---

## 1. 在宿主里的位置

本插件是一个**in-process 的 DSH 插件**，由宿主 Loader 按 `cordis.patch.yml` 插入一行（`id: agent-control-center`）：

| 组成 | 位置 | 作用 |
|---|---|---|
| Host 半区 | `index.js` + `lib/**` | 十一个模块（56 个 RPC）的 HTTP 通道、能力探测、存储、路径围栏、诊断与修复 |
| Client 半区 | `client.js`（由 `src/client/**` 拼接生成） | 设置里的控制台一级分区（设置与关于 / AGENTS.md / 诊断）+ 使用统计一级分区，无第三方运行时依赖 |
| 配置 | `cordis.patch.yml` 的 row `config` | 开关、存储根、备份数、台账保留期、回放窗口 |
| 包元数据 | `package.json` | `dsh.bundle.patch`、`dsh.client.platform=web`、兼容区间、`exports` |

对外提供的入口：两个设置分区（`agent-control-center` order 200 与 `agent-control-usage` order 210，均带 `settings.section` 图标）与侧栏 `sidebar.footer.action` 今日用量 chip（不在 `settings.models.footer` 放重复条）、
**一个 HTTP 前缀**（`/__agent-control-center`：仅 `GET`/`HEAD` `/health` 与 `POST` `/api`）、**一个自有存储目录**（默认 `$DSH_HOME/dsh-agent-control-center/`）。
插件不注册工具、不注册命令、不改宿主配置、不写会话日志。

```text
DSH Web GUI (browser)
├── Settings dialog
│   └── settings.section  id=agent-control-center  order=200     ← client.js
│       └── 3 console entries: about (default) / agents / diagnostics (one navigation row)
│   └── settings.section  id=agent-control-usage   order=210     ← usage first-level section
└── HTTP (same origin)
    └── /__agent-control-center/health  GET
    └── /__agent-control-center/api     POST  {method, params}
        └── index.js apply(ctx)
            ├── lib/core/http.js      宿主来源判定转发 / 信封 / 体积上限 / 状态码
            ├── lib/core/registry.js  方法白名单 + 模块状态 + dispatch
            └── lib/modules/…         11 个模块（见 MODULE_MANIFEST）
                ├── ctx.get('<service>')  ← 宿主服务（按需读取，缺失降级）
                └── lib/core/store.js     ← 插件自有存储（原子写 / 锁 / 审计）
```

## 2. Host 半区构成

### 2.1 入口 `index.js`

- 导出：`name`、`VERSION`（`0.41.1`，与 `package.json` 同步）、`HTTP_PREFIX`（`/__agent-control-center`）、`inject = []`、`apply(ctx, rawConfig)`。
- `inject = []` 是硬约束：**任何宿主服务缺失都不阻止插件激活**，只让对应模块降级为 PARTIAL/BLOCKED。
- 启动序列（`apply`）：
  1. `normalizeConfig(rawConfig)`：未知字段/类型错误/越界 → **加载期直接抛错**（fail loud，不做静默兜底）；
  2. `createCore({ctx, config, log})`：建存储、路径围栏、能力表；
  3. `registry.begin(MODULE_MANIFEST)`：按清单动态 `import()` 11 个模块并逐个初始化；
  4. 异步 boot：`storage.ensureLayout()` → 写一条 `startup` 审计 → `whenReady()`；
  5. `ctx.inject(['webServer'], …)`：创建兼容监控器、挂载前缀路由（`routeCtx.effect` 返回 disposer，插件卸载即撤销），并注册 `/api`、`/health` 的 `dispatch`/`health` 回调；`dispatch` 先做只读兼容闸再调 `registry.dispatch`。
     若 `webServer` 不存在：记一条 warn，HTTP 通道不建，页面保持 BLOCKED。
- 模块清单（`MODULE_MANIFEST`，顺序即加载顺序）：

| 模块 | 文件 | id | UI | 方法（RPC 数） |
|---|---|---|---|---|
| A 指令文件 | `lib/modules/a-agents.js` | `agents` | AGENTS.md | `agents.backups`/`diff`/`files`/`read`/`render`/`restore`/`save`/`validate`（8） |
| B 工具 | `lib/modules/b-tools.js` | `tools` | 设置与关于 → 工具清单（`components/tools-panel.js`） | `tools.detail`/`list`（2） |
| D 用量 | `lib/modules/d-usage.js` | `usage` | 使用统计（一级分区） | `usage.*` 共 14 个（含 `usage.limits.get`/`set` 兼容方法，见下） |
| F 诊断 | `lib/modules/f-diagnostics.js` | `diagnostics` | 诊断 | `diagnostics.export`/`fix`/`run`（3） |
| G 模板 | `lib/modules/g-templates.js` | `templates` | AGENTS.md 模板弹窗 | `templates.*` 9 个（`list`/`get`/`preview`/`apply`/`create`/`update`/`delete`/`import`/`export`） |
| H 概览聚合 | `lib/modules/h-overview.js` | `overview` | 设置与关于名片与「环境与模块」 | `overview.summary`（1，轻量并行聚合） |
| L 健康 | `lib/modules/l-health.js` | `health` | 诊断「技术详情」 | `health.compat`/`drift`/`origins`/`plugins`/`sections`/`settings`/`summary`（7） |
| M 额度 | `lib/modules/m-quota.js` | `quota` | 使用统计额度卡与「额度来源与设置」折叠 | `quota.catalog`/`list`/`opendesign.poll`/`signOut`/`start`/`status`（6） |
| O 温度 | `lib/modules/o-temperature.js` | `temperature` | 设置与关于 → 模型与时区 | `temperature.get`/`set`（2） |
| P 时区 | `lib/modules/p-timezone.js` | `timezone` | 设置与关于 → 模型与时区 | `timezone.get`/`set`（2） |
| Q 设置 | `lib/modules/q-prefs.js` | `prefs` | 设置与关于偏好草稿表单 | `prefs.get`/`set`（2） |

合计 **56 个 RPC**。已退役模块 `sessions`、`meta`、`instruction`、`workspace`、`remote` 及其文件、`lib/core/zip.js` 均已删除；`agents.list`/`agents.summary`/`agents.ignored`/`diagnostics.summary`/`diagnostics.prompt`/`overview.summary.short`/`templates.render`/`templates.summary`/`tools.summary`/`quota.summary`/`prefs.summary`/`temperature.summary`/`timezone.summary` 也已删除（不再强制要求 `<id>.summary`）。

### 2.2 核心设施 `lib/core/`

| 文件 | 职责 | 关键不变量 |
|---|---|---|
| `index.js` | 配置校验、存储根解析、能力表/围栏装配、`createCore` | 配置错误抛错；`storageDir` 必须绝对路径；默认根 `$DSH_HOME/dsh-agent-control-center` |
| `http.js` | 唯一 HTTP 通道：路由、宿主来源判定转发、请求体读取、JSON 信封、状态码 | 只服务 `/health` 与 `/api`；`/api` 只收 POST + `application/json`；请求体上限 1 MiB、读取超时 10 s；不自行判定 Host/Origin，只转发 `connection.requestRejection`/`admit` 的结果；响应头 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` |
| `registry.js` | 模块加载、方法注册、状态机、dispatch | 方法名必须 `<moduleId>.` 前缀且全局唯一；重复/越界 → 该模块 BLOCKED；未知方法 → 404；BLOCKED 模块 → 501 |
| `caps.js` | 21 个宿主服务的能力表 | `ctx.get(name)` 探测关键方法是否存在；**否定结果不缓存**（启动顺序未到不算缺失），肯定结果缓存 |
| `store.js` | 自有存储：state/ledger/audit/backup/templates/tmp | 按文档种类串行锁；原子写；损坏隔离；审计轮转（4 MiB）且只记操作/目标/结果 |
| `atomic.js` | 原子文件原语 | 同目录临时文件 → `fsync` → `rename` + 目录 fsync（尽力）；目录 `0700`、文件 `0600`；读容忍缺失与损坏 |
| `paths.js` | 路径围栏 | `realpath` 规范化后必须严格位于允许根内；写要求文件在**发现过程产出的白名单**里 |
| `errors.js` | `ApiError` 与 code→HTTP 映射 | 错误 message 是用户可读短句，不含堆栈/凭据/文件正文 |
| `util.js` | 参数校验、哈希、脱敏、日期等 | 参数统一 `paramsObject` + 类型/长度/范围校验；拒绝 `__proto__`/`constructor`/`prototype` 键 |
| `markdown-checks.js` | AGENTS.md 的 11 条检查（10 条确定性 + 1 条分析建议） | 规则 id 固定；只有 `suspected-conflict` 属于分析建议（`category: analysis`），其余 10 条为确定性问题 |
| `diff.js` | 统一 diff（带行数上限） | 差异用于 409 提示、备份对比、模板预览，超长截断并标注 |
| `usage-ledger.js` | 用量台账折叠与视图 | 幂等键 `session.id + event.seq`；按本地日聚合；非法日期键被忽略并上报 |
| `cache.js` | 只读派生数据的读穿缓存（工具清单、诊断全量结果、恢复扫描） | 动态 TTL（支持函数 getter，读取时按当前生效 TTL 判过期，调小或设 0 立即作用于存量条目）+ LRU 上限；同一 key 并发共享计算；`refresh:true` 绕过缓存 |
| `price-table.js` | 本地价格表加载（`usagePriceTablePath`，仅 YAML 配置）与价格解析 | 20 MiB 有界读取、拒绝 `/proc`/`/sys`/`/dev`、缓存键含大小、失败缓存 30 秒 |

### 2.3 配置校验

`normalizeConfig` 对每个字段做显式校验（布尔/整数区间/绝对路径），未知字段直接报错——**但 `REMOVED_FIELDS`（15 项：11 个 `autoContinue*` 加上 `exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy`）只警告忽略、不抛错**。
默认值：`enabled true`、`storageDir ""`、`maxBackups 20`、`usageRetentionDays 180`、`usageReplaySessions 200`、`usageRecordsSessions 20`、`usageReplayDays 30`、`usageMaxLogBytes 128 MiB`；价格、峰谷、额度、代理与 `cacheTtlMs` 字段见 `lib/core/index.js` 的 `CONFIG_DEFAULTS`。
校验后写入内存的派生字段：`storageRoot`、`dshHome`，并用非枚举 Symbol `EXPLICIT_CONFIG_KEYS` 携带用户原始 YAML 中显式写过的键集合（传给 `createCore({ rawInput })` 后存为 `core.explicitConfigKeys`）。

### 2.4 热覆盖机制（`prefs` 与 `core.config`）

- `prefs.set({ entries, reset })` 写入 `state.json` 的 `settings.configOverrides`（只含 `EDITABLE_CONFIG_FIELDS` 16 项键），先全量校验再在一次 `updateState` 锁内原子落盘。
- `core.config` 是普通对象 `{ ...rawConfig }`（支持 `structuredClone`）；`core.applyConfigOverrides(map)` 原地更新可编辑键属性并同步回退基线，**按排序键比较新旧 override 签名，内容未变化时不触发 `onConfigChange` listener**（避免无意义的缓存抖动）。
- 消费端缓存联动：`usage` 只在计价/峰谷/保留/上限等键变化时清 `todayCache`；`m-quota` 在 `quotaAutoDetect`/`quotaDetectLocalLogins`/`quotaProxy`/`quotaProviders` 变化（含 `undefined ↔ 值` 的首次设置与重置）时清 `detectCache`/`cache`/`negative` 并用 `cacheGeneration` 防止旧 in-flight 探活回写；存储 `setMaxBackups` 即时生效；`usage.limits.get/set` 直接读写同一 `configOverrides.usageMaxLogBytes`（与 `prefs` 同一存储，消除双写分裂）。

## 3. 请求流

### 3.1 一次页面请求

```text
浏览器 settings 页面
  └─ ACC.api(method, params)                         // client.js，new URL('__agent-control-center/api', document.baseURI)
      POST /__agent-control-center/api  {method, params}
      credentials: 'same-origin'
      Content-Type: application/json
  └─ host webServer 前缀路由（index.js 注册，HTTP_PREFIX）
  └─ lib/core/http.js
      1) 路径规范化：只接受 <prefix>/api 与 <prefix>/health，其它（含旧 /pack）→ 404
      2) 来源信任：转发宿主 connection.requestRejection(request) 或 connection.admit(request) 的 401/403
         └─ 插件不判断 Host/Origin；connection 调用抛错只记日志并按宿主已放行处理
         └─ 记录最近访问（layer/code/host/origin/status），供诊断「来源」视图展示
         └─ 401/403 直接返回，不执行任何模块逻辑
      3) /api：只收 POST，Content-Type 必须 application/json（否则 415）
      5) 读请求体：≤1 MiB（超限 413）、10 s 超时（408）；JSON 解析 → {method, params}
      6) perm = { loopback: true, authenticated: true, readOnly: false }   // 通过宿主来源判定即视为已认证
      7) 只读兼容闸（index.js dispatch）：method ∈ HOST_WRITE_METHODS 且 compat.status !== 'ready' 或 compat.readOnly === true → 403
      8) registry.dispatch(method, params, {request, perm, log})
  └─ lib/core/registry.js
      9) await ready（模块加载/初始化完成）
      10) 方法白名单：未注册 → 404；模块 BLOCKED → 501（附 detail）
      11) 调用模块方法（模块内：参数校验 → 能力守卫 → 路径围栏 → 宿主服务/存储）
  └─ 模块（11 个模块）
      12) ctx.get(service) 逐项探测：`typeof svc?.method === 'function'` 不满足 → {available:false, reason}
      13) 读取宿主服务（fs/sessionQuery/workspaceRegistry/agents/…）或自有存储
          └─ 写操作：storage.withLock → 备份/校验 → 宿主 fs.writeText(…, sandboxPolicy) → 回读 → 审计
  └─ 回到 http.js
      14) 成功：HTTP 200 {ok:true, value}
          失败：HTTP <status> {ok:false, error:{code, message, hint?}}
  └─ 浏览器
      15) 解包 value / 抛 ApiError{code,message,hint,status} → 页面三态（loading/error/empty）
```

### 3.2 `/health`

`GET <prefix>/health`（`HEAD` 也可）返回：

```
{ ok: true, value: {
    version, compat: { status, level, version, versionSource, versionKnown, tested, readOnly, limits, reasons },
    prefix, startedAt, storageRoot,
    config: { exposeDelete, maxBackups, usageRetentionDays, aiAnalysisEnabled },
    capabilities: { <21 个服务>: { present, methods, detail } },
    modules: [ { id, titleKey, order, state, detail, methods } ]   // registry.refresh()
} }
```

`refresh()` 每次按当前能力表重算状态：**启动顺序早于服务挂载时算出的负状态不会固化**。

### 3.3 错误与状态码

| code | HTTP | 触发场景（典型） |
|---|---|---|
| `bad_request` | 400 | 参数缺失/类型错误/超长、非法 JSON、非法路径参数 |
| `forbidden` | 403 | 宿主来源判定拒绝；只读兼容闸拦截宿主写方法；宿主沙箱拒绝写（`FS_SANDBOX_DENIED`/`FS_PERMISSION_DENIED`）；路径越界/不在写白名单 |
| `not_found` | 404 | 未知方法（含已退役模块的方法）、文件/备份/模板不存在或未知 HTTP 路径（含已删 `/pack`） |
| `conflict` | 409 | 保存/恢复时内容哈希或宿主版本不一致（磁盘未被覆盖） |
| `too_large` | 413 | 请求体 >1 MiB；内容超过单文件上限 |
| `unsupported_media_type` | 415 | `/api` 非 `application/json` |
| `unprocessable` | 422 | 模板文档不可处理（schema/可执行内容） |
| `internal` | 500 | 未预期失败；`hint` 截断 200 字符，不泄露文件正文 |
| `not_supported` | 501 | 宿主缺少能力（如删除会话、宿主配置写入） |
| `not_ready` | 503 | 依赖未就绪（备份失败拒绝写入、会话服务未加载等） |

`method_not_allowed`（405）用于 `/api` 的非 POST、`/health` 的非 GET/HEAD 等不匹配方法。
错误信封只带 `code/message/hint`；内部堆栈只进宿主日志（`[agent-control-center]` 前缀）。

## 4. Client 半区

- **构建**：`scripts/build-client.mjs` 按 `kernel.js → i18n/*.js（字典序）→ components/*.js（字典序）→ pages/*.js（字典序）→ app.js` 拼成单文件
  `client.js`，外层是宿主要求的懒加载 CJS：`window.__ModuleLoader__.load({ id, factory })`；`factory` 内只允许
  `require('react')`。构建期做四件事：语法检查、执行一次 factory 自检、zh/en i18n key 集合一致性校验、体积上限
  （1.5 MiB）检查。**`client.js` 是产物，不手改**。
- **插件对象**：`apply(ctx)` 里注册——locale 字典（`ctx.locale.register('acc', DICT)`）、
  样式（`<style data-plugin="dsh-agent-control-center">`，只用宿主 `--dsw-alias-*` token）、
  两个设置分区（`agent-control-center` order 200、`agent-control-usage` order 210）、对应 `settings.section.icon`、
  侧栏今日用量 chip（`sidebar.footer.action`）；不在 `settings.models.footer` 注册温度/时区（改由 `ACC.settingsCards` 给 About 复用）。
  `label` 从 `ctx.locale.bind(NS)` 取得，语言切换时刷新。
- **页面与共享组件**：当前 `src/client/pages/` 有 **4 个活动页面**：`about.js`、`agents.js`、`diagnostics.js`、`usage.js`，每个都调 `ACC.registerPage({ id, titleKey, descriptionKey, order, render, inConsole? })`；另有共享组件 `src/client/components/tools-panel.js`（挂 `ACC.toolsPanel.ToolsPanel` 供 About「工具清单」调用，不注册页面）。
  外壳 `app.js` 负责单行页面导航（`acc-tabs`，控制台只列 `inConsole !== false` 的 3 个入口：`about`(默认)/`agents`/`diagnostics`）、共享组件（含 `ACC.settingsCards` 温度与时区卡片）、CSS 与两个设置一级分区。
  所有数据通过 `ACC.api()` 取数，不直接 `fetch` 其它地址：About 使用 `overview.summary`（名片与环境模块）、`prefs.get/set`、温度/时区、`usage.setEnabled`、价格覆盖与 `tools.list`/`tools.detail`（工具清单组件）以及 `quota.catalog`；AGENTS 用 `agents.*` 与 `templates.*`（生效预览走 `agents.render`）；诊断用 `diagnostics.*` 与 `health.*`；使用统计用 `usage.*` 与 `quota.*`。诊断「技术详情」按子视图懒加载健康方法。
- **数据访问**：`ACC.api(method, params, {signal})` 使用**文档相对 URL**（`new URL('__agent-control-center/api', document.baseURI)`；
  宿主带 `<base href="./">`，绝对路径在子路径部署会 404），保留 `credentials: 'same-origin'`。
  页面必须实现 loading / error（可重试，显示 code+message）/ empty（给下一步动作）三态；卸载时清理定时器与
  `AbortController`；轮询不快于 1 次/秒。
- **视觉**：只用真实主题 token（`--dsw-alias-*`、`--dsw-radius-*`、`--dsw-font-*`、`--dsw-focus-ring-*`），
  不写暗色 `@media` 分支（宿主在 `<body>` 覆盖同名变量），危险操作单独分组 + `C.Modal` 二次确认。
- **i18n**：`zh` 与 `en` key 集合必须完全一致（构建期 fail）；中文为主语言，英文界面不得出现中文（`rawHostText` 折叠区除外，
  那里保留宿主原文并在英文下默认收起）。

## 5. 存储布局

```text
$DSH_HOME/dsh-agent-control-center/          # 目录 0700；storageDir 可覆盖为绝对路径
├── state.json              # {version:1, settings:{usageEnabled, configOverrides, temperature…, timezone…}, pricing:{overrides}, agents:{}, …}
├── usage-ledger.json       # {version:1, updatedAt, cursor:{<sessionId>: lastSeq}, days:{<YYYY-MM-DD>: {…}}}
├── audit.jsonl             # 追加式审计：{ts,op,target,result,detail}；4 MiB 轮转；不含正文/凭据
├── backups/
│   └── <basename>-<sha256(path)[:10]>/
│       ├── <ISO 时间戳>.md            # 写前原文件内容
│       └── <ISO 时间戳>.md.meta.json  # {version:1, file, sourcePath, hash, bytes, createdAt, note}
├── templates/              # 用户模板 <name>.json（名称限 [A-Za-z0-9._-]{1,80}）
├── cache/                  # 派生数据预留目录
└── tmp/                    # 原子写临时区；可安全清理
```

| 文档 | 写入方式 | 版本与损坏处理 |
|---|---|---|
| `state.json` | `store.updateState`（`withLock('state')`）→ 原子写 | `version` 高于支持值 → 抛 `not_supported` 并切只读；JSON 损坏 → 改名 `.corrupt.<ts>` 隔离后重建默认值 |
| `usage-ledger.json` | `store.updateLedger`（`withLock('ledger')`） | 同上；`sanitizeLedger` 剔除非法日期键与结构 |
| `audit.jsonl` | `appendFile`（0600） | 超过 4 MiB 时清空重写（保留最新一段），不阻塞业务 |
| 备份 | `addBackup` → 原子写 + `pruneBackups` | 每个文件最多 `maxBackups` 份；名称/时间戳冲突自动加后缀 |
| 用户模板 | `writeTemplate` / `deleteTemplate` | 名称正则校验；模板文档 schema 版本 1 |

- 所有 JSON 写入都是「同目录临时文件 → fsync → rename」，读路径对缺失/损坏文件容错。
- 同一文档种类的读-改-写经单队列串行化：`withLock('state'|'ledger'|'templates'|'agents:<backupKey>')`
  （审计是逐行 `append`，不参与文档锁）。
- 卸载插件不会删除该目录；删除即彻底清理插件数据。

## 6. 文件系统围栏与写入守卫

**允许根**（`createCore` 装配，模块 A 还会把发现到的指令目录加入根）：

- 读：`$DSH_HOME`、`process.cwd()`、（可选）`$DSH_INSTALL_DIR`，以及模块 A 从宿主状态/发现逻辑得到的指令目录；
- 写：`$DSH_HOME`、`process.cwd()`，以及发现到的指令目录。

**判定**（`lib/core/paths.js`）：先对路径做 `realpath`（对不存在的尾部按最近的已存在祖先解析，避免 symlink 逃逸），
再要求严格位于某个根内（等于根本身也不算）；写操作额外要求目标文件**在发现过程产出的白名单里**（`resolveWrite(candidate, allowList)`）。

**写入守卫**（模块 A，`agents.save` / `agents.restore` 共用一条管线）：

1. `storage.withLock('agents:<backupKey>')` 串行化同一文件；
2. 读磁盘 → 比对调用方 `expectedHash`（不一致 → 409，附差异统计与 `expected/actual` 前缀；`force` 才继续）；
3. **写前备份**（备份失败 → 503，拒绝写入）；
4. 经宿主 `fs` 写入：`fs.resolve(path)` → `fs.writeText(target, content, {kind:'replaceIfVersion', version}, signal, sandboxPolicy)`；
   `sandboxPolicy` 来自 `ctx.get('sandboxPolicy')?.resolve({session})`，避免省略时只看部署默认 mode；
   `fs` 服务缺失时退化为 `writeFileAtomic`（仍过写根与白名单校验），此时读取结果标 `guard:'hash-only'`；
5. 回读校验：hash 不一致 → 用第 3 步备份回滚（带当前版本守卫），再抛 500（回滚失败会明确说明）；
6. 审计 `agents.save`/`agents.restore`（结果 `ok`/`write_failed`/`rollback`/`rollback_failed`）。

宿主 `fs` 错误映射：`FS_STALE_VERSION`→409、`FS_SANDBOX_DENIED`/`FS_PERMISSION_DENIED`→403、
`FS_NOT_FOUND`→404、`FS_NOT_TEXT`/`FS_NOT_REGULAR_FILE`→501、其它→500。


## 7. 扩展点

> 所有扩展都**不需要改宿主**，也都不需要新增运行时依赖。改完后必须过第 9 节门禁。

### 7.1 新增一个 Host 模块

1. 新建 `lib/modules/<letter>-<id>.js`，默认导出 `createModule(core)`，返回 `{ id, title, order, requires, init?, probe?, methods }`；
   方法名必须 `<id>.<action>`，并提供一个 `<id>.summary` 供总览/诊断聚合（`docs/04-MODULE-AUTHORING.md` 的契约要求）。
2. 在 `index.js` 的 `MODULE_MANIFEST` 追加一条 `{ id, load: () => import('./lib/modules/<letter>-<id>.js') }`。
3. 客户端：在现有 4 个页面（或新建 `src/client/pages/<id>.js` 调 `ACC.registerPage`，或建 `src/client/components/` 共享组件）里接入，并更新对应 i18n 片段（zh/en 同 key 集合）。
4. 测试：新建 `tests/<id>.test.mjs`；在 `scripts/verify.mjs` 的 `MODULES` 表登记该模块的 id、Host 文件、页面文件、i18n 文件与测试路径（当前 11 个模块均有页面/组件归属）。
5. 文档：若页面面向用户，更新 README 能力表与 `docs/07-GUIDE.md`。
6. 门禁：`node scripts/build-client.mjs && node --test && node scripts/verify.mjs`。

### 7.2 新增一个页面

1. 在 `src/client/pages/` 新建脚本，调 `ACC.registerPage({ id, order, titleKey, render })`（需要独立一级分区时才用 `inConsole: false`）；页面内用 `ACC.api()` 取数。
2. 在 `src/client/i18n/` 新增对应词条（`nav.<id>` 必须有，zh/en 对齐）。
3. 不新增 `document`/`fetch`/第三方 `require`；样式优先复用 `app.js` 的 `acc-*` class 与宿主 token。
4. 页面必须在 loading/error/empty 三态下都可读，并为破坏性操作加二次确认。
5. 若页面依赖 Host 数据，按 7.1 同时新增模块；纯展示页面可只读已有方法。

### 7.3 新增一个诊断项

1. 在 `lib/modules/f-diagnostics.js` 的探针数组追加 `{ id, group, title, run, fixable, fix? }`；
   `id` 用 `<group>.<name>`，`group` 必须是已有十组之一（host/capabilities/presets/instructions/tools/sessions/usage/config/storage/permission）。
2. `run()` 返回 `{ status:'ok'|'warn'|'error'|'unknown', evidence, impact, action, fixable? }`；**只读**，不改宿主数据。
3. 若 `fixable: true`，`fix()` 只能操作插件自有存储，并返回动作描述；修复后会自动复检。
4. 在 `src/client/i18n/diagnostics.js` 补 `diagnostics.check.<id>` 与 `diagnostics.impact.<id>` / `diagnostics.action.<id>`（zh/en）。
5. 门禁同 7.1。

### 7.4 新增一个内置模板

1. 在 `templates/` 放一个 `<id>.json`：`{ schemaVersion:1, id, category, title:{zh,en}, description:{zh,en}, target, tags, variables[], content }`。
2. `category` 必须是 `agents|convention|persona|tooling|diagnostics` 之一；`variables[].name` 使用 `[A-Za-z_][A-Za-z0-9_]{0,39}`。
3. `content` 只允许纯文本 + `{{name}}` 占位符；**禁止可执行内容**（脚本、`eval`、函数构造器、事件属性、Cordis `!!js`），
   否则 `templates.list` 会把它标记为「校验失败」并拒绝应用。
4. 重启宿主后自动出现在模板页（`g-templates` 的 `init()` 读取内置目录，只读）。

### 7.5 新增一个配置字段

1. 在 `lib/core/index.js` 的 `DEFAULTS` 增加默认值，并在 `normalizeConfig` 增加显式类型/范围校验
   （未知字段必须继续报错——这是 fail-loud 约束）。
2. 在 `cordis.patch.yml` 的 row `config` 写入默认值并注释含义；若字段影响对外契约，同步 README 配置表。
3. 使用方从 `core.config.<field>` 读取；不要新增隐式默认（缺省值必须来自 `DEFAULTS`）。

## 8. 设计约束（改动前先读）

1. **零运行时依赖**：`dependencies` 为空，唯一 peer 是宿主提供的 `@deepseek-ai/cordis`。Host 只用 Node 内建模块。
2. **只 require 宿主原语**：客户端只允许 `require('react')`（`verify.mjs` 的 `ALLOWED_REQUIRES` 白名单），
   Host 只通过 `ctx.get(name)` 使用宿主服务，不 import 宿主内部实现。
3. **真实数据纪律**：能力缺失返回 `{available:false, reason, hint?}`，**禁止**用 0/示例值冒充；统计口径必须与
   `TokenUsage` 真实字段一致（`inputTokens` 只是未缓存输入）。
4. **不伪造能力**：没有删除 API 就不提供删除；没有宿主配置写路径就报 `not_supported`；没有 `shutdown` 钩子就写时持久化。
5. **写入最小化**：写宿主文件仅限用户确认过的指令文件保存/恢复（`agents.save`/`agents.restore`）与模板应用（`templates.apply`），均走备份 + 版本守卫；其余写入仅限插件自有存储（偏好覆盖 `prefs.set`、价格覆盖 `usage.prices.set`、时区 `timezone.set`、采集开关 `usage.setEnabled`、温度状态、用户模板增删改/导入、`diagnostics.fix` 自有存储修复、OpenDesign 登录凭据 `quota.opendesign.*`），其中 `HOST_WRITE_METHODS`（16 项）受只读兼容闸约束；不写会话日志、不改 `cordis.patch.yml`、不改外部 Cloudflare 设施。
6. **围栏优先**：任何路径先过 `core.paths`；任何写先过备份与版本守卫；任何 `ctx.get` 结果先做方法存在性守卫。
7. **失败显式**：配置错误 fail loud；请求错误带稳定 code；内部错误只给短 message + hint，堆栈进日志/审计。
8. **脱敏**：审计不写正文/凭据；导出与诊断不返回 `settings.describe()` 明文、不读凭据值；预设 YAML 遮蔽 secret 行。
9. **按需联网、无子进程**：用量统计不联网；网络只用于显式/自动发现的额度查询；不做远程 Cloudflare API 写入，也不做回环来源自探测；不建子进程、不 `eval`。
10. **双语成对**：界面文案必须 zh/en 同 key；文档改动保持中文版与英文版同一事实。
11. **生成物不手改**：`client.js` 由 `scripts/build-client.mjs` 生成；改 `src/client/**` 后必须重新构建。
12. **缓存不是事实来源**：只用 `core/cache.js` 缓存只读派生结果；TTL 与条目数有硬上限，`available:false`/异常结果不入缓存，
    带 `refresh:true` 的调用绕过缓存。缓存失效只能意味着「重新读宿主」，不能返回陈旧数据冒充实时。
13. **单进程假设**：「运行中」判据是 `agents.get(id)?.status === 'running'`；`not-live` 只代表不在本进程内存，不能推断「没在跑」。

## 9. 门禁与证据

```bash
node scripts/build-client.mjs      # 生成 client.js + 语法/factory/i18n 对齐/体积自检
node --test tests/*.test.mjs       # 行为测试
node scripts/verify.mjs            # 契约门禁：必需文件、模块完整性、client 禁用模式、包元数据
```

- `package.json` 的 `npm run verify` = build + verify；CI（`.github/workflows/ci.yml`）在 Node 22 与 24 上跑
  build → `node --test` → verify → `npm pack` 产物的冒烟检查。
- 测试不联网、不读写真实 `$DSH_HOME`（用 `makeTempHome` + `fakeCtx`），不需要 `npm install`。
- 发布由 `node scripts/release.mjs patch|minor|major` 串起：build → 全量测试 → verify → 版本号 → pack → commit/tag/push → publish。
- 证据分级（`VERIFIED` / `SOURCE-CONFIRMED` / `INFERRED` / `UNKNOWN`）与逐条验收结果见 `docs/05-ACCEPTANCE-EVIDENCE.md`；
  未验证项不要写成已验证。

## 10. 版本、迁移与兼容

- 插件版本 `0.41.1`；宿主兼容 `>=0.2.1-rc.1 <0.3.0`（`engines.dsh` 与 `dsh.compatibility.dsh` 同值），
  在 `0.2.2-rc.5` 上开发与验收；Node `>=22.19`；支持 `web` 与 `desktop` profile（同一 Web 客户端）。
- 版本窗口、能力依赖矩阵与升级检查清单见 [08-COMPATIBILITY.md](08-COMPATIBILITY.md)（兼容层模块 `lib/core/compat.js`，接线状态以当前 `index.js` 为准）。
- DSH 公共 API 处于 pre-stable：插件通过能力表探测与模块降级保证「宿主缺服务时不炸整个插件」，
  但升级到兼容区间外仍可能改变接线；升级后先看 `/health` 的 `capabilities`/`modules` 与诊断页。
- 存储文档都带 `version`：低版本按迁移函数升级；**高于插件支持的版本 → 只读 + 明确报错**，绝不覆盖。
  `client.js` 头部注释带包名与版本，便于确认 GUI 实际加载的是哪一份产物。
- 卸载残留只有自有存储目录；升级 0.41.1 时 `store.js` 自动清理旧 `state.remote` Token、`settings.workspacePack`、`ignoredIssues`、`trend`/`meta` 残留并把 `settings.limits.maxLogBytes` 迁移到 `configOverrides.usageMaxLogBytes`，无需手工迁移。
