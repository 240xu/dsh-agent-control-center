# 兼容性与降级（DSH 版本 / 能力矩阵）

> 实现：`lib/core/compat.js`（纯函数 + 一次版本探测）；测试：`tests/compat.test.mjs`。
> 目标宿主：DSH `0.2.2-rc.5`（`/opt/dsh-0222`）与 `0.2.3-alpha.3`（`/opt/dsh-0233`，v0.4.1 起）。本文件描述**已经发生的事实**与**可复算的判定规则**，不描述期望。
> 证据标签沿用 `docs/01-CONTRACT.md` §5：`VERIFIED`（本机实测观察）、`SOURCE-CONFIRMED`（读到宿主源码/类型）、`INFERRED`（由源码推定未实测）、`UNKNOWN`。

---

## 1. 不变量（任何版本都必须成立）

1. **兼容层不阻断激活**。`evaluate()` 只产出结论，唯一能改变行为的是调用方：`readOnly` 时拒绝破坏性写入，`unsupported` 时由接线方决定是否停用。
2. **结论永远可读**。任何异常输入（版本缺失/不可解析、能力全缺、服务不可读）都转换为 `reasons[]` 中的 `{code, severity, text}`，不抛异常。
3. **未知 ≠ 旧版本**。无法解析的版本一律 `degraded` + `readOnly`，绝不按“低于最低版本”直接判死。
4. **未来的新版本不判 `unsupported`**。高于实测窗口的版本只降级；`unsupported` 只用于“低于下限”或“宿主完全没有所需能力”。
5. **单测基线可复算**：`node --test tests/compat.test.mjs` 覆盖解析、比较、窗口、矩阵、`evaluate` 全组合、探测来源与监控器。

---

## 2. API

| 导出 | 作用 |
|---|---|
| `parseVersion(text)` | 严格解析 `major.minor.patch[-prerelease]`（允许 `v` 前缀、忽略 `+build`），非法返回 `null` |
| `compareVersions(a, b)` | 返回 `-1 \| 0 \| 1`；任一不可解析返回 `null`（**不可比**，调用方必须按未知处理） |
| `MIN_SUPPORTED` / `DECLARED_MIN` / `MAX_TESTED` / `DECLARED_MAX` / `TESTED` | 版本窗口常量（见 §3） |
| `CAPABILITY_NAMES` | 21 个能力名，与 `lib/core/caps.js` 的 `REQUIRED` 表一一对应（有漂移守卫测试） |
| `MODULE_REQUIREMENTS` | 9 个模块 → `{required, blocking, hostServices, minVersion, note}` |
| `normalizeCapabilities(input)` | 把 `caps.snapshot()` / caps 实例 / 数组 / `Map` / 布尔 / `{present}` / `{available}` 归一为 `{present, methods}` |
| `hasHostService(ctx, name)` / `probeHostServices(ctx, requirements)` | 探测 `caps` 表之外的宿主服务（今天只有 `sandboxPolicy`） |
| `evaluate({version, versionSource, capabilities, hostServices, requirements})` | 产出一个 `Verdict`（纯函数，每次重算） |
| `detectVersion({ctx, env, argv, readText})` | 按优先级读运行中版本，永不抛异常，返回 `{version, source, path, attempts, warnings}` |
| `createCompatibility({ctx, caps, log})` | 接线用监控器：`ensure()` 只探测一次；`current()` 每次重新 `evaluate`（能力可能晚挂载） |

`Verdict` 结构：

```js
{
  level: 'full' | 'degraded' | 'unsupported',
  version: '0.2.2-rc.5' | null,        // 可解析时为规范形式，否则回显原始文本
  versionSource: 'profileContext' | 'process-entry' | 'DSH_INSTALL_DIR' | 'module-resolution' | 'unknown',
  versionKnown: boolean,
  tested: boolean,                      // 仅当版本命中 TESTED 时为 true
  readOnly: boolean,                    // 唯一的行为开关（见 §5）
  modules: [{ id, state, requirement, missing, missingBlocking, missingHostServices, minVersion, versionOk }],
  reasons: [{ code, severity, text }],  // full 时为空数组
  capabilities: { total: 21, present: [...], missing: [...] },
  limits: { minSupported, maxTested, declaredMin, declaredMax, tested },
}
```

`modules[].state`：`full`（所需能力齐全）、`degraded`（只缺非阻断能力/宿主服务）、`blocked`（缺阻断能力或版本低于该模块下限）。与注册表的 `FULL/PARTIAL/BLOCKED` 一一对应，但**判定来源不同**：注册表看模块自己声明的 `requires`，兼容层看本文件的矩阵（后者更严格，见 §6）。

---

## 3. 版本窗口

| 常量 | 值 | 含义 |
|---|---|---|
| `MIN_SUPPORTED` | `0.2.0` | 兼容层愿意推理的最低版本。**低于** `DECLARED_MIN`（`0.2.1-rc.1`）是有意的：宿主自身会用 `engines.dsh` 拦掉，但版本豁免/源码运行仍要让插件给出结论而不是假设 |
| `DECLARED_MIN` | `0.2.1-rc.1` | `package.json` 的 `engines.dsh` / `dsh.compatibility.dsh` 下限（与 `package.json` 的一致性有测试） |
| `TESTED` | `['0.2.2-rc.5', '0.2.3-alpha.3']` | 真正跑过/推导过能力矩阵的版本 |
| `MAX_TESTED` | `0.2.3-alpha.3` | 由 `TESTED` 推导（最大值），`full` 只可能出现在这段区间 |
| `DECLARED_MAX` | `0.3.0`（**不含**） | `package.json` 声明的上限；`>= 0.3.0` 属于新一代 API，未测 |

### 已测/未测矩阵

| 宿主版本 | 证据等级 | `evaluate` 结果 | `readOnly` | 说明 |
|---|---|---|---|---|
| `0.1.x` | INFERRED | `unsupported` | true | 低于 `MIN_SUPPORTED`，`version-below-minimum` |
| `0.2.0` | INFERRED（无实测） | `degraded` | false | `version-below-declared` + `version-untested`；只在宿主版本豁免时可出现 |
| `0.2.1-rc.1` ~ `0.2.1-rc.x` | 声明下限，**未实测** | `degraded` | false | `version-untested`；能力矩阵推定与 0.2.2 同构（INFERRED） |
| `0.2.2-rc.5` | **VERIFIED**（`/opt/dsh-0222`） | `full`（21/21 能力齐全时） | false | v0.1.0–v0.4.0 的验收基线 |
| `0.2.3-alpha.3` | **VERIFIED**（`/opt/dsh-0233`，v0.4.1） | `full`（21/21 能力齐全，全部模块 FULL） | false | 见 §7 的 API 漂移表 |
| `0.2.2`（正式）/`0.2.3-alpha.1` | 未实测，在声明范围内 | `degraded` | false | `version-above-tested`：可能含新 API，写入仍允许 |
| `0.3.0+` | **UNKNOWN** | `degraded` | **true** | `version-above-declared`：跨代，默认只读 |

> 注：`0.2.2-rc.5` 的 `full` 以“能力探测 21/21 全 present”为前提。若真实宿主缺某项能力，结论按 §5 自动降为 `degraded`，不依赖版本表。

---

## 4. 版本探测（三条来源，取到即用）

`detectVersion()` 的探测顺序与证据：

| 优先级 | 来源 | 具体位置 | 证据 |
|---|---|---|---|
| 1 | 宿主服务 | `ctx.get('profileContext').installAnchor` → 该 JSON 的 `version` | SOURCE-CONFIRMED：`@deepseek-ai/dsh-app-boot/src/profile-context.ts` 声明 `Context.profileContext`；`dsh/lib/profile-boot-QhDEDXsF.js` 用 `hostCtx.provide('profileContext', …)` 注入；`installAnchor` = 运行中 CLI 的 `package.json`（`dsh/lib/plugin-DC80YBt4.js` 的 `INSTALL_ANCHOR = new URL('../package.json', import.meta.url)`）。实测该路径内容为 `0.2.2-rc.5`（VERIFIED） |
| 2 | 进程入口 | `process.argv[1]` → `<dir>/../package.json`，及 `<dir>/../node_modules/@deepseek-ai/dsh/package.json` | VERIFIED：本机宿主进程 `argv[1] = /opt/dsh-0222/node_modules/@deepseek-ai/dsh/lib/bin.js`（`/proc/2440/cmdline`）。对这两个候选均做 `name` 校验，避免把无关项目根 `package.json` 的版本当真 |
| 3 | 安装目录 | `DSH_INSTALL_DIR/package.json`，再 `DSH_INSTALL_DIR/node_modules/@deepseek-ai/dsh/package.json` | 与现有 `lib/modules/f-diagnostics.js`、`h-overview.js` 使用同一变量。**本机实测：该变量未设置**（`/proc/2440/environ` 无 `DSH_INSTALL_DIR`），所以这是兜底而非主来源 |
| 4 | 模块解析 | `createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')` | UNVERIFIED：从插件安装位置（`~/.dsh/profiles/web/node_modules/dsh-agent-control-center/`）解析结果为 `MODULE_NOT_FOUND`（插件未声明该依赖，pnpm 隔离存储不放行）。仅在插件被装在宿主 `node_modules` 树内时可能命中 |

优先级 1 与 2 都在本机可用；任一条成功即返回，`attempts[]` 记录每次探测的 `{source, path, version, error}`（供诊断页展示“为什么不认识这个版本”）。

> **对现有模块的影响**：`f-diagnostics.js` 与 `h-overview.js` 先读 `DSH_INSTALL_DIR`（安装根 `package.json`，再尝试其内置 `node_modules/@deepseek-ai/dsh/package.json`）；读不到可用版本时回退到共享的 `detectVersion()`，按 `profileContext`（`installAnchor`）→ 进程入口（`argv[1]` 及内置 DSH 清单）→ `DSH_INSTALL_DIR` → 模块解析（`@deepseek-ai/dsh/package.json`、`@deepseek-ai/dsh-app-boot/package.json`）依次尝试。因此本机部署在未设置 `DSH_INSTALL_DIR` 或安装目录清单缺版本时仍能显示真实版本；兼容层本身不读写宿主数据。

---

## 5. 判定规则（`level` / `readOnly` / `reasons`）

按顺序判定（先命中先定级）：

1. 版本可解析且 `< MIN_SUPPORTED` → `unsupported`，`readOnly = true`，`version-below-minimum`。
2. 能力全缺（21 个 `present` 全假）→ `unsupported`，`readOnly = true`，`capabilities-empty`。
3. 9 个模块全部 `blocked` → `unsupported`（`modules-blocked`）。
4. 其余情况：
   - 版本不可解析 → `degraded` + **`readOnly = true`**（`version-unknown`，只读优先）；
   - 版本 `< DECLARED_MAX` 且 `> MAX_TESTED` → `degraded`，**`readOnly = false`**（`version-above-tested`：同代新补丁，写入前先跑诊断）；
   - 版本 `>= DECLARED_MAX` → `degraded` + **`readOnly = true`**（`version-above-declared`：跨代 API 未见过）；
   - 版本在窗口内但不在 `TESTED` → `degraded`（`version-untested`，`severity: 'info'`）；
   - 有模块 `blocked`/`degraded` → `degraded`（`modules-blocked` / `modules-degraded`）。
5. 只有“版本命中 `TESTED` 且 9 个模块全 `full` 且无任何 reason”才是 `full`。

| reason code | severity | 触发条件 | 行为含义 |
|---|---|---|---|
| `version-unknown` | warn | 版本缺失/不可解析 | 只读 |
| `version-below-minimum` | error | `< MIN_SUPPORTED` | 停用（接线方） |
| `version-below-declared` | warn | `>= MIN_SUPPORTED` 但 `< DECLARED_MIN` | 继续，提示宿主豁免 |
| `version-untested` | info | 在窗口内、非 `TESTED` | 继续，提示未实测 |
| `version-above-tested` | warn | `> MAX_TESTED` 且 `< DECLARED_MAX` | 继续，写入前先诊断 |
| `version-above-declared` | warn | `>= DECLARED_MAX` | **只读** |
| `capabilities-empty` | error | 21 能力全缺 | 停用 |
| `modules-blocked` | warn | 至少一个模块 `blocked` | 该模块方法 501 |
| `modules-degraded` | info | 至少一个模块 `degraded` | 模块部分功能可用 |

`readOnly` 是**唯一**建议用于写闸的字段：`level === 'degraded'` 只表示“有理由提示用户”，不代表禁止写入（例如 `0.2.3-alpha.1` 只提示、仍可写）。

---

## 6. 能力依赖矩阵（9 模块 × 21 能力）

`required` = 完整功能所需能力；`blocking` = 缺失即模块 `blocked` 的子集；其余 required 缺失只 `degraded`。`hostServices` 是 `caps.js` 不覆盖的宿主服务（缺省时同样只降级）。

| 模块 | 必需能力（`*` = blocking） | 宿主服务 | 最低版本 | 降级语义 |
|---|---|---|---|---|
| `agents` | `fs`*、`sessionQuery` | `sandboxPolicy` | 0.2.0 | 缺 `sessionQuery` 失去按会话派生文件；缺 `sandboxPolicy` 只读预览、不能写 AGENTS.md |
| `tools` | `tools`*、`sessionQuery` | — | 0.2.0 | 缺 `tools` 无清单；缺 `sessionQuery` 失去用量佐证 |
| `sessions` | `sessionQuery`*、`workspaceRegistry` | — | 0.2.0 | 缺 `workspaceRegistry` 归档/取消归档不可用，列表仍可读 |
| `usage` | `sessionQuery`*、`sessionPersistence` | — | 0.2.0 | 缺 `sessionPersistence` 只有本次运行实时数据，无历史回放/重算 |
| `meta` | `agents`*、`agentPresets` | — | 0.2.0 | 缺 `agentPresets` 只剩活跃 agent 信息 |
| `diagnostics` | `fs`、`settings` | — | 0.2.0 | 自证模块：任何缺失只减少检查项，永不 blocked |
| `templates` | `fs` | `sandboxPolicy` | 0.2.0 | 缺 `fs` 不能读写模板文件；缺 `sandboxPolicy` 只能预览 |
| `overview` | — | — | 0.2.0 | 纯聚合，依赖各模块状态 |

21 个能力名（`CAPABILITY_NAMES`，与 `caps.js` 的 `REQUIRED` 一致）：`fs`、`sessionQuery`、`sessionPersistence`、`sessionProjections`、`workspaceRegistry`、`workspaceController`、`workspaceFiles`、`tools`、`settings`、`credentials`、`configEditor`、`agentPresets`、`agents`、`tokenMeter`、`workingDirectory`、`pluginManager`、`storage`、`webServer`、`connection`、`commands`、`systemPrompt`。
`caps.js` 的 `present` 判定是“至少命中一个方法”，因此**方法级退化**（例如 `traceSession` 被删）不会改变 `present`，只会出现在 `detail` 文本和运行期 `{unavailable:true}` 返回里；兼容层刻意不再复制方法表，避免第二份真相。

所有 9 条的 `minVersion` 目前统一为 `MIN_SUPPORTED`：**没有更早宿主的实测证据**，写一个更高下限就是编造事实。字段保留是为了将来实测确认“某模块依赖某版本新增 API”时上调（`evaluate({requirements})` 支持覆盖，测试已覆盖该分支）。

---

## 7. 升级检查清单

### 7.1 上游改了 API（方法签名/语义变了）

1. 对比类型声明：`/opt/dsh-<new>/node_modules/@deepseek-ai/*/lib/types/*.d.ts` 与旧版本安装逐文件 `diff`。本插件实际使用的宿主 API 面：
   `fs.resolve/writeText/stat/listDir`、`sessionQuery.listSessions/readSession/listEvents/readSurface/traceSession/searchSessions`、`sessionPersistence.list/stat`、`sessionProjections.snapshot`、`workspaceRegistry.archivedSessionIds/archiveSession/unarchiveSession`、`tools.definitions/schemas/executable`、`settings.describe({redactSecrets})`、`agents.list/get`、`agentPresets.list`、`tokenMeter.measure`、`commands.list`、`sandboxPolicy.resolve`。
2. 语义变化（不是签名）看 `docs/01-CONTRACT.md` §9 的 10 条宿主事实逐条复核（例：`TokenUsage` 计数互斥、`settings.describe()` 不传 `redactSecrets` 泄密、`SessionEventRecord` 不含 `data`）。
3. 跑 `node --test tests/*.test.mjs`，把失败的断言当作“上游行为变了”的第一手证据；再跑插件诊断页 `diagnostics.run` 与 `/health`，确认 `compatibility.level`。
4. 只改必要处：方法名不变就只加守卫；签名变化改调用点；行为变化同步改 `docs/01-CONTRACT.md` §9 与受影响模块的 `probe()`。

### 7.2 上游删了服务/方法

1. **服务级**：`caps.js` 的 `get()` 返回 `{present:false}`（并记 `capability missing` 日志）；兼容层立刻把相关模块置 `blocked`/`degraded`，`reasons` 出现 `modules-blocked`/`modules-degraded`。
2. **方法级**：`present` 不变（至少还剩一个方法），但 `detail` 变成“缺少方法：…”。处理顺序：在 `caps.js` 的 `REQUIRED` 表删掉/替换该方法 → 更新本文件 §6 矩阵 → 补一条“服务缺方法”的测试 → 模块内把该方法调用全部加 `typeof === 'function'` 守卫并返回 `{unavailable:true, reason}`。
3. **服务整体消失**：从 `CAPABILITY_NAMES` 移除（漂移守卫测试会提醒：`caps.js` 与 `CAPABILITY_NAMES` 必须同步），同时修 `MODULE_REQUIREMENTS`。
4. 若删的是 `profileContext`：`detectVersion()` 自动降级到进程入口 → `DSH_INSTALL_DIR` → 模块解析，都失败即 `version-unknown` → 只读；总览/诊断自身先读 `DSH_INSTALL_DIR` 再回退 `detectVersion()`，因此安装根清单可用时不受影响。修法：补一条探测来源（`detectVersion` 的 `candidates` 列表）并加测试。

### 7.3 上游加了必填参数

本插件是 JS（无类型编译），宿主新增必填参数**不会在构建期暴露**。发现手段：

1. 读新版本 `*.d.ts` 里该方法的签名，与上一条清单逐参数比对（必填 vs 可选、新增 `options`/`signal`/`sandboxPolicy`）。
2. 本机实测：用最小脚本对真实宿主服务调用一次该方法，观察是否抛参数校验错误（只读调用，不写入）。
3. 运行期兜底：模块对宿主调用一律遵守“所有外部调用必须 `typeof svc?.method === 'function'` 守卫；不满足返回 `{unavailable:true}`，不得抛 500”（CONTRACT §2.4），因此新增必填参数的最坏表现是“该项不可用”，不是插件崩溃。

### 7.4 上游发新版本（发布时如何更新 `MAX_TESTED`）

1. 安装新版本 DSH；确认插件仍能激活（`/health` 有 `ok:true`）。
2. 确认能力面：`/health` 的 `capabilities` 21 项 `present` 与模块状态，记录实测结论。
3. 更新 `lib/core/compat.js`：`TESTED` 追加新版本（保持升序；`MAX_TESTED` 自动取最大值）。若同时扩大声明范围，改 `DECLARED_MIN`/`DECLARED_MAX` 与 `package.json` 的 `dsh.compatibility.dsh`、`engines.dsh`（两者必须一致，测试会校验）。
4. 更新本文件 §3 矩阵对应行（证据等级：实测 → `VERIFIED`；只读代码推导 → `SOURCE-CONFIRMED`/`INFERRED`）。
5. 跑 `node --test tests/compat.test.mjs`、`node --test tests/*.test.mjs`、`node scripts/verify.mjs`。
6. 记 `CHANGELOG.md`：兼容窗口变更属于对外可见变化，必须写明旧上限与依据。

> 发布纪律：**不要**为了让 `evaluate` 变绿而直接抬 `MAX_TESTED`；`full` 的唯一含义是“这个版本我们跑过并确认 21 项能力齐全”。

---

## 8. 已知风险与未决项

当前接线状态（`index.js`）：`createCompatibility` 在 `ctx.inject(['webServer'])` 内创建（探测一次，`compatDetected` 标志），`/health` 通过 `compat` 字段返回 `{status, level, version, versionSource, versionKnown, tested, readOnly, limits, reasons}`。**只读写闸已经接线**：`dispatch` 在调用 `registry.dispatch(...)` 前检查 `HOST_WRITE_METHODS`（`agents.save`、`agents.restore`、`sessions.archive`、`sessions.unarchive`、`templates.apply`、`templates.create`、`templates.update`、`templates.delete`、`templates.import`、`meta.importApply`、`diagnostics.fix`、`remote.apply`、`usage.prices.set`、`timezone.set`、`prefs.set`、`quota.opendesign.start`、`quota.opendesign.poll`、`quota.opendesign.signOut`）；当判定尚未就绪（`status !== 'ready'`）或 `readOnly === true` 时返回 403 `forbidden`，只读方法与预览不受影响。

| 风险 | 现状 | 后续动作 |
|---|---|---|
| 写方法白名单需要随新能力同步 | 已接线 `HOST_WRITE_METHODS`；新增宿主写方法若漏登记会绕过只读闸 | 新增会写宿主/外部资源的 RPC 时同步加入 `index.js` 的 `HOST_WRITE_METHODS` 并补测试 |
| 监控器只在 `webServer` 注入块内存在 | 无 HTTP 通道时没有 verdict（但也没有写入入口） | 若模块（诊断/总览）需要读结论，把 monitor 提升到 `apply` 作用域并挂到 `core.compatibility` |
| `/health` 首次请求早于版本探测完成 | 返回 `compat.status = 'detecting'`、`level = 'unknown'`；写闸把 `status !== 'ready'` 视为拒绝，因此探测完成前的写请求返回 403 | 保持现状（失败关闭）；若希望自动重试探测，可在写请求前触发一次 `ensure()` |
| `caps.js` 的 `present` 是“≥1 个方法” | 方法级退化不可见 | 需要更强信号时扩展 `caps.js` 的 `REQUIRED`（单一真相），不要在 compat 里复制方法表 |
| 矩阵与模块文件 `requires` 双份声明 | 测试保证“模块 requires ⊆ 矩阵 required” | 模块新增能力时必须同步矩阵；若不一致测试失败 |
| `0.3.0` 只读策略可能过于保守 | 跨代默认只读 | 实测 0.3.x 后按 §7.4 抬 `MAX_TESTED`/`DECLARED_MAX`，只读自动解除 |
| 版本来源依赖 `profileContext` 形状 | 宿主改字段名→退回 `argv`；两者皆失→只读 | 新增来源只需在 `detectVersion` 候选中加一项并补测试 |
| `DSH_INSTALL_DIR` 在本机不存在 | 总览/诊断先读 `DSH_INSTALL_DIR` 并在失败时回退 `detectVersion()`（`profileContext` / 进程入口 / 内置 DSH 清单 / 模块解析），版本兜底已实现，能显示真实版本 | 更高版本可考虑直接读 `core.compatibility` 结论，统一版本来源 |
| 来源信任与 `allowedOrigins` 混淆 | 插件已不再自建 Host/Origin 围栏；来源信任归宿主 `--trusted-host` / `publicUrl` / BrowserAuth。`config.allowedOrigins` 仍被接受并在诊断「来源」中作为兼容信息展示，但不再参与来源判定 | 旧配置可保留该字段但不会改变放行结果；文档与 UI 已注明，后续可考虑移除字段并在加载时提示迁移 |

---

## 7. `0.2.3-alpha.3` 的 API 漂移与适配（v0.4.1）

0.2.3 改了两处本插件实际读取的宿主 API。两处都不是破坏性的语义变化，只是**改名**；适配后 `evaluate()` 在 `0.2.3-alpha.3` 上给出 `level:'full'、tested:true、readOnly:false`。

| 能力 | 0.2.2 | 0.2.3 | 适配位置 |
|---|---|---|---|
| `tools` | `definitions(scope)` + `schemas(scope)` | `getAll(scope)` + `get(name, scope)`（`schemas()` 不再公开） | `lib/core/tools-view.js`（`readDefinitions` / `readSchemaProjection` / `isExecutable`）；`caps.js` 的 `ALTERNATES` 接受任一完整方法族 |
| `connection` | `requestRejection(request)` → `401 \| 403 \| undefined` | `admit(request)` → `{ rejection } \| { peer }` | `lib/core/http.js`（`rejectionOf()` 两条分支，`{peer}` 视为放行）；`caps.js` 的 `ALTERNATES` 同样接受两族 |

规则与取舍：

1. **只有整族齐全才算 present**。半套（例如只有 `getAll` 没有 `get`）判为缺失并把两族名字都写进 `detail`，避免“看起来能用、实际半坏”。
2. **`schemas()` 缺失是降级而非阻断**。它只用于“模型面投影核对”这一诊断项；`tools.schemaProjection` 会标 `available:false` 并给出原因，工具清单照常工作。
3. **`executable()` → `get()` 的语义差**。`executable(name, scope)` 表示“带 `when` 条件的工具不算可执行”；`get(name, scope)` 只表示“该作用域能看到”。因此 `isExecutable()` 优先用 `executable()`，没有时才退回 `get()`，且 `get()` 抛错（同名多定义）时返回 `null`（未知），不猜。
4. **`admit()` 的放行分支**。`{ peer }` 表示通过；`{ rejection: 401 | 403 }` 转成对应状态码；其它异常值按 `403`。`admit()` 抛错时退回本插件的兜底判定（Host 头白名单 + 回环）。
