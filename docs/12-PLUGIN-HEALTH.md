# 模块 L · 插件与设置体检（Plugin health）

> **0.41.0 当前 UI**：健康检查位于「诊断 → 技术详情」折叠内（`src/client/pages/diagnostics.js`），不单独占一级入口。`health.summary` 在首次展开时懒加载显示聚合行；其下子视图（概览 / 插件 / 设置 / 分区 / 漂移 / 兼容 / 来源）分别按需调用 `health.plugins`、`health.settings`、`health.sections`、`health.drift`、`health.compat`、`health.origins`。`health.drift` 的 `checked=false` 表示宿主未提供运行时清单，界面显示「未检查」；`health.origins` 只返回本地监听地址、对外地址与最近访问判定（`admitted` / `host-rejected`）等只读信息——0.41.0 起删除了回环自探测参数与 UI 按钮，也不再回显 `allowedOrigins`（该字段已移入 `REMOVED_FIELDS`）。模块只读，不安装/启用/修改插件或配置。


> 只读：不安装、不启用、不修改任何插件或配置；最多给出「建议动作」文本。

## 为什么需要

设置页由多个客户端插件各自注册 `settings.section`。两个插件抢同一个 id、或本插件那一行被禁用，都不会报错，只会在界面上表现为「入口消失 / 出现两个相同项 / 配置不生效」。本页把这四类事实摊开：

| 证据 | 来源 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| 插件清单 | `pluginManager.listPlugins()` | 装了哪些插件、能否通过 profile patch 控制（`patchId` / `readOnlyReason`） | 插件是否真的在运行 |
| 设置命名空间 | `settings.describe({redactSecrets:true})` | 22 个命名空间、revision、密钥键名、脱敏是否生效 | 页面怎么渲染 |
| section 清单 | **静态扫描**客户端 bundle | 构建产物里**字面量**注册的 section id 与 owner | 动态拼出的 id；被围栏拒绝的路径 |
| 兼容结论 | `core.compatibility` 的活值 | 宿主版本/能力/是否只读 | 具体某个方法为何降级 |

## section 冲突检测的方式与局限

宿主把 `settings.section` 定义在客户端 slot 层，Host 侧 `settings.describe()` **没有 section 概念**（返回的是 `{ns, schema, value, revision, secrets}`）。因此冲突只能靠读已装插件的客户端 bundle：

- 扫描 `$DSH_HOME/profiles/*/node_modules/**` 下的候选产物：`client.js`、`index.js`、`lib/client.js`、`lib/client/index.js`、`dist/client.js`、`dist/client/index.js`；
- 定位 `settings.section` 字面量，在其后 600 字符窗口里取 `id:` / `id =` 的字符串值（真实插件形如 `ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'websearch', order: 16 }))`）；没有 `id` 时回退取 `name`；
- `settings.section.icon` 这类**子 slot** 不算 section，已排除；
- 单文件 ≤ 4 MiB、总读取 ≤ 24 MiB、最多 200 个文件，超限的包会列进「跳过原因」而不是静默漏掉。

**局限必须记住**：静态扫描只覆盖构建产物里的字面量，运行时动态生成 id 的插件会漏检；本插件自己的 bundle 若以 `link:` 安装在 `$DSH_HOME` 之外（被路径围栏拒绝读取），则改用插件内常量 `agent-control-center` 补一行并标 `scanned:false`。

## 声明 vs 运行时（漂移）

`health.drift()` 比较 **profile 声明的插件行** 与 **Loader 实际运行状态**，证据来自两个宿主服务：

| 证据 | 服务 | 能证明什么 |
|---|---|---|
| 每行是否启用、运行时相位、启动错误 | `pluginManager.listPlugins()` | 声明为启用却不在 `active`、声明停用却仍在跑、启动失败 |
| 哪些行能被 profile patch 寻址 | `configEditor.entries()` | 行是否受本 profile 的 patch 管辖（`include:` 前缀会被归一） |
| 声明了但装不上的 bundle | `pluginManager.listBundles()` | `availability:'missing'` 的 bundle |

**不解析 `cordis.patch.yml`**：该文件可能含插件密钥，路径围栏按设计拒绝读取。因此「声明」一侧取自上面两个服务的投影，响应里的 `note` 明说这一点，不会假装读到了 YAML。

漂移类型：`enabled-not-running`、`disabled-but-running`、`startup-failed`（唯一映射到 `error` 级）、`declared-not-installed`。bundle 检查需要显式 `includeBundles:true`（读取每个安装位置要数秒，页面把它做成一个按钮）。

真机（0.2.3-alpha.3，2026-11-29）：225 行 / 222 行受 profile 管辖 / 3 行由 bundle 或安装自带提供；开启 bundle 检查后发现 **2 条真实漂移**：`@deepseek-ai/dsh-subagent-claude-code` 与 `@deepseek-ai/dsh-subagent-codex` 声明在 profile 里但安装目录中不存在（`availability=missing`）。

## API

- `health.plugins()` → `{available, source:'pluginManager', items:[{entryId,moduleName,patchId,readOnlyReason}], anomalies:[{kind,detail}]}`
- `health.settings()` → `{available, namespaces:[{ns,revision,autoGenerate,hasValue,secretKeys}], own:{ns:'acc',declared,enabled}, redactionVerified, note}`
- `health.sections()` → `{available, method:'static-scan', scanned:{packages,files}, sections:[{id,owner,file}], conflicts:[{kind,id,owners,suggestion}], own, note}`
- `health.compat()` → `{available, level, version, readOnly, reasons, source}`
- `health.drift()` → `{available, rows:[{entryId,moduleName,enabled,fiberPhase,addressable,inProfile}], mountedRows, inProfileRows, bundlesChecked, self, drifts:[{kind,id,detail,suggestion}], notes, note}`
- `health.origins()` → `{available, listener, advertisedUrl, recent, counts, notes}`（本地只读，无 `probe`、无 `allowedOrigins` 回显）
- `health.summary()` → `{generatedAt, plugins:{total,anomalies}, settings:{...}, sections:{count,conflicts}, drift:{rows,mounted,count}, compat:{level,readOnly}, worst:{severity,id}}`

## 真机观察（accverify，2026-11-29，12 模块）

| 项 | 结果 |
|---|---|
| 插件 | 206 行，5 条 anomaly（全部是 `unaddressable`：如 `cordis:include`、`@deepseek-ai/dsh-…` 内置行无法用 profile patch 控制） |
| 设置命名空间 | 22 个，`own:{ns:'acc', declared:true, enabled:true}`，`redactionVerified:true` |
| section 扫描 | 37 个包 / 5 个文件 / 285–430 ms，命中 `websearch`（`@240xu/dsh-websearch`）与本插件自身常量行；**0 冲突** |
| 兼容 | `level:'full'`、`version:'0.2.2-rc.5'`、`readOnly:false`，`source:'compatibility.current'` |
| 最差项 | `plugins`（warn）——只因 206 行里有 5 行不可寻址，属正常现象，页面已写明 |

## 限制

- 「声明了但没装」「装了但没启用」两类异常当前由 `pluginManager` 的 `readOnlyReason` 与 profile patch 行共同推断；与插件实际 enabled 状态存在观测差，页面以 `anomalies.detail` 明示推断依据。
- 静态扫描不解析 AST：注释里出现 `settings.section` 与 `id:` 也会被计入（真实 bundle 里注释较多，可能产生噪声）。
- 兼容结论读的是宿主活值，不重新探测每个方法；单个方法为何降级仍要看 Diagnostics 页。
