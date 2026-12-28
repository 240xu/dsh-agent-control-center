# DSH Agent Control Center · 内部实现契约 v1

> **历史与现行说明（0.39.2）**：本文件最初写于 0.1.0 时期，保留其中的宿主事实、认证与验收证据作为历史依据；凡与当前代码冲突之处，以 `index.js`、`lib/**`、`src/client/**` 以及 [09-ARCHITECTURE.md](09-ARCHITECTURE.md)、[19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。下面已更新会误导当前开发的关键条目（模块清单、HTTP 路由/来源信任/只读闸、当前页面与模块归属）。
> 本文件是**实现契约**（不是规格）。规格来源：`/tmp/acc-spec-v2/dsh-agent-control-center/PROMPT-FINAL.md`（v2，2026-11-28 20:51）。
> 所有模块实现必须与本文件一致；与规格冲突时以规格为准，并在 PR/交付报告里写明。
> 工作目录：`/home/ova/dsh/.artifacts/dsh-plugins/dsh-agent-control-center`（git 仓库外，`.artifacts/` 已 gitignore）
> 目标宿主：DSH `0.2.2-rc.5`（`/opt/dsh-0222`），Node `v24.22.2`，web profile。

---

## 1. 包结构与身份

```
dsh-agent-control-center/
├── package.json            # name=dsh-agent-control-center, type=module, exports{., ./client, ./icon}
├── cordis.patch.yml        # 只 insert 本插件自己的 row
├── index.js                # Host 入口（host 半区）
├── client.js               # Client 半区【构建产物，勿手改】由 scripts/build-client.mjs 生成
├── lib/
│   ├── core/               # 基础设施（原子写/存储/信封/围栏/能力表/路径围栏/diff/日期…）
│   └── modules/            # 每个模块一个文件（a-agents … o-temperature）
├── src/client/             # Client 源码（拼接式，无打包器）
│   ├── kernel.js           # 内核：注册表 / i18n / fetch / css / 共享组件
│   ├── app.js              # 外壳：单行 4 入口导航 + 使用统计一级分区 + 模型页温度与时区小条
│   ├── pages/*.js          # 页面脚本：overview / agents / diagnostics / usage / more
│   └── i18n/*.js           # zh/en 词条片段（7 个文件）
├── locale/{zh,en}.json     # 包元数据文案（meta.title / meta.description）
├── icon.svg
├── scripts/build-client.mjs
├── scripts/verify.mjs      # 静态自检：契约/禁用清单/文件存在性
├── tests/*.test.mjs        # node --test
└── docs/                   # 交付报告、兼容性文档、验收证据
```

| 标识 | 值 |
|---|---|
| npm 包名 / client module id | `dsh-agent-control-center` |
| loader row id | `agent-control-center` |
| 设置分区 id | `agent-control-center`（order `200`） |
| HTTP 前缀 | `/__agent-control-center`（GET `/health`，POST `/api`，GET `/pack?token=…`） |
| 自有存储 | `$DSH_HOME/dsh-agent-control-center/` |
| locale 命名空间 | `acc` |
| 版本 | `0.39.2` |
| 兼容声明 | `dsh.compatibility.dsh = ">=0.2.1-rc.1 <0.3.0"`，`engines.dsh` 同区间 |

`package.json` 关键字段（照抄，勿改语义）：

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

`cordis.patch.yml`：

```yaml
- insert:
    - id: agent-control-center
      name: 'dsh-agent-control-center'
      config:
        enabled: true
        storageDir: ''
        exposeDelete: false
        maxBackups: 20
        usageRetentionDays: 180
```

---

## 2. Host 半区

### 2.1 入口 `index.js`

```js
export const name = 'dsh-agent-control-center'
export const VERSION = '0.39.2'   // 与 package.json 同步
export const HTTP_PREFIX = '/__agent-control-center'
export const inject = []            // 不硬注入任何服务：任何服务缺失都不许阻止激活（规格 §7.3）
export function apply(ctx, rawConfig) { /* 手写 normalizeConfig（失败抛错）→ createCore → registry.begin → 挂路由 */ }
```

- 路由注册（当前实现）：只注入 `webServer` 以挂载前缀路由；`connection` 通过 `routeCtx.get('connection')` 按需读取并交给 `createHttp({ getConnection })`，不把 `connection` 作为硬依赖：

```js
ctx.inject(['webServer'], (routeCtx) => {
  const webServer = routeCtx.get('webServer')
  if (!webServer || typeof webServer.register !== 'function') return
  const http = createHttp({
    prefix: HTTP_PREFIX,
    version: VERSION,
    getConnection: () => { try { return routeCtx.get('connection') } catch { return undefined } },
    dispatch, // 先检查 HOST_WRITE_METHODS 的只读兼容闸，再 registry.dispatch
    download, // 委派给 workspace 模块的 ZIP 下载
    health: async () => ({ version, compat, prefix, startedAt, storageRoot, config, capabilities, modules }),
  })
  routeCtx.effect(() => webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: http.handler }), 'acc: route')
})
```

- 其它服务一律**按需读**：`ctx.get(name)`（包 try/catch，缺失返回 undefined），或在一个 `ctx.inject([...names], cb)` 分组里注册需要等待的能力。禁止 `ctx.sessionQuery.xxx` 之类未注入的属性访问。
- 模块初始化顺序：先建只读能力表与路由 → 再逐个 `try/catch` 初始化模块；**任一模块抛错不得让整个插件失败**（规格 §7.5）。

### 2.2 HTTP 契约

| 项 | 规则 |
|---|---|
| `GET <PREFIX>/health` | 200，`{ok:true,value:{version,compat:{...},capabilities:{...},modules:[...]}}`；`compat` 为兼容层结论：`{status:'ready'\|'detecting', level:'full'\|'degraded'\|'unsupported'\|'unknown', version, versionSource, versionKnown, tested, readOnly, limits, reasons[]}` |
| `POST <PREFIX>/api` | 唯一写/读通道，body `{method:string, params?:object}` |
| `GET <PREFIX>/pack?token=…` | 工作区打包 ZIP 下载；与 `/api` 共用宿主来源信任；仅当 workspace 当前任务 `ready` 且 token 匹配时返回 200，否则 404；其它方法 405 |
| Content-Type | 必须含 `application/json`，否则 415 |
| body 上限 | 1 MiB（超限 413） |
| 方法白名单 | 未知 method → **404**（不落到参数校验） |
| 来源信任与鉴权 | **由宿主负责**：`connection.requestRejection(request)` 或 `connection.admit(request)`（0.2.3+）返回 401/403 时直接返回，不执行任何模块逻辑；connection 调用抛错时只记录日志并按宿主已放行处理，不转成拒绝。插件不再自建 Host/Origin/回环回退围栏；`config.allowedOrigins` 仅为旧配置兼容保留并展示，不参与来源判定 |
| 成功 | HTTP 200，`{ok:true,value}` |
| 失败 | `{ok:false,error:{code,message,hint?}}`，HTTP 状态由 code 映射：`bad_request`400 / `forbidden`403 / `not_found`404 / `conflict`409 / `too_large`413 / `unsupported_media_type`415 / `unprocessable`422 / `internal`500 / `not_supported`501 / `not_ready`503 |
| 其它方法 | 405 |
| 其它路径 | 404 |

- 所有 handler 返回**纯 JSON 可序列化值**；单响应正文 ≤ 2 MiB（超限由模块自行截断并标记 `truncated:true`）。
- handler 签名：`async (params, context) => value`，`context = { request, perm, log }`（`perm` 见 §3.3）。
- **只读写闸（已接线）**：`index.js` 的 `HOST_WRITE_METHODS` 在 `dispatch` 前拦截；当兼容判定未就绪或 `readOnly === true`（未测版本、未知版本、版本 ≥0.3.0，或探测未完成）时，宿主写方法（`agents.save`/`agents.restore`、`sessions.archive`/`sessions.unarchive`、`templates.apply`/`templates.create`/`templates.update`/`templates.delete`/`templates.import`、`meta.importApply`、`diagnostics.fix`、`remote.apply`、`usage.prices.set`、`timezone.set`、`quota.opendesign.start`/`quota.opendesign.poll`/`quota.opendesign.signOut`）返回 403 `forbidden`；插件自有存储与只读方法不受影响。

### 2.3 方法命名

`<module>.<action>`，module ∈ `agents|tools|sessions|usage|meta|diagnostics|templates|overview|instruction|workspace|health|quota|remote|temperature`。
示例：`agents.list`、`agents.read`、`agents.save`、`sessions.list`、`usage.overview`、`diagnostics.run`。
方法名全局唯一，注册表重复注册 → 激活时 fail loud（`throw`），但被 `try/catch` 收敛为模块 BLOCKED。

### 2.4 模块接口（`lib/modules/<m>.js`）

```js
/** 每个模块文件默认导出 createModule。 */
export default function createModule(core) {
  // core: { ctx, config, log, storage, caps, paths, http, errors, util }
  return {
    id: 'agents',            // 与方法名前缀一致
    title: 'nav.agents',     // i18n key（客户端用）
    order: 10,
    requires: ['fs', 'sessionQuery'],   // 能力依赖，用于状态判定
    async init() {},                    // 可选；抛错则该模块 BLOCKED，其它模块不受影响
    methods: { 'agents.list': async (params, ctx2) => ({ files: [...] }) },
    // 可选：命中 `requires` 的探测结果，决定 FULL/PARTIAL/ALTERNATIVE/BLOCKED
    async probe() { return { state: 'FULL', detail: '' } },
  }
}
```

- **只读优先**：除模块 A 的保存/备份/恢复、模块 G 的应用（均走 A1-4 保存流程）、C 的会话归档 RPC（经宿主工作区原语，保留兼容；UI 的会话分析面板只读不提供归档写入口）、E 的导入（只写插件自有 `meta/imports/` 快照）、F 的安全修复（仅插件自有存储）与 N 的 Cloudflare Tunnel/DNS 应用（确认后、受只读闸限制）外，不得写宿主或外部数据。另有两类写入插件自有状态/凭据的例外同样受只读闸拦截：D 的价格覆盖（`usage.prices.set`，写 `state.json` 的 `pricing.overrides`）与 M 的 OpenDesign 登录凭据（`quota.opendesign.start`/`poll`/`signOut`）。
- 所有外部调用必须 `typeof svc?.method === 'function'` 守卫；不满足 → 返回 `{unavailable:true, reason}`，**不得抛 500**。
- 禁止：直接 `rm` 会话、改 `workspace.json`、写其它插件目录、`require()` 宿主 client 包（规格 §11）。

### 2.5 能力表 `core.caps`

```js
caps.get(name) -> { present:boolean, methods:string[], detail:string }
caps.snapshot() -> { [name]: {present, methods} }
```
覆盖：`fs, sessionQuery, sessionPersistence, sessionProjections, workspaceRegistry, workspaceController, workspaceFiles, tools, settings, credentials, configEditor, agentPresets, agents, tokenMeter, workingDirectory, pluginManager, storage, webServer, connection, commands, systemPrompt`。
`present` 判定：`ctx.get(name)` 存在且关键方法可调用（见 COMPAT-HOST.md）。

---

## 3. 存储 / 安全 / 错误

### 3.1 存储根

```
$DSH_HOME/dsh-agent-control-center/        # config.storageDir 可覆盖
├── state.json          # { version:1, settings:{...}, modules:{...}, createdAt }
├── backups/<fileKey>/<timestamp>.md       # 模块 A 的原文件备份（文件名为 `.bak` 保留原名信息见 state）
├── audit.jsonl         # 追加式审计：{ts,op,target,result}；绝不写正文/凭据
├── usage-ledger.json   # 模块 D 台账（version + days）
├── templates/          # 模块 G 用户模板
├── cache/              # 派生缓存（可重建）
└── tmp/                # 原子写临时区（定期清理）
```

- 目录权限 `0o700`（文件 `0o600`）；启动 `ensureLayout()` 幂等。
- **原子写**：同目录 `.<name>.tmp.<pid>.<ts>` → `fsync`（尽力）→ `rename`。禁止直接覆盖主文件。
- **损坏容忍**：JSON 解析失败 → 原名改 `.corrupt.<ts>` 备份 + 重建默认值 + 审计记录。
- **版本迁移**：每个文档 `version` + `migrate(doc)` 链；未知高版本 → 只读模式 + 明确报错（不写）。
- 写操作串行化：`core.storage.withLock(kind, fn)`（单队列 Promise 链，kind ∈ `state|ledger|templates|audit`）。

### 3.1b 写入必须走宿主 `fs` + 沙箱策略（2026-11-28 勘察确认）

- 写入用 `ctx.get('fs')`：`resolve(path,{cwd})` → `writeText(target, content, expected, signal, sandboxPolicy)`。
- **乐观锁用宿主版本，不要自己比 hash/mtime**：打开时 `stat()` 拿 `version`，保存时传 `{ kind:'replaceIfVersion', version }`；冲突抛 `FsError.code === 'FS_STALE_VERSION'` → 映射为 HTTP 409。`createIfAbsent` 在已存在时抛 `FS_NOT_OBSERVED`。
- **写工作区文件（含 AGENTS.md）必须传 `sandboxPolicy`**：`ctx.get('sandboxPolicy')?.resolve({ session })`，把当前会话的 mode 原样转达；省略时 backend 只看部署默认 mode（本机恰为 `danger-full-access`，换机默认 `read-only` 会全线失败）。
- 只读操作不需要 `sandboxPolicy`（读永远不受限）。
- 同一 `targetKey` 的变更由 `fs-local` 串行化，读→判→写窗口不会交错。

### 3.2 路径围栏 `core.paths`

- 允许根（写）：`$DSH_HOME`（仅自有子目录）、当前工作目录树、会话 cwd 树、`os.tmpdir()` 下的自建临时目录。
- 允许根（读）：上述 + 指令链发现得到的文件（用户全局 / 项目链 / 共享 agents 根）。
- 任何路径：`realpath` 规范化后必须 `startsWith(root + sep)` 且 `!== root`；符号链接逃逸必须在 realpath 后判定；写操作额外要求“该文件在允许清单里”（清单由发现逻辑生成）。
- 拒绝：`..`、绝对路径越界、`__proto__` 等原型污染键（参数解析层统一 `Object.create(null)` 或白名单取值）。

### 3.3 权限上下文

`core.http` 在 dispatch 前构造 `perm = { loopback:boolean, authenticated:boolean, readOnly:boolean }`。
所有破坏性方法（保存/恢复/删除类/导入应用）要求 `perm.authenticated === true`（回环且通过围栏即视为已认证；若宿主有更强判定则用宿主判定）。

### 3.4 错误

`core.errors.ApiError(code, message, {hint, status})`；`badRequest/forbidden/notFound/conflict/unsupported/notReady` 快捷构造。
禁止把内部堆栈或文件内容放进 message；日志用 `ctx.logger`（或 `console.error` 兜底），审计用 `audit.jsonl`。

---

## 4. Client 半区

### 4.1 构建（无打包器）

`scripts/build-client.mjs` 按下列顺序拼接 `src/client/` 源码，产出 `client.js`：

```
kernel.js → i18n/*.js（字典序）→ pages/*.js（字典序）→ app.js
```

外壳：

```js
// 生成物头部
// Generated by scripts/build-client.mjs — do not edit.
window.__ModuleLoader__.load({
  id: 'dsh-agent-control-center',
  factory(require) {
    'use strict'
    const React = require('react')          // 唯一允许的外部依赖
    const h = React.createElement
    /* ---- 以下为 src/client/ 各文件原文拼接 ---- */
    ...
    /* ---- app.js 末尾必须 return 插件对象 ---- */
    return { inject: ['slots', 'locale'], apply }
  },
})
```

约束：
- 每个 `src/client/*.js` 是**脚本**（无 import/export），共享同一闭包；如需跨文件符号，挂到内核对象 `ACC` 上。
- 页面脚本只允许 `ACC.registerPage({ id, order, titleKey, render, inConsole? })`；`render` 接收 `{ t, navigate }` 并返回 React 元素。
- `client.js` 单文件 ≤ 1.5 MiB；构建脚本会做语法检查、factory 执行自检、zh/en key 对齐与体积上限检查。
- 禁止 `require()` 宿主 client 包（只允许 `require('react')`）、禁止操作 `document.body` 追加应用、禁止读其它插件 DOM。

### 4.2 插件对象（app.js 末尾）

```js
function apply(ctx) {
  const t = ctx.locale.bind(ACC.NS)
  ctx.effect(() => ctx.locale.register(ACC.NS, { zh: ACC.i18n.zh, en: ACC.i18n.en }), 'acc: dictionaries')
  ctx.effect(() => { /* 注入 <style data-plugin="dsh-agent-control-center"> */ }, 'acc: styles')
  // 控制台（4 入口）+ 使用统计一级分区 + 两者图标 + 模型页温度与时区小条 + 侧栏今日用量 chip
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
    { name: 'sidebar.footer.action', id: 'acc-daily-usage', order: 1, label: () => t('usage.chipLabel') },
    (slotProps) => h(DailyUsageChip, { ...slotProps, t }),
  ))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'agent-control-center', order: 200,
    label: () => t('nav.title'), locale: ACC.NS,
  }, (slotProps) => h(AccSection, { ...slotProps, t })))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'agent-control-usage', order: 210,
    label: () => t('usage.sectionLabel'), locale: ACC.NS,
  }, (slotProps) => h(StandaloneSection, { ...slotProps, t, pageId: 'usage', titleKey: 'usage.sectionLabel', descriptionKey: 'usage.sectionDescription' })))
  // settings.section.icon 按与 section 相同的 id 寻址；settings.models.footer 注册温度小条（id 'acc-temperature'）
}
return { inject: ['slots', 'locale'], apply }
```

- 语言切换时 `label` 必须刷新：`t` 来自 `ctx.locale.bind`（响应式），不要缓存字符串。
- 当前注册两个一级设置分区（`agent-control-center` order 200 与 `agent-control-usage` order 210，各自带 `settings.section.icon`），以及 `settings.models.footer` 的温度小条与 `sidebar.footer.action` 的今日用量 chip。控制台内部是单行 4 入口导航（**总览 / AGENTS.md / 诊断 / 更多**）；使用统计页面带 `inConsole:false`，只在一级分区渲染，不在控制台导航重复出现。

### 4.3 数据访问

```js
ACC.api(method, params, { signal })  // POST，文档相对 URL: new URL('__agent-control-center/api', document.baseURI)
```
- 宿主 index 带 `<base href="./">`；**必须用文档相对路径（无前导 `/`）**，绝对路径在子路径部署必 404。
- 认证只靠同源 `dsh-auth-*` cookie（**无 CSRF token**），所以 `credentials: 'same-origin'` 必须保留。
- `credentials: 'same-origin'`；`Content-Type: application/json`；`Accept: application/json`。
- 解包信封：`ok:true` → `value`；`ok:false` → 抛 `ACC.ApiError{code,message,hint,status}`；网络错误 → `code:'network'`。
- 页面必须实现三态：loading / error（可重试，显示 code+message）/ empty（给下一步动作）。
- 禁止轮询超过 1 次/秒；页面卸载必须清理定时器与 AbortController。

### 4.4 视觉（2026-11-28 客户端勘察确认，权威：`/tmp/acc/module-reports/COMPAT-CLIENT.md`）

- **真实主题 token 族**（不得臆造名字）：
  - 文字：`--dsw-alias-label-primary` / `-secondary` / `-tertiary` / `-caption` / `-dimmed`
  - 卡片与面板：`--dsw-alias-settings-card-fill` / `-settings-card-stroke` / `--dsw-alias-bg-base` / `--dsw-alias-bg-layer-1|2|3` / `--dsw-alias-bg-mask-1|2|3`
  - 边框：`--dsw-alias-border-l1|l2|l3|l4`、`--dsw-alias-border-selected`
  - 语义色：`--dsw-alias-state-business-primary`（蓝）/ `-state-error-primary` / `-state-warn-primary` / `-state-success-primary`
  - 交互底：`--dsw-alias-interactive-bg-hover` / `-active`
  - 圆角：`--dsw-radius-xs|sm|md|lg|xl|panel`；字体：`--dsw-font-family`、等宽 `--ds-font-family-code`；简写 `--dsw-font-xs-13` 等
  - 焦点环：`--dsw-focus-ring-color` / `--dsw-focus-ring-width`；浮层：`--dsw-elevation-panel|prominent|soft`
  - **不存在** `--dsw-spacing-*`/gap/padding token（官方一律写死 px：4/8/12/16/24）；**不存在** `--dsw-alias-text-primary` 这类名字
  - 亮暗色由宿主在 `<body>` 上覆盖同名 alias 变量 → **不要写 `@media (prefers-color-scheme: dark)` 分支**，也不要用 `--dsw-static-*`
- **布局**：设置面板内容列已给 `padding: 0 24px 24px` 且 `overflow-y: auto`；页面根只做纵向节奏（当前 `padding: 8px 0; display:flex; gap:12px`），**不要**再接管 `height/overflow`（会双滚动条）。
- **二次确认**：一律用 `C.Modal`（内部优先用宿主 `Modal` 原语：portal 到 body、Esc 只关最上层、Tab 焦点圈定、关闭后还原；缺失时退回自绘）。不要自建 toast —— 宿主**没有全局 toast 服务**，临时反馈用行内 `C.Notice`。
- 图/表：表格必须有 `<th>`；条形图必须有 `title` 或 `aria-label` 文本等价物。
- 只允许 `require('react')`（kernel 已处理），页面文件里不得出现任何 `require`/fetch。
- 卡片圆角 8px、正文 13px、标签 12px、卡片间距 12px；危险操作单独分组 + 二次确认。
- 图标：内联 SVG（16px，`stroke="currentColor"`），不使用宿主图标库。
- 文案：全部走 i18n key，中文优先、英文齐全；`估算/未知/不可用/已截断` 必须显式出现在文案里。

### 4.5 i18n

- `src/client/i18n/<module>.js` 形如（当前片段：agents / common / diagnostics / more / overview / templates / usage，共 7 个）：
```js
ACC.addI18n({ zh: { 'nav.agents': 'AGENTS.md', ... }, en: { ... } })
```
- key 规范：`<module>.<...>`；`nav.*` 为导航标题；`common.*` 共享。
- 构建脚本把 `ACC.i18n` 汇总为 `DICT` 交给 `ctx.locale.register(NS, DICT)`。
- 中文为主语言；英文必须齐全，缺失 key 构建期 fail（build-client 校验 zh/en 键集合一致）。

---

## 5. 模块契约（状态与自证）

- 每个模块的 `probe()` 返回 `{state:'FULL'|'PARTIAL'|'ALTERNATIVE'|'BLOCKED'|'DEFERRED'|'UNKNOWN', detail}`，并出现在 `overview.summary` / `diagnostics.run` 与客户端每个页面的状态徽标上。
- 能力缺失时**禁止**返回 0 / 示例值；返回 `{available:false, reason, hint}` 并由 UI 显示原因。
- 每个模块必须自带：单测（`tests/<module>.test.mjs`）、失败路径、空态、降级分支。
- 证据纪律：`VERIFIED`（本机实际运行观察）/ `SOURCE-CONFIRMED`（读到宿主源码/类型）/ `INFERRED` / `UNKNOWN`。交付报告里逐条标注。

---

## 6. 各模块文件归属（写作用域，互不重叠）

| 模块 | Host | Client | i18n | 测试 |
|---|---|---|---|---|
| A 指令文件 | `lib/modules/a-agents.js`, `lib/core/markdown-checks.js`, `lib/core/diff.js`(共享，A 先建) | `src/client/pages/agents.js` | `src/client/i18n/agents.js` | `tests/agents.test.mjs` |
| B 工具 | `lib/modules/b-tools.js` | `pages/more.js`（工具面板） | `i18n/more.js` | `tests/tools.test.mjs` |
| C 会话 | `lib/modules/c-sessions.js` | `pages/more.js`（会话面板） | `i18n/more.js` | `tests/sessions.test.mjs` |
| D 统计 | `lib/modules/d-usage.js`, `lib/core/usage-ledger.js` | `pages/usage.js`（**只作设置的一级分区渲染，不进控制台导航**） | `i18n/usage.js` | `tests/usage.test.mjs` |
| E Agent 信息 | `lib/modules/e-meta.js` | `pages/more.js`（运行时面板） | `i18n/more.js` | `tests/meta.test.mjs` |
| F 诊断 | `lib/modules/f-diagnostics.js` | `pages/diagnostics.js` | `i18n/diagnostics.js` | `tests/diagnostics.test.mjs` |
| G 模板 | `lib/modules/g-templates.js`, `templates/*.json` | `pages/agents.js`（模板弹窗） | `i18n/templates.js` | `tests/templates.test.mjs` |
| H 总览 | `lib/modules/h-overview.js` | `pages/overview.js` | `i18n/overview.js` | `tests/overview.test.mjs` |
| J 指令预览 | `lib/modules/j-instruction.js` | `pages/more.js`（指令预览面板）、`pages/agents.js`（生效预览调用） | `i18n/more.js` | `tests/instruction.test.mjs` |
| K 工作区 | `lib/modules/k-workspace.js` | `pages/more.js`（工作区面板） | `i18n/more.js` | `tests/workspace.test.mjs` |
| L 健康 | `lib/modules/l-health.js` | `pages/diagnostics.js`（技术详情） | `i18n/diagnostics.js` | `tests/health-check.test.mjs` |
| M 额度 | `lib/modules/m-quota.js` | `pages/usage.js` | `i18n/usage.js` | `tests/quota.test.mjs` |
| N 远程 | `lib/modules/n-remote.js` | `pages/more.js`（远程面板） | `i18n/more.js` | `tests/remote.test.mjs` |
| O 温度 | `lib/modules/o-temperature.js` | `app.js`（模型页温度小条） | `i18n/common.js` | `tests/temperature.test.mjs` |
| 时区 | `lib/modules/p-timezone.js` | `app.js`（模型页时区小条） | `i18n/common.js` | `tests/timezone.test.mjs` |
| 内核 | `index.js`, `lib/core/*`(除上面专用文件) | `kernel.js`, `app.js` | `i18n/common.js` | `tests/core.test.mjs`, `tests/http.test.mjs` |

**共享文件只由内核 owner（Lead）修改**：`index.js`、`lib/core/*`、`package.json`、`cordis.patch.yml`、`scripts/*`、`src/client/kernel.js`、`src/client/app.js`、`tests/core.test.mjs`。模块 agent 只能写自己那几列；如需改共享文件，先向 Lead 提需求。

---

## 7. 构建与测试命令

```bash
node --check index.js
node scripts/build-client.mjs        # 产出 client.js + 自检
node --test tests/                   # 全部单测（路径参数按 Node 24 语法：node --test tests/*.test.mjs）
node scripts/verify.mjs              # 契约自检：禁用项、文件存在、client 格式、i18n 键一致
```

- 单测不得联网、不得读写真实 `$DSH_HOME`；用 `ACC_TEST_HOME` 指向临时目录（`tests/helpers/tmphome.mjs`）。
- 集成测试（`tests/integration.*.test.mjs`）可以只读调用真实宿主服务，但**必须**先探测能力存在，不在生产 profile 上做破坏性操作。

---

## 8. 验收（模块级最低证据包）

每个模块交付时必须附：

1. 数据来源证明：一条真实数据出处（服务调用/文件路径/事件）+ 对照值；
2. 交互证明：操作步骤 + 前后状态；
3. 失败证明：至少一条失败路径的真实输出；
4. 降级证明：屏蔽一项能力后的表现（测试里用假 core 模拟）；
5. 兼容证明：启用前后原生行为对照（整体验收时做）。

> 没有证据=未完成。规格 §9.3 的“假通过”清单适用于本项目的每一次验收。


---

## 9. 宿主已确认事实（2026-11-28 勘察，权威来源 `/tmp/acc/module-reports/COMPAT-HOST.md`）

> 这些事实已由兼容性勘察专家逐条从 `/opt/dsh-0222/node_modules/@deepseek-ai/*/src` 取证（含路径:行号）。实现必须遵守，不要再自行猜测。

| # | 事实 | 对实现的强制要求 |
|---|---|---|
| 1 | **全文搜索在本 profile 必然禁用**：`dsh-base`/`dsh-web-app` 把 session-query backend 配成 `openAt: never`，`searchSessions`/`searchEvents` 抛 `SessionQueryError.code === 'SESSION_QUERY_SEARCH_DISABLED'`；`typeof` 探测发现不了（方法存在） | 能力探测必须**试调用 + catch 该 code**；不可用时降级为「标题/会话 ID 子串」过滤，UI 标注「全文搜索不可用」 |
| 2 | **`TokenUsage` 各计数互斥**：`inputTokens` 只是**未缓存输入**；计费输入 = `inputTokens + cacheReadTokens + cacheWriteTokens`；投影字段名是 `uncachedInputTokens` | 统计口径按此实现并在 UI 标注；不得把 `inputTokens` 当总输入 |
| 3 | **`settings.describe()` 不传 `redactSecrets` 会返回明文 API key**；`configEditor.configuration()` 的 `inherited`/`override` 未脱敏 | 任何诊断/导出/元信息接口必须传 `redactSecrets` 或自行深拷贝白名单字段；**绝不**把配置值原样返回 |
| 4 | **没有删除会话的公开 API**（337 个包全检索；`SessionPersistence` 只有 `create/open/flush/stat/list`） | **禁止实现「删除会话」**；模块 C 不提供 `sessions.delete`，UI 隐藏删除，只保留归档；交付报告写明 BLOCKED 与原因 |
| 5 | **「已归档」唯一权威来源** = `ctx.get('workspaceRegistry').archivedSessionIds`（全局集合）；`SessionHeader` 无归档字段、无投影、工作区记账不因归档改变 | 归档判定只读这个 getter；不得读工作区状态文件、不得按 UI 显示推断 |
| 6 | **「运行中」判据** = `ctx.get('agents').get(sessionId)?.status === 'running'`；三态 `running`/`idle`/`not-live`（`not-live` 仅代表不在本进程内存） | 归档前置检查用此判据；UI 三态文案要区分，不要用 `not-live` 推断「没在跑」 |
| 7 | **`session/event` 监听签名** = `(session, event)`，`event` 上**没有 sessionId**，会话 id 取 `session.id`；`SessionEventRecord`（`listEvents` 返回）**不含 `data`**；回放要读本体需 `readSession`/`inspectSession`/`readEvent` | 模块 D 的增量采集与回放按此对齐；不得把 `SessionEventRecord` 当事件本体 |
| 8 | **没有面向插件的 shutdown 钩子**；唯一清理是 `ctx.effect` disposer；进程退出总预算 5 秒 | 一切状态「写时持久化」，不依赖退出时保存；模块 I 不做任何自动恢复 |
| 9 | `sessionPersistence` 的 `eventCount` 在本 backend **恒为 undefined**；`sizeBytes` 是「当前 generation 文件」字节数；pending 会话三字段缺 | 会话「占用空间」只显示 `sizeBytes`，缺失就显示未知，不显示 0 |
| 10 | `tools`：`definitions()` 含函数不可序列化；`when` 条件工具在 `get()` 可见但 `executable()` 不可执行 | 模块 B 的「三层状态」按这三种口径实现并在 UI 标注依据 |

**未确认项**（继续标 UNKNOWN 并写验证方法）：agent-scoped 订阅能否收到事件、投影键 `wire` 可见性、归档是否广播、历史格式 `sizeBytes` 语义、`currentBatchPublication` 公开性、`LoggerType` 全集、`PluginEntryId` 序列化、CRLF 字节往返。

## 10. 宿主接口来源（续跑相关，2026-12-01 核对 0.2.3-alpha.3）

插件不 import 任何宿主包，全部按运行时服务名取用；下表记录每个续跑相关调用的**声明位置**，
用于判断它属于 typed contract 还是运行时接口。

| 调用 | 声明位置 | 性质 |
| --- | --- | --- |
| `ctx.get('sessionController').prompt(request, signal)` | `@deepseek-ai/dsh-api-session-controller/lib/types/index.d.ts:166` | typed 公共 API；`content: []` = 官方失败续跑 |
| `ctx.get('sessionController').resolveAgent(sessionId)` | 同文件 `:74` | typed 公共 API（`ApiSessionAgentResult`） |
| `agent.followup(message)` | `@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:220` | 运行时 Agent 接口（非 controller contract） |
| `prompt` 请求字段 | `.../lib/types/types.d.ts:308-320` | `SessionPromptRequest`：`requestId`/`mode`/`content`/`clientTimeZone` |
| 空 content 的资格投影 | `.../lib/index.js:471-530`；类型 `continuation.d.ts` | 官方 `conversationContinuation` 投影 |
| `ctx.get('sessionProjectionCache').coldSnapshot(header, inherited, events)` | `@deepseek-ai/dsh-session-projection-cache/lib/types/index.d.ts:152` | typed 公共 API |
| `cachedSnapshot(header, keys)` | 同文件 `:94` | typed 公共 API（零 I/O，可能 stale） |
| `ctx.get('sessionQuery').listSessions/readSession/observeSession` | `@deepseek-ai/dsh-session-query/lib/types/index.d.ts:76,83` | typed 公共 API |
| `ctx.get('agents').get(sessionId).status` | `@deepseek-ai/dsh-agent` | typed 公共 API |
| `ctx.get('pluginInventory')` | **不在 Context 声明中**（官方入口是 `readPluginInventory(ctx)`） | 回退路径：诊断模块报 `unavailable`，不伪造 |

约束：续跑只允许走 `prompt` 与「`resolveAgent` + `followup`」两条路径；不做 session 日志 append、
不使用 `sessionPersistence` 写入、不调用任何未在 d.ts 中声明的服务方法。
