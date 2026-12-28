# 功能全景（v0.41.0）

> 当前状态：**11 个后端模块、56 个 RPC 方法**；客户端 **4 个活动页面**（`src/client/pages/` 下 `about` / `agents` / `diagnostics` / `usage`）+ **1 个共享页面组件** `src/client/components/tools-panel.js`（工具清单）。
> 控制台 3 个一级入口（**设置与关于**、AGENTS.md、诊断）+ 设置左侧一级入口 **使用统计**（纯看板）+ 侧栏底部今日用量 chip。
> i18n：**7 个片段**（`about` / `agents` / `common` / `diagnostics` / `templates` / `tools` / `usage`），共 **1,238 个键**（zh/en 完全对齐）；`client.js` 约 **685 KB**（683,329 字节，较 0.40.0 的 983,177 字节下降约 30.3%）。
> 复核方式：`node scripts/build-client.mjs && node scripts/verify.mjs` + `node --test tests/*.test.mjs` + `/__agent-control-center/health`。

---

## 一、界面（0.41.0）

### 设置 → Agent 控制台（`agent-control-center`，order 200）

控制台顶部只有一行 3 个导航入口：**设置与关于（order 10，默认）** ｜ **AGENTS.md（order 20）** ｜ **诊断（order 70）**。不再注册 `settings.models.footer`（模型页底部无重复温度/时区条），不再注册旧总览页或「更多」页。

| 入口 | 能力与交互 | 数据来源 / RPC |
|---|---|---|
| **设置与关于** | 顶部紧凑身份名片：名称、`v0.41.0`、模块就绪 `N/11`（异常数提示）、只读/可写徽标、DSH/Profile/Node 一行信息、今日 tokens 与估算花费（来自 `usage.today`），右侧「刷新 / AGENTS.md / 诊断」按钮（刷新只重拉 `overview.summary`，不动草稿）。下方横向分类标签（`.acc-subtabs`）共 **7 个**，默认 **`model`（模型与时区）**：<br>1. **模型与时区**（`model`，默认）：温度卡片（按钮「保存温度」`temp.save`）与时区卡片（按钮「保存时区」`tz.save`），组件由 `app.js` 的 `ACC.settingsCards` 提供。<br>2. **用量采集**（`usage`）：采集总开关（`usage.setEnabled` 即时生效）+ 日志上限（MiB 输入）、台账保留天数（7–730）进统一草稿；「高级回放参数」折叠放回放窗口天数、单次回放会话数、用量记录扫描会话数。<br>3. **价格与峰谷**（`pricing`）：内置 DeepSeek 官方价开关（关闭显示常驻警告）与谷时比例进一级表单；「高级」折叠放异常价倍数（2–20）、节假日（`Asia/Shanghai` 日期）、峰谷窗口（UTC 输入 + 北京时间对照预览）；底部「我的价格覆盖」卡片提供「管理价格覆盖…」弹窗（复用 `PricingPanel`，`usage.prices` / `usage.prices.set` 即时生效）。<br>4. **订阅额度**（`quota`）：自动发现与本机登录探测开关进一级表单；「高级」折叠放额度缓存秒数、`quotaProxy` 与 `quotaProviders` JSON（`apiKey` 显示 `[redacted]`、原样提交保留原值）；底部折叠懒加载 `quota.catalog` 目录。<br>5. **高级与备份**（`system`）：最大备份份数 `maxBackups`（1–200）统一草稿保存。<br>6. **工具清单**（`tools`）：挂载 `ACC.toolsPanel.ToolsPanel`（`src/client/components/tools-panel.js`），搜索、来源筛选、工具列表与描述/Schema/可见性详情，只读不执行工具。<br>7. **环境与模块**（`env`）：放最后且去重，只展示安装目录、工作目录、数据目录、能力与计数摘要以及 11 模块状态表。<br><br>**统一 `PrefsForm` 草稿机制**：增量 `edits` + 暂存 `pendingReset`（行级恢复默认不立即发请求）+ 行内精确范围/格式校验错误（不合法不发请求、不清草稿）+ 每分类底部唯一吸底 `.acc-pref-savebar`（放弃修改 / 保存）一次原子 `prefs.set({ entries, reset })`；切分类有未保存草稿时弹 `C.Modal` 确认。 | `overview.summary`（轻量并行聚合）、`prefs.get` / `prefs.set`、`usage.setEnabled`、`temperature.get/set`、`timezone.get/set`、`usage.prices` / `usage.prices.set`、`quota.catalog`、`tools.list` / `tools.detail` |
| **AGENTS.md** | 工具栏：文件选择下拉、**保存**、**模板**、**备份**、**查看生效指令**（从折叠内提升到工具栏）、未保存状态。11 条核心内容校验完整报告（**已删除忽略检查项按钮与 `agents.ignored`**）。保存走确认 + 写前备份 + 乐观锁 + 回读校验 + 冲突/截断 diff 提示。生效预览直接调用 `agents.render({cwd})` 在弹窗展示只读文本，不写文件、不写趋势采样。「范围与预算」折叠只保留工作目录/项目根/预算链/文件状态 Badge 与预算条（不再内嵌会话精确对比卡或体积趋势表）。「模板」弹窗：使用（变量、预览写入 diff → 确认 → 应用）与管理（用户模板增删改/导入/导出 JSON，只写插件模板目录）。 | `agents.files/read/save/validate/backups/diff/restore/render`；`templates.list/get/preview/apply/create/update/delete/import/export` |
| **诊断** | 结论行 + 「重新检查」与「导出报告」（**已删除「生成 AI 追问」按钮与 PromptPanel**）。问题卡按 error/warn 带左侧严重度色条，`ImpactActionGrid` 使用 `max-content` 紧凑标签列；指令链问题可「打开 AGENTS.md」。全部检查分组显示 `x/y`，通过项不显示样板影响/建议。导出 Markdown / JSON（`diagnostics.export`），预览超 60,000 字符标注截断而复制/下载为全文。「技术详情」折叠首次展开懒加载 `health.summary`，子视图 `.acc-subtabs` 按需加载各健康方法；漂移支持可选 `includeBundles:true`；来源视图只读展示监听地址、对外地址与最近请求判定，**无自探测按钮**。 | `diagnostics.run` / `diagnostics.fix` / `diagnostics.export`；`health.summary` / `health.plugins` / `health.settings` / `health.sections` / `health.drift` / `health.compat` / `health.origins` |

### 设置 → 使用统计（`agent-control-usage`，order 210，`inConsole: false`）

| 区域 | 能力 | 数据来源 / RPC |
|---|---|---|
| 控制行 | 日期切换、采集开关（`role=switch`）、更新时间、刷新（同刷用量与额度） | `usage.setEnabled`、`usage.overview`、`quota.list` |
| 主卡 | **4 列指标网格** `.acc-metric-grid`（花费、总 tokens、调用、缓存命中率）+ **4 列桶网格** `.acc-bucket-grid`（输入、缓存读、缓存写、输出），根容器 `.acc-usage-page` 设 `container-type: inline-size`，窄容器回退 2×2；峰谷 Badge、`+N 未定价`、多币种不合并（显示 `—`） | `usage.overview` |
| 订阅额度 | 仅在有可用来源时出现；来源数 + 「刷新额度」、两行来源摘要；完整窗口进度条与 OpenDesign 登录收进「额度详情」 | `quota.list`、`quota.opendesign.status` / `start` / `poll` / `signOut` |
| 趋势与模型 | 默认收起懒加载：**用量日历**（`usage.calendar` 4/13/26/52 周热力图、Tokens/成本切换、紧凑滑块 `.acc-heatmap-range` 与 `data-heatmap-readout` 同行、峰值/连续统计）；模型 / Provider 切换；**3 列模型表**（模型名 + Provider + `$/M` 均价副行 ／ tokens + 调用次数副行 ／ 成本 + 环比 + 异常价徽标） | `usage.byModel`、`usage.byProvider`、`usage.calendar` |
| 用量记录 | 默认收起懒加载；时间、模型/路由、分桶明细、tokens、费用；50/200 切换 | `usage.records` |
| 数据维护 | 原「高级」改名（`usage.advancedTitle` = 「数据维护」）：台账自检（按钮触发 `usage.diagnose`）、统计范围/保留/计价口径/回放/一致性 KeyValues、超大日志跳过提示，以及确认后 `window`/`full` 重算（`usage.recompute`）。**不含日志上限或价格设置表单**（`LimitsEditor` 已删除） | `usage.diagnose`、`usage.recompute` |

### 侧栏

- `sidebar.footer.action`（`acc-daily-usage`）：今日 tokens 与估算花费 chip，60 秒轮询一次；服务端 `usage.today` 缓存 TTL 90 秒，改价后立即失效。

---

## 二、后端模块（11 个，共 56 个 RPC）

| 模块 id | 文件 | UI 归属 | 方法（精确列表） |
|---|---|---|---|
| `agents` | `lib/modules/a-agents.js` | AGENTS.md（8） | `agents.backups`、`agents.diff`、`agents.files`、`agents.read`、`agents.render`、`agents.restore`、`agents.save`、`agents.validate` |
| `tools` | `lib/modules/b-tools.js` | 设置与关于 → 工具清单（`tools-panel.js`）（2） | `tools.detail`、`tools.list` |
| `usage` | `lib/modules/d-usage.js` | 使用统计（14） | `usage.byModel`、`usage.byProvider`、`usage.calendar`、`usage.diagnose`、`usage.limits.get`、`usage.limits.set`、`usage.overview`、`usage.prices`、`usage.prices.set`、`usage.recompute`、`usage.records`、`usage.setEnabled`、`usage.summary`、`usage.today` |
| `diagnostics` | `lib/modules/f-diagnostics.js` | 诊断（3） | `diagnostics.export`、`diagnostics.fix`、`diagnostics.run` |
| `templates` | `lib/modules/g-templates.js` | AGENTS.md 模板弹窗（9） | `templates.apply`、`templates.create`、`templates.delete`、`templates.export`、`templates.get`、`templates.import`、`templates.list`、`templates.preview`、`templates.update` |
| `overview` | `lib/modules/h-overview.js` | 设置与关于（名片 + 环境与模块）（1） | `overview.summary` |
| `health` | `lib/modules/l-health.js` | 诊断「技术详情」子视图（7） | `health.compat`、`health.drift`、`health.origins`、`health.plugins`、`health.sections`、`health.settings`、`health.summary` |
| `quota` | `lib/modules/m-quota.js` | 使用统计额度卡 / 设置与关于订阅额度设置与目录（6） | `quota.catalog`、`quota.list`、`quota.opendesign.poll`、`quota.opendesign.signOut`、`quota.opendesign.start`、`quota.opendesign.status` |
| `temperature` | `lib/modules/o-temperature.js` | 设置与关于 → 模型与时区（2） | `temperature.get`、`temperature.set` |
| `timezone` | `lib/modules/p-timezone.js` | 设置与关于 → 模型与时区（2） | `timezone.get`、`timezone.set` |
| `prefs` | `lib/modules/q-prefs.js` | 设置与关于全部 prefs 草稿表单（2） | `prefs.get`、`prefs.set` |

合计：`8 + 2 + 14 + 3 + 9 + 1 + 7 + 6 + 2 + 2 + 2 = 56` 个 RPC。

### 已退役模块（5 个）与已删文件

- 删除 `lib/modules/c-sessions.js`（`sessions`）、`lib/modules/e-meta.js`（`meta`）、`lib/modules/j-instruction.js`（`instruction`）、`lib/modules/k-workspace.js`（`workspace`）、`lib/modules/n-remote.js`（`remote`）。
- 删除 `lib/core/zip.js` 与 `/pack` 下载路由（`GET /__agent-control-center/pack` 现在返回 404）。
- 删除 `tests/sessions.test.mjs`、`meta.test.mjs`、`instruction.test.mjs`、`workspace.test.mjs`、`remote.test.mjs`。
- 删除客户端 `src/client/pages/more.js`、`src/client/pages/overview.js` 和 `src/client/i18n/more.js`、`src/client/i18n/overview.js`。

### 单独删除的死 RPC（不属于已退役模块）

- `agents.list`（别名，请用 `agents.files`）、`agents.summary`、`agents.ignored`
- `diagnostics.summary`、`diagnostics.prompt`
- `overview.summary.short`
- `templates.render`（内部 `renderTemplate` 保留）、`templates.summary`
- `tools.summary`、`quota.summary`、`prefs.summary`、`temperature.summary`、`timezone.summary`

（加上随 5 个退役模块删除的 RPC 和上面这些独立死 RPC，总 RPC 数从 105 降到 56，净减少 49 个。）

### HTTP 与只读闸

- HTTP 入口：`GET`/`HEAD` `/__agent-control-center/health`、`POST` `/__agent-control-center/api`。不再有任何下载 ZIP 的路由。
- 只读写闸 `HOST_WRITE_METHODS` **16 项**（`index.js` 原样）：
  `agents.save`、`agents.restore`、`templates.apply`、`templates.create`、`templates.update`、`templates.delete`、`templates.import`、`diagnostics.fix`、`usage.prices.set`、`timezone.set`、`temperature.set`、`usage.setEnabled`、`prefs.set`、`quota.opendesign.start`、`quota.opendesign.poll`、`quota.opendesign.signOut`。
  兼容判定未就绪或 `readOnly` 时这 16 个方法返回 403 `forbidden`。（0.40.0 的 18 项里移除了 `sessions.archive`、`sessions.unarchive`、`meta.importApply`、`remote.apply` 四项，均为随模块退役的写方法。）

---

## 三、额度来源

窗口型：Claude、ChatGPT/Codex、Z.AI/GLM、Command Code、OpenCode Go、MiniMax、Gemini Code Assist、GitHub Copilot、OpenDesign（Vela）、Sub2API。
余额型：OpenRouter、DeepSeek、Moonshot、xAI、Xiaomi MiMo、New-API 家族。
详见 [18-SUBSCRIPTION-QUOTAS.md](18-SUBSCRIPTION-QUOTAS.md)。`quota.catalog` 提供只读额度来源清单（名称、类型、凭据/环境变量名、是否需要 Key）。

---

## 四、配置字段与热覆盖

### 4.1 YAML 可配字段（`CONFIG_DEFAULTS`）

`enabled`、`storageDir`、`maxBackups`、`usageRetentionDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageReplayDays`、`usageMaxLogBytes`、`quotaProviders`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`cacheTtlMs`、`usagePrices`、`usagePriceTablePath`、`usageBuiltinPrices`、`usageOutlierFactor`、`usagePeakWindows`、`usagePeakHolidays`、`usageOffPeakRatio`、`timeContextTimeZone`。

- 写错未知字段名/类型/范围 → 加载时抛错（fail loud），**除了 `REMOVED_FIELDS` 中的 15 个历史退役键**：`autoContinue`、`autoContinueMode`、`autoContinueMaxAttempts`、`autoContinueCooldownMs`、`autoContinueStaleMs`、`autoContinueTurnTimeoutMs`、`autoContinueMaxPerPass`、`autoContinueFirstPassDelayMs`、`autoContinueCopyRetry`、`autoContinueTextFallback`、`autoContinuePrompt`、以及 0.41.0 新增的 **`exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy`** —— 这 4 个新退役键在旧 YAML 中出现时只打印警告并忽略，**不会报错**。

### 4.2 界面可热覆盖字段（`EDITABLE_CONFIG_FIELDS`，16 项）

`maxBackups`、`usageMaxLogBytes`、`usageRetentionDays`、`usageReplayDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageBuiltinPrices`、`usageOutlierFactor`、`usageOffPeakRatio`、`usagePeakWindows`、`usagePeakHolidays`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`quotaProviders`。

与 0.40.0 的 19 项相比，移除了 3 项的界面覆盖权：
- `usagePriceTablePath`：仍可在 YAML 配置本地 LiteLLM 价格表路径，但不开放浏览器任意路径输入（后端加固为 20 MiB 有界读取、拒绝 `/proc`/`/sys`/`/dev`）。
- `cacheTtlMs`：仍可在 YAML 配置缓存 TTL（数字或按模块对象），动态 TTL 对存量条目立即生效。
- `remoteProxy`：随远程 Cloudflare 模块整体删除（不再是配置项）。

### 4.3 热覆盖机制

- `prefs.set` 存到 `state.json` 的 `settings.configOverrides`（不修改 `cordis.patch.yml`）；`prefs.get` 返回每个字段的 `{ value, defaultValue, hasOverride, source }`，`source` 准确区分：
  - `'state'`：存在 `configOverrides` 覆盖；
  - `'config'`：用户原始 YAML 中显式写过该键（由 `EXPLICIT_CONFIG_KEYS` 追踪）；
  - `'default'`：用户 YAML 未写过且界面未覆盖（显示 `defaultValue`）。
- `core.config` 为普通对象，原地更新属性；新旧 override 内容不变时不触发 `onConfigChange` listener（避免清缓存抖动）。

### 4.4 来源信任

完全归宿主 `--trusted-host` / `publicUrl` / BrowserAuth 与 `connection`；`allowedOrigins` 已退役并移入 `REMOVED_FIELDS`，诊断「来源」也不再回显它。

---

## 五、存储与迁移（`$DSH_HOME/dsh-agent-control-center/`）

- 目录内容：`state.json`、`usage-ledger.json`、`audit.jsonl`、`backups/`（历史 AGENTS 备份完整保留）、`templates/`（用户模板完整保留）、`cache/`、`tmp/`（仅原子写临时文件）。不再生成 `meta/imports/` 或 ZIP 压缩包。
- `state.json` 读取时的自动清理与迁移（`store.js` `normalizeState`）：
  - 迁移 `settings.limits.maxLogBytes` → `settings.configOverrides.usageMaxLogBytes`（如 override 已存在则尊重已有 override），删除 `settings.limits`；`usage.limits.get/set` 读写同一 `configOverrides.usageMaxLogBytes`。
  - 清除 `state.remote`（旧 Cloudflare Token）、`state.trend`、`state.meta`、`settings.workspacePack`、`agents.ignoredIssues`、`agents.chainOverrides`、顶层 `chainOverrides`，以及 `state.settings` 中旧占位键 `exposeDelete`/`maxBackups`/`usageRetentionDays`/`aiAnalysisEnabled`。
  - 默认 `state.agents = {}`；保留 `pricing.overrides`、温度/时区状态、`usageEnabled` 与 `configOverrides`。

---

## 六、性能、缓存与安全强化要点（0.41.0）

1. **动态缓存 TTL 即时生效**：`lib/core/cache.js` 的 `entryOf` / `pruneExpired` 按当前生效 `currentTtl()` 判断过期（`ttl<=0` 或存活时间超 TTL 即淘汰），改小或设为 0 立即作用于旧条目。
2. **`core.config` 非 Proxy 原地更新**：支持 `structuredClone`，`applyConfigOverrides` 内容未变不触发 listener。
3. **配额缓存失效完整**：`m-quota.js` 首次设置或重置 `quotaProxy` / `quotaProviders`（`undefined ↔ 值`）同样清空 `detectCache`/`cache`/`negative`；加入 `cacheGeneration` 计数防止清缓存前的 in-flight 探活回写旧缓存；`cacheKey` 纳入 `apiKey` 尾部标识。清理了 `quotaOpenDesignBaseUrl` 死引用。
4. **AGENTS 文件读取安全与内存保护**：统一使用 `resolvedPath` 做 stat/fs.resolve/readFile（消除 symlink TOCTOU）；`loadFile` 先 `nodeStat` 比较 `size > maxSourceBytes`，超限直接返回 `tooLarge: true` 而不把大文件读入内存；`agents.files` 正确透传 `context`。
5. **价格表有界读取**：20 MiB 上限、拒绝 `/proc`/`/sys`/`/dev` 前缀、固定 Buffer 有界 `handle.read`、缓存键含文件大小（`path:mtimeMs:size`）、失败结果缓存 30 秒（有界 Map）。
6. **`overview.summary` 轻量并行**：宿主 `sessionQuery.listSessions`、`agentPresets.list`、`dshVersion()`、`usage.today`、`countBackupFiles` 用 `Promise.all` 并行；不再串行调用 `agents.summary`/`diagnostics.summary`，不触发全量诊断扫描；`usageToday` 来自 `usage.today`（含 `cost`/`currency`），修复 About 名片不显示估算花费的问题。
7. **侧栏与日志上限一致性**：`TODAY_TTL_MS = 90_000`（覆盖侧栏 60s 轮询间隔）；`usage.prices.set` 后清空 `todayCache`；`usage.limits.get/set` 与 `prefs` 共用 `configOverrides.usageMaxLogBytes`。
8. **兼容矩阵精简**：`lib/core/compat.js` 的 `MODULE_REQUIREMENTS` 移除 `sessions` 和 `meta` 条目（现只含 `agents`、`tools`、`usage`、`diagnostics`、`templates`、`overview` 6 项，避免已退役模块参与 `modules-blocked` 判定）。

---

## 七、测试与门禁

- `node scripts/build-client.mjs`：按 `kernel.js → i18n/*.js → components/*.js → pages/*.js → app.js` 拼接。当前 `components=[tools-panel]`、`pages=[about, agents, diagnostics, usage]`，i18n 7 片段共 1,238 键，产物 683,329 字节（远低于 1.5 MiB 上限）。
- `node scripts/verify.mjs`：11 个模块在 `MODULES` 表中逐一登记 Host 文件、客户端页面/组件、i18n 文件与测试文件；`tools` 指向 `src/client/components/tools-panel.js` + `src/client/i18n/tools.js`；`temperature`/`timezone`/`prefs`/`overview` 指向 `pages/about.js` + `i18n/about.js`；`quota` 指向 `pages/usage.js` + `i18n/usage.js`；`templates` 指向 `pages/agents.js` + `i18n/templates.js`；`health` 指向 `pages/diagnostics.js` + `i18n/diagnostics.js`。校验范围覆盖 `components/` 目录的字面 `t('key')` 扫描、zh/en parity、禁用模式与视觉规范（字重 ≤ 500 等）。
- `TMPDIR=/home/dsh/.tmp-acc-tests node --test tests/*.test.mjs`：行为测试（含 `client.test.mjs` 中 About 多字段+暂存重置单次保存、范围错误不发请求、切分类确认 Modal 等集成用例）。
- `scripts/interaction-regression.py`：已按 0.41.0 新 UI（About 7 分类、工具栏生效预览、诊断无 AI 追问、使用统计数据维护与 3 列模型表）同步更新（真机回归由发布流程执行）。
