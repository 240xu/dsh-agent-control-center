# DSH Agent Control Center · 内部实现契约 v1

> **现行说明（0.41.0）**：本文记录当前生效的实现契约（模块清单、HTTP 路由与来源信任、只读闸、客户端页面归属与存储布局）。0.41.0 起插件收敛为 **11 个后端模块、56 个 RPC、16 项只读写闸方法**；已退役的 `sessions`、`meta`、`instruction`、`workspace`、`remote` 五个模块、`/pack` 下载路由及旧配置字段不在现行契约内（历史依据见早期验收存档，升级差异见 [README.zh.md](../README.zh.md) 与 [CHANGELOG.md](../CHANGELOG.md)）。与代码冲突时以 `index.js`、`lib/**`、`src/client/**` 及 [09-ARCHITECTURE.md](09-ARCHITECTURE.md)、[19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。
> 目标宿主：DSH `>=0.2.1-rc.1 <0.3.0`（实测基线 `0.2.2-rc.5` / `0.2.3-alpha.3`），Node `>=22.19`。

---

## 1. 包结构与身份

```
dsh-agent-control-center/
├── package.json            # name=dsh-agent-control-center, type=module, exports{., ./client, ./icon, ...}
├── cordis.patch.yml        # 只 insert 本插件自己的 row（不含已退役字段）
├── index.js                # Host 入口（VERSION='0.41.0'，HOST_WRITE_METHODS 16 项）
├── client.js               # Client 半区【构建产物，勿手改】由 scripts/build-client.mjs 生成
├── lib/
│   ├── core/               # 基础设施（原子写/存储/信封/路径围栏/diff/配置/缓存/价格表…）
│   └── modules/            # 11 个后端模块文件（见 §2.5）
├── src/client/             # Client 源码（拼接式，无第三方打包器）
│   ├── kernel.js           # 内核：注册表 / i18n / fetch / 共享组件
│   ├── components/         # 非页面共享组件：tools-panel.js（工具清单，挂在「设置与关于」）
│   ├── pages/              # 4 个活动页面：about.js / agents.js / diagnostics.js / usage.js
│   ├── i18n/               # 7 个 zh/en 词条片段（about/agents/common/diagnostics/templates/tools/usage）
│   └── app.js              # 外壳：控制台 3 入口导航 + 使用统计一级分区 + 侧栏今日用量 chip
├── locale/{zh,en}.json     # 包元数据文案（meta.title / meta.description / meta.detail）
├── icon.svg
├── scripts/build-client.mjs
├── scripts/verify.mjs      # 静态自检：契约/禁用清单/文件存在性/i18n 对齐
├── tests/*.test.mjs        # node --test
└── docs/                   # 文档与验收记录
```

| 标识 | 值 |
|---|---|
| npm 包名 / client module id | `dsh-agent-control-center` |
| loader row id | `agent-control-center` |
| 一级设置分区 id | `agent-control-center`（order `200`，Agent 控制台）与 `agent-control-usage`（order `210`，使用统计），各自带同 id 的 `settings.section.icon` |
| HTTP 前缀 | `/__agent-control-center`（仅 `GET`/`HEAD` `/health` 与 `POST` `/api`；**`/pack` 已删除**） |
| 自有存储 | `$DSH_HOME/dsh-agent-control-center/` |
| locale 命名空间 | `acc` |
| 版本 | `0.41.0` |
| 兼容声明 | `dsh.compatibility.dsh = ">=0.2.1-rc.1 <0.3.0"`，`engines.dsh` 同区间 |

`package.json` 关键字段（保持语义）：

```jsonc
{
  "type": "module",
  "main": "index.js",
  "exports": { ".": "./index.js", "./client": "./client.js", "./icon": "./icon.svg", "./locale/*.json": "./locale/*.json", "./package.json": "./package.json" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "inject": ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-settings"] },
    "compatibility": { "dsh": ">=0.2.1-rc.1 <0.3.0", "profiles": ["web", "desktop"] }
  },
  "peerDependencies": { "@deepseek-ai/cordis": "^4.0.1" }
}
```

---

## 2. Host 半区

### 2.1 入口 `index.js`

```js
export const name = 'dsh-agent-control-center'
export const VERSION = '0.41.0'   // 与 package.json 同步
export const HTTP_PREFIX = '/__agent-control-center'
export const inject = []            // 不硬注入任何服务：任何服务缺失都不阻止激活
export function apply(ctx, rawConfig) { /* normalizeConfig(rawConfig) → createCore({..., rawInput: rawConfig}) → registry.begin → 挂路由 */ }
```

- 路由注册：只注入 `webServer` 以挂载前缀路由；`connection` 通过 `routeCtx.get('connection')` 按需读取并交给 `createHttp({ getConnection })`：

```js
ctx.inject(['webServer'], (routeCtx) => {
  const webServer = routeCtx.get('webServer')
  if (!webServer || typeof webServer.register !== 'function') return
  const http = createHttp({
    prefix: HTTP_PREFIX,
    version: VERSION,
    getConnection: () => { try { return routeCtx.get('connection') } catch { return undefined } },
    dispatch, // 先检查 HOST_WRITE_METHODS 的只读兼容闸，再 registry.dispatch
    health,   // 返回 version/compat/prefix/startedAt/storageRoot/config/capabilities/modules
  })
  routeCtx.effect(() => webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: http.handler }), 'acc: route')
})
```

- `index.js` 传给 `normalizeConfig` 的是用户原始 `rawConfig`；`normalizeConfig` 通过非枚举 `EXPLICIT_CONFIG_KEYS` Symbol 记录用户显式写过的键，`createCore({ rawInput: rawConfig })` 把该集合保存在 `core.explicitConfigKeys`，供 `q-prefs` 区分 `source: 'config'` 与 `'default'`。
- 其它服务一律**按需读**：`ctx.get(name)`（包 try/catch，缺失返回 undefined），或在 `ctx.inject([...names], cb)` 分组里注册。
- 模块初始化：11 个模块逐个 `try/catch` 加载与 `init()`；任一模块抛错只让该模块 BLOCKED，不影响整行激活。

### 2.2 HTTP 契约

| 项 | 规则 |
|---|---|
| `GET` / `HEAD <PREFIX>/health` | 200，`{ok:true,value:{version,compat:{...},prefix,startedAt,storageRoot,config:{...core.config},capabilities,modules}}`；`compat` 为 `{status:'ready'\|'detecting', level, version, versionSource, versionKnown, tested, readOnly, limits, reasons[]}` |
| `POST <PREFIX>/api` | 唯一 RPC 通道，body `{method:string, params?:object}` |
| Content-Type | `/api` 必须含 `application/json`，否则 415 |
| body 上限 | 1 MiB（超限 413）；读取超时 10 s（408） |
| 方法白名单 | 未注册 method → **404**；已退役模块的 method（`workspace.*`、`remote.*` 等）同样返回 404 |
| 来源信任与鉴权 | **由宿主负责**：`connection.requestRejection(request)` 或 `connection.admit(request)` 返回 401/403 时直接返回；`admit` 调用抛错时记日志并按宿主已放行处理。插件不建 Host/Origin 围栏；`allowedOrigins` 已加入 `REMOVED_FIELDS`（旧配置只警告忽略，不展示也不参与判定） |
| 成功 | HTTP 200，`{ok:true,value}` |
| 失败 | `{ok:false,error:{code,message,hint?}}`，HTTP 状态由 code 映射：`bad_request`400 / `forbidden`403 / `not_found`404 / `conflict`409 / `too_large`413 / `unsupported_media_type`415 / `unprocessable`422 / `internal`500 / `not_supported`501 / `not_ready`503 |
| 其它方法 | 405（非 POST 的 `/api`、非 GET/HEAD 的 `/health` 及其它非 GET/HEAD 请求） |
| 其它路径 | 404（含已删除的 `/__agent-control-center/pack`） |

- 所有 handler 返回纯 JSON 可序列化值；单响应正文 ≤ 2 MiB（超限由模块自行截断并标记 `truncated:true`）。
- handler 签名：`async (params, context) => value`，`context = { request, perm, log }`（外部 HTTP 构造的 `context` 不含 `internal` 字段，调用方无法伪造内部旁路）。

#### 2.2.1 只读写闸 `HOST_WRITE_METHODS`（16 项，原样摘自 `index.js`）

```js
export const HOST_WRITE_METHODS = Object.freeze([
  'agents.save',
  'agents.restore',
  'templates.apply',
  'templates.create',
  'templates.update',
  'templates.delete',
  'templates.import',
  'diagnostics.fix',
  'usage.prices.set',
  'timezone.set',
  'temperature.set',
  'usage.setEnabled',
  'prefs.set',
  'quota.opendesign.start',
  'quota.opendesign.poll',
  'quota.opendesign.signOut',
])
```

当 `compat.status !== 'ready'` 或 `compat.readOnly === true` 时，以上 16 个方法在 `registry.dispatch` 之前直接返回 403 `forbidden`；只读方法与插件自有存储的普通读取不受影响。（`usage.limits.set` 与 `usage.setEnabled` 写入插件自有 state，保留为后端兼容方法，不在 `HOST_WRITE_METHODS` 中；前端已不再调用 `usage.limits.*`。）

### 2.3 模块 id 与方法前缀

11 个 `module.id` ∈ `agents | tools | usage | diagnostics | templates | overview | health | quota | temperature | timezone | prefs`。
示例：`agents.files`、`agents.read`、`agents.save`、`usage.overview`、`diagnostics.run`、`prefs.get`。已退役前缀（`sessions`、`meta`、`instruction`、`workspace`、`remote`）不再注册。

**0.41.0 完整 56 个 RPC 方法清单**（11 模块合计 `8 + 2 + 14 + 3 + 9 + 1 + 7 + 6 + 2 + 2 + 2 = 56`）：

- `agents`（8）：`agents.backups`、`agents.diff`、`agents.files`、`agents.read`、`agents.render`、`agents.restore`、`agents.save`、`agents.validate`。
- `tools`（2）：`tools.detail`、`tools.list`。
- `usage`（14）：`usage.byModel`、`usage.byProvider`、`usage.calendar`、`usage.diagnose`、`usage.limits.get`、`usage.limits.set`、`usage.overview`、`usage.prices`、`usage.prices.set`、`usage.recompute`、`usage.records`、`usage.setEnabled`、`usage.summary`、`usage.today`。
- `diagnostics`（3）：`diagnostics.export`、`diagnostics.fix`、`diagnostics.run`（`diagnostics.prompt`、`diagnostics.summary` 已删）。
- `templates`（9）：`templates.apply`、`templates.create`、`templates.delete`、`templates.export`、`templates.get`、`templates.import`、`templates.list`、`templates.preview`、`templates.update`（`templates.render` 与 `templates.summary` 已删；内部函数 `renderTemplate` 仍供 `get`/`preview`/`apply` 使用，`templates.list` 直接返回 `builtin`/`user`/`problem` 计数）。
- `overview`（1）：`overview.summary`（`overview.summary.short` 已删；`overview.summary` 并行调用宿主计数服务与 `usage.today`，不再调用已删的 `agents.summary` / `diagnostics.summary`，也不触发全量诊断扫描；`agents` 与 `diagnostics` 字段保留 `{available:false, reason:'omitted', hint}` 兼容占位）。
- `health`（7）：`health.compat`、`health.drift`、`health.origins`、`health.plugins`、`health.sections`、`health.settings`、`health.summary`。`health.origins` 仅返回 `{listener, advertisedUrl, recent, counts, notes}` 等本地只读信息（删除 `probe` 参数与回环自请求，不回显 `allowedOrigins`）。
- `quota`（6）：`quota.catalog`、`quota.list`、`quota.opendesign.poll`、`quota.opendesign.signOut`、`quota.opendesign.start`、`quota.opendesign.status`（`quota.summary` 已删）。
- `temperature`（2）：`temperature.get`、`temperature.set`（`temperature.summary` 已删）。
- `timezone`（2）：`timezone.get`、`timezone.set`（`timezone.summary` 已删）。
- `prefs`（2）：`prefs.get`、`prefs.set`（`prefs.summary` 已删）。

### 2.4 模块接口（`lib/modules/<m>.js`）

```js
export default function createModule(core) {
  return {
    id: 'agents',
    title: 'nav.agents',
    order: 10,
    requires: ['fs', 'sessionQuery'],
    async init() {},  // 可选
    methods: { 'agents.files': async (params, context) => ({ files: [] }) },
    async probe() { return { state: 'FULL', detail: '' } },
  }
}
```

- 不再要求每个模块暴露 `<id>.summary`：0.41.0 只保留被真实消费者使用的 `usage.summary` 与 `health.summary`，其余样板 summary 已清理。
- **只读优先**：写宿主文件仅限 `agents.save` / `agents.restore` / `templates.apply`（统一走写前备份 + 乐观锁 + `fs` `sandboxPolicy` 管线）；写插件自有存储的 `templates.import`、`diagnostics.fix`（仅插件自有存储）、`usage.prices.set`、`timezone.set`、`temperature.set`、`usage.setEnabled`、`prefs.set` 与 `quota.opendesign.*` 登录凭据同样显式触发。`temperature.set` 写插件 `state.json`。
- 所有外部服务调用必须 `typeof svc?.method === 'function'` 守卫；不满足返回 `{available:false, reason, hint?}` 或按契约抛出受控错误，**不得裸抛 500**。

### 2.5 模块归属表（11 个模块，与 `scripts/verify.mjs` 的 `MODULES` 一致）

| 模块 id | Host 文件 | 客户端页面/组件 | i18n 片段 | 测试 |
|---|---|---|---|---|
| `agents` | `lib/modules/a-agents.js` | `src/client/pages/agents.js` | `src/client/i18n/agents.js` | `tests/agents.test.mjs` |
| `tools` | `lib/modules/b-tools.js` | `src/client/components/tools-panel.js`（挂载在「设置与关于 → 工具清单」） | `src/client/i18n/tools.js` | `tests/tools.test.mjs` |
| `usage` | `lib/modules/d-usage.js` | `src/client/pages/usage.js`（使用统计一级分区，`inConsole: false`） | `src/client/i18n/usage.js` | `tests/usage.test.mjs` |
| `diagnostics` | `lib/modules/f-diagnostics.js` | `src/client/pages/diagnostics.js` | `src/client/i18n/diagnostics.js` | `tests/diagnostics.test.mjs` |
| `templates` | `lib/modules/g-templates.js` | `src/client/pages/agents.js`（模板弹窗） | `src/client/i18n/templates.js` | `tests/templates.test.mjs` |
| `overview` | `lib/modules/h-overview.js` | `src/client/pages/about.js`（「设置与关于」名片与「环境与模块」） | `src/client/i18n/about.js` | `tests/overview.test.mjs` |
| `health` | `lib/modules/l-health.js` | `src/client/pages/diagnostics.js`（「技术详情」子视图） | `src/client/i18n/diagnostics.js` | `tests/health-check.test.mjs` |
| `quota` | `lib/modules/m-quota.js` | `src/client/pages/usage.js`（额度卡与额度目录；偏好设置在 about） | `src/client/i18n/usage.js` | `tests/quota.test.mjs` |
| `temperature` | `lib/modules/o-temperature.js` | `src/client/pages/about.js`（复用 `app.js` 暴露的 `ACC.settingsCards.ModelsTemperatureCard`，文案在 `i18n/common.js`） | `src/client/i18n/about.js`（`verify.mjs` 归属行；词条本体在 `common.js`） | `tests/temperature.test.mjs` |
| `timezone` | `lib/modules/p-timezone.js` | `src/client/pages/about.js`（复用 `app.js` 暴露的 `ACC.settingsCards.ModelsTimezoneCard`，文案在 `i18n/common.js`） | `src/client/i18n/about.js`（词条本体在 `common.js`） | `tests/timezone.test.mjs` |
| `prefs` | `lib/modules/q-prefs.js` | `src/client/pages/about.js` | `src/client/i18n/about.js` | `tests/prefs.test.mjs` |

（注：`temperature` 与 `timezone` 在 `verify.mjs` 中登记 i18n 文件为 `about.js` 以满足文件存在性检查；它们的实际温度/时区词条定义在 `src/client/i18n/common.js`，由 `ACC.settingsCards` 组件使用。）

### 2.6 配置字段与 `EDITABLE_CONFIG_FIELDS`

- `CONFIG_DEFAULTS` 已移除 `exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy`（连同 `validateAllowedOrigins` 一并删除），并将这 4 项加入 `REMOVED_FIELDS`（共 15 项，含 11 项 `autoContinue*`）。`normalizeConfig` 遇到 `REMOVED_FIELDS` 中的键直接跳过，`index.js` 启动时打印 warn 日志（旧 `cordis.patch.yml` 不报错）。
- 剩余未知字段或类型/范围非法仍 fail loud 抛错；校验后派生 `storageRoot`、`dshHome`。
- `cacheTtlMs`（整数/null/按模块对象）与 `usagePriceTablePath`（本地价格表 JSON 路径，读取限 20 MiB 并拒绝 `/proc`/`/sys`/`/dev`）**仍是合法 YAML 配置项**，但不在 `EDITABLE_CONFIG_FIELDS` 中，不能通过界面覆盖。
- `EDITABLE_CONFIG_FIELDS` 固定 **16 项**：
  `maxBackups`、`usageMaxLogBytes`、`usageRetentionDays`、`usageReplayDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageBuiltinPrices`、`usageOutlierFactor`、`usageOffPeakRatio`、`usagePeakWindows`、`usagePeakHolidays`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`quotaProviders`。
- `prefs.set` 支持 `{ entries, reset }` 同时提交：先逐项调用 `validateEditableConfigValue`（内部与 `normalizeConfig` 同一规则），全部通过后在一次 `storage.updateState` 锁内先执行 `reset` 再写 `entries`；`quotaProviders` 中的 `apiKey` 在读取时脱敏为 `[redacted]`，收到 `[redacted]` 时恢复已存明文。审计只记录改动的键名。

### 2.7 `core.config` 热覆盖与状态迁移

- `core.config` 是普通对象 `{ ...rawConfig }`（支持 `structuredClone`，不再是 Proxy）。`core.applyConfigOverrides(map)` 先比较按排序键序列化后的新旧 override 签名，**未变化直接返回不通知 listener**；变化时原地更新 `EDITABLE_CONFIG_FIELDS` 的属性并触发 `onConfigChange`。
- 动态 `cacheTtlMs`：读取缓存时按当前生效 TTL 判断（`ttl <= 0` 或存活时长已超过新 TTL 即视为过期），改小或设为 0 立即作用于存量条目。
- `store.normalizeState` / `readState` 在读取时执行清理与迁移（下次写入时持久化）：
  - 迁移 `settings.limits.maxLogBytes` 到 `settings.configOverrides.usageMaxLogBytes`（override 已存在则不覆盖），随后删除 `settings.limits`（`usage.limits.get/set` 改为直接读写 `configOverrides.usageMaxLogBytes` 并调 `core.applyConfigOverrides`，与 `prefs` 共用同一存储，消除双写分裂）。
  - 删除遗留字段：`settings.exposeDelete`、`settings.maxBackups`、`settings.usageRetentionDays`、`settings.aiAnalysisEnabled`、`settings.workspacePack`、`agents.ignoredIssues`、`agents.chainOverrides`、顶层 `chainOverrides`、`state.trend`、`state.meta`、**`state.remote`（含旧 Cloudflare Token）**。
  - 默认 `state.agents = {}`；保留 `state.settings` 中有效状态（`temperatureEnabled`、`temperature`、`timezone`、`timezoneEnabled`、`usageEnabled`、`timeContext`、`configOverrides` 等）、`state.pricing.overrides`、用户模板与 `backups/` 文件。

---

## 3. 存储 / 安全 / 错误

### 3.1 存储根

```
$DSH_HOME/dsh-agent-control-center/        # config.storageDir 可覆盖；目录 0700、文件 0600
├── state.json          # { version:1, settings:{ usageEnabled, configOverrides, temperature…, timezone… }, pricing:{overrides}, agents:{}, … }
├── backups/<fileKey>/  # 模块 A 的写前备份（<ISO>.md + <ISO>.md.meta.json）
├── audit.jsonl         # 追加式审计：{ts,op,target,result}；不含文件正文/会话正文/凭据
├── usage-ledger.json   # 模块 D 台账（version + days）
├── templates/          # 模块 G 用户模板（<name>.json）
├── cache/              # 预留派生缓存目录
└── tmp/                # 原子写临时区（定期清理；不再存放 ZIP 包）
```

- **原子写**：同目录临时文件 → `fsync`（尽力）→ `rename`；`store` 按文档种类串行锁 `withLock`。
- **损坏容忍**：JSON 解析失败 → 隔离为 `.corrupt.<ts>` + 重建默认 + 审计；版本高于支持值 → `not_supported` 且拒绝写入。

### 3.2 路径与文件读取围栏 `core.paths` 及 `loadFile`

- 允许根（写）：`$DSH_HOME`（插件自有子目录及白名单内的指令文件）、发现到的当前工作目录树、会话 cwd 树；写前必须位于发现逻辑产生的白名单内。
- 敏感文件拒绝：`denySensitive` 拒绝宿主凭据文件等。
- `a-agents.loadFile`：`core.paths.resolveRead(absolute)` 得到 **`resolvedPath`** 后，`nodeStat`、`fs.resolve`、`readFile` **统一使用 `resolvedPath`**（消除 symlink TOCTOU）；`nodeStat` 先判 `size > maxSourceBytes`（默认 1 MiB）则直接返回 `tooLarge: true` 结构而不读取文件字节（`agents.read` 据此抛 413 `too_large`）。
- `price-table.js` `loadPriceTable`：拒绝 `/proc/`、`/sys/`、`/dev/` 前缀；用 `open` + `handle.stat()` + 固定大小 Buffer 有界读取最多 `20 MiB + 1` 字节（超限视为不可用），`finally` 关闭句柄；缓存键 `path:mtimeMs:size`，成功缓存 5 分钟，失败结果有界缓存 30 秒。

### 3.3 权限与来源

`core.http` 构造 `perm = { loopback: true, authenticated: true, readOnly: false }`；写指令文件和模板应用另需兼容闸放行（在 16 项 `HOST_WRITE_METHODS` 内）。

---

## 4. Client 半区

### 4.1 构建（无打包器）

`scripts/build-client.mjs` 按以下顺序拼接：

```
kernel.js → i18n/*.js（字典序）→ components/*.js（字典序）→ pages/*.js（字典序）→ app.js
```

- 外层为 `window.__ModuleLoader__.load({ id: 'dsh-agent-control-center', factory(require) { 'use strict'; const React = require('react'); ... return { inject: ['slots', 'locale'], apply } } })`。
- `components/` 下的文件（当前只有 `tools-panel.js`）不调用 `ACC.registerPage`，而是把组件挂到 `ACC`（`ACC.toolsPanel = { ToolsPanel }`）供页面共享。
- 页面文件调用 `ACC.registerPage({ id, titleKey, descriptionKey, order, render, inConsole? })`。
- 约束：只 `require('react')`；禁止操作 `document.body`、禁止 `document.querySelector` 操作宿主 DOM、禁止 `font-weight` > 500、禁止未配对 zh/en i18n 键；`client.js` ≤ 1.5 MiB（0.41.0 实测约 685 KB / 684,891 字节）。

### 4.2 槽位与入口

`app.js` 的 `apply(ctx)`：
- 注册 `locale` 字典（`ACC.NS = 'acc'`）和 `<style>`。
- `settings.section` id `agent-control-center`（order 200）：`AccSection`，只渲染 `consolePages()`（`inConsole !== false`），按 `order` 为 **设置与关于(10) / AGENTS.md(20) / 诊断(70)** 3 个横向入口，默认进入 `about`。
- `settings.section` id `agent-control-usage`（order 210）：`StandaloneSection` 渲染 `usage`（`inConsole: false`），不在控制台内部 tab 重复出现。
- `settings.section.icon` 按上述两个 section id 注册。
- `sidebar.footer.action`（id `acc-daily-usage`）：侧栏今日用量 chip（60 秒刷新 `usage.today`）。
- **不**注册 `settings.models.footer`：温度与时区卡片通过 `ACC.settingsCards = { ModelsTemperatureCard, ModelsTimezoneCard }` 暴露给「设置与关于 → 模型与时区」使用（按钮文案为「保存温度」`temp.save` 与「保存时区」`tz.save`）。

### 4.3 各页面的 RPC 使用约定

- **设置与关于**（`about.js`）：
  - 默认分类 `model`（`model` / `usage` / `pricing` / `quota` / `system` / `tools` / `env` 七个标签顺序固定）。
  - Hero 与「环境与模块」调用 `overview.summary`（轻量并行聚合，`usageToday` 含 `cost` 与 `currency`）；底部「刷新」只刷新 `overview.summary`，不会触发重拉 `prefs.get` 覆盖草稿。
  - 设置分类调用 `prefs.get` 与 `prefs.set({ entries, reset })`；「用量采集」开关直接调用 `usage.setEnabled`（立即生效，不走草稿）；温度/时区卡片分别调用 `temperature.get/set` 与 `timezone.get/set`；价格覆盖弹窗调用 `usage.prices` 与 `usage.prices.set`；额度来源目录调用 `quota.catalog`；工具清单由 `tools-panel.js` 调用 `tools.list` / `tools.detail`。
- **AGENTS.md**（`agents.js`）：`agents.files`、`agents.read`、`agents.save`、`agents.validate`、`agents.backups`、`agents.diff`、`agents.restore`、`agents.render({cwd})`（生效预览），以及 `templates.list/get/preview/apply/create/update/delete/import/export`。
- **诊断**（`diagnostics.js`）：`diagnostics.run`、`diagnostics.fix`、`diagnostics.export`（Markdown/JSON）与 `health.summary/plugins/settings/sections/drift/compat/origins`（均按需懒加载）。**不调用** `diagnostics.prompt` 或带 `probe` 的 `health.origins`。
- **使用统计**（`usage.js`）：`usage.overview`、`usage.today`、`usage.setEnabled`、`usage.byModel`、`usage.byProvider`、`usage.calendar`、`usage.records`、`usage.diagnose`、`usage.recompute`、`quota.list`、`quota.opendesign.status`（`PricingPanel` 组件仅在 About 弹窗里挂载；`LimitsEditor` 已删除，前端不再调用 `usage.limits.get/set`）。

### 4.4 视觉与 i18n

- 主题 token 使用宿主 `--dsw-alias-*` / `--dsw-radius-*` 映射的 `var(--acc-*)`；不写 `prefers-color-scheme` 暗色分支。
- 窄容器适配使用 **CSS 容器查询**（如 `.acc-usage-page`、`.acc-about-pane` 的 `container-type: inline-size`），因为宿主桌面设置弹窗内容列宽固定约 564px，普通 `@media (max-width: 640px)` 不会触发。
- 二次确认统一用 `C.Modal`；切分类未保存草稿确认也用 `C.Modal`；行内错误直接显示在字段行下并用 `aria-describedby` 关联。
- i18n 片段共 **7 个**：`about.js`、`agents.js`、`common.js`、`diagnostics.js`、`templates.js`、`tools.js`、`usage.js`（合计 **1,245** 个键，zh/en 完全对齐）。`more.js` 与 `overview.js` 两个片段已删除。

---

## 5. 宿主已确认事实（继续有效）

- `TokenUsage` 四个桶互斥：`inputTokens` 是未缓存输入；推理包含在 `outputTokens` 内不重复相加。
- `settings.describe()` 必须传 `{redactSecrets: true}`；插件诊断与导出只取脱敏元数据。
- `session/event` 监听器收到 `(session, event)`，`sessionId` 在 `session.id` 上。
- 没有删除会话的官方公开 API；会话归档/删除归宿主侧栏和专门插件，本插件不再注册会话归档 RPC。
- 来源信任归宿主（`connection` / `--trusted-host` / `publicUrl` / BrowserAuth），插件不建第二套来源白名单。
