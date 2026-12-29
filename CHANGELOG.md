# Changelog

## 0.41.2 — 2026-12-28

- **宿主会话列表 `listSessions()` 卡死导致 About 与 AGENTS 页长时间白屏/加载**：在 1500+ 持久化会话的宿主上，`sessionQuery.listSessions()` 在磁盘或高负载下可能要跑几十秒甚至更久，而插件原有 9 处调用均无超时且并发重复发起（`overview.summary`、`agents.files` 的 `resolveCwd`、诊断会话检查、工具历史扫描、回放/重算/用量记录）。新增 `lib/core/session-list.js` 的 `listSessionsBounded`（按 service 实例 WeakMap 隔离的**单飞合并 + 超时拒绝（ref'd 定时器在 finally 中清除）+ 超时后允许底层请求后台完成并回填 TTL 缓存**），替换全部 9 处裸调用：会话列表超时时各页走原有容错分支立即渲染（About Hero 不再空等，`agents.files` 用已知 cwd/默认目录回退），底层扫描完成后 2 分钟内后续请求直接命中缓存秒回。`overview.summary` 同时对 `agentPresets.list` 与 `dshVersion()` 加 2.5–3 秒硬限时。新增 2 项 `session-list` 单元测试。

独立 UX/代码交叉审查后的集中打磨版本，重点提升使用统计在定价边界、回放与交互连续性上的准确性和体感。

### 定价状态精确化（修审查 High）
- 后端 `usage.byModel` / `windowUsage` 的模型行新增 `pricingState`（`priced` / `partial` / `unpriced`）、`unpricedProviders`、`costByCurrency` 与 `totalProviders`：
  - **多币种模型不再被误判为「未定价」**：以前跨 USD/CNY 的模型 `cost` 为 null 会被标成未定价，点补价甚至会覆盖已定价 provider；现在多币种行直接显示分币种金额（如 `¥8 + $1.2`），不显示补价按钮。
  - **部分未定价模型明确标记与精准预填**：部分 provider 有价格、部分没价格的模型显示「部分未定价」徽标与补价按钮；点补价预填的是 `unpricedProviders[0]`（真正没价格的 provider），绝不会预填已定价的 provider。

### 未定价筛选与补价弹窗体验（修审查 High / Medium）
- 「待补价 (N)」筛选按钮加 `aria-pressed`；筛选补完最后一个未定价模型后自动恢复显示全部模型（`effectiveOnlyUnpriced`），绝不会卡在空列表里找不到开关；按钮标签改为语义更准的「待补价 (N)」。
- 从某个模型点「补价」打开的预填弹窗，**保存成功后自动关闭弹窗**，立即回到看板看更新后的成本；从主卡底部「价格覆盖与补价」打开的通用管理弹窗保持打开，并在保存按钮旁边直接显示「已保存」成功文字（不再因 Modal 长表单滚动看不到顶部提示）。
- 模型列表默认展示前 10 个（排序后），超过 10 个时提供「展开全部 N 个模型」按钮；搜索或筛选「待补价」时自动展示全部匹配项，不会漏掉排在后面的模型。

### 加载、回放与切换连续性（修审查 Medium）
- **冷启动回放期间实时展示已有数据**：之前只要 `pending === true` 主卡四指标、四桶与花费就全强制显示 `—`，即使账本里已有持久化/已折叠数据；现在只要有数据就立即显示数值，顶部「正在回放历史用量」横幅同步提示数据仍在更新。
- **切换日期不再闪全屏 Loading**：`useOverview` 在日期变化时也保留上一份 `data` 并以 `refreshing: true` 后台拉新，日期选择器、主卡、额度卡与滚动位置不再被卸载重建。
- 「用量记录」在 50/200 条数切换时保留现有表格不闪骨架屏，底部统一显示「显示 N 条 · 扫描 X 个会话」或截断说明，口径透明。

### 订阅额度可读性与设置草稿保护（修审查 Medium / Low）
- 迷你进度条与展开进度条的数字改为明确的 **「已用 93.3%」**（不再与摘要的「剩余 6.7%」混淆），补 `title` 悬浮说明（已用 X · 剩余 Y）与 `role="progressbar"` 及 `aria-valuenow` 无障碍属性。
- 「额度来源与设置」折叠收起时**保持组件挂载（仅隐藏）**，未保存的草稿不会在收起再展开后悄悄丢失，也不会每次展开都重新请求 `prefs.get`；`prefs.get` 失败时的错误框补上「重试」按钮。
- 「设置与关于 → 用量采集」采集开关对未知 `null` 状态不再误显示为「已开启」，显示禁用的加载占位避免误关采集。

## 0.41.1 — 2026-12-28

按用户拍板收敛设置中心职责，把「订阅额度」和「价格与补价」集中放到使用统计看板，并强化使用统计的统计与前端交互。

### 设置与关于移除两个分类（7 → 5 个横向标签）
- 删除「设置与关于」里的 **「价格与峰谷」** 和 **「订阅额度」** 两个分类及前端 `PeakWindowsEditor` 等专属规则表单组件。设置与关于只保留：模型与时区、用量采集、高级与备份、工具清单、环境与模块。
- 峰谷时段、节假日与谷时比例等规则不在界面放表单，统一在 `cordis.patch.yml` 中配置（后端 `EDITABLE_CONFIG_FIELDS` 与 `prefs.set` RPC 保持兼容不变，不破坏 API）。
- 清理了 100+ 个只服务上述两个分类的 `about.*` i18n 死键，`PrefsForm` 通过 `ACC.prefsForm` 暴露给使用统计的额度设置复用（单套草稿原子保存逻辑）。

### 订阅额度并入「使用统计」
- `QuotaCard` 收起态即为每个额度窗口渲染**迷你进度条与百分比**（≥70% 橙、≥90% 红），余额来源直接显示余额。
- 新增「额度来源与设置」折叠区：懒加载 `prefs.get` 渲染自动发现 / 本机登录探测开关、缓存秒数、`quotaProxy` 代理、`quotaProviders` JSON（`apiKey` 脱敏保留）的统一 `PrefsForm`；保存一次 `prefs.set` 后自动刷新额度（`quota.list` force）。下方附只读「支持的额度来源目录」（`QuotaCatalog`）。

### 强化使用统计的统计能力与前端
- **价格覆盖与未定价补价在使用统计就地完成**：主卡底部新增「价格覆盖与补价」按钮，打开 `PricingPanel` 弹窗（改价后立即重算花费，不重跑会话回放）；主看板不再内嵌规则表单。
- **模型明细统计增强**：在干净的 3 列模型表上方加入**搜索框（按模型/Provider 筛选）**、**排序切换（成本 / Tokens / 调用）**、**「只看未定价 (N)」筛选开关**与筛选计数；未定价模型行提供「补价」按钮，点击直接打开预填好模型名与 Provider 的价格覆盖弹窗，形成「看统计 → 发现未定价 → 一键补价 → 花费立即变准」闭环。
- 清理了 `TrendModelsSection` 中重复的 `nonce` 属性传递等细节。

## 0.41.0 — 2026-12-28

**专家强化与低价值功能退役：收敛为 11 个后端模块、56 个 RPC、3 个控制台入口 + 1 个使用统计一级看板。**

`client.js` 从 983,177 字节缩减到 684,891 字节（约 -30.3%）；i18n 收敛为 7 个片段共 1,245 个键（zh/en 完全对齐）；活动页面为 `src/client/pages/` 下 4 个页面（`about` / `agents` / `diagnostics` / `usage`）加共享组件 `src/client/components/tools-panel.js`。

### 破坏性变更与功能退役（BREAKING / Removed）

- **退役 5 个后端模块（16 → 11）**，连同文件与对应测试一起删除：
  - `workspace`（`lib/modules/k-workspace.js`）：工作区 ZIP 打包。普通用户用 `git` 或系统归档工具即可；同步删除 `lib/core/zip.js` 与 HTTP 下载路由 **`GET /__agent-control-center/pack?token=…`**（现在返回 404）。
  - `remote`（`lib/modules/n-remote.js`）：Cloudflare 隧道/DNS 创建与 Token 托管。涉及修改外部基础设施并在插件 `state.json` 存 Token，与插件只读为主的定位冲突。公网访问来源信任归宿主 `--trusted-host` / `publicUrl` / BrowserAuth；本机 nps/cloudflared/nginx 沿用现有运维工具。
  - `meta`（`lib/modules/e-meta.js`）：运行时 Agent/Preset 名册与配置快照「导入导出」。名册与宿主「Agent 预设」页重复，且原「导入」只写插件自有 `meta/imports/` 快照、不改宿主配置，属于易误解的伪导入导出。
  - `sessions`（`lib/modules/c-sessions.js`）：会话列表/分析/归档面板。会话管理由官方侧栏与「设置 → 会话管理」（message-ops）承担；诊断里原有的会话只读健康检查保留（直接查询宿主 `sessionQuery`）。
  - `instruction`（`lib/modules/j-instruction.js`）：独立指令预览模块与 More 指令面板。与 AGENTS 的 `agents.render` 重复；现在「查看生效指令」直接调用 `agents.render`（已提升到 AGENTS 编辑器工具栏，无需展开「范围与预算」折叠），且预览不再向 `state.json` 写体积趋势采样。
- **其他删除的功能与交互**：
  - AGENTS.md「忽略检查项」（`agents.ignored` RPC 与持久化 `ignoredIssues`）：11 条核心校验规则始终完整报告，不再维护容易因编辑失效的忽略指纹列表。
  - 诊断「生成 AI 追问」（`diagnostics.prompt` RPC 与 `PromptPanel`）：保留「导出报告」（Markdown / JSON，`diagnostics.export`）用于分享或留档。
  - 诊断来源自探测（`health.origins` 的 `probe` 参数与回环自请求）与 `allowedOrigins` 回显：`health.origins` 只返回 `listener`、`advertisedUrl`、`recent`、`counts`、`notes` 等本地只读信息。
- **死 RPC 清理（RPC 总数 105 → 56，净减 49 个）**：
  - 随上述 5 个退役模块消失的 RPC：`workspace.*`、`remote.*`、`meta.*`、`sessions.*`（含 `sessions.archive`/`unarchive`）与 `instruction.*`。
  - 单独删除的死 RPC：`agents.list`（改用 `agents.files`）、`agents.summary`（改用 `agents.files` 或 `overview.summary`）、`agents.ignored`、`diagnostics.summary`、`diagnostics.prompt`、`overview.summary.short`、`templates.render`（内部函数 `renderTemplate` 保留给 `templates.get`/`preview`/`apply` 使用），以及无人调用的样板 summary：`tools.summary`、`quota.summary`、`prefs.summary`、`temperature.summary`、`timezone.summary`、`templates.summary`（`templates.list` 已直接返回 `builtin`/`user`/`problem` 计数）。同步取消「每个模块必须有 `<id>.summary`」的旧契约规则。
- **`HOST_WRITE_METHODS` 从 18 项精简为 16 项**（移除 `sessions.archive`、`sessions.unarchive`、`meta.importApply`、`remote.apply`）：
  `agents.save`、`agents.restore`、`templates.apply`、`templates.create`、`templates.update`、`templates.delete`、`templates.import`、`diagnostics.fix`、`usage.prices.set`、`timezone.set`、`temperature.set`、`usage.setEnabled`、`prefs.set`、`quota.opendesign.start`、`quota.opendesign.poll`、`quota.opendesign.signOut`。
- **死配置字段移除**：`exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy` 从 `CONFIG_DEFAULTS` 与 `normalizeConfig` 中移除（并删除 `validateAllowedOrigins`），加入 `REMOVED_FIELDS`（共 15 项，含旧 `autoContinue*` 11 项）。根 `cordis.patch.yml` 示例同步去掉 `exposeDelete` 与 `aiAnalysisEnabled`。
- **`EDITABLE_CONFIG_FIELDS` 从 19 项收为 16 项**：移除 `usagePriceTablePath`、`remoteProxy`、`cacheTtlMs` 的界面覆盖权。其中 `cacheTtlMs` 与 `usagePriceTablePath` 仍可在 `cordis.patch.yml` 中配置；`remoteProxy` 随 `remote` 模块彻底删除。
- **客户端文件清理**：删除 `src/client/pages/more.js`、`src/client/pages/overview.js` 及 `src/client/i18n/more.js`、`src/client/i18n/overview.js`；删除 `LimitsEditor`（前端不再调用 `usage.limits.get/set`，保留后端兼容 RPC）。

**迁移指引（升级自 0.40.x / 更早版本）**：

1. **旧 `cordis.patch.yml` 不需要手工清理也能启动**：含 `exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy` 或旧 `autoContinue*` 字段时只输出一条警告日志并忽略，**不会抛错**（其它未知字段或非法类型/范围仍会 fail loud）。
2. **`state.json` 自动清理与迁移**（读取时执行，下次写入落盘）：
   - 旧 `settings.limits.maxLogBytes`（合法整数且 override 尚未存在时）自动迁移到 `settings.configOverrides.usageMaxLogBytes`，然后删除 `settings.limits`；`usage.limits.get/set` 改为直接读写同一 override 存储并返回 `source: 'state' | 'config' | 'default'`。
   - 旧 `state.remote`（**含历史保存的 Cloudflare Token**）会被彻底清除；同时清理 `state.trend`、`state.meta`、`settings.workspacePack`、`agents.ignoredIssues`、`agents.chainOverrides`、顶层 `chainOverrides` 以及 `state.settings` 旧占位键。
3. **完全保留的数据**：`backups/` 下所有 AGENTS.md 历史备份、内置模板与 `templates/` 目录下的用户模板文件全部保留；`templates.export` / `templates.import`（用户模板 JSON 导出/导入）照常可用。偏好覆盖 `configOverrides`、价格覆盖 `pricing.overrides`、温度与时区设置不受影响。
4. 外部调用方若此前依赖已删 RPC（如 `agents.summary`、`overview.summary.short`、`meta.*`、`sessions.*`），请改用 `agents.files`、`overview.summary` 或宿主官方接口。

### 设置中心交互强化

- **默认进「模型与时区」**：「设置与关于」默认分类改为 `model`；顶部身份名片压缩为紧凑卡片（版本、`11/11 模块就绪`、只读/可写、DSH/Profile/Node 一行、今日 tokens 与估算花费），下方改为横向分类标签（`.acc-subtabs`，7 个标签依次为：`模型与时区` / `用量采集` / `价格与峰谷` / `订阅额度` / `高级与备份` / `工具清单` / `环境与模块`），去掉了双重侧栏，释放完整内容宽度。
- **每个分类唯一统一草稿与单次原子保存**：重写为 `PrefsForm`——增量 `edits` 只记录用户改过的键 + `pendingReset` 暂存待重置键，外部刷新或保存其他分类不会冲掉未保存草稿；底部只有**一条吸底保存条**（`.acc-pref-savebar`：「放弃修改」+「保存」），一次调用 `prefs.set({ entries, reset })` 原子提交全部变更（后端先全量校验再锁内写入）。
- **行级恢复默认改为暂存重置**：点击「恢复默认」只标记暂存（显示将恢复默认值），点「保存」时才并入 `reset` 数组落盘，不再立即发 RPC 导致其它草稿被重置。
- **精确字段范围报错与行内错误**：按每个字段的真实约束给出错误信息（如整数 `7–730`、`0.1–1` 比例、`0–3600` 秒、`1–4096 MiB`、`http(s)://` 代理、真实存在的 `YYYY-MM-DD` 日期及峰谷 `from < to`），显示在对应输入行下方（`aria-describedby` 关联、`aria-invalid` 标记），校验不通过**不发请求、不清草稿**。
- **日志上限 MiB 输入与采集开关整合**：`usageMaxLogBytes` 以 MiB 整数输入（内部乘 `1024²` 提交），与保留天数等共用 `prefs.set`；「用量采集」总开关（`usage.setEnabled`）保留为即时生效开关。使用统计页不再重复放日志上限表单。
- **内置 DeepSeek 价关闭警告**：`usageBuiltinPrices` 关闭时显示常驻警告提示（未命中配置/覆盖/价格表的模型都会变未定价）并提供恢复方式。
- **低频参数收高级折叠**：「高级回放参数」（回放天数/回放会话数/记录扫描会话数）、价格与峰谷「高级」（异常价倍数、节假日、UTC 峰谷窗口含北京时间实时对照）、订阅额度「高级」（缓存秒数、`quotaProxy`、`quotaProviders` JSON 与 `[redacted]` 保留语义）默认折叠，有自定义时显示提示。
- **切分类脏草稿确认 Modal**：有未保存修改时切换分类会弹出 `C.Modal` 确认；模型与时区两张卡各自按钮明确为「保存温度」「保存时区」。
- **工具箱改为单一工具清单面板**：独立组件 `src/client/components/tools-panel.js`（`tools.list` / `tools.detail`），只保留搜索、来源筛选与工具描述/Schema/可见性详情。
- **「环境与模块」去重**：移到最末标签 `env`，去掉名片已有的版本/Profile/Node 重复行，聚焦安装目录、工作目录、数据目录与 11 模块状态表。

### 各页去冗余与视觉强化

- **AGENTS.md**：「查看生效指令」提升到编辑器工具栏（不再藏在折叠底部），直接调 `agents.render({cwd})`；删除「忽略检查项」功能，校验区始终完整报告 11 条规则；「范围与预算」折叠只保留链与预算信息，移除 0.40.0 内嵌进来的会话精确对比卡（`InstructionSessionCard`）和体积趋势表（`TrendBody`）。模板导入导出（`templates.import`/`templates.export`）完整保留。
- **诊断**：删除「AI 追问」（`PromptPanel`），保留导出报告（Markdown / JSON，`diagnostics.export`）；问题卡（`ProblemCard`）按 `error`/`warn` 增加左侧色条强调；`ImpactActionGrid` 影响/建议两列改用紧凑自适应标签宽度；技术详情子视图 tabs 改为可换行 `.acc-subtabs`；来源子视图适配无自探测的 `health.origins` 字段。
- **使用统计**：主指标与四桶分别使用固定 4 列网格 `.acc-metric-grid` / `.acc-bucket-grid`，并在根容器 `.acc-usage-page` 上启用 `container-type: inline-size` 容器查询（窄容器回退 2×2），彻底修复 564px 宿主设置列宽下的 3+1 掉行问题；模型表从 5 列合并为 **3 列**（模型名 + Provider 与 `$/M` 均价副行 / tokens 与调用次数副行 / 成本金额 + 环比 + 异常价徽标）；热力图选日滑块改为紧凑 `.acc-heatmap-range`（与选中日期读数同一行展示），不再整行宽蓝条；高级区更名为「数据维护」，移除已迁出的日志上限与价格设置。

### 审查与真机加固（0.41.0 定稿前）
- 工具清单默认只读宿主注册表（`tools.list`/`tools.detail` 支持 `includeHistory: false`），不再为查看工具列表扫描会话日志：消除冷启动 30 秒缓存工厂超时与详情 6.6 秒等待；预热参数同步改为纯注册表读取，列表补全作用域工具的兜底描述。
- 修复用量采集开关状态：`usage.today` 返回真实 `enabled` 字段并在 `usage.setEnabled` 时清 `todayCache`（此前 About 顶部采集开关因缺少该字段恒显示开启）；`usage.setEnabled` 与 `temperature.set` 一并纳入只读写闸 `HOST_WRITE_METHODS`（现 **16 项**）。
- 修复恢复默认对 YAML 配置来源字段的语义：当字段来自 `cordis.patch.yml` 且值不同于内置默认时，「恢复默认」写入 `entries[key] = defaultValue` 覆盖回内置默认（纯 `reset` 只会回退到 YAML 值）。
- 修复 `usageMaxLogBytes`（MiB 输入）对非整 MiB 配置值的无损草稿换算（不再因截断小数误报未保存修改）；修复未出现在 `fields` 中的字段误判 dirty。
- 修复峰谷窗口 `days` 去重（前端 `Set` 与后端对齐）；`price-table.js` 改为循环有界读取防短读截断 UTF-8，接通未找到文件的 30 秒失败缓存避免反复 stat 并防止挤占成功缓存；清理 `CACHE_TTL_KEYS` 死键与 `kernel.js` 的 `packPath` 死常量。

- **会话日志轻量读取与事件循环防阻塞**：`sessionQuery.readSession` 每次会全量校验日志、计算投影并逐事件深拷贝，在大日志宿主上拖垮主线程。新增 `readSessionSnapshotLite` 优先使用 `sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })` 零拷贝观察租约（立即释放租约、支持 `AbortSignal` 真取消，宿主不支持时回退 `readSession` 并保留超时保护），接入冷启动回放、`recompute` 与 `usage.records`。`usage.records` 增加单飞请求合并 + 15 秒记忆缓存（5 个并发请求共享同一次扫描，并发扫描期间 `usage.byProvider` 从 30s+ 超时降到 0.26s）、峰谷分类器提升到扫描循环外复用、每 2,000 条事件 `setImmediate` 让出主线程，并记录超时慢会话 60 秒避免重复叠加读取。
- **诊断全量自检永不整页超时**：`diagnostics.run` 的单项检查（5s）与兄弟模块 RPC（5s）增加带 `finally clearTimeout` 的超时保护，`runAll` 从串行改为 6 路受控并发，最坏耗时严格低于外层 30s 缓存工厂超时，慢检查降级为 `unknown` 项而不是整份报告 500。
### 性能、缓存与安全强化

- **动态 `cacheTtlMs` 立即作用于存量条目**：`lib/core/cache.js` 的 `entryOf` 与 `pruneExpired` 同时按当前生效 `currentTtl()` 判断 `ttl <= 0 || expiresAt <= at || at - storedAt >= ttl`，将 TTL 调小或设为 0 后旧缓存立即失效（0.40.0 只改写入 TTL 导致旧条目继续命中最多 5 分钟）。
- **`core.config` 改为普通对象原地更新且未变不通知**：去掉 `Proxy`（消除 `structuredClone` 报 `DataCloneError` 等问题），`applyConfigOverrides` 原地更新生效键属性并按排序键签名比较，内容未变化直接返回不触发 listener；`/health` 的 `config` 回显 `{ ...core.config }` 生效值。
- **`prefs` 来源准确区分 `state` / `config` / `default`**：通过非枚举 `EXPLICIT_CONFIG_KEYS` 与 `createCore` 的 `rawInput` 参数记录用户 YAML 中显式写过的配置键 `core.explicitConfigKeys`，`prefs.get` 不再把全部默认填充字段误标为 `config`。
- **额度缓存失效与 in-flight 保护**：`m-quota` 的 `onConfigChange` 比较不再要求 `prev`/`cur` 非 undefined，首次设置或重置 `quotaProxy`/`quotaProviders` 也会立即清空 `detectCache`/`cache`/`negative`；新增 `cacheGeneration` 代次计数防止清缓存前启动的旧探活结果回写覆盖新缓存，`cacheKey` 纳入 `apiKey` 尾部标识；清理死引用 `quotaOpenDesignBaseUrl`。
- **AGENTS 大文件 stat 预检与符号链接 TOCTOU 修复**：`a-agents.js` `loadFile` 先经 `resolveRead` 得到 `resolvedPath` 后，`nodeStat`/`fs.resolve`/`readFile` 全部统一使用 `resolvedPath`；`nodeStat` 先判 `size > maxSourceBytes`（默认 1 MiB），超限直接返回 `tooLarge: true` 结构而不读取文件字节（`agents.read` 仍返回一致的 413 `too_large`），避免超大 `AGENTS.md` 全量读入内存；`agents.files` 正确透传 `context`。
- **本地价格表 `loadPriceTable` 有界读取加固**：20 MiB 上限（`MAX_TABLE_BYTES`），拒绝 `/proc/`、`/sys/`、`/dev/` 前缀；使用 `open` + `handle.stat()` + 固定大小 Buffer `handle.read` 最多读取 `MAX+1` 字节并在 `finally` 关闭句柄；缓存键含 `path:mtimeMs:size`，失败结果有界缓存 30 秒，避免坏文件每次计价重复读取或 GB 级文件撑爆内存。
- **`overview.summary` 轻量并行聚合**：宿主 `sessionQuery.listSessions`、`agentPresets.list`、`dshVersion()`、`usage.today`、`countBackupFiles` 用 `Promise.all` 并行执行；不再串行 dispatch `agents.summary` / `diagnostics.summary`，**不再因名片刷新触发全量诊断扫描**；`usageToday` 直接来自 `usage.today`（含 `cost`、`currency`、`totals.totalTokens`），顺带修复 About 名片不显示估算花费的问题（`agents`/`diagnostics` 字段返回 `{available:false, reason:'omitted', hint}` 兼容占位）。
- **侧栏今日用量缓存对齐与日志上限统一**：`TODAY_TTL_MS` 从 30s 提到 **90s**（高于侧栏 60s 轮询间隔，避免每次轮询必 miss 读台账）；`usage.prices.set` 成功后立即清 `todayCache`，`onConfigChange` 只在计价相关键变化时清缓存；`usage.limits.get`/`set` 改为直接读写 `configOverrides.usageMaxLogBytes` 并调 `core.applyConfigOverrides`，与 `prefs.set` **共用同一存储**，消除 `usage.limits` 与 `prefs` 双写互相遮蔽的问题。
- **兼容矩阵与迁移清理**：`lib/core/compat.js` 的 `MODULE_REQUIREMENTS` 移除已退役的 `sessions` 与 `meta`（保留 `agents`/`tools`/`usage`/`diagnostics`/`templates`/`overview` 6 项），避免已删模块影响 `modules-blocked` 判定；`store.js` 完成 `state.remote` Token 清除、`settings.limits.maxLogBytes` 迁移与遗留状态键清理。

## 0.40.0 — 2026-12-28

**彻底去重的「设置与关于」一体化 + 全量偏好设置中心。**

### 信息架构重构（一个信息只留一个主位置）
- 控制台由四个入口精简为 **三个入口**：**设置与关于**、**AGENTS.md**、**诊断**。
  - **设置与关于**：顶部紧凑插件名片（图标、名称、版本、模块就绪 `N/M`、读写/只读状态、DSH/Profile/Node、今日 tokens 与估算花费一行摘要，以及刷新 / AGENTS.md / 诊断快捷按钮）；下方采用**左侧分类列表 + 右侧设置行**布局：「概览信息」「模型与时区」「用量与上限」「价格与峰谷」「订阅额度」「高级与备份」与「工具箱」。
  - **AGENTS.md**：「范围与预算」合并了原「更多 → 指令预览」独有的会话精确块与对比以及体积趋势；删除重复的指令预览面板。
  - **诊断**：通过项不再渲染样板「影响/建议」文案。
- **`设置 → 使用统计`** 变成纯看板：移除高级里的日志上限、价格覆盖和额度来源目录（移入「设置与关于」），高级改名为 **「数据维护」**；删除与热力图重复的 `DailyStrip`、重复的窗口合计行、额度详情重复刷新按钮与重复价格来源。
- **删除的重复面**：独立总览页（今日卡、环境条、关注区不再单独维护；模块与环境表只在「设置与关于 → 概览信息」画一次）；模型页 footer 的温度与时区条（移入设置与关于）；「更多」一级页签（非重复面板收进「设置与关于 → 工具箱」）；控制台顶部三重标题。

### 统一偏好设置后端（`prefs` 模块，第 16 个后端模块）
- 新增 `lib/modules/q-prefs.js`（`prefs.get` / `prefs.set` / `prefs.summary`），支持 19 项配置热覆盖（`EDITABLE_CONFIG_FIELDS`）：`maxBackups`、`usageMaxLogBytes`、`usageRetentionDays`、`usageReplayDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageBuiltinPrices`、`usageOutlierFactor`、`usagePriceTablePath`、`usageOffPeakRatio`、`usagePeakWindows`、`usagePeakHolidays`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`quotaProviders`、`cacheTtlMs`、`remoteProxy`。
- 存放在 `state.settings.configOverrides`（不改 `cordis.patch.yml`）；复用 `normalizeConfig` 同一校验器（过滤派生字段），`updateState` 锁内原子写入；`core.config` Proxy 包装让所有消费方下一轮立即读到新值。
- 缓存联动：`createCache` 动态 `ttlMs` 函数、`storage.setMaxBackups` 动态裁剪、配置变更自动清空 `usage.today` 缓存与 `quota` 探测/结果缓存。
- 安全：`quotaProviders.apiKey` 读取显示 `[redacted]`，原样提交保留原值，审计只记 key 名；`prefs.set` 纳入 `HOST_WRITE_METHODS`（18 项）。
- 清理 `store.js` 默认 `state.settings` 中从未被读取的 4 个占位字段；修复 `overview.summary` 的 `environment.readOnly` 硬编码为 `false`。
- 峰谷窗口编辑器明确按 UTC 显示并给出对应北京时间；节假日按 `Asia/Shanghai` 日期；新增 About 页与 `prefs` 测试，修复跨午夜模拟时间测试。

## 0.39.2 — 2026-12-27

**时区 UI 补齐与热生效、会话分析去重、性能与定价口径修复、隐性功能可见性与文档资产清理。**

### 新增与补齐
- **模型时区覆盖终于有了界面**（此前 `9f6c725` 合并时只迁移了 `timeContextTimeZone` 后端 hook，从未写 RPC/UI）：
  - 新增 `timezone` 后端模块（`lib/modules/p-timezone.js`），提供 `timezone.get` / `timezone.set`（`timezone.summary` 供摘要）；用户覆盖写入 `state.json` 的 `settings.timezoneEnabled` / `settings.timezone`，未保存覆盖时默认读取 profile 的 `timeContextTimeZone`（如 `America/Los_Angeles`），「恢复配置默认」一键回到配置值。
  - `installTimeContextOverride` 改为支持动态解析器：`enabled=false` 时原样放行宿主 time-context 消息（不改动用户在其他来源配置的时区规则），保存后在**下一轮模型对话立即生效，无需重启**；hook 的 disposer 通过 `ctx.effect` 注册在 fiber 销毁时清理，防止热重载叠加监听器。
  - 在 `设置 → 模型` 底部新增「时间上下文时区」紧凑小条（与温度条同一插槽）：开关、常用时区快选、带 `<datalist>` 自动补全的任意 IANA 时区输入与规范化校验、目标时区实时时钟预览、当前来源与系统时区显示、「恢复配置默认」按钮。`timezone.set` 纳入 `HOST_WRITE_METHODS` 只读闸（现共 17 项）。

### 去重：会话管理 → 只读「会话分析」
- 设置左侧一级导航的「会话管理」由 `@240xu/dsh-message-ops`（合并原 dsh-session-manager）提供，具备归档、批量归档/删除、7 天回收站等完整能力；宿主官方侧栏也内置归档/停止并归档。
- More 中的会话面板改名为 **「会话分析」（`Session analysis`）**，去掉行内与详情弹窗里的归档/取消归档按钮、停止活动开关与归档确认弹窗（`sessions.archive`/`unarchive` RPC 保留向后兼容并继续受只读闸约束），避免第三套重复的会话管理入口。
- 保留 ACC 独有的只读深度分析：标题/ID 搜索、仅看已归档、分页，以及详情中的事件级统计、工具使用排名、产出文件、Web 记录与父子/fork/subagent 谱系；面板顶部明确说明分工。

### 定价与用量展示一致性
- 模型/Provider 表接入后端早已计算但前端未消费的数据：每百万 tokens 均价（`perMillion` → `$/M 均价`）、相对上一窗口的成本环比（`delta.cost` → `环比 +x%`）和异常高价提示徽标（`outlier`/`multiple` → 超过 `usageOutlierFactor` 时显示倍数并提示检查价格单位配置）；价格面板显示异常价阈值；热力图峰值日用紧凑大数字格式显示，仅在保留期/统计起点确实截断窗口时提示。
- 价格覆盖正确性（上一版价格覆盖的边界问题）：锁内事务读-改-写防并发丢覆盖、损坏存储拒绝写入并返回 `overridesError`、同供应商+模型只允许一条覆盖、无 provider 删除只移除未限定供应商覆盖、规范化模型名回退覆盖内置族价、`offPeak:false` 显式关闭折扣、多币种日 `costByCurrency` 分列读数。
- 用量日历热力图自然周对齐（每列严格周一→周日，`today` 在末列）、按所选周数与价格/回放更新刷新、价格覆盖保存只重读台账不强制回放会话日志。

### 性能与并发正确性：修复指令预览/运行时面板超时与台账写入竞态
- **根因 1（指令预览与多 cwd 扫描）**：模块 A `computeDiscover` 串行 `await loadFile`（每候选文件多次 fs 服务往返，且对不存在的候选也请求远程 `fs.resolve/stat`），单次冷扫描耗时 5–10s；模块 J `sibling` 有 4s 硬超时且无并发合并；`resolveCwd` 每个请求都重复全量 `listSessions()` 扫描 1,496 个会话（单次 14.6s），并发时放大成几十秒。
- **根因 2（运行时面板）**：模块 E `meta.agents` 对不同 cwd 串行查 `agents.list`，逐个 `readTitle` 并发折叠 22 个巨型会话日志，且兜底尝试的 `agents.summary` 会跑昂贵的 24 项规则校验却返回计数对象 `{files:{total:...}}` 而非文件列表。
- **修复**：`loadFile` 先用本地 `stat` 过滤不存在的候选，只为存在文件请求远程版本号，并将同层候选并行读取（保持顺序确定性），加 3s TTL 缓存与 in-flight 合并（`validate`/`refresh:true` 强制读新）；`resolveCwd` 白名单缓存 30s，内部可信调用（`context.internal === true`）可直接读取宿主运行时 Agent 的 cwd；模块 J 合并同参数并发调用并放宽超时到 15s；模块 E 只调 `agents.list`、用批量 `readTitleSnapshots` 一次读取全部标题、`instructionChain`/`titleOf` 加缓存与并发去重，`sessionRecords()` 改为 60s 缓存 + 陈旧立即返回 + 后台刷新（冷启动最多等 3s）。实测 `meta.agents` 从 40–50s 降至约 4s，6 个并发 `agents.files` 在 2.8s 内全部完成，5 个并发 `instruction.preview` 1.4s 全部成功。
- **台账 `flushChain` 竞态**：`usage` 模块的 `flushNow()` 此前绕过 `flushChain` 串行写队列直接调 `flushPending()`，在防抖批次正在写入时读接口会提前返回旧台账（50% 概率漏掉刚发出的 live 用量），现已统一串接回 `flushChain` 并有并发回归测试；另修正峰谷节假日测试按机器本地日期而非 `Asia/Shanghai` 日期匹配的问题。

### 交互回归脚本（`scripts/interaction-regression.py`）
- 会话内语言锁定：拦截本测试会话的 `POST /api/settings/describe` 把 `locale.preference` 改写为 `en`（内部失败重试，绝不 `continue_()` 放行未改写的中文响应），**完全不修改服务端 profile/settings 配置**，杜绝热重载把测试会话中途切回中文。
- 预置测试会话的第三方首跑遮罩已读标记（`dsh-purge-user-notice-v1`），避免 `dsh-purge` 欢迎弹窗延迟挂载覆盖 Settings 弹窗导致第 7 步后选择器失效。
- 目录 `run.lock` 非阻塞锁（冲突 exit 2）、原子写入 `results.json`/`final.png`、finally 关闭 context/browser/playwright、SIGTERM/SIGHUP 信号清理，全过 exit 0 / 有失败或中止 exit 1；去除「存在才断言」假绿分支，区块异常隔离，新增热力图与价格面板只读断言并确认 `usage.prices.set` 零调用。

### 文档与资产
- `docs/assets/` 清理：12 张已下架页面或旧版布局截图移入 `docs/assets/archive/`，修正 `docs/05` 的 `sessions.png` 引用与 `docs/18` 旧图历史标注；README 主图已在 0.39.2 真机重拍，并新增 `more.png`、`usage-calendar.png`、`temperature-timezone.png` 展示新功能。
- 清理文档中不存在的 `STATE settings.endpoints`；同步 `docs/01/05/07/08/09/12/18/19/21`、`DETAIL` 双语、README 双语、locale 描述至 15 个模块、17 项只读闸、`timezone` 状态字段与会话分析分工。

## 0.39.1 — 2026-12-27

**使用统计视觉与定价产品化：日历热力图、用量统计、价格面板与可持久化价格覆盖。**

### 使用统计
- 趋势区新增**用量日历**（`usage.calendar` 按需加载，最多保留期/180 天）：4/13/26/52 周切换的 SVG 热力图，按分位数分 4 档主题色；支持 Tokens / 成本指标切换、选中日期读数、range 滑块键盘选日、`role=img` + `aria-label` + `<title>`；多币种成本只着色不合计、超过保留期显示提示。
- 日历统计条：近 N 天汇总、峰值日、有数据天数、当前连续、最长连续、含未定价模型天数。
- 高级区新增**价格与峰谷**面板（`usage.prices`）：显示价格来源/条目计数/内置日期/本地 LiteLLM 表/峰谷规则/节假日配置；列出已解析价格（模型、供应商、币种、输入/输出/缓存读/缓存写、谷时比例、来源标签）。
- 未定价模型清单（按近期台账用量）提供「补价」预填；支持在 UI 中新增、编辑、删除**插件内价格覆盖**（`usage.prices.set`，写入 `state.json` 的 `pricing.overrides`，受只读闸限制，写操作确认/错误如实显示），保存后重新计算成本并刷新总览/表格。
- 价格解析优先级：`config.usagePrices` > 插件内价格覆盖 > 本地 LiteLLM 表 > 内置 DeepSeek 日期化价格；`resolvePrices` 返回每条目的 `origin`，`prices.source` 新增 `override`，并在 source 标签/chip 中显示「我的价格」。

### 后端与兼容
- 新增只读 `usage.calendar`、`usage.prices` 与写入 `usage.prices.set`；`usage.prices.set` 纳入 `HOST_WRITE_METHODS` 只读闸。
- `normalizePriceOverrides` 与 `config.usagePrices` 使用相同单位/字段/币种校验（每百万 tokens），缓存价缺省回退输入价。
- 老宿主缺少新 RPC 时面板显示不可用而不是错误框；`usage.prices` 的未定价清单只读近期台账、不执行网络请求。

### 测试与文档
- 新增日历、价格覆盖、写入优先级、校验、热力图渲染/指标切换/滑块选日、价格面板补价保存等回归测试；全量测试 571 项（569 通过、2 跳过、0 失败）。
- i18n 片段 7 个（1775 keys，zh/en 对齐），bundle 约 914 KB < 1.5 MiB；README/docs/21 同步。

## 0.39.0 — 2026-12-26

**精简导航下恢复功能：控制台四个入口 + 「更多」六面板，界面密度、模板/指令预览/健康明细与用量维护全面补齐。**

### 导航与壳层
- 控制台单行导航变为 4 个入口：**总览 / AGENTS.md / 诊断 / 更多**（`more` 在 diagnostics 后）；`设置 → 使用统计` 仍为独立一级分区；`设置 → 模型` 底部仍是紧凑温度条。
- 减少壳层/卡片垂直留白（root/content gap 12、卡片 padding 缩小）；控件高度统一 30px（窄屏 520/560px 提升至 32px）；`@media (max-width:560px)` 替代失效的 `[data-acc-layout="narrow"]` 规则；Disclosure 点击热区与 hover 改进。
- `C.Notice` 增加 `role` / `aria-live`；温度条显示可见 warning 文案与通用保存失败文案，去掉无 CSS 的 `acc-btn-default`；侧栏 chip 改为 CSS 类并支持 `source:'none'` 映射。

### 更多页
- 新增「更多」页（`src/client/pages/more.js`）：页内 6 个紧凑分类面板，一次只挂载一个、按需加载，无侧栏/二级页签组；写操作统一确认。
- **工具**：`tools.list` 搜索与来源/可见性/调用统计/成功率/最近调用；`tools.detail` schema、三层可见性、定义检查、历史与错误聚类；只读，不执行/探测工具。
- **运行时**：`meta.agents` / `meta.presets` / `meta.preset` 展示 Agent、预设、默认模型、组合与脱敏 YAML；`meta.export` 下载脱敏 JSON；`meta.importPreview` 差异预览 + `meta.importApply`（确认；只写插件自有快照，不改宿主配置，受只读闸限制）。
- **指令预览**：`instruction.summary/chain`（预算/文件链/生效/去重/省略/截断）、`instruction.preview`（文件侧近似文本）、`instruction.session/compare`（会话精确块与对比，需先加载会话列表）、`instruction.trend` 按需展开。
- **会话**：`sessions.list` 搜索/仅看归档/刷新；`sessions.detail` stats/toolUsage/files/web/lineage；`sessions.archive/unarchive` 确认，运行中冲突如实显示；不提供删除。
- **工作区**：`workspace.pack.info`（roots/ignore）、`scan` 干跑统计、`setIgnore` 保存、`start`（确认）后台打包、`status` 轮询、`cancel/clear`（确认）、从 `GET /__agent-control-center/pack?token=…` 下载 ZIP。
- **远程访问**：`remote.status` 本地状态、token 保存/清除（密码框永不回显、清除确认）、`zones`/`tunnels` 按需点击、`preview` → 确认 → `apply`（Cloudflare Tunnel/DNS，受只读闸限制）、`connector`、`verify`；不启动本机进程。

### AGENTS.md
- 「范围与预算」新增指令文件链（路径/来源/字节/生效/重复/预算省略/截断 Badge，限高）、预算进度条与超预算提示；「查看生效指令」按需调用 `instruction.preview({})` 在弹窗展示文本/元数据（不写文件）；校验区显示校验项数与文件字节摘要。
- `agents.diff` 的 `truncated` 在保存确认/备份 diff 上方提示「差异过长仅显示前 N 行」；语义文字对比度改用 `--acc-*-text` token；忽略行不再整行透明。
- 模板弹窗扩展为「使用 / 管理」双模式：内置 + 用户模板列表（来源/分类/搜索）；必填或未声明占位符未填禁用插入（可选无默认不阻塞）；未保存草稿插入前确认替换；「预览写入」调用 `templates.preview`（diff/currentHash/writable/changed）→ 确认 → `templates.apply`（备份 + 乐观锁，成功刷新编辑器，冲突/只读/不支持如实显示）；管理视图支持用户模板新建/编辑/删除（确认）/导入（冲突覆盖）/导出下载；内置模板只读。

### 总览
- 非 FULL 模块计入首屏状态，展示 `diagnostics.worst` 最需关注项与唯一「查看诊断」入口。
- 今日卡卡头放 `刷新` + `编辑 AGENTS.md`，展示紧凑指标（Tokens/调用次数/缓存命中率）、四桶、回放进度与更新时间。
- 新增环境与状态 meta 条（模块 N/M、Profile · DSH 版本、会话/工具/预设、备份、能力缺失）；「技术详情」展开完整环境（installDir/cwd/storageRoot/readOnly）、能力缺失、计数与模块表（state/detail/methodCount）。加载仍只调用 `overview.summary`。

### 诊断
- 问题卡/全部检查对 instructions 组显示「打开 AGENTS.md」跳转；影响/建议改为两列弱标签；复制按钮加 `aria-live`；全部检查按组显示通过 `x/y`；导出预览超过 60,000 字符显示截断说明（复制/下载仍为全文）；提示词面板复用共享 `acc-input`/`acc-textarea`；去掉重复的重新检查 Notice/空态按钮。
- 「技术详情」保持 `health.summary` 懒加载 + 聚合行，新增子视图 pills：概览/插件/设置/分区/漂移/兼容/来源；切换时按需调用 `health.plugins/settings/sections/drift/compat/origins`，缓存于本次展开、独立错误重试；漂移在 `checked=false` 时显示「未检查」并提供可选 bundle 深检按钮（点击才发 `includeBundles:true`）；来源支持可选只读探测按钮（点击才发 `probe`）。

### 使用统计
- 趋势与模型内新增「模型 / Provider」切换：Provider 首次切换懒加载 `usage.byProvider({days:30})`，独立错误重试，跟随刷新；记录表补 route/provider 与分桶明细列（入/缓存读/缓存写/出），50/200 条切换保留。
- 高级新增台账自检（按钮触发 `usage.diagnose`）、台账重算（增量 `window` / 完整 `full`，必须确认后 `usage.recompute`，成功刷新总览/自检/上限，错误如实显示）、支持额度来源指南（展开高级时懒加载 `quota.catalog`）。
- 顶部刷新同时刷新 usage 与 quota；`QuotaCard` 卡头显示来源数 + 刷新额度按钮；额度来源两行布局，短窗口名摘要（详情保留全名 + 进度条），文字对比度修复；主卡四指标网格、四桶四个小格、更新时间可见、峰谷徽标；日期/按钮高度统一、采集开关改为轻量 pill（保持 `role=switch` 与文案）；三折叠区收拢容器 + 趋势/高级 hint；DailyStrip 单焦点图表（`role=img`、`aria-label` 汇总）；保留不猜 USD、未定价徽标、多币种等既有修复。

### 后端与清理
- `health.origins` 最近访问 verdict/hint 映射真实 `admitted` / `host-rejected` code（旧 legacy code 保留标签），并在 notes 说明 `config.allowedOrigins` 仅为旧配置兼容保留、不再参与来源判定；`l-health` 不再提示把地址加入 `allowedOrigins`。
- 清理死样式规则与无效 class，统一控件高度、响应式断点与文案语义。

### 测试与门禁
- `scripts/verify.mjs` 模块表更新为真实 UI 归属（tools/sessions/meta/instruction/workspace/remote → `pages/more.js` + `i18n/more.js`；templates → `pages/agents.js` + `i18n/templates.js`；health → `pages/diagnostics.js`；temperature → `app.js` + `i18n/common.js`；14 模块均 ready）；`REQUIRED` 加入 `pages/more.js`、`i18n/more.js`、`i18n/templates.js`。
- i18n 片段 7 个（1684 keys，zh/en 对齐），bundle 约 865 KB < 1.5 MiB。

## 0.38.2 — 2026-12-26

**修复使用统计「用量记录」在谷时计价时返回 500 的问题。**

- `lib/modules/d-usage.js` 补上 `offPeakPrice` 导入：当记录事件落在谷时且命中带谷时优惠的模型（例如内置 DeepSeek 官方价）时，`usage.records` 不再抛 `ReferenceError: offPeakPrice is not defined`，记录表按谷时价正常显示成本。
- 新增 `usage.records` 谷时记录计价的回归测试；交互回归脚本记录 HTTP 4xx/5xx 响应，避免页面未显式展示的服务端 500 被漏掉。

## 0.38.1 — 2026-12-25

**修复 0.38.0 审查发现的正确性与体验问题，并补齐门禁与回归测试。**

### 总览与宿主信息
- 总览在诊断/指令摘要不可用（启动超时或模块异常）时显示「部分状态未知」及原因与入口，不再显示绿色「运行正常」。
- 总览刷新按钮传递 `overview.summary({refresh:true})`，后端同步刷新诊断摘要缓存（`diagnostics.run({refresh:true})` 也会清 `summaryCache`）；用量回放进行中时恢复仅在 `pending` 条件下的 2 秒自动刷新；刷新失败保留旧数据。
- DSH 版本与 Profile 在未设置环境变量时从 `profileContext` / 进程入口 / 模块解析探测（总览与诊断共用）；收紧 `compat.js` 的 DSH 包名匹配，避免插件自身包名被误认。
- 精简 `lib/core/compat.js` 版本探测的副作用：测试环境下不再把 `dsh-agent-control-center/package.json` 当作宿主清单。

### AGENTS.md
- 引入编辑器基线（内容/hash）：未保存状态只对照已确认磁盘内容；保存/恢复期间锁定输入并禁止关闭弹窗；保存成功后不再用旧文档重挂编辑器，迟到的旧读取不会覆盖已保存缓冲。
- 恢复备份时若有未保存草稿会明确警告且不会写回；恢复后先读回最新内容再更新基线。
- 保存确认弹窗的 diff 带请求令牌：关闭/取消后迟到响应不会重开弹窗；确认前必须 diff 就绪；写入内容严格等于确认时快照，期间改动会重新生成差异。
- `agents.diff` 增量返回顶层 `added`/`removed`/`nextBytes`（保留 `stats`），修复保存确认与备份 diff 永远不显示增删行数、字节数「原值→原值」的问题；备份/冲突 diff 增加竞态保护，冲突差异失败显示「差异暂不可用」。
- 英文界面本地化 `--- 备份 <name>`、`+++ 磁盘当前内容`、`(无差异)` 与末尾换行提示。
- 指令工作区含符号链接祖先时 `authorizePath` 统一用 realpath 比较目录链，不再 403；软链别名候选标记 `editable:false`，客户端下拉同时排除已去重/不可编辑项。
- 模板弹窗支持填写必填变量（`templates.get` 声明 + `templates.preview` 渲染）：必填变量未填时禁用「填入编辑器」；英文界面提示内置模板正文为中文。
- `g-templates` 的目标文件白名单支持宿主 `configEditor` 配置的自定义 `instructionFileCandidates` / `localInstructionFileCandidates`。

### 使用统计与侧栏 chip
- 主卡花费在部分模型未定价时显示 `+N 未定价` 徽标并提高脚注对比度；缺少币种或多币种不可合并时显示 `—`，不再回退成 USD。
- 侧栏 chip：`mixed` 价格源显示「混合价格源」/未知来源单独兜底；多币种不再误报「没有价格」；`unpricedCount` 在 tooltip 与可见文本（`+`）提示；`aria-label` 包含实际摘要；隐藏标签页时跳过轮询；`usage.today` 缺币种时不默认 USD。
- 额度卡在刷新（loading/error 带旧数据）时保持挂载，展开状态保留并在卡内显示「刷新中…」/错误重试；仅当额度来源相关时才查询 OpenDesign 状态；`QuotaOffNote` 在刷新加载期间不再闪没。
- 展开的「趋势与模型」「用量记录」跟随主卡刷新（`tablesNonce` 驱动）并按需加载；`useOverview` 刷新失败保留旧数据并显示错误条。
- 额度余额负数显示为 `-$0.043`（符号在货币符号前）；额度窗口名补齐 `budget` / `key_quota` / `daily` 与动态前缀的英文文案；日期箭头无障碍标签改为「上一条/下一条有记录的日期」；`calibration.cost` 改为 `estimated`。

### 诊断与健康摘要
- 修复确认弹窗在修复进行中禁用按钮并阻止重复提交（同步 ref 防重入）；导出下载在卸载时回收未到期的 Blob URL；删除永远不置位的复制死状态。
- `health.drift` 增加 `checked` 字段：宿主缺少 `pluginManager` 或列举失败时 `health.summary.drift.checked=false` 且 `count=null`，诊断「技术详情」显示「未检查」而非 0 漂移；`compatLabel` 未知等级也走本地化兜底。

### 工程卫生
- `ACC.l10n` 从 `pages/agents.js` 迁入 `kernel.js`，页面之间不再依赖加载顺序；`ACC.fmt.bytes` 支持本地化兜底、`ACC.fmt.money` 修复负数符号与三位小数。
- 删除无人使用的 `src/client/i18n/templates.js`（134 个死 key），客户端 i18n 片段从 6 个减到 5 个。
- `scripts/verify.mjs`：i18n 片段改为按目录扫描；新增动态 i18n key 门禁（诊断 22 项检查 × check/impact/action 与 10 个分组、AGENTS 11 条规则 + generic，在 zh/en 字典缺失即失败）；`scripts/release.mjs` 发版时同步更新 `index.js` 的 `VERSION` 并重建校验。
- 客户端测试不再依赖硬编码 Hook 下标展开折叠区，改用真实点击并断言折叠时不渲染数据；新增总览/AGENTS/模板/使用统计/诊断/健康摘要等覆盖；`loadApp` 测试注入 `setInterval` 桩防止定时器泄漏。
- `scripts/interaction-regression.py` 与 `scripts/ui-write-regression.py` 对齐三页 UI 与新选择器；README 双语、`docs/07-GUIDE.md`、`docs/19-FEATURE-MAP.md`、`docs/DETAIL.*` 与 `docs/05-ACCEPTANCE-EVIDENCE.md` 首页说明同步。

## 0.38.0 — 2026-12-24

**Agent 控制台 UI 大瘦身：一层导航 3 页，下架 7 个低价值页面，使用统计重排。**

### 导航与壳层
- 取消三组 + 两层页签导航；控制台只剩一行 3 个入口：**总览 / AGENTS.md / 诊断**。设置里保留「使用统计」一级分区与「模型」页温度小条。
- 壳层不再拉取 `health` 显示模块状态徽标，不再提供会误导的全局「刷新状态」；修复 `ACC.registerPage` 丢失 `inConsole` 导致使用统计在控制台重复出现的问题。
- 旧 localStorage 里保存的已下架页 id 自动回落到总览。

### 页面
- **总览**：首屏仅保留需要处理的事项（或“运行正常”）、今日用量一行与两个快捷入口；环境/模块/能力全部收进「技术详情」。删除模块表、方法数、宿主原文、6 张计数卡与 9 字段环境卡；待回放时不再每 2 秒重载总览。修复「今日调用」指向 `usage` 的死链。
- **AGENTS.md**：工具栏 + 编辑器 + 一行校验；模板与备份收进弹窗（内置模板渲染后只填入编辑器，不直接写盘）；范围与预算折叠；移除 guard/编码/EOL 徽标、规则 ID、`409` 文案与原始宿主文本；切换文件/离开页面时有未保存确认。
- **诊断**：结论行 + 只展开的问题项 + 折叠的全部检查 + 按需加载的「技术详情」（`health.summary` 首次展开才请求，失败不阻塞主诊断）；移除 4 个统计块与默认全展开的 10 组列表；保留修复、导出与 AI 追问。
- **使用统计**：唯一主卡（花费、总 tokens、调用、缓存命中率、四桶明细、峰谷/价格脚注）；额度只在有来源时显示紧凑卡；趋势与模型、用量记录、高级三块默认收起并按需加载。后端 `usage.overview.day` 增量加入 `cost`/`currency`/`currencies`/`priced`/`unpricedCount`（与 `usage.today` 同口径），任何选中日期都能显示花费。删除重复统计卡、旧双表/日表、原始服务端 reason 直出与 100+ 死 i18n key。
- **从 UI 下架**：工具管理、Agent 信息、指令预览、模板中心、工作区打包、健康检查、远程访问。对应后端模块与 RPC 全部保留，`scripts/verify.mjs` 以 `api` 标记纯后端模块。

### 工程
- `client.js` 从 735 KB 降到 340 KB（只打包 4 个页面与 6 个 i18n 片段），i18n key 从 1580 降到 716。
- 测试更新：新增主导航/总览渲染测试，使用统计测试适配新布局并新增 `day.cost` 断言；`verify.mjs` 支持纯后端模块。
- README 双语、`docs/07-GUIDE.md`、`docs/09-ARCHITECTURE.md`、`docs/19-FEATURE-MAP.md`、`docs/DETAIL.*` 按当前 UI 更新；首页截图替换为新版。

## 0.37.4 — 2026-12-22

**温度控件收成小条，关闭时不再触碰非本插件写入的 temperature。**

- 官方 *设置 → 模型* 页底部不再是大卡片，改为一条紧凑的温度小框：`温度`、开关、快捷档位、数值输入与保存在一行内自动换行；用途说明与「部分模型不支持」提示收进标签的悬停提示（`title`），降低占用高度。
- 关闭温度后只移除本插件此前写入（或与当前配置值相同的）`temperature`；其他来源放入请求配置的 `temperature` 原样透传，避免影响宿主或其它插件。
- 配套更新温度钩子测试与中英文 README 说明。

## 0.37.3 — 2026-12-22

**修复宿主 Modal 上的模板编辑弹窗在手机/窄屏下被裁切。**

- 宿主 `Modal` primitive 默认宽度 380px 且 body 不滚动；CC 的模板编辑/导入/导出弹窗直接使用它，高表单会顶部/底部超出视口，按钮不可达。`C.Modal` 现在给宿主 Modal 传 `className` / `contentClassName`：卡片宽度 `min(560px, 100%)`、`max-height: 100%`，内容区滚动、footer 固定可见，与宿主导入对话框相同模式。
- `InlineModal` 回退路径本来已有滚动与高度约束，不受影响。
- 顺带修复概览页在用量回放尚未完成时引用未定义常量 `PENDING_POLL_INTERVAL_MS` 导致 `Agent 控制台` 整页崩溃的问题（该常量原先只定义在 `usage.js` 的独立 IIFE 作用域里）。

## 0.37.2 — 2026-12-22

**按 `dsh-client-ui-ux` 复审温度卡片。**

- 开关从卡片头部操作区移入正文，与「自定义温度」标签同一行，并去掉重复的「已关闭/已开启」状态文字（之前页面上同时出现两处状态）。
- 档位分段控件不再被 `.acc-field` 列布局拉满整行，改为按内容宽度左对齐。
- 保存失败改用 `C.Notice`（danger）与页面其余错误提示一致；无效数值用 `aria-describedby` 关联输入框与提示文本。

## 0.37.1 — 2026-12-22

**审查修正：Overview 里的温度模块与状态缓存退避。**

- `overview` 模块表按 `row.titleKey` 渲染标题，而 `temperature` 模块缺少 `nav.temperature` 文案，会显示原始 key；补上中英文标题。
- 概览页给每个模块都画「打开」按钮，但 `temperature` 没有独立页面，点击会落到空页；现在只有 `ACC.pages` 中确实注册了页面的模块才渲染入口。
- `temperature` 模块读取 `state.json` 失败且已有缓存时，原先每次模型请求都会重新读盘并 warn；现在按 2s TTL 延后重试，避免故障期日志与 I/O 放大。

### 审查实测（0.37.0 代码）

- `agent/pre-step` 覆盖钩子：注入发生时额外约 0.26 ms/次（含构造 `Intl.DateTimeFormat`），无注入时 delta 在噪声内（±0.001 ms，宿主仅 0.009 ms/次）；实际每 10 分钟最多注入一次。
- `agent/created` 重新注册：约 0.068 ms/次，hook 数量与 fiber disposables 不随事件增长。
- `temperature` 的 `agent/request` 钩子：缓存命中约 0.004 ms/次；`storage.readState()` 约 0.27 ms/次（2s TTL 内最多一次）。
- 边界核对：夏令时切换、+05:30 / +05:45 / +14:00 偏移与 `mixed` 浏览器时区行均正确；`Asia/Kolkata` 等 Intl 别名会按 `resolvedOptions().timeZone` 输出规范标签（如 `Asia/Calcutta`）。

## 0.37.0 — 2026-12-22

**温度档位与 time-context 时区覆盖并入本插件。**

### 温度（Temperature）

- 官方 **设置 → 模型** 页新增「温度」卡片（`settings.models.footer` 插槽）：一个开关 + 0–2 的档位控制（步进 0.05，快捷档位 0 / 0.2 / 0.5 / 0.7 / 1.0）与自定义数值输入，改动经 `temperature.get` / `temperature.set` 保存到插件 `state.json`。
- 宿主 `agent/request` 瀑布监听：开启时给每个请求的 call config 写入 `temperature`；关闭时移除上一次请求头带入的 `temperature`，恢复服务商默认值。`dsh-llm-deepseek` 与 `dsh-llm-pi-ai` 都会把 `options.temperature` 透传给上游；不支持该字段的模型会报上游错误，关闭开关即可。
- 新增后端模块 `temperature`（`temperature.summary` / `temperature.get` / `temperature.set`）。

### time-context 时区覆盖

- 原独立插件 `dsh-timezone-context` 的改写逻辑合并进本插件：配置 `timeContextTimeZone` 为某个 IANA 时区后，`agent/pre-step` 最外层监听器把宿主 `@deepseek-ai/dsh-time-context` 注入的时间戳时区（偏移 + `[IANA]`）与 `Browser time zone for this request:` 行改写为该时区，真实时刻与 elapsed 保持不变。留空则完全不介入。
- 保留 `source.kind = "time-context"` 与消息 id，宿主自己的 10 分钟节流投影照常工作。`agent/created` 时重新注册 `prepend` 监听器，保证任意加载顺序下都位于宿主监听器之外。
- 原 `dsh-timezone-context@0.1.0` 独立包从 profile 移除，不再需要第二个插件行。

### 测试

- 新增 `tests/temperature.test.mjs`（5 个用例）与 `tests/time-context.test.mjs`（7 个用例，含真实 cordis + 宿主 time-context 的两种注册顺序集成测试），测试自包含；`node --test` 516 项通过，`scripts/verify.mjs` 通过。

## 0.36.0 — 2026-12-18

**OpenRouter 额度修好了，还把 Key 额度与免费模型配额读出来了。**

### 根因：模型 provider 的 `baseURL` 不是额度根地址

`openrouters` 的 `baseURL` 是 `https://openrouter.ai/api/v1`。自动发现只做
`.replace(/\/v1\/?$/, '')`，得到 `https://openrouter.ai/api`；额度目录再拼
`/api/v1/credits` → `https://openrouter.ai/api/api/v1/credits` → **404**（就是你看到的那条）。

修法：已知厂商的额度路径按**厂商根地址**拼（`vendorQuotaBase` 取 `baseURL` 的 origin）。
`https://openrouter.ai/api/v1` → `https://openrouter.ai` → `/api/v1/credits` ✓。
同类问题一并修掉：`opencode-go`（`https://opencode.ai/zen/go/v1`）、
`zai-coding-plan`（`https://api.z.ai/api/coding/paas/v4`）等带 API 子路径的 baseURL。
未知中转站（指纹识别）仍保留子路径、只去掉结尾 `/v1`。

### OpenRouter 的额度接口（实测过）

| 端点 | 返回 | 口径 |
| --- | --- | --- |
| `GET https://openrouter.ai/api/v1/credits` | `{data:{total_credits,total_usage}}` | 账户：余额 = total_credits − total_usage |
| `GET https://openrouter.ai/api/v1/key` | `data.limit` / `limit_remaining` / `limit_reset`、`usage` 及 `usage_daily|weekly|monthly`、`is_free_tier`、`free_model_daily_requests`、`expires_at`、`effective_budget`、`budgets` | Key：自身限额 + 真正先挡住请求的预算（guardrail → workspace → key limit）+ 免费模型每日请求配额（UTC 零点重置） |

实测本机 `openrouters` 的 key：

- `/credits` → `{total_credits: 0, total_usage: 0}`
- `/key` → `limit:100, limit_remaining:100, is_free_tier:true, free_model_daily_requests:{used:0,limit:50,remaining:50}, effective_budget:{scope:'key_limit',limit_usd:100,spend_usd:0,remaining_usd:100}, expires_at:2027-06-08`

所以 OpenRouter 改成 composite（两个接口都读，互不阻塞）。卡片现在显示：

- **账户余额** `$0.00`（总额 − 已用；总额为 0 时不显示「共 $0」）
- **Key 额度** 窗口：已用 / 上限 / 剩余 / 百分比（取 `effective_budget`，缺失时退回 `limit`）
- **免费模型每日请求** 窗口：已用 0 / 50（`windowSeconds: 86400`）
- 备注：`免费层 Key`、`Key 到期 2027-06-08`；非 `key_limit` 的生效预算会注明 scope
- 任一接口失败不拖死另一手：`/credits` 被拒但 `/key` 可用时仍出 Key 额度窗口，备注写「账户余额不可读：…」
- `/api/v1/key` 与旧的 `/api/v1/auth/key` 同源；文档说 `/credits` 只给管理 key，但实测普通 key 可读，因此 401/403 走部分失败路径

### 设置里的图标

`settings.section.icon` 之前没注册，两个设置分区（Agent 控制台 / 使用统计）都回落成宿主齿轮。现在各有了自己的图标：

- **使用统计**：上升三柱条形图（与插件自己的 usage 图标统一成同一形状）
- **Agent 控制台**：`icon.svg` 的四格标记（3 个方块 + 加号），16px 重绘

两者按宿主 16px 网格画（stroke 1.3，选中行 1.6），`currentColor` 继承导航行颜色；
`settings.section.icon` 的 id 与 `settings.section` 的 id 完全相等（否则宿主不渲染）；
`C.Icon` 新增 `strokeWidth` 参数以支持选中行加粗。

### 测试

- `vendorQuotaBase` / `originOf` 单测 + `requestFor` 端到端 URL
- OpenRouter composite：两个路径都打到 `/api/v1/...`、Key 窗口 / 免费模型窗口数值、备注
- 免费层（$0 账户额度 + key 限额）场景
- `/credits` 被拒但 `/key` 成功 → 仍 ok 且备注说明
- 设置图标：两个 section 的 icon id 完全匹配，SVG 有真实内容、active 加粗

501 tests, `verify: ok`。

## 0.35.2 — 2026-12-14

**去重：会话管理归 message-ops，使用统计只留一个家。**

### 会话管理：删除本插件的会话页

`@240xu/dsh-message-ops`（`session-manager`，已在 profile 里启用）提供所有对话 / 归档会话 /
搜索 / 批量归档 / 永久删除。本插件那一页是同一批数据的第二套房：

- 删除 `src/client/pages/sessions.js`、`src/client/i18n/sessions.js`、截图与页面级测试
- 保留宿主侧 `sessions.*` 读方法（总览计数与诊断仍在用），但不再有界面
- 总览里「会话数」卡片不再假装能点开（没有对应页面时渲染成不可点卡片）

### 使用统计：只保留设置分区

它原本同时出现在两个地方——设置的一级分区「使用统计」，以及控制台导航里的同名页面。
同一份数据两个入口，点进去还是同一个组件，纯属噪音。

- `ACC.registerPage` 支持 `inConsole: false`；kernel 新增 `ACC.consolePages()`，控制台导航只列它的结果
- 使用统计页标 `inConsole: false`：它的家就是设置里那个一级分区，深链接与分区渲染照旧
- 总览里「统计关着」的提示按钮也改成就地一句说明（控制台已经没有那个页面可跳）

控制台从 12 页降到 10 页（会话、使用统计各让出一次）。

### 验收

496 tests, `verify: ok`。

## 0.35.1 — 2026-12-14

**0.35.0 的升级破坏：删掉的配置键把整个插件打挂了。**

现场：设置面板报 **HTTP 405**。查下来不是接口问题，而是插件**整行没激活**：

```
dsh: warning: 1 entry did not activate
agent-control-center: Error: agent-control-center: unknown config field "autoContinue"
    at normalizeConfig (lib/core/index.js:341)
```

`cordis.patch.yml` 里还留着 `autoContinue: true`（0.35.0 已删除该键），而
`normalizeConfig` 对未声明键是硬失败 → 装配失败 → 路由不存在。实测对照：

| 请求 | 结果 |
| --- | --- |
| `POST /__agent-control-center/api`（路由不存在） | **405**（宿主对未注册路径的 POST） |
| `GET /__agent-control-center/health` | 404 |

### 修法

删特性是插件自己的决定，但**不该把已部署的配置打死**。现在：

- `lib/core/index.js` 新增并导出 `REMOVED_FIELDS`（11 个 `autoContinue*` 键）
- `normalizeConfig` 遇到它们**跳过**，不写入运行时配置；其它未知键仍然抛错（拼错必须 fail loud）
- `index.js` 装配层对这些键发一条 `warn`：「已移除，请从配置里删掉」
- 测试锁住：11 个旧键全通过且不进 config；`autoContinu` 这种拼错仍抛

线上同步把 profile 里那两行旧配置删了（备份在 `/tmp/cordis-patch.bak-*`）。

### 顺带完成 Tooltip 批

- `kernel.js` 新增 `C.Tip`：宿主 `PRIMITIVES.Tooltip` 存在就用真气泡（自动翻转、portal），
  缺失时退回原生 `title`——旧宿主不会因此丢信息
- `C.Badge` / `C.Btn` 的 `title` 统一走 `C.Tip`，于是 badge 原因、禁用按钮说明、图标按钮
  含义都变成真 Tooltip（禁用按钮原本连原生 title 都不触发）
- 逐页改掉叶子元素的裸 `title`：tools 6 处、overview 3 处、diagnostics 1 处、usage 1 处

496 tests, `verify: ok`。

## 0.35.0 — 2026-12-13

**删掉断点续跑，顺手把 12 个页面按设计规范过了一遍。**

### 1. 断点续跑：交给宿主

DSH 0.3.0 起，宿主自带 `@deepseek-ai/dsh-session-auto-resume`，而且这个包**已经在你的
profile 里启用**（`policy=resume`，崩溃循环时 `ask`，`settleMs` 60s）。它用宿主的
Turn 投影判断哪一轮被打断，比本插件逐日志扫描更准，还带崩溃循环保护。

两边同时写同一批会话有冲突风险（实测同一个 `session-85ea629f`，我们的插件注入过 retry，
宿主也在自己的表里记着它）。所以本插件**整体移除**了这部分：

- 删除 `lib/modules/i-recovery.js`（2101 行）、`src/client/pages/recovery.js`、
  `src/client/i18n/recovery.js`、`tests/recovery.test.mjs`（1620 行 / 65 条测试）
- 删除 `autoContinue*` 全部配置项、`recovery` 页与导航文案、缓存 TTL 键、能力矩阵条目
- 文档同步：删除 `docs/20-AUTO-CONTINUE.md` 与截图，改 README / CONTRACT / ARCHITECTURE /
  FEATURE-MAP / COMPATIBILITY / ROADMAP / GUIDE / ACCEPTANCE / CONTRIBUTING / SECURITY

页面从 13 个变 12 个，模块从 14 个变 13 个。

### 2. 设计规范：共享层先修（一改影响全站）

按 `dsh-client-ui-ux` 逐页审计 12 个页面后动手：

| 判据 | 现状 | 改法 |
| --- | --- | --- |
| 字重 ≤ 500 | `app.js` 14 处 600 + 页面 5 处 600 + 24 处裸 `<strong>`（浏览器默认 700） | CSS 全部降到 500；`.acc-root strong, b` 归一到 500 |
| 加载态 | 所有页面级加载都画「左对齐 spinner + 3 条骨架」 | 拆成两类：页面级 = 居中裸 spinner（`.acc-state-center`），列表 = 保留骨架（`list: true`） |
| 失败保留内容 | `useAsync` 在 loading/error 时丢弃 `data`，10 个页面刷新失败即整页红框 | hook 保留上一份数据；调用方自己决定叠 Notice |
| 文字不用 dimmed | 30 处正文用原始 `label-tertiary` | 统一换 `var(--acc-fg-faint, …)`（插件早先为文字定义的可读色） |
| 字号来自既有刻度 | usage 一页 7 种字号（含全站唯一的 26px、误用的 15px/14px/10px） | 收到 11/12/13；标题仍走 `.acc-stat-value` 的 20 |
| 平行页间距一致 | instruction / overview 根 gap 16，其余 10 页 12 | 全部 12 |

### 3. 逐页修的具体问题

- **workspace**：加载中直接渲染表单（读不到 roots 时看似「没有工作区」）；现在有居中
  spinner，并且把 `available:false` 渲染成错误框（带宿主 reason/hint），不再把「读失败」
  说成「没有根目录」；`select` 改用共享 `.acc-select`
- **tools**：详情空态补一句方向；历史加载从纯文字 Notice 改成骨架
- **meta / remote**：宿主没给 reason 时退化为「只有标题」，补 fallback 文案
- **usage**：额度加载从 12px 文字换成 spinner；去掉固定 `paddingLeft: 140px`
- **agents**：编辑框改用共享 `.acc-textarea`（只保留 minHeight），按钮去掉 `0 6px` 覆盖
- **diagnostics / meta / templates**：按钮 `0 6px` 覆盖一并删除

### 4. 新增门禁：设计规则可执行

`scripts/verify.mjs` 加 `checkDesignRules()`，扫描 `app.js` 与 12 个页面：

- 字重 > 500 → 报错
- 正文用 `var(--dsw-alias-label-tertiary…)` 且没有 `--acc-fg-faint` 兜底 → 报错
- `PAGE_STYLE` gap ≠ 12 → 报错
- `fontSize` 不在 10/11/12/13/14/15/18/20 刻度 → 报错

做过反向对照：故意写回 `fontWeight: 600`，门禁立即报
`ERROR src/client/pages/tools.js: font-weight 600 exceeds the 500 ceiling`。

### 5. 兼容矩阵

本机重测（`0.2.2-rc.5` 已不在 `/opt`，改为测现有两棵）：

| 宿主 | 判定 | 读取 |
| --- | --- | --- |
| `0.3.0-alpha.1` | full | 5/5 |
| `0.3.0-rc.1`（当前线上） | full | 5/5 |

`0.3.0-rc.1` 已加入 `TESTED`（此前它被判 `degraded: version-above-tested`，属于漏测）；
CI 的 matrix 同步改为 `0.2.2-rc.5 / 0.3.0-alpha.1 / 0.3.0-rc.1`。

495 tests, `verify: ok`。

## 0.34.8 — 2026-12-12

**兼容矩阵进了 CI。**

以前 `compat:matrix` 只能在这台机器跑（`/opt/dsh-*` 下才有宿主）。现在 GitHub Actions
里有一个 `compat` job，现场装 3 个 DSH 版本、各起一个真实宿主、跑同一套测量：

```yaml
compat:
  needs: gates
  strategy:
    matrix:
      dsh: ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1']
```

每个版本一个并行 job：`npm install @deepseek-ai/dsh@<ver>` → `compat:matrix --hosts` →
把测量结果作为 artifact 上传（即使失败也留）。

配套两处改动：

- **默认只认 `full`**：脚本以前把 `degraded` 也算通过，那样「实测」就没有意义了。
  现在只要不是 full 就返回非零；探索性跑（比如测一个超出声明窗口的版本）加
  `--allow-degraded`。
- `--hosts` 现在既能吃 `/opt/dsh-*`，也能吃任意目录（CI 用的是 `$RUNNER_TEMP/hosts/<ver>`），
  已用符号链接布局实测通过（`0.2.2-rc.5  full  5/5`）。

一个本机发现：经本机代理 `npm install @deepseek-ai/dsh` 会跑到 15 分钟以上被超时杀掉，
所以这条链路没法在本机复现——CI 上是不走代理的直连，属于真机验证范围。

558 tests, `verify: ok`。

## 0.34.7 — 2026-12-12

**兼容性从「声明」变成「实测」。**

### `scripts/compat-matrix.mjs`

对 `/opt/dsh-*` 下每个已安装宿主做一次真实测量：新建隔离 profile → 装本包 →
起真实 web 宿主 → 用宿主自己的配对令牌换 `dsh-auth` cookie → 调插件 API，
记录判定与五个核心读取（`health.compat`、`tools.list`、`sessions.list`、
`usage.overview`、`recovery.resumePlan`）。任一宿主答不出返回非零，可直接当门禁。

```bash
npm run compat:matrix -- --json /tmp/compat.json
```

### 本机实测（0.34.7 发布时）

| 宿主 | 判定 | 读取 |
| --- | --- | --- |
| `0.2.2-rc.5`（npm `latest`） | full | 5/5 |
| `0.2.3-alpha.4` | full | 5/5 |
| `0.3.0-alpha.1` | full | 5/5 |

`TESTED` 相应扩到这四个版本（`0.2.2-rc.5`、`0.2.3-alpha.3`、`0.2.3-alpha.4`、
`0.3.0-alpha.1`），实测上限升到 `0.3.0-alpha.1`——在这之前，实际在跑的 alpha.4 与
0.3.0-alpha.1 都被报成 `degraded`（`version-above-tested`），明明能用却报警。

### 顺手修掉的一个抖动测试

`sessions.list: a plain listing never waits on title reads` 用墙钟 `<100ms` 做证据，
满载时必然假阳性（本次全套跑就红过一次）。改成**顺序证据**：给标题折叠 200ms 延迟，
断言「折叠完成时间戳仍为 0」= 响应先于后台任务返回。反向对照（把后台折叠改成 await）
会让这条测试变红，已确认。

### 现状

558 tests, `verify: ok`；三个宿主 5/5。

## 0.34.6 — 2026-12-12

**「会话仍在运行」是宿主记账，不是真的在跑。**

0.34.5 修掉跨启动的 `progressed` 之后，我用隔离实例（0.2.3-alpha.4 + `wbgl/hy4flash-free`）
造了一次真实的「跑到一半被 SIGTERM」：

```
26 turn/end {"turn":1,"reason":{"kind":"aborted","reason":{"kind":"disposed"}}}
27 session/end-seed {}
```

重启后审计仍然 `continued=0 skipped=1`，决策是：

```
{"code":"live","reason":"会话仍在运行","eligible":false}
```

日志里那一轮早就 `turn/end` 了，没人正在跑。两个「看起来在跑」的信号都是假的：

| 信号 | 含义 | 为什么不能当判据 |
| --- | --- | --- |
| `record.live` | 宿主 `ctx.sessions.list()` 里有这个会话对象 | 重启时宿主会把崩溃的会话重新 seed 进内存（就是上面那条 `session/end-seed`），于是每次重启后所有候选都是 live |
| `agents.get(id).status === 'running'` | 该会话的 agent 对象状态 | 刚引导时 agent 是先建对象再判有没有开轮，`running` 只表示还在初始化 |

现在判据只有一个：**日志里有没有未闭合的轮**（`turn/start` 之后没有对应的 `turn/end`）。
有才算「仍在运行」，没有就按中断处理。

一条既有测试也按新语义改了：以前它把 `live: true` 当成「别碰」，现在那个 fixture 改成
「有未闭合轮」才叫 running。

### 验证

- 隔离实例实跑：杀进程 → 重启 → boot 拍到真正的续跑（不再 skip）。
- 558 tests, `verify: ok`。

### 注意

页面上那个开关是两道确认的第二道：`autoContinue`（配置，部署方允许）+ 用户确认（存在
state.json）。新装默认不确认，所以新环境要先在「数据分析 → 断点续跑」里打开一次。

## 0.34.5 — 2026-12-12

**断点续跑从第二次重启起永久不生效。** 这条是真的，现场证据如下。

审计里 boot 那一拍一直在跑，但结果永远是 `candidates=4 continued=0 skipped=4`：

```
recovery.boot scheduled | enabled=true mode=auto configEnabled=true
recovery.scan ok | scanned=30 candidates=4 limit=30
recovery.autoContinue ok | mode=auto candidates=4 continued=0 skipped=4
```

`recoveryResume.lastPass` 里四条全是同一个原因：

```
- session-302575b2 | code: progressed | kind: interrupted | 会话在上次检测后已有新进展
- session-d592f1f3 | code: progressed | ...
- session-7d672c1c | code: progressed | ...
- session-c854fa76 | code: progressed | ...
```

### 根因

`progressed` 的原意是「别在别人已经推进过的会话上重放」。但它对比的是**上一次记录**的
`lastEventSeq`，而那个记录可能来自**上一次启动**。关机时宿主自己会写
`turn/end {kind:'aborted', reason:{kind:'disposed'}}`，于是每次重启后所有会话的尾部
必然比上次记录的大 —— 判据每次都成立，**每一条候选都被跳过**。

第一次启动之所以能续跑（历史上确实成功过一次），是因为那时还没有旧记录可比。

### 修法

`progressed` 只对**同一次启动内**的记录生效（`record.bootId === BOOT_ID`）。
跨启动时日志前进是关机造成的，属于预期；同一启动内别人动了才拒绝。
`attempts` 本来就是按启动计数的，不变。

### 验证

- 新增两条测试：跨启动记录不算进展（旧代码下这条必红，已做反向对照）；
  同一启动内别人推进仍然拒绝。
- 557 tests, `verify: ok`。

### 待处理的现场

宿主已升级到 **0.2.3-alpha.4**（之前是 alpha.3）。以本机 `0.2.2-rc.5` 与
`0.2.3-alpha.4` 两棵树的实测为准，兼容层里 `TESTED` 的版本标注需要跟着更新（下一版处理）。

## 0.34.4 — 2026-10-10

**缓存命中率 83.3% 是把两种路由混在一起算了。**

今天的真实分布：

| 路由 | 未缓存输入 | 缓存读 | 该路由命中率 |
| --- | --- | --- | --- |
| myopendesign/deepseek-v4.1-flash-eco | 3,811,651 | 493,806,464 | **99.2%** |
| workbuddy-global/deepseek-v4.1-flash | 432,841 | 17,716,736 | **97.6%** |
| faceb/deepseek-v4.1-flash-1017 | 89,135,210 | 0 | 未上报缓存 |
| faceb/deepseek-v4.1-flash | 7,129,361 | 0 | 未上报缓存 |
| faceb/~deepseek/flash-latest | 1,711,969 | 0 | 未上报缓存 |
| **全部相加** | 102,221,032 | 511,523,200 | 83.3% |

99.2% 和 0% 相加得到 83.3% —— 它回答的是「全部输入里有多少是缓存读」，
不是「缓存工作得怎么样」。你在别处看到的 99% 才是后者。

现在口径拆开：

- 主指标 = **只统计上报了缓存的路由** 的命中率（今天 = 99.2%）。
- 指标下方一行小字说明排除了哪几条：「不含 3 条未上报缓存的路由（97.98M 输入）」。
- 上方 30 天表里每条路由的命中率仍然逐条列出，`用量记录` 也照旧。

服务端新增 `day.cache`（`hitRate` / `billedInput` / `cacheRead` / `excludedRoutes` /
`excludedInput`），客户端在没有该字段时退回旧算法——旧宿主不会因此报错。

555 tests（新增 2 条：口径拆分；页面渲染出 99.0% 与排除说明），`verify: ok`。

## 0.34.3 — 2026-10-10

**按家族计价，不按路由封杀。** 0.34.2 为了不虚报免费路由的钱，把内置价表限制成"只给
provider 名单里的路由"。这等于用路由身份去否决模型身份——`deepseek/deepseek-v4.1-flash-1017`、
`deepseek-v4.1-flash-eco`、`~deepseek/deepseek-flash-latest` 都是同一个公开模型的拼写差异，
却被判成未定价。

现在恢复为**按模型家族计价**：

| 写法 | 归一化后 | 计价 |
| --- | --- | --- |
| `deepseek-v4.1-flash` | `deepseek-v4.1-flash` | 0.3 / 1.2 |
| `deepseek/deepseek-v4.1-flash` | `deepseek-v4.1-flash` | 0.3 / 1.2 |
| `deepseek/deepseek-v4.1-flash-1017` | `deepseek-v4.1-flash-1017` | 0.3 / 1.2 |
| `deepseek-v4.1-flash-eco` | `deepseek-v4.1-flash-eco` | 0.3 / 1.2 |
| `~deepseek/deepseek-flash-latest` | `deepseek-flash-latest` | 0.3 / 1.2 |
| `deepseek-v4-pro` | `deepseek-v4-pro` | 1.32 / 3.96 |
| `anthropic/claude-haiku-5.5` | `claude-haiku-5.5` | 未定价 |

配置里的 `usagePrices` 永远优先：某条路由真实价格不同（或就是免费），在配置里写它的单价即可，
不需要改代码。`usageBuiltinProviders` 这个只存活了一个版本配置项已删除。

553 tests, `verify: ok`。

## 0.34.2 — 2026-12-10

**左下角计费把 DeepSeek 官方价套在了免费路由上。**

现象：今日 571.9M tokens，角落显示 $27。

拆开看（内置价表：input \$0.3 / output \$1.2 / cacheRead \$0.006 每 M）：

| 路由 | 调用 | 按内置价算出的钱 |
| --- | --- | --- |
| `faceb/deepseek/deepseek-v4.1-flash-1017` | 1326 | **\$26.16** |
| `myopendesign/deepseek-v4.1-flash-eco` | 1283 | \$4.63 |
| `faceb/deepseek/deepseek-v4.1-flash` | 84 | \$1.73 |
| `workbuddy-global/deepseek-v4.1-flash` | 44 | \$0.26 |

问题在于这些**没有一个是 DeepSeek 官方接口**：
`faceb` 后面是 `http://127.0.0.1:8787`（模型名里就写着 `-free`），
`myopendesign` 走的是 OpenDesign 的套餐额度（按额度计，不按美元），
`workbuddy-global` 是另一个中转。按官方价给它们计价，等于报了一笔没人付的钱。

修法：内置价表只用于 `usageBuiltinProviders` 里列出的路由前缀（默认 `['deepseek']`）。
其余路由没有配置价时**如实显示未定价**，不猜。要给中转站定价就写 `usagePrices`。

连带改动：角落窄栏在未定价时不再整块消失，改为显示 token 数（数量是测出来的，
未知的只是钱）。

553 tests（新增 2 条：内置价只作用于允许的路由；未定价路由进 `unpriced` 而不是被算成钱），
`verify: ok`。

## 0.34.1 — 2026-12-10

**升级瞬间的兼容问题。** 0.34.0 的新 RPC `usage.records` 要宿主重启才会注册（模块方法表在启动时装载，
只换包不重启，客户端会拿到 `未知方法：usage.records`）。这会让「用量记录」在旧宿主上变成一张报错卡片。

- 客户端现在把 `not_found` / 「未知方法」当成**卡片还不存在**：什么都不渲染，直到宿主重启。
  其它错误照常显示原因。
- 一条渲染测试锁住这个行为（升级窗口里不能出现红色错误框）。

另外记录一个实测事实：`dsh plugin --profile web add` 会在同进程内热重载**路由与客户端包**，
但**不会**重新装载插件的 Host 模块，所以新增 RPC 必须重启宿主。

551 tests, `verify: ok`。

## 0.34.0 — 2026-12-10

### 新增：用量记录

「数据分析」里多了一张 **用量记录** 表：每次模型调用一行，按时间倒序，列出
供应商 · 模型、未缓存输入 / 缓存读 / 缓存写 / 输出、以及这一行的费用。

- 数据来自**会话日志**重建（`usage.records`），不额外落盘：台账是「按天聚合」的，
  逐条记录本来就在日志里。
- 读取有预算：只读最近 `usageRecordsSessions`（默认 20）个会话，最多返回 200 行，
  超过时明确写「显示 X / Y 条」。子代理会话不单列，避免重复计数。
- 费用按每条自己的峰谷窗口计价，所以和上面的合计是对得上的。
- `$0.00` 的问题顺手修了：`ACC.fmt.money` 对小于 1 分的金额保留 6 位小数，
  单次调用不会再显示成免费。

### 尝试过但不做的

原计划直接读 OpenDesign 的用量记录页
（`open-design.ai/cloud/usage-records?workspaceId=…`）。实测**读不了**：

| 凭据 | `/api/v1/workspaces/{id}/billing/records` | `/billing/usage` |
| --- | --- | --- |
| control key（插件保存的那个） | 401 `unauthenticated` | 401 `unauthenticated` |
| runtime key（`sk-…`） | 401 `unauthenticated` | 401 `unauthenticated` |

那组接口属于**网页登录会话**，只有浏览器 cookie 能过。要读它就得让插件保存会话 cookie，
与「只存 control key」的设计冲突，所以改成用本地日志重建同样的视图。

### 修正

- 统计上限改名 **统计范围** 并搬进「数据分析」（它是统计设置，不是额度设置），文案改成
  讲清楚「每次刷新都要读会话日志，单个日志超过这个大小就跳过，被跳过的会在顶部列出」。
- 退出登录移到套餐徽标旁边，已登录时不再有一整块重复同一状态的账户卡片。
- `usage: a pass larger than the read budget…` 这条测试改成轮询而不是固定 `sleep 2.5s`，
  满载时不再偶发失败。

550 tests, `verify: ok`。

## 0.33.2 — 2026-12-08

### 界面

- **退出登录移到套餐徽标旁边。** 已登录时「OpenDesign 账户」整块不再重复显示同一状态和同一个按钮；
  提供方标题行现在是 `OpenDesign · go · 退出`，一处状态、一处操作。
- **「统计上限」改为「统计范围」，并从额度卡搬到「数据分析」。** 它是统计设置，不是额度设置；
  文案改成讲人话：统计每次都要读会话日志，单个日志超过这个大小就跳过，免得一次刷新卡很久，
  被跳过的会话会在顶部提示里列出。提高上限的提示也改成指向「数据分析 → 统计范围」。

### 说明

- 用量记录页（`open-design.ai/cloud/usage-records`）**无法用插件保存的 control key 读取**。
  实测 `/api/v1/workspaces/{id}/billing/records` 与 `/billing/usage` 返回 401 `unauthenticated`：
  那组接口属于**网页登录会话**，而插件只持有 control key（只对 `workspaces/current` 与
  `billing/snapshot` 有效）。要读它就必须保存浏览器会话 cookie，这与插件「只存 control key」的设计冲突。

548 tests（新增 2 条渲染断言：账户操作与套餐徽标同行、超限提示指向正确设置），`verify: ok`。

## 0.33.1 — 2026-12-06

**上一轮验收留下的四条，加上被点名的测试缺口。**

### 用量统计

- **同一模型跨币种不再相加。** `usage.byModel` 原来把 USD 与 EUR 的金额直接求和并贴上第一个币种；
  现在多币种时 `cost` 与 `currency` 为 null，另给 `currencies`。
- **节假日日历未配置时会明说。** 计费规则排除了中国法定节假日，但日历无法推导；未配置时
  峰谷徽标补一句「日历未配置，工作日节假日按峰时计」，配置了就不显示。原来这条只是注释里的承诺。
- **价格来源文档修正。** `docs/21-USAGE-ANALYTICS.md` 原来写「配置 > 表 > 宿主目录 > 内置」，
  但宿主 0.2.3 只暴露**图片**计价，没有文字 token 单价，所以「宿主目录」不是价源。

### 缓存

- **超时的工厂不再覆盖重试写入的新值。** 超时那一刻递增 key epoch，让迟到的旧结果在落盘前的
  过期检查里被拒；原来慢的那个最后返回，反而覆盖了更新的结果。
- `CacheOptions` 补上 `factoryTimeoutMs`（原来只在实现里读，typedef 里没有）。

### 中断续跑

- **降级前改为读宿主实时 inbox。** 原来读的是扫描快照：输入若在扫描之后才排队，守卫看不到，
  仍会抢在队列前多发一轮。宿主 `session/agent-busy` 用同一个字符串表达两种原因，只能靠实时队列区分。

### 测试

- **新增 `tests/client.test.mjs`**：在 VM 里用最小 React 垫片跑真实页面源码，断言渲染出的文本。
  两条断言都做过反向对照（把修复改回去，测试立刻红）：空数据日的四桶必须显示 `—`；
  额度不可用时检测面板与「统计上限」仍在。
- **`scripts/verify.mjs` 增加本地化对偶与占位符检查**：键必须两种语言都有、`{name}` 占位符必须一致、
  英文词典不得残留中文。加完立刻抓到三处（实为解析器只认单引号的自身缺陷，已修）。

546 tests, `verify: ok`。

## 0.33.0 — 2026-12-06

**四个独立模型审计后发现的问题，逐条修复。其中三条是我自己改出来的回归。**

### 中断续跑（recovery）

- **boot 首拍不再被 5 分钟门槛拦住。** `too-fresh` 现在只对 manual 生效。原来 boot 与 manual 共用
  同一个 `staleMs`，而首拍延迟只有 8 秒——重启后永远判 `too-fresh`，功能从未真正触发过。
- **自己重试造成的 seq 前进不再算「有进展」。** 记录新增 `ownSeq`（重试写入后重新读取的尾部），
  只有超过它的才算别人推进。原来 `progressed` 抢在 `attempts` 前面，导致每个会话终身只能续 1 次。
- **官方入口被拒时的降级加了队列守卫。** 宿主用同一个字符串表达「没有可续的失败」与「已有排队输入」，
  只看 reason 无法区分；现在还要求候选的 inbox 投影为空，才不会抢在队列前多发一轮。
- **首拍延迟可配置**（`autoContinueFirstPassDelayMs`，默认 8 秒）。

### 用量统计（usage）

- **谷时折扣只给声明了谷时的价格。** 内置 DeepSeek 价带 `offPeakRatio`，配置里可写 `offPeak: true`
  （用全局比例）或具体数值；其他供应商全天原价。原来所有模型都按 DeepSeek 的谷时段打折。
- **成本拆解按峰谷计价。** 四桶金额之和现在等于总价；原来拆解全按峰时，和总价对不上。
- **聚合单价改为加权回算。** 原来是「最后一个模型的单价」，与显示的金额无关。
- **币种不再混算。** 一行内多币种时 `cost` 与 `breakdown` 都为 null，并给出 `currencies`；
  原来 USD 与 EUR 直接相加。
- **LiteLLM 的 `null` 不再变成 0。** `Number(null) === 0` 会把「没有这个价格」当成免费模型。
- **`offPeakRatio` 的数值真正生效**（原来只当开关用，实际比例取全局值）。

### 台账与恢复（这是我自己引入的回归）

- **回退「稀疏 folded 集合」，回到高水位。** 我为修复「迟到 seq 被丢弃」引入的有界集合，
  在真实日志（usage 事件稀疏、集合必然溢出截断）下导致**冷启动回放重复计数**：150 次调用
  重放后变 248 次。独立验收在做反向对照时抓到。现在回到高水位：迟到 seq 宁可少计，绝不重复计。
  取舍已写进 `docs/21-USAGE-ANALYTICS.md`。
- **路由归属单调写入。** `doc.routes[sessionId]` 带 `seq`，只有更新的路由能覆盖；
  原来重放整段日志会把归属回退成最旧的 provider/model。
- **`defaultLedger()` 补上 `routes`。** 原来全新台账没有这个字段，第一次折叠的路由写不进去。
- **`currencies` 为空时不能算成 0。** 我改币种逻辑时把「无价格」算成了 0，被现有测试抓到。

### 界面与文案

- 空数据日的四个桶显示 `—` 而不是 `0`；英文补回 `{days}`；「高级设置」改为「统计上限」；
  英文里不再残留中文；成本口径文案与实际能力一致（并指向**上方**的供应商表）。
- 额度不可用时，检测面板、统计上限与 OpenDesign 登录都仍然显示；原来整块消失，路标指向不存在的位置。
- 检测面板展开时提示「显示 X / Y 条」。

### 测试

540 tests（比 0.32.7 多 8 条）：boot 首拍真的续跑、manual 仍被 `too-fresh` 拦住、
自己重试不被当成进展、真进展被拦住、长日志重放不翻倍、路由不因重放回退、
`offPeak` 显式声明生效、无价格不算 0。`verify: ok`。

### 如实说明

- 中断续跑的**端到端**仍未在真实重启中验证过；本轮修的是判据与执行，行为验证需要一次真实重启。
- 迟到 seq 仍会少计（有意取舍，见文档）。

## 0.32.7 — 2026-12-05

**CI 的失败不是文档提交造成的，是一个真实的定时器缺陷。**

### 修的是什么

`cache` 的工厂超时守卫被 `unref()` 了：

```js
const guard = setTimeout(() => { … settle.reject(new Error('缓存工厂超时…')) }, factoryTimeoutMs)
if (typeof guard.unref === 'function') guard.unref()   // ← 问题在这
```

`unref` 之后这个定时器**不再把事件循环撑住**，而它正是唯一会 settle 那个 promise 的东西。于是在"没有别的活儿"的情况下事件循环先排空、promise 永远 pending——`node --test` 报：

```
not ok - cache: a hung factory times out instead of pinning the key forever
  error: 'Promise resolution is still pending but the event loop has already resolved'
```

本机一直绿是因为测试进程里总有别的定时器；CI 的 Node 22 分片里没有，就必现。**这解释了今天 5 次 push 的 5 次 CI 失败**（`gates (22)` 先挂，`gates (24)` 被 fail-fast 取消）。

修法：守卫定时器改为**保持引用**，并写清原因；代价是工厂挂住时进程最多多活 `factoryTimeoutMs`（默认 30 s），而这本来就是超时该做的事。

### 新测试（能抓回这个回归）

`cache: the factory timeout settles its promise with nothing else on the loop` —— 用一个**子进程**复现"事件循环里没有别的活儿"这个条件，断言超时必须触发。已验证：把 `unref` 加回去这条测试立刻红，恢复后绿。

532 tests, `verify: ok`.

## 0.32.6 — 2026-12-05

**重启/异常中断后，自动补一次 DSH 官方形状的 retry。**

### 修的是什么

中断续跑（`恢复 → 中断续跑` 那个开关）此前只实现了"官方入口"——用空内容调
`prompt({content: []})`，也就是聊天框里「继续生成」按钮发的东西。但宿主对重启这个结束原因永远拒绝：

```js
// dsh-api-session-controller：官方续跑的门槛
const ending = reason.kind === 'error' && CONTINUABLE_FAILURES.has(code)
  && state.admitted && state.failedAttempt ? event.seq : null
```

关机写的是 `turn/end {kind:'aborted', reason:{kind:'disposed'}}`，`kind` 不是 `error`，所以
`ending` 恒为 null，`prompt` 抛 `session/agent-busy … NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT`。
于是"重启后自动续跑"从来没真正发出过任何东西。

### 现在怎么走

| 上一轮怎么结束 | 走哪条 | 发出去的东西 |
| --- | --- | --- |
| 模型报可重试的错（RATE_LIMIT / TIMEOUT / STREAM_CLOSED …） | 宿主官方 retry：`prompt({content: []})` | 空内容 + `source.kind='retry'` |
| 重启 / 被叫停（`aborted/disposed`） | 官方必然拒绝 → 用**完全相同**的消息经 `agent.followup` 补发 | 同上 |
| 官方入口临时拒绝（状态已变） | 自动降级到补发 | 同上 |

其他拒绝（真的恢复不了、写占用等）仍然抛错并记录，不掩盖真实故障。

### 你需要做什么

**重启 DSH。** 这是插件 `lib/` 的改动，刷新页面不会加载。

### 怎么确认生效

`~/.dsh/dsh-agent-control-center/audit.jsonl` 里会依次出现：

```
recovery.boot            autoContinue scheduled（记录开关状态）
recovery.scan            scanned=… candidates=…
recovery.autoContinue    mode=auto candidates=N continued=1 skipped=…
recovery.resume          target=<会话id> detail=auto kind=interrupted strategy=retry
```

没生效的话，同一位置会写明确原因：`bail=mode-off` / `bail=no-continuation-api` /
`result=failed error=…`，或被跳过时的 `code=queued|subagent|too-fresh|attempts`。

### 边界

- **子代理会话不续**：由父级会话负责。
- **次数与冷却**：每次启动最多 2 次尝试、间隔 2 分钟；每轮最多处理 3 个会话。
- **只动"没跑完"的会话**：正常结束、用户主动停止（`aborted/user`）的都不碰。
- **扫描取最近活跃的 30 个**（按插件自己的用量账本游标排序，宿主 header 只有创建时间）。

### 状态（如实）

- **理论**：逐条对照宿主源码验证过——关机签名（`dsh-agent-loop` 的 `turn/end`）、官方续跑门槛
  （`dsh-api-session-controller` 状态机）、retry 消息合法性（`source.kind==='retry'` + 空内容
  → `admitted`）、`followup` 会唤醒 driver、`resolveAgent` 能恢复无主会话。
- **端到端**：**尚未验证**。上一次尝试在扫描之后中断且没有留下记录；0.32.4/0.32.5 已把这处静默
  补成审计，下一次重启会直接给出结论。

### 同一天的版本链（一个功能，六个补丁）

| 版本 | 修掉的卡点 |
| --- | --- |
| 0.32.1 | 扫描取"前 30 个"，活跃会话不在里面 |
| 0.32.2 | 改按 `header.updatedAt` 排序，但宿主 header 没这个字段 |
| 0.32.3 | 关机写的是 `aborted/disposed`，判据只认 `interrupted` |
| 0.32.4 | 早退路径不留痕，补 `bail=` 审计 |
| 0.32.5 | pass 抛错不留痕，补 `error=` 审计 |
| 0.32.6 | 执行层只有官方入口，被拒即止；改为官方优先 + 同消息降级 |

531 tests (1 new), `verify: ok`.

## 0.32.5 — 2026-12-05

### Changed

- **A boot pass that throws now audits the error.** The 02:49 boot wrote its `recovery.scan` line and
  then nothing: no `recovery.autoContinue`, no `lastPass`. A throw between the scan and the final
  audit was indistinguishable from a pass that never ran. The boot invoker now records
  `result=failed detail=error=…` before logging.

### Theory, confirmed against the host source

- `followup({content: [], source: {kind:'retry'}})` → `send(..., 'next-turn', true)` → `wakeDriver()`:
  a retry message queued on a resumed, idle agent **does** open a turn (`dsh-agent-loop` `followup`).
- The official empty continuation needs `conversationContinuation !== null`, which is only set for
  `turn/end.reason.kind === 'error'` with a code in `CONTINUABLE_FAILURES`
  (`dsh-api-session-controller` state machine). `aborted`/`disposed` never qualifies, so the plugin's
  `official` strategy cannot apply to a restart — the retry message is the only path, and it is the
  one the plugin takes when `autoContinueCopyRetry` (default on) is set.
- The plugin's own `CONTINUABLE_FAILURES` list is identical to the host's seven codes.
- `inbox` is a projection over `agent/inbox/spliced`; a disposed abort clears `claim.interrupted`,
  so a restart generally leaves nothing pending — the plugin's `queued` skip only fires when the
  host really did retain a queued message.

530 tests, `verify: ok`.
## 0.32.4 — 2026-12-05

### Changed

- **Every way the boot pass can do nothing is now recorded.** A pass that returned early — mode off,
  no continuation API, scan unavailable — wrote neither an audit line nor a `lastPass`, so "nothing
  happened at boot" was indistinguishable from "the pass never ran". Each bail audits
  `result=skipped` with its reason, and the boot tick audits the decision it took
  (`recovery.boot result=scheduled|disabled`) before the pass starts.

### Verified against the host source (not inferred)

- `dsh-agent-loop` writes `turn/end {kind:'aborted', reason: <AgentCancelCause>}`; the causes are
  `user | parent | hook | disposed`. A SIGTERM shutdown is `disposed`, so 0.32.3's criterion matches
  the host exactly.
- The host's *official* empty continuation (`prompt` with `content: []`) requires
  `continuation.stateOf(session).ending !== null`, which is only set when
  `turn/end.reason.kind === 'error'` with a code in `CONTINUABLE_FAILURES`. An aborted turn never
  qualifies — so the `official` strategy cannot work for a restart and only the retry message can.
- That retry message is legitimate: `UserMessage.source` may be `{kind:'retry'}`, and the controller's
  state machine treats `source.kind === 'retry' && content.length === 0` as `admitted`.
- `resolveAgent` restores a session with no live agent (`this.resume(...)`), so appending that retry
  message after a restart is possible.

530 tests, `verify: ok`.
## 0.32.3 — 2026-12-05

### Fixed

- **A graceful restart never produced a continuable turn.** Stopping the host writes
  `turn/end {kind:'aborted', reason:{kind:'disposed'}}` — it does not leave the turn unbalanced.
  The analyser only recognised `kind === 'interrupted'`, so the turn read as "finished", the session
  never became a candidate, and auto-continue logged `candidates=2 continued=0 skipped=2` on every
  restart. `aborted` + nested `disposed` is now treated as an interruption; a user pressing stop
  aborts with a different nested reason and is still left alone.
- The `not-interrupted` skip now says which turn end it saw, instead of a bare "not continuable".

530 tests (2 new: a disposed abort is continuable, a user stop is not), `verify: ok`.
## 0.32.2 — 2026-12-05

### Fixed

- **0.32.1's recency ranking could not work: the host's session header has `createdAt` and no
  modification time.** Ranking by the header therefore fell back to creation order, and a
  conversation started days ago still ranked last — which is why the 23:52 restart logged
  `candidates=2 continued=0 skipped=2` again. The scan now ranks by the plugin's own usage cursor
  (`usage-ledger.json` → `cursor[sessionId].updatedAt`), the one cheap per-session last-activity
  record it already keeps. On this deployment that puts the conversation that had been running
  1 second before the crash at the top of the 30-session budget.

528 tests, `verify: ok`.

### Known limits

- A session that never produced a model call has no usage cursor; it ranks by `createdAt` and can
  fall outside the budget. Such a session has nothing to continue, so this is not a gap in practice.
## 0.32.1 — 2026-12-04

### Fixed

- **The restart scan looked at the wrong 30 sessions.** `recovery.scan` read the first `limit`
  entries of the host's session list, whatever order that happens to be. On a corpus of 514
  sessions this deployment's boot pass examined two subagent sessions (correctly skipped) and never
  saw the conversation that was actually mid-turn when the process died — so auto-continue reported
  `candidates=2 continued=0 skipped=2` on every boot and never resumed anything. The scan now ranks
  by last activity before applying the budget, and keeps the host's order in its output.

### Notes

- `/tmp/restart-watch.log` from the interrupted restart showed the watcher itself dying with the GUI
  process, so the GUI stayed down until it was started by hand; the next restart launches the
  replacement from a detached script that only waits for the port, so it cannot be reaped with the
  tool call that triggered it.

528 tests (1 new: a recently-active session must be inside the budget even when older sessions are
listed first), `verify: ok`.
## 0.32.0 — 2026-12-04

### Removed

- **The local-daemon OpenDesign path.** A running instance on `127.0.0.1:7457` is a deployment
  detail, not a source this plugin should support; the authorized control-plane route is the one
  that is right everywhere. Gone with it: the `opendesign-vela` flavour, the daemon probe, the
  `quotaDetectLocalDaemon` opt-in, and the query-endpoint setting (`quota.endpoints.get/set`),
  which only existed to point at that daemon.
- Detection for the AMR gateway now has one answer: with a stored control key the card reads the
  plan, wallet and windows from the control plane; without one the skip says "用下面的「登录
  Open Design」授权一次即可查询" instead of suggesting an instance be started.

### Changed

- 高级设置 became **统计上限**: with the endpoint setting gone, one field is left (the replay log
  limit), so the block is named for what it holds.

Verification on this machine: with the daemon running *and* `OPEN_DESIGN_PORTAL` exported,
`quota.list` returns only `auto-opendesign-vela-cloud` (套餐赠送额度 · $1 · 2026-12-29 到期), and
`quota.endpoints.get` is `not_found`. 527 tests.

### Notes

- Upgrading removes a configured `opendesign-vela` provider with a loud problem entry rather than
  silently ignoring it; delete that line from `quotaProviders` if you had one.
## 0.31.2 — 2026-12-04

### Changed

- **The four headline numbers follow the pattern mature usage panels use.** OpenRouter's Activity
  overview leads with a row of equal metrics — spend, requests, token volume, cache hit rate, blended
  cost — each compact, with the token-type breakdown as its own chart rather than four more
  headline cards ([announcement](https://openrouter.ai/blog/announcements/activity-dashboard/)).
  This page now leads with **总 tokens** (hero), then 调用次数, 输出 and **缓存命中率**, and the four
  buckets are one muted line under the row: `输入 713,949,545：未缓存 6,465,641 + 缓存读
  707,483,904 + 缓存写 0`.
- **Cache hit rate became a metric instead of a footnote.** It is the number that explains why a
  huge token count is cheap, so it gets a number and a slim bar; LiteLLM presents it the same way
  ([prompt-caching alerts](https://docs.litellm.ai/blog/prompt-caching-alerts)).
- Input dropped out of the headline row: it was the same magnitude as the total, so two near-equal
  hero numbers read as a contradiction. It is the detail line now.
- The card subtitle went away — the bucket line already states the definition.

535 tests, `verify: ok`.
## 0.31.1 — 2026-12-04

### Changed

- **The Usage page opens on two cards instead of seven blocks.** Today's six numbers, the date
  picker, the collection switch and refresh now live in one card; the subscription windows are the
  second. The trend chart, the cost/provider table, the daily breakdown and the definitions moved
  into one collapsed 「数据分析」 disclosure — the same data, one click away, but the first screen
  answers the question the page exists for.
- **Auto-detection reads as a count, not a log.** "自动发现 2 家，跳过 4 个端点" stays visible; the
  per-endpoint reasons open on demand. Printed in full they were eight faint lines at the bottom
  of the quota card.
- A dead `detectionLine` builder was removed rather than left beside its replacement.

535 tests, `verify: ok`.
## 0.31.0 — 2026-12-04

### Changed

- **The 会话导出 page is gone.** The host already ships
  `@deepseek-ai/dsh-session-log-export` (`/export`: the current session as a ZIP, plus Markdown
  copy), so that page was a second implementation of a first-class feature.

### Added

- **工作区打包** replaces it: pick a workspace (roots come from session headers, so the list is
  observed rather than guessed), scan to see exactly how many files and bytes would go in and
  what is skipped, then build one ZIP and download it.
  - The archive is written **in process** (`lib/core/zip.js`) — the plugin still spawns no
    subprocess — and `unzip -t` accepts it.
  - The walk goes through the host `fs` service (`resolve`/`listDir`/`readBytes`), so the sandbox
    applies and symlinks are never followed.
  - Limits are stated and reported per reason: 32 MiB per file, 256 MiB total, 5000 files, depth
    24. Nothing is dropped silently.
  - Download is `GET /__agent-control-center/pack?token=…`, which shares the host's admission
    and the plugin's browser-auth check with `/api`.

### Fixed

- The page icon set had no `package` glyph, so a page could register an icon name that silently
  rendered as a dot; the icon exists now.

535 tests (8 new for this module), `verify: ok`.
## 0.30.2 — 2026-12-04

### Fixed

- **`Vela 账户余额 $1` read like money the user had paid.** It is not: the control plane's
  `walletBreakdown[0].kind` is `plan_grant`, and its `expiresAt` equals the plan period end
  (`2026-12-29`), so it is the `go` plan's monthly grant that lapses unused. The label now
  follows the breakdown (`套餐赠送额度` / `充值余额` / `Vela 账户余额`) and the period end is
  shown under the amount. Both facts came from the live endpoints
  (`/api/v1/wallet/balance`, `/api/v1/workspaces/{id}/billing/snapshot`), not from a guess.

538 tests, `verify: ok`.
## 0.30.1 — 2026-12-04

### Fixed

- **The oversized-log warning showed `未知` for both numbers.** The notice passed a
  formatted *string* from `fmt.num` into `fmt.bytes`, which rejects strings, so a real
  count sat next to "超过 未知（合计 未知）". Both sizes now render (`8.00 MiB`,
  `114.11 MiB`), the notice names the sessions it skipped, and it points at the setting
  that changes the outcome.
- **The 24 MiB log cap was a hardcoded constant.** It is now `usageMaxLogBytes` (default
  **128 MiB**, configurable in `cordis.yml`) with a per-deployment override in the page's
  高级设置. On this deployment the one skipped session was 31.9 MiB compressed / 105 MB of
  JSON / 46,483 events, folding in under a second — the old cap was simply too low, and
  raising it moved that session into the totals (skipped 1 → 0, today's calls 274 → 521).

### Changed

- 查询端点 became **高级设置**: one disclosure with the quota port and the log limit, one
  Save. Out-of-range values (below 1 MiB, above 4 GiB, non-numeric) are refused and write
  nothing.

538 tests, `verify: ok`.
## 0.30.0 — 2026-12-04

### Added

- **`Settings → Usage` is a first-level entry.** The page keeps its place inside the console so
  in-console links still resolve, but the number people check daily no longer needs the console first.
  The standalone section renders the page without the internal group navigation.
- **Query endpoints are editable from the page.** A deployment running LiteLLM or an OpenDesign daemon
  on a non-default port sets it in the Usage page (`quota.endpoints.get` / `.set`, stored in the
  plugin's own settings). Precedence: your setting → `OPEN_DESIGN_PORTAL` → the shipped default. Only
  http/https URLs with a host are accepted, and a refused value writes nothing.

### Changed

- **One summary card instead of six.** The six headline numbers (total, input, output, cache read,
  cache write, calls) are now a single 当日用量 card; the page drops from 16 cards to 11 in the
  settings panel width.
- **The recovery state badge follows the switch.** It used to report a fixed `PARTIAL` with the
  pre-0.22 story ("read-only, continue in the native UI"); it now reports `FULL` when automatic
  continuation is on, and a `PARTIAL` sentence that matches the actual mode. The same stale line was
  removed from the Overview module note.

### Fixed

- The endpoint editor lost its confirmation: saving refreshed the whole card, which unmounted the
  block and threw away the "saved" state. It now re-reads itself only.

535 tests, `verify: ok`.
## 0.29.3 — 2026-12-04

### Fixed

- **Usage was mis attributed to `unknown/unknown` after every restart.** The live fold learned a
  session's provider/model only from route events, and held that map in memory. A turn already in
  flight when the process restarted had no such event to learn from, so its facts were recorded as
  `unknown/unknown` and the advanced cursor stopped a replay from repairing them. On a real ledger
  this hit 1017 calls on 2026-12-03, 1466 on 12-02 and 1348 on 12-01. The ledger now remembers each
  session's last route (`routes`) and the live fold uses it, and a forked session inherits the route
  recorded in the prefix it skips. Verified on the real ledger: 3 days with unknown rows → 0.
- **A capped rebuild deleted history it never read.** `usage.recompute` rebuilt the ledger from
  scratch but reads at most `usageReplaySessions` sessions, so every day those sessions did not cover
  was silently dropped (33 days → 6 on a real deployment). Days older than the oldest fact the
  rebuild actually saw are now carried over, and the result reports `carriedDays`.
- **The preset warning said "never started" without the cause.** When a preset declares
  `package/subpath` and the installed package's `exports` map has no such subpath, the probe now says
  so and lists what the version does provide — the real cause of the `android-re` warning on this
  deployment (`@deepseek-ai/dsh-tool-subagent-control/list-agents`).

### Notes

- 531 tests, `verify: ok`. Three of the new tests were confirmed to fail against the unfixed code.
- Run `usage.recompute` while no long session is active: a live log is read as it exists at that
  moment, so an in-flight turn's tail is folded live afterwards rather than rebuilt.
## 0.29.2 — 2026-12-03

### Fixed

- **The README could not be followed.** Installation showed a `<gui-port>` placeholder, the
  卸载 line was buried in prose, the overview image link was malformed (missing its closing
  parenthesis), and the usage/quota numbers quoted an old release. Both READMEs are rewritten
  with the exact `dsh plugin` commands (install from npm, from a tarball, from a checkout,
  pinned version, upgrade, uninstall, disable-without-removing, and `why` to verify), a real
  endpoint example, and current figures.
- **Screenshots were excluded from the npm tarball**, so every image on the registry page was
  broken. `docs/assets` now ships, downscaled to 1200 px and palette-quantised (≈1.3 MB total).
- **The instruction page rendered blank.** Its three tabs became one block plus a
  `C.Disclosure`, but the call still used a bare `Disclosure` that no longer existed in the
  file, so the page threw at render. `verify` now rejects any page calling a component name
  that is neither declared locally nor a bundle global — the check was proven to fail on this
  exact regression.
- The 中断续跑 nav description still said “不会自动续跑”, which the 0.27.0 switch reversed.

### Added

- A feature tour, screenshot gallery, usage accounting table, configuration table, security
  posture and troubleshooting list in both READMEs.

527 tests, `verify: ok`.
## 0.29.1 — 2026-12-03

### Fixed

- **The sign-in card could not start a flow.** `quota.opendesign.start` withheld `deviceId` along with the
  secret, but the client needs it to poll, so every "登录 Open Design" click failed with
  `缺少参数：deviceId`. `deviceId` now travels with the response (it is already part of the activation
  URL); only `deviceSecret` stays inside the plugin process.
- The sign-in section now lives inside the 订阅额度窗口 card instead of being a separate card above it, and
  it only appears when OpenDesign is part of the deployment (an OpenDesign provider, a skip naming it, or a
  stored key), so a profile without OpenDesign is not offered a login it does not need.
- The activation URL wraps instead of clipping, because it has to be copyable when the popup is blocked.
- The heading reads `OpenDesign 账户`, which fits both the signed-out and signed-in states.

### Notes

Verified in a browser against an isolated instance: signed-out (button), awaiting (code + countdown +
wrapped URL), and signed-in (green 已登录, 退出登录, and the cloud card replacing the daemon one).
527 tests, `verify: ok`.
## 0.29.0 — 2026-12-03

### Added

- **OpenDesign sign-in, run by the plugin itself.** The panel gains a 登录 Open Design button that runs
  the official device-authorization protocol in-process: one browser jump to the approval page (the
  six-digit code is shown next to it), then the plugin polls until the account is approved and stores
  the `controlKey` through the host's credential service. No CLI, no OpenDesign instance, and the
  `deviceSecret` never leaves the plugin process.
- **Allowance windows without a local daemon.** With that key the plugin reads
  `GET /api/v1/workspaces/current` and `GET /api/v1/workspaces/{id}/billing/snapshot` directly, which
  returns the plan, the wallet balance and the 5-hour/weekly `designPlanWindows`. The daemon remains
  the fallback when no key is stored.
- **Two more window sources, taken from a documented contract**: `zenmux` (Management API: 5-hour and
  weekly rolling quotas plus PAYG balance) and `litellm` (proxy `/key/info`: a key budget window when
  `max_budget` is set, otherwise the spend figure labelled as spend, never as a balance).

### Changed

- The quota catalog now has 19 flavours, and the supported/unsupported split is written down in
  `docs/19-FEATURE-MAP.md`: the providers that only answer with browser cookies (WorkBuddy, Cursor,
  Windsurf, Kiro, Warp, Amp, Factory, Augment, JetBrains, Devin, Manus, Qwen Cloud, and OpenDesign's
  `coding-plan-usage`) are listed as out of scope with the reason.

### Notes

- 527 tests, `verify: ok`. The cloud endpoints were verified against a live key on this machine;
  ZenMux and LiteLLM are implemented from their published contracts and covered by fixtures, so their
  first real read happens after install.
## 0.28.1 — 2026-12-03

### Fixed

- **OpenDesign quota is detected again, through the provider it belongs to.** 0.25.0 stopped
  adopting a local daemon on the strength of "something listens on a port", which also removed the
  OpenDesign card. The AMR gateway a profile configures (`amr-link.open-design.ai`) has no quota
  endpoint of its own — its allowance lives in the local daemon — so the rule is now: a **configured**
  provider on that gateway triggers the daemon probe, and the daemon is adopted as that route's quota
  source (`detectSource: 'model-provider-daemon'`). Routes sharing one daemon produce a single card
  that names all of them; when the daemon is down the provider is skipped with that reason instead
  of guessed. The opt-in `quotaDetectLocalDaemon` card still exists for deployments that run the
  daemon without a provider row.

### Notes

- Verified against the running daemon on this machine: balance `$1 USD`, two windows.
- 512 tests, `verify: ok`.
## 0.28.0 — 2026-12-03

### Added

- **`diagnostics.prompt`: a prompt for a second opinion, assembled from this run.** The diagnostics
  page gains one button that turns the live probe results into text a user can paste into any AI:
  only the groups that actually failed get a heading, a clean deployment has no failure section at
  all, the question line follows the worst failing group, config lines list only values that differ
  from the shipped defaults, and the closing question asks for root cause, evidence and next
  commands. Secrets are redacted and the home prefix becomes `~`; the response reports how many
  replacements were made. The anomaly list is capped at 8 KB (a caller may ask for less), dropping
  the lowest-priority items first and saying how many it dropped.

### Changed

- **The recovery page is one switch.** Off / on, one sentence, the last pass's counts. The scan
  summary, candidate table, resume plans, policy numbers, execution buttons, audit and write tables
  are no longer rendered — the `recovery.*` methods and all nine config keys remain, and the
  startup pass and its tests still use them. 911 lines of page code became 137.
- **The instruction page is one block plus one disclosure.** The three tabs are gone: the
  AGENTS.md chain is the page, and "what this turn actually received" (session picker, rendered
  preview, file-vs-session comparison) sits behind a single collapsed block.
- **The template page says what it is for.** The subtitle is the three steps (pick → preview →
  apply), the apply hint names the target file, and the empty state explains that a template is a
  reusable AGENTS.md section.
- `C.Disclosure` is now a shared component; the usage page's private copy is gone.

### Notes

- 509 tests, `verify: ok`.
## 0.27.1 — 2026-12-02

### Fixed

- `docs/20-AUTO-CONTINUE.md` opened with a second level-one heading, so the page rendered two titles.
  The 0.27.0 note now sits under the existing heading.

## 0.27.0 — 2026-12-02

### Changed

- **The recovery page leads with one switch.** 关闭 / 只提示 / 自动继续 plus one sentence and the last
  pass's counts are the whole default view; the policy numbers, fallback strategies, run buttons,
  candidate table, resume plans, audit trail and write ledger moved behind a 高级与明细 toggle. No
  capability was removed and no config key changed — the same three modes and the same guardrails,
  just not all visible at once.

### Notes

- The engine stays as it is on purpose: distinguishing "interrupted" from "finished" needs the host's
  own evidence (synthetic `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED` results, `turn/end
  {kind:'interrupted'}`, the continuable failure codes), and auto-continuation can duplicate side
  effects, which is what the attempt/cooldown/stale/timeout budget exists to bound.
- 503 tests, `verify: ok`.
## 0.26.0 — 2026-12-02

### Added

- **Cost breakdown by token bucket, with the cache-hit rate.** Every usage answer now carries
  `breakdown` — `input` / `output` / `cacheRead` / `cacheWrite` with tokens, the rate applied and
  the amount each contributed, plus `cacheHitRate` — and the panel renders it under the spend card.
  A number that looks too low for its token count is now explainable in place: cache reads bill at
  $0.006/M against $0.30/M for uncached input, so a 97 %-hit day is cheap by design.

### Notes

- The four buckets are disjoint by the host's own contract (`TokenUsageProjection`: "The four
  buckets are disjoint"), and the DeepSeek adapter splits `prompt_tokens − cacheRead − cacheWrite`
  the same way, so a cache hit is never billed at the miss rate.
- The built-in rates match the catalog that ships inside the harness
  (`@earendil-works/pi-ai/dist/providers/data/deepseek.json`): flash 0.30 / 1.20 / 0.006,
  pro 1.32 / 3.96 / 0.044 per million. The plugin invents no numbers.
- Comparable project studied: `dsh-cost-meter` 1.9.101 (170+ model catalog, official price sync,
  cache-hit ratio, peak/off-peak reminders) — the breakdown and hit-rate display follow it.
- 503 tests, `verify: ok`.
## 0.25.1 — 2026-12-02

### Fixed

- **Cost was undercharged whenever a bucket was only partly classified.** `costOfSplit` billed the
  `peak` and `offPeak` sub-buckets and silently dropped everything else — and those sub-buckets only
  cover events folded after the split shipped, so most of a day went unbilled. On a real ledger that
  reported **$7.12** for 1.45B tokens, where the correct figure is about **$18**. The remainder is
  now priced at the peak rate, the method is reported as `partial` instead of `split`, and
  `classifiedShare` says how much of the window was split. The chip tooltip and the cost cell state
  the share.

### Notes

- The same ledger's token total was independently re-summed from today's 29 session logs (streamed,
  never materialised in memory): 1.55B tokens over 5 048 `assistant/message` events, 97.3 % of them
  cache reads. At the Flash peak rates that is ~$24.7, so the low price relative to the token count
  is a consequence of the 99 % cache hit rate, not of the parser.
- 502 tests, `verify: ok`.
## 0.25.0 — 2026-12-02

### Changed

- **Quota discovery only adopts providers the harness actually routes.** The authoritative set is
  the host's own `llm.listProviders()`; a provider that exists only in an old composition file is
  skipped with that reason instead of being queried. Local login files (`gh`, Claude, Codex,
  Gemini, Command Code) and a local design daemon are **off by default** — a `gh` login is not a
  provider this profile runs on, so its plan does not fund these sessions. Opt in with
  `quotaDetectLocalLogins` / `quotaDetectLocalDaemon`.
- **The quota card is quieter.** One badge per provider (the auto-detected label moved into the
  label tooltip), a hairline between providers, and a 4px bar whose fill is mixed into the track so
  warn/error tones stay readable in both themes.

### Added

- `docs/22-NATIVE-API.md`: which features use host services, which are deliberately self-built and
  why, and what remains a candidate.

### Notes

- 501 tests, `verify: ok`.
## 0.24.3 — 2026-12-02

### Fixed

- **The Copilot card dropped the completion allowance and mislabelled the plan.** The endpoint
  reports the completion counter as `completions` (the parser only knew `code`), so a live
  `2000/2000` allowance never rendered. `copilot_plan` is the entitlement tier, not the SKU —
  Copilot Free answers `individual` too — so the badge now reads `Copilot Free` with the SKU in a
  note, and a plan without premium requests says so instead of silently omitting the row.

### Notes

- Detection itself is unchanged and correct: the card appears because the `gh` token carries the
  `copilot` scope and `GET /copilot_internal/user` answers with real `quota_snapshots`.
- 499 tests, `verify: ok`.
## 0.24.2 — 2026-12-02

### Fixed

- **The sidebar chip no longer overflows in the collapsed rail.** The rail is 56 px wide and the
  chip was rendering a full sentence inside it; the rail form now shows only the amount
  (`$1.60`) and renders nothing when no price is available, instead of clipping text.
- **DeepSeek prices match by family, not by exact model id.** Real traffic reports
  `deepseek-v4.1-flash`, `deepseek-v4.1-flash-eco` and relay spellings such as
  `deepseek/deepseek-v4.1-flash`; the published page bills the whole Flash family at the Flash
  rate, so an exact-name table reported nearly everything as "unpriced". The built-in list now
  resolves any DeepSeek Flash or Pro id, an exact configured entry still wins over it, and
  non-DeepSeek models stay unpriced rather than guessed.

### Changed

- **The chip's peak/off-peak dot is gone.** The single-letter badge read as noise at 11 px; the
  peak state stays in the tooltip and as a labelled badge inside the Usage panel.

### Notes

- 497 tests, `verify: ok`.
## 0.24.1 — 2026-12-02

### Fixed

- **Peak and off-peak are now priced per event time, not per day.** The ledger still aggregates by
  local day, but every bucket also records `peak` and `offPeak` sub-buckets classified from the event
  timestamp, so a day that spans both windows costs exactly: peak tokens at the peak rate, off-peak
  tokens at `usageOffPeakRatio`. This is what the vendor's own billing does; the previous build
  described the split as impossible because it only kept day totals.
- Provider/model rows expose `costMethod` (`split`/`flat`) and `offPeakShare`; the panel shows the
  off-peak share under the cost, and the chip tooltip states the exact split. Legacy days written by
  an older version have no sub-buckets and stay `flat` until `usage.recompute` replays the sessions.

### Notes

- 495 tests, `verify: ok`.
## 0.24.0 — 2026-12-02

### Added

- **Window-over-window deltas, outlier flags and named price sources.** `usage.byProvider` and
  `usage.byModel` now return the previous window of the same length, percent deltas for tokens,
  calls and cost, and flag a model whose `$/M` is at least `usageOutlierFactor`× the window median
  (the usual symptom of a price entered in the wrong unit). The panel renders the delta chips,
  the outlier badge and one badge naming the price source: configuration, a local LiteLLM
  `model_prices_and_context_window.json` (`usagePriceTablePath`), or the dated built-in DeepSeek
  list (`usageBuiltinPrices`, 2026-12-02 published rates).
- **DeepSeek peak/off-peak timing.** Peak hours are the published UTC windows (01:00–04:00 and
  06:00–10:00, Monday–Friday, holidays excluded); everything else is off-peak at half the peak
  rate. `usage.today` and both usage methods return `{state, reason, nextChangeAt, offPeakRatio}`,
  configurable through `usagePeakWindows`, `usagePeakHolidays` (empty by default, labelled in the
  UI) and `usageOffPeakRatio`.
- **`usage.today` plus a left-bottom chip.** The chip registers into the host's
  `sidebar.footer.action` slot and shows `今日 1.35M tok · $0.42` (collapsed rail: `$0.42`), with
  the peak state and price source in its tooltip. It polls once a minute, hides itself when the
  ledger has nothing or the host errors, and never raises a toast.

### Changed

- **No plugin-side Host/Origin fence.** The HTTP channel no longer decides source trust: the host
  `connection` admits (or refuses) every route first, and a broken hand-off degrades to admitted
  instead of a plugin-invented 403. `allowedOrigins` is still accepted for compatibility but no
  longer refuses anything. Refusals from the host stay plain text; the plugin answers JSON.

### Notes

- Cost is an estimate: the ledger is day-keyed, so a day that spans peak and off-peak cannot be
  split exactly; the chip and panel say so.
- 493 tests, `verify: ok`.
## 0.23.0 — 2026-12-02

### Added

- **`recovery.writes`** — the accounting surface for the only operation that
  changes a Session. Every manual or automatic continuation leaves one audit row
  (`recovery.resume`, target = session id, detail = `auto kind=… strategy=…`);
  scans stay out of it. The Recovery page renders these rows in a **Recent writes**
  table, so a write can never be invisible. (0.22.0 wrote them with a temporary
  store directory and that ledger was deleted with it — this closes that gap.)
- **`recovery.resumeOnce` accepts `dryRun: true`** — runs the full classification
  and strategy selection, returns `{kind, strategy, requestId, wouldSend}`, and
  writes neither the Session nor the host; only a `recovery.resume.dryRun` audit
  row is appended. Verification of the continuation path no longer needs a real
  write to discover eligibility.

### Changed

- Recovery page: the capability card folded into the scan summary card (scan
  method, continuation API, audit state as badges); the six policy `KeyValues`
  rows became one line of chips; the two strategy switches share one row.
  Leftover dead accordion state from 0.22.0 removed.
- Recovery banner: one sentence plus three short bullets (zh + en).
- Usage page: the per-model table drops from seven columns to five — the provider
  count moved into the model cell's second line and `$ / M tokens` into the cost
  cell; summary cards use a dense two-column grid; provider table header
  abbreviates the model count column. No horizontal overflow at the 576px
  settings pane.

### Verified

- Isolated end-to-end run under a separate `DSH_HOME` (`/tmp/acc-e2e-home`, plugin
  installed with `dsh plugin --profile e2e add <tgz>`): a turn was SIGKILLed
  mid-stream, the harness restarted, the plugin classified it
  `interrupted → retry`, wrote exactly one `user/message source.kind=retry` with
  `content=[]`, the model call completed and the turn closed `{'kind':'completed'}`.
  `recovery.writes` listed the per-session row. The live home's 498 session files
  stayed untouched.
- A completed turn is not a candidate (second isolated session ended
  `{'kind':'completed'}` before the kill and was skipped).

### Notes

- A retry requestId stays idempotent per `(sessionId, lastSeq, turn, strategy)`;
  `dryRun` returns the same id the real write would use.
- 482 tests, `verify: ok`.

## 0.22.1 — 2026-12-02

### Fixed

- **The Recovery page banner still described the old continuation behaviour.** It claimed the
  action appends a new user message through `sessionController.prompt`; after 0.22.0 a failed turn
  uses the official empty resume, an interrupted turn writes an empty retry message, and queued
  input is left to the host. The banner (zh + en) now states the three paths, and the second
  bullet no longer says "no background auto-continue" while the switch exists — it explains that
  the switch is off by default and bounded when on.
- README/docs version references.

### Notes

- Found by rendering the 0.22.0 settings page: the code was right, the copy was stale.
- 479 tests, `verify: ok`.

## 0.22.0 — 2026-12-02

### Added

- **Continuation now copies the host's own retry action for crash-interrupted turns.**
  `recovery.resumeOnce` on a `turn/end{kind:'interrupted'}` session calls the official
  `sessionController.resolveAgent`, then `agent.followup` with the message shape the host builds
  for its own retry (`{role:'user', content: [], source:{kind:'retry', rpcId}}`). The session log
  therefore records an **empty retry message**, not fabricated instructions, and the model
  continues from the real transcript. Verified on a real session: the log gained
  `user/message source={kind:'retry', rpcId:'acc-retry-…'} content=[]` and a new turn started.
- **Failed turns use the official empty resume.** A session whose last step failed with one of the
  seven continuable error codes is now a candidate and is continued with
  `sessionController.prompt({content: []})` — the same path as the native “Continue generating”
  button; eligibility is read from the host's `conversationContinuation` projection (via
  `sessionProjectionCache`) and labelled when the local fold had to be used instead.
- **Queued input is never appended to.** The official restore path (`restoreInterrupted`) replays
  messages a crash left claimed but unconsumed; the plugin folds the host's inbox projection and
  marks those sessions `queued`, leaving them to the host instead of stacking another turn.
- `recovery.resumePlan` rows now carry `kind` (`failed` / `interrupted` / `queued`), `strategy`
  (`official` / `retry` / `text`), the eligibility source and pending-input counts;
  `recovery.resumeOnce` accepts `strategy` and returns it; the Recovery page shows a kind badge,
  the strategy per row, and two strategy switches (copy retry / text fallback, default off).
- New config: `autoContinueCopyRetry` (default true), `autoContinueTextFallback` (default false).

### Changed

- **Usage is documented and labelled as local-only.** `docs/21-USAGE-ANALYTICS.md` §7 was wrong to
  claim those providers have “no API”: most can report quota windows with an inference key (the
  plugin already queries 16 flavours), but per-model usage/billing reports mostly do not exist.
  The panel now states in both languages that the numbers are computed from local session logs and
  that cost is an estimate from `usagePrices`.
- `docs/01-CONTRACT.md` gained a host-interface table (typed contract vs runtime interface) for
  every continuation call; `docs/20-AUTO-CONTINUE.md` gained the verified capability matrix.

### Notes

- The host has no “breakpoint resume”: a restart closes the turn as `interrupted`, which is not in
  the continuable error set, so the official empty resume cannot serve it. The copied retry is the
  documented workaround, gated by the plugin's own guards (idle check, attempt cap, cooldown,
  audit) because it runs outside the host's eligibility gate.
- Verification on a real host classified 6 candidates (1 failure, 1 interruption, 4 subagents
  refused) and appended exactly one empty retry message per continuation; both test continuations
  then failed at the provider adapter because those sessions' recorded route no longer exists —
  an environmental error outside the continuable set, so no retry loop.
- 479 tests, `verify: ok`.

## 0.21.2 — 2026-12-01

### Docs

- **`docs/21-USAGE-ANALYTICS.md`**: where the provider/model numbers come from (the ledger is
  already keyed `day → provider → model`; the panel only re-groups it), the `usagePrices`
  contract, and what the panel deliberately does not claim (attribution gaps, alias keys,
  retries without usage, estimated-only cost).
- **Provider usage-API research** in the same document: which vendors expose usage/billing
  endpoints, which key each one needs, whether per-model grouping exists, and which have none.
  Short version: only OpenAI/Anthropic (admin keys), OpenRouter, Fireworks, LiteLLM and New-API
  can be queried remotely; xAI, Cohere, Groq, Gemini-per-key, Z.ai, MiniMax, command-code,
  opencode-go, Vela and Sub2API have no API, which is why local aggregation is the default
  rather than a fallback. Standards section names OTel GenAI token attributes (no standardized
  cost attribute), the LiteLLM spend-log record, Langfuse's usage/cost split and Fireworks'
  integer nano-USD amounts.
- README: version, module count, Usage and Restart & Resume rows refreshed; both new docs linked.

### Notes

- Documentation only; 480 tests and `verify: ok` unchanged.

## 0.21.1 — 2026-12-01

### Fixed

- **The usage stat cards rendered their value and label on one line.** The new provider/model
  card used the bare `.acc-stat` grid-child class instead of the card style the existing stat
  cells use, so "no price list / config.usagePrices is empty…" collapsed into one wrapping line.
  It now uses the shared card-plus-column layout.
- **A notify pass listed counts but no rows.** Only eligible candidates were recorded, so a pass
  that found two sessions it refused to continue showed "2 skipped" above an empty table. Notify
  now records every candidate with its state and reason, which is what makes the count
  inspectable.
- Zero counters no longer render as a green "0 continued" or a red "0 failed" badge.

### Notes

- Both found by rendering the real panel; the API responses were already correct.
- 480 tests, `verify: ok`.

## 0.21.0 — 2026-12-01

### Added

- **Automatic continuation after a restart (auto-continue P2), behind a switch that starts
  off.** The Recovery page now has a three-position switch (`off` / `notify` / `auto`) plus the
  policy it will follow. `auto` runs one pass on each host boot and on demand: it reuses the
  read-only scan, continues only crash-interrupted and idle sessions through
  `sessionController.prompt`, and stops at `autoContinueMaxPerPass` per pass with per-session
  attempts, a failure cooldown, a minimum idle age and a stable request id (a retry cannot add a
  second turn). A user-cancelled turn is never eligible, a subagent session is never eligible,
  and nothing is ever auto-approved. State lives in the plugin's own `state.json` under
  `recoveryResume` (boot id, last pass, per-session attempts/next-eligible), and every pass
  audits counts without session content. `config.autoContinue` is the deployment allow (on by
  default); the user switch is what opts in.
- **Usage by provider and by model, with optional cost.** Two new tables on the Usage page: the
  provider table keeps each provider's models inline (`└` child rows, no drill-down state) and
  a model table rolls the same window up per model across providers. Cards show spend (when
  priced), total tokens, cache-read share and the count of unpriced models. Backed by
  `usage.byProvider` / `usage.byModel`, which reuse the exact ledger reducers the daily table
  uses, so the numbers cannot diverge.
- **`usagePrices` config for cost estimation.** Per-million prices per model (optionally per
  provider) with `input` / `output` / `cacheRead` / `cacheWrite` and a currency; validated at
  load, canonicalised (cache prices default to the input price). Unpriced provider/model pairs
  are listed explicitly and excluded from the total instead of being counted as free — no price
  list is shipped with the plugin, so the panel is honest about what it does not know.

### Notes

- The auto-continue pass records what it did and why for every candidate (`ready` / `live` /
  `subagent` / `too-fresh` / `cooldown` / `attempts` / `progressed`), so a skipped session is
  inspectable rather than silently ignored.
- 480 tests (9 new auto-continue, 2 new usage rollup/cost), `verify: ok`.

## 0.20.2 — 2026-12-01

### Changed

- **The continuation candidate table fits the settings panel.** It had four columns in a
  576px pane, so the session id wrapped across lines and the action was clipped. It is now
  three columns: session (title plus a truncated id), state (badge plus `turn · seq`), action.

### Notes

- Rendering the real panel caught this; the earlier card was functional but unreadable at the
  deployment width.
- 471 tests, `verify: ok`.

## 0.20.1 — 2026-12-01

### Fixed

- **The Recovery section crashed with `PolicyBanner is not defined`.** Removing the accordion
  0.20.0 also removed the read-only policy banner that lived next to it, so the settings
  section threw at mount and the panel rendered empty. The banner is restored, and its copy now
  states the split honestly: detection stays read-only, and the new “Continue once” action is
  the one write the page can perform (confirmed, appended as a new user turn).

### Notes

- Caught by rendering the real settings panel in a browser, not by the unit tests: a missing
  client-side function is a runtime reference, invisible to the build. The page check is now
  part of this release's evidence.
- 0.20.0 is superseded; use 0.20.1.
- 471 tests, `verify: ok`.

## 0.20.0 — 2026-12-01

### Added

- **Manual continuation on the Recovery page (auto-continue P0 + P1).** The page now answers
  "which interrupted sessions could be continued from here, and why not the others", and can
  continue one on an explicit click. `recovery.resumePlan` is read-only: it reuses the scan and
  classifies every candidate as `ready` / `live` / `liveness-unknown` / `subagent` /
  `not-interrupted` / `no_api`. `recovery.resumeOnce` requires `confirm: true`, calls the host's
  `sessionController.prompt` (the same path the native UI uses: it resolves the agent from
  persistence, composes the session preset, repairs the interrupted tail, then appends a new
  user turn), derives a stable `requestId` from `sessionId + lastEventSeq + turn` so a retry is
  idempotent, maps writer/agent contention to a conflict, and audits the attempt without
  storing the prompt text. `recovery.resumeOnce` joins the compatibility write gate.
- **No more folding on the Recovery page.** Evidence, the last user message, running sessions,
  scan errors and the capability block are always visible; the accordion component was removed
  from the page. The new continuation card is flat too: capability badges, the text that will
  be sent, a candidate table with per-row state/reason and one confirm-gated action.

### Notes

- The automatic switch (config + boot sweep + attempt budget) stays the next stage (P2); the
  design and verified host facts live in `docs/20-AUTO-CONTINUE.md`.
- `sessionController.prompt` is probed at runtime; a host without it shows the candidate table
  as read-only and refuses the action with an actionable message.
- 471 tests (5 new for continuation: eligibility truth table, missing API, confirmation,
  exact request, idempotent requestId, contention mapping, caller-supplied text), `verify: ok`.

## 0.19.0 — 2026-12-01

### Added

- **Remote access page (module N): one-click Cloudflare Tunnel for this listener.** A
  deployment bound to `127.0.0.1` has no address another device can use, which is exactly why
  the host's own Remote connection panel reports it as unreachable. The new page closes that
  gap end to end: store a Cloudflare API token (or use `CLOUDFLARE_API_TOKEN`), list the zones
  it can edit, preview the exact writes for one hostname, then create or reuse the named
  tunnel, write its ingress rules, upsert the CNAME and receive the connector token plus a
  runnable command, a Docker command and a systemd unit. A verify action makes one HTTPS
  request to the public hostname and distinguishes `200/401/302` (path works) from anything
  else.
- **The plugin starts no process.** The connector stays the deployment's job: `apply` hands
  back the token and the command, so nothing a browser request triggers can execute code.
  This keeps the plugin's "no subprocess" invariant intact while still removing the runbook.
- **Honest read/write split.** `remote.status` performs no network request; `remote.preview`
  performs reads only and reports `writesNothing: true`; `remote.apply` requires
  `confirm: true`, is serialised by the plugin's cross-process lock, and appends an audit
  record with counts but never the token. `remote.apply` also joins the compatibility gate, so
  an unverified host refuses external writes.
- Config field `remoteProxy` (`http(s)` URL, default empty = use `HTTPS_PROXY`/`HTTP_PROXY`),
  validated at load. Token validation rejects short/whitespace values; the stored token lives
  in the plugin's own `state.json` (mode 600) and is never echoed.

### Notes

- Cloudflare failures are mapped to actionable copy (`1000` invalid token, `9109` missing
  permission, `10405` DNS exists, `1061` duplicate tunnel name, `1224` hostname bound
  elsewhere), and the raw message is redacted before it reaches the page.
- 466 tests (12 new in `tests/remote.test.mjs`, all through a fake Cloudflare transport), the
  new page is verified through `scripts/verify.mjs` (14 modules, 13 pages).

## 0.18.3 — 2026-12-01

### Fixed

- **The access probe resolves node's HTTP modules instead of the mounted channel.** The
  module-level `import http from 'node:http'` was shadowed by the local
  `const http = createHttp(...)` inside `apply`, so `transport.request` was called on the
  plugin channel and every probe answered `transport.request is not a function`. The imports
  are now `nodeHttp`/`nodeHttps`.

### Notes

- Live check on the `web` profile: `Host: dsh.sepic.space` + `Origin: https://dsh.sepic.space`
  probes to `401` (trusted, credential missing); `Host: dsh.sepic.space:38086` with an https
  origin stays `403`, matching curl's verdict for the same shapes.
- 454 tests, `verify: ok` (13 modules).

## 0.18.2 — 2026-12-01

### Fixed

- **The access probe now reaches the host layer with the intended `Host`.** The probe used
  `fetch`, which silently drops `Host` (a forbidden header), so it tested the loopback
  authority and reported a declared public origin as refused. It now uses `node:http`, which
  sends the probed authority: for `Host: dsh.sepic.space` + `Origin: https://dsh.sepic.space`
  the probe answers `401` (trusted, credential missing) instead of `403`, matching a real
  request to the same listener.

### Notes

- Verified against the live `web` profile: the same shapes through `curl` answer `401`, and
  the probe now agrees; an untrusted `Host:port` still answers `403`.
- 454 tests, `verify: ok` (13 modules).

## 0.18.1 — 2026-12-01

### Fixed

- **The access card's host-layer probe now returns a real verdict.** Calling the host
  `connection.admit()` from the plugin failed with `cannot get property
  "connection.authentication" without inject`, so the probe reported `Unknown` for every
  address. It now makes one loopback request through the plugin's own prefix with the probed
  `Host`/`Origin`, which is exactly the deployment's path: `403` = refused before the plugin,
  `401` = trusted but no credential, `200` = allowed. Probe requests are marked with
  `x-acc-probe: 1` and are not written to the recent-decision trail.

### Notes

- The card states the limitation honestly: a host-layer 403 happens before the plugin, so it
  never appears in the trail — the probe is how that class is reproduced on demand.
- 454 tests, `verify: ok` (13 modules).

## 0.18.0 — 2026-12-01

### Added

- **`allowedOrigins` allow-list for the plugin HTTP channel.** The fence used to compare
  `Origin` with `Host` as raw strings, so a tunnel domain, an SSH port-forward or a TLS
  terminator (default port omitted, `x-forwarded-proto` present) produced a 403 even when the
  deployment was legitimate. The fence now canonicalises the authority and accepts a declared
  pair: an `Origin` and `Host` that both resolve to a configured origin. Anything undeclared
  stays refused, `Sec-Fetch-Site: cross-site` stays refused, and a non-loopback peer stays
  refused. Config validation rejects paths, queries, credentials, non-http(s) schemes and
  more than 20 entries at load.
- **“Access allow-list and 403 diagnosis” card on the Health page.** It lists the configured
  origins, tests the current page address against both layers (`connection.admit` for the
  host, the plugin fence for this channel), and shows the recent 401/403 decisions with the
  host/origin/layer that produced them. A 401 from the probe is reported as *trusted, only a
  credential is missing*, which is the distinction that made these 403s hard to attribute.
- `health.origins` (13th method of module L) returns that evidence; the HTTP channel now keeps
  a bounded trail of 50 decisions (method, path, status, layer, host, origin, fetch site, peer).

### Notes

- Host-layer trust is owned by the deployment (`--trusted-host`, `web-runtime` `publicUrl`);
  the plugin allow-list cannot and does not widen it. The card states which layer decided.
- 454 tests, `verify: ok` (13 modules).

## 0.17.0 — 2026-12-01

### Changed

- **Settings navigation is two-tier.** At the settings-panel width the twelve pages used to
  wrap into one dense bar, so every page looked folded into the same place. The group
  (Sessions & insights / Editing & instructions / Maintenance) is now a tab row and only its
  pages appear below it: six, three and three items instead of twelve mixed together. The
  wide rail and the narrow select keep their existing behaviour.

### Notes

- Verified against the real `web` profile (demo clone) at the settings panel width: the
  group tabs switch the page row (`Sessions & insights` → 6 pages, `Maintenance` → 3), and
  the page itself still renders.

### Related host configuration (not plugin code)

Making the host's own **Remote connection** usable from another device needs the advertised
address, not a different tunnel: the Host advertises `publicUrl ?? listener origin`, and a
`--host 127.0.0.1` listener without `publicUrl` is reported as unreachable for other
devices. Setting the `web-runtime` row's `publicUrl` to the tunnel URL
(`https://dsh.sepic.space`) makes the access-address card and QR login use it; verified on a
clone profile — the panel changed from "This address cannot be used to sign in from another
device" to the public address with the token link.

## 0.16.0 — 2026-12-01

### Added

- **One start finishes the window instead of needing several restarts.** The pass reads at
  most `usageReplaySessions` (default 200) logs, so a larger window left a backlog that the
  next process start had to read. A pass now reports `backlog` and chains a follow-up pass
  (1.2 s later, at most 8, stopped on unload) that reads the next batch; already-folded logs
  are skipped by revision, so a follow-up only touches what the first pass left. `backlog`
  is persisted in the ledger meta and exposed on `source.backlog`.

### Measured on the real full profile (373 logs in window, revision map cleared first)

| phase | time | logs folded |
| --- | --- | --- |
| first answer (`pending: false`) | 80.0 s | 191 |
| chained follow-up clears the backlog | +61.2 s | +182 |
| **next process start** | **1.9 s** | 0 read (379 skipped as unchanged) |

The page answers in ~1 s with `pending` in both starts; only the first one ever reads logs.

451 tests, `verify: ok` (13 modules).

## 0.15.0 — 2026-11-30

### Added

- **Unchanged logs are skipped on the next pass.** A replay used to re-read every
  candidate session log in the window on every process start, even when nothing had
  changed. It now keeps the host's opaque persistence revision per log in the ledger meta
  (`meta.logRevisions`, the use the host documents for derived read-model caches) and skips
  any log whose revision still matches; a log that changed is read again and folded
  incrementally through the existing seq watermark. A session with no counted usage used to
  be unskippable (it has no cursor); the revision map covers it.
- `source.skippedUnchanged` reports how many logs the pass could skip.

### Measured on the real full profile (416 stored sessions, 373 in window)

| run | time to `pending: false` | logs read |
| --- | --- | --- |
| first pass after upgrade | 55.3 s | ~200 (everything) |
| second start | 70.1 s | 176 (the map was still filling) |
| third start | **12.5 s** | 4 (only logs that changed) |

The page itself answers in ~1 s with `pending` and live progress in every run, so the
remaining cost is a background pass over the logs that actually moved.

450 tests, `verify: ok` (13 modules).

## 0.14.1 — 2026-11-30

### Fixed

- **The ledger dropped its own meta on every write.** `sanitizeLedger` kept only
  `since`/`historyReplay`/`replayAt`/`replayStatus`, so `lastError` (a failed replay's
  reason) and `sinceReason` were written and silently stripped on the next read. All fields
  the read path exposes now survive the round trip, including the new oversized-log
  accounting.
- **A replay read every candidate log, including multi-hundred-megabyte ones.** The real
  corpus holds a 131 MiB session; reading it buffers hundreds of megabytes and stalls the
  pass. The replay now stops at the 24 MiB ceiling the Sessions detail page already uses,
  counts what it skipped (`partial.skippedLarge` / `skippedBytes` / `maxBytes` with a
  reason) and the Usage page shows a warning, so the totals are never silently low.
  `sessionPersistence.list()` supplies the sizes before any read; without that capability
  nothing is skipped and only the runtime cost changes.

### Measured on the real full profile

First pass over 200 sessions: **~30 s** total (page answers in ~1 s with `pending` and live
progress). The 24 MiB guard did not trigger on this corpus — no candidate in the window was
that large — but the 131 MiB session exists and would have been read without it.

## 0.14.0 — 2026-11-30

Found by running the plugin inside a clone of the real `web` profile (19 bundles, 259 plugin
rows, 437 sessions) and reading what it actually answered.

### Fixed

- **`health.plugins` reported normal composition as anomalies.** Any module loaded by two
  entries was flagged `duplicate-module`, and every read-only row was flagged
  `unaddressable` — 5 anomalies on the small profile and 8 on the full one, all false. The
  page now reports only conditions that break loading (`missing-module`, `duplicate-entry`),
  lists shared modules informationally (`shared` / `sharedTotal`), counts read-only rows
  (`readOnlyCount`), and `health.summary` carries the shared count.
- **The first usage pass blocked the first page load.** A cold replay over 200 sessions took
  5–25 s and `usage.overview` / `usage.summary` awaited all of it. They now wait at most
  750 ms, answer `pending: true` with `replay.progress` (`scanned`/`total`), and keep the
  replay running in the background; the Usage page shows "scanned n/N" and re-reads every
  2 s, the Overview tile shows the same progress and re-reads itself. An explicit
  `refresh: true` still waits for a full pass.
- **A transient filesystem failure could leave `templates` PARTIAL forever.** The probe was
  a synchronous read of the snapshot taken at init. It now re-reads the package directory
  on every probe, and both the directory listing and the file reads retry once on
  `EMFILE`/`ENFILE`/`EAGAIN` — this was the intermittent `templates: PARTIAL` full-suite
  failure.
- **A replay outliving its host wrote into a directory being removed.** The replay stops at
  the next candidate once the module is disposed, and the test harness retries temp-home
  removal instead of failing on the racing `rmdir`.
- Replay reads use a pool of 2. Measured on the real corpus: 4 concurrent readers were
  *slower* than 1 because parsing multi-megabyte logs on 4 cores thrashes; 2 keeps the fold
  deterministic and the CPU fed.

### Verified

448 tests, `verify: ok` (13 modules); three consecutive full-suite runs green. On the full
profile: `usage.summary` answers in ~0.9–1.1 s with `pending` and live progress instead of
blocking; `health.plugins` reports 0 anomalies, 3 shared modules and 18 read-only rows;
12 pages render with 0 console errors.

## 0.13.0 — 2026-11-30

Two DSH processes on one machine share the plugin's storage directory. Every write the
plugin makes was serialised by an in-process promise chain only, so the GUI and a
headless instance could read the same document, merge it, and both write — the later
writer silently winning. Found by probing two running instances against the same
`$DSH_HOME/dsh-agent-control-center`.

### Added

- **Cross-process storage lock** (`lib/core/lockfile.js`): one lock file per section,
  created with `open(..., 'wx')` (atomic), bounded wait with jittered retries, a
  `storage_busy` refusal instead of writing blind, stale-lock reclaim for a crashed
  holder, and release on both success and failure. `store.withLock()` now takes it, which
  covers state, the usage ledger, audit rotation, backups, templates and the per-target
  `agents.<path>` save pipeline — including re-entrant calls, which the lock module
  detects per async context.
- `lockTimeoutMs` / `lockStaleMs` store options (defaults 5 s / 15 s) so a test or a
  slow deployment can change the budget.

### Verified

- Deterministic: two store instances on one root run 20 concurrent read-modify-writes and
  all 20 increments survive; six lock cases (waiting, stale reclaim, busy refusal,
  re-entrancy, both writers kept, no lock file left behind).
- Live, two DSH processes on ports 38080/38081 sharing one storage root: 12 concurrent
  template creates → 12 stored, both instances list all 12, none missing, `locks/` empty
  afterwards.
- Full suite and `verify: ok` below; the release ships both the fix and the probe result.

## 0.12.0 — 2026-11-30

The remaining core P2s from the audit, each with the behavioural test that pins it.

### Fixed

- **`store.audit` is one transaction.** `stat → rotate → append` now runs inside the
  `audit` lock, so two concurrent requests cannot rotate away each other's record.
  Test: ten concurrent appends against a full log, every record present in one of the
  two generations.
- **`http` refuses an oversized body at the cap instead of draining it.** A 64 MiB
  upload used to be read to the end (125 ms) before the 413; now the cap is answered at
  the crossing point with `Connection: close`, and only a bounded 4 MiB is drained so a
  client still uploading receives the status instead of a reset. The old
  “drain so keep-alive survives” contract is retired with its test.
- **A body that stops arriving gets `408`.** It used to be `request.destroy()`ed with no
  response at all; the timeout now answers before closing.
- **`cache` in-flight factories have a deadline** (30 s, `factoryTimeoutMs` for tests): a
  factory that never settles used to pin its key forever and every later caller awaited a
  promise nobody would complete. After the deadline the key is released, the error is
  counted, and the next caller runs its own factory.
- **Template create/update/delete/import hold one lock across read-modify-write.** The
  existence check and the `createdAt` merge used to happen outside the lock, so two
  writers could silently lose each other; the writers are split into a locking entry
  point and an unlocked core to keep a single acquisition.
- **`credentialsPath` is bounded**: it must be an absolute path, and a host secret
  store (`$DSH_HOME/.credentials*`, `llm.env`, `.npmrc`, `.workbuddy/`) is refused with
  that reason instead of being read and sent to the provider. `~/.claude/.credentials.json`
  stays readable — that is a provider login, not a host secret.
- **`sessions.detail` states its scan budget.** A log past the cap answers with
  projection-based statistics, an explicit “not read” reason and a caveat, and never
  performs the full read (asserted through a call counter).

### Verified

438 tests (was 434), `verify: ok` (13 modules), and the HTTP body-cap contract now
covered from both sides (accepted at exactly 1 MiB, refused above it with a closed
connection and a usable server afterwards).

## 0.11.0 — 2026-11-30

The quota panel no longer asks you to copy keys it could already see, and the core
fence/audit bugs found by the audit are fixed.

### Added

- **Quota auto-detection** (`quotaAutoDetect`, default on). The module reads the
  active profile's model providers (`baseURL` + `apiKeyEnv` only), maps the endpoint to a
  flavour, and resolves the key through the host's own `credentials.resolve(ref)` — the
  credential file is never read by this plugin and the value never reaches a response.
  - Unknown relays are **fingerprinted**: `GET /v1/usage` (Sub2API payload) or
    `GET /api/user/self` (New-API payload); a relay that matches neither is refused with
    the reason instead of guessed.
  - Local logins (Claude / Codex / Gemini / `gh` / Command Code) and a running local
    OpenDesign daemon are adopted without any configuration.
  - Detected providers carry an “Auto-detected” badge; the block footnotes how many were
    found and every endpoint that was skipped, with its reason.
  - Detection is cached with the quota TTL and bypassed by `force`; `quotaAutoDetect:false`
    restores the explicit-only behaviour and sends nothing.
  - Live on this host: OpenCode Go (rolling 62 %, weekly 24 %, monthly 62 %), GitHub
    Copilot (gh login), OpenDesign (plan `go`, $1, 5h 25 %, weekly 68 %); `zen` and the AMR
    gateway are skipped with explicit reasons.
- `lib/core/quota-detect.js`: the provider classifier, the composition reader and the
  fingerprint table, with the mapping rules documented next to the code.

### Fixed

- **`paths` rejected every subtree whose root is a symlink** (this checkout lives behind
  one): roots are now resolved to their real path, while a symlink *inside* a root still
  cannot escape it.
- **Audit rotation erased the trail**: it now keeps the previous generation as
  `audit.jsonl.1`, with a regression test that seeds a full file.
- **`quotaProviders[].baseUrl` accepted any scheme** although a credential is sent to it;
  only absolute `http(s)` URLs with a host are allowed now.
- A bundled-template read that fails with a transient descriptor exhaustion is retried
  once instead of reporting “this deployment has no templates” (this was the source of the
  intermittent `templates: PARTIAL` in parallel test runs: 3 consecutive full runs green).
- Quota detection no longer infers a flavour from a reference name when the provider uses
  a custom relay host — that guess sent a `ZEN_API_KEY` to OpenCode's endpoint.

### Verified

436 tests (was 426), `verify: ok`, three consecutive full runs green. Live auto-detection
on `accverify` with the real provider list, and a headless-Chrome render showing the
“Auto-detected” badges plus the skipped-endpoint line with reasons.

## 0.10.3 — 2026-11-30

### Fixed

- The Sessions **Refresh** button now asks the server for a fresh read
  (`refresh: true`) instead of silently serving the two-second corpus snapshot; paging
  keeps using the snapshot so "load more" stays instant.
- `cacheTtlMs.sessions` is configurable (the key set was missing it, so only the
  numeric form reached the module).

## 0.10.2 — 2026-11-30

### Performance

- Sessions activation also warms the full-text capability probe, so the first page load
  no longer pays the search backend's cold call. Fail-soft: an absent service is not
  probed (that would cache "not supported" for the probe lifetime), and a failed warm-up
  leaves the cache cold.

## 0.10.1 — 2026-11-30

### Performance

- **Sessions list**: the corpus listing and the persistence facts now have separate
  bounded TTLs, so a repeat listing usually pays one store scan instead of two; the
  title index is served from `sessionProjectionCache.cachedSnapshot(header, ['title',
  'sessionListMetadata'])`, and background folding only runs when coverage is below the
  measured useful threshold (folding a nearly-covered corpus read 76 logs and gained no
  titles). Archive state, pins, workspace membership and live Agent status stay fresh,
  and every response reports `cached` / `cacheAgeMs`. Measured cold 2593 ms → 62 ms,
  warm 200–490 ms → 29 ms on a 407-session corpus.

### Notes

- No behavior change in the fields a caller sees: the same rows, the same `null` for a
  title that is not known yet, the same truncation reporting.

## 0.10.0 — 2026-11-30

A hard look at performance and latent bugs, plus three more quota providers — including
OpenDesign itself, which needed no credentials at all.

### Added

- **`opendesign-vela`**: reads the local OpenDesign daemon (portal
  `GET /api/mcp/install-info` → dynamic daemon port → `status`, `workspace/directory`,
  `workspace/billing?scope=workspace`). Shows the Vela plan, `balanceUsd` and the
  `designPlanWindows` 5-hour/weekly credit windows. **No credential**: it is a read-only
  local daemon, and a configured egress proxy is skipped for loopback targets.
- **`sub2api`**: `GET {base}/v1/usage` returns the wallet, the key quota and independent
  `5h`/`1d`/`7d` windows in one request; shared-group daily/weekly/monthly USD caps are
  shown when the group sets them (a `null` cap is skipped, never shown as 0).
- **`new-api`**: the New-API / One-API / OneHub / DoneHub / Veloera family wallet from
  `GET {base}/api/user/self`, dividing `quota`/`used_quota` by the site's
  `quota_per_unit` and keeping native units when the site bills in another display type.
- `quota.catalog` now lists 16 flavours.
- `connectOptionsFor` / `connectViaProxy` exported so the tunnel request line is testable.

### Fixed

- **`quotaProxy` never worked.** The CONNECT request was sent as `CONNECT ignored HTTP/1.1`
  (a placeholder path) and a later refactor left a dangling `void headers` reference that
  threw before the request was even written. Every https probe failed once a proxy was
  configured. The tunnel now sends the authority form, disables the default agent so
  `createConnection` is honoured, releases its socket, and is covered by an end-to-end
  test that tunnels a real TLS request through a local CONNECT proxy.
- **A configured proxy was ignored for `http://` targets** (absolute-URI form now used) and
  a proxy set for one scheme was silently skipped for the other.
- **`registry.refresh()` washed BLOCKED modules into FULL**: a module whose `init()` or
  `probe()` threw was re-derived from `requires` alone on the next `/health` poll, so its
  methods were dispatched again. `BLOCKED` is now sticky with its reason, and an async
  `probe()` is awaited instead of being stored as the verdict.
- **Audit rotation erased the whole trail**: passing the 4 MiB cap truncated
  `audit.jsonl` to zero. It now rotates to `audit.jsonl.1`, keeping the previous
  generation (regression test seeds a full file and checks both generations).
- The usage block's Refresh button re-read the 300-second cache, so it looked dead;
  it now forces a fresh probe.
- The quota probe cache is keyed by id + endpoint + credential path, so editing a
  provider takes effect immediately instead of after the TTL, and at most four providers
  are probed at once.

### Performance

- **Tools history (cold)**: a single `tools.list` used to re-read the whole session list
  for every session via `readSession`. It now uses `sessionQuery.observeSession` (one
  stat + one decode, no corpus listing, no double deep clone, no replay validation),
  reads two sessions at a time, and folds in corpus order. Lab A/B on 407 real sessions:
  **~5.2 s → ~1.5 s** with identical per-tool numbers.
- **Restart & Resume**: same reader switch plus 6-way batched reads;
  `recovery.scan` **~18 s → ~2–3.7 s**, `recovery.summary` first call **4.6 s → 0.2 s**
  via a bounded seed cache. `analyse()` was untouched.
- **Sessions**: cold list path and sort key precomputation (see the module's own notes).

### Tests

424 passing (was 395), `verify: ok` with 13 modules. New coverage: CONNECT tunnel
end to end, proxy fallback and `Content-Length`, 16 provider mappings, OpenDesign
composite flow (ok + signed-out), audit rotation, and the perf regressions above.

## 0.9.0 — 2026-11-30

Three providers was too few. The quota layer is now a catalog of **thirteen**, built
from the endpoints working DSH plugins and first-party clients actually call, and the
Usage block renders balances as well as windows.

### Added

- **13 provider flavours** (each entry in `lib/core/quota.js` names its source):
  - Coding subscriptions: `anthropic-oauth`, `codex-chatgpt`, `zai-coding-plan`,
    `command-code` (credits + 5h/weekly windows), `opencode-go` (rolling/weekly/monthly),
    `minimax-coding-plan` (remaining → used), `gemini-code-assist` (Cloud Code POST,
    grouped by model family), `github-copilot` (`quota_snapshots`, unlimited tiers).
  - Balances: `openrouter` (total − used), `deepseek` (granted/topped-up split),
    `moonshot` (voucher/cash split), `xai` (remaining/spent/granted),
    `xiaomi-mimo` (balance or token-plan quota).
- `quota.catalog` returns the supported flavours with their credential sources, so the
  page never hardcodes a vendor list.
- Balance rendering: a provider whose endpoint reports money/credits shows the amount,
  currency and used-of-limit, alongside the window gauges.
- Credential resolution per flavour: explicit `apiKey` → `apiKeyEnv` → the flavour's own
  environment variables → `credentialsPath` (JSON or `gh` YAML) → its documented login
  files (`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`,
  `~/.config/gh/hosts.yml`, `~/.commandcode/auth.json`).
- POST support in the outbound helper (Cloud Code is POST-only).
- Tests: `tests/quota.test.mjs` now has 20 cases and drives a local HTTP server for every
  flavour — URL, method, auth header, response mapping, 401/429/500, negative cache,
  credential parsing, config validation.

### Changed

- `quotaProviders[].flavor` accepts the thirteen names above; an unknown flavour, an
  unknown field or a duplicate id still fails at load.
- Only the `opencode-go` entry requires an explicit key (it has no login file); every
  other flavour can resolve a credential on its own or degrade to `unauthenticated` with
  the exact paths it looked for.

### Verified

- 395 tests green; `verify: ok` with 13 modules.
- Live on `accverify` / DSH 0.2.3-alpha.3 against a mock that answers all ten configured
  providers: **10/10 ok**, 0 credential leaks, browser block rendered every provider with
  0 console errors (Claude 37/67 %, Command Code 20/25 % + 27.5 credits, OpenCode
  42.5/12/3 %, Copilot 25 % + unlimited chat, Gemini Pro 60 %, Z.ai 42/13 %,
  OpenRouter $15.75, DeepSeek ¥12.3, Moonshot ¥88.5, xAI $7.5).

## 0.8.0 — 2026-11-30

The Usage page could tell you how many tokens you burned, never how much of your
subscription was left. That number only exists at the provider, so this release adds
an opt-in probe for the three plans people actually run — and keeps the "offline by
default" promise intact: with no provider configured, the plugin still sends nothing.

### Added

- **Subscription windows block on the Usage page** (module `quota`, `quota.list` /
  `quota.summary`): the plan's own rolling windows with used %, reset countdown and
  plan name, separate from the local token ledger.
- **Three adapters, copied from first-party clients and maintained peers** (all
  undocumented):
  - Anthropic `GET /api/oauth/usage` — `five_hour` / `seven_day` / per-model buckets,
    `utilization` + `resets_at`; token from `~/.claude/.credentials.json`.
  - OpenAI Codex `GET {base}/wham/usage` (or `/api/codex/usage` for API-path bases) —
    `plan_type`, `rate_limit.*_window.{used_percent,limit_window_seconds,reset_after_seconds}`,
    `additional_rate_limits`; token from `~/.codex/auth.json`.
  - Zhipu / Z.ai `GET /api/monitor/usage/quota/limit` — `data.limits[]` with
    `percentage`/`currentValue`/`remaining`/`nextResetTime`, window code `unit=3,number=5`
    → 5 h and `unit=6,number=1` → weekly; key from config or an env var.
- Config: `quotaProviders` (validated entries), `quotaCacheSeconds` (0–3600, default
  300), `quotaProxy`. Typos fail at load; unknown fields and flavours are rejected.
- Caching with single-flight and **negative caching** honouring `Retry-After` (capped
  at 300 s), so a 60-second dashboard refresh cannot hammer an endpoint the first-party
  client also uses.
- Honest failure states: `unauthenticated`, `rate_limited`, `not_found`,
  `provider_error`, `invalid_response`, `unreachable` — rendered as status badges with
  a reason, never as 0 %.
- Tests: `tests/quota.test.mjs` (13 cases: mapping for all three providers, path-style
  switch, 401/429/timeout/size limits, cache and negative cache, credential parsing,
  config validation, token-never-leaks).

### Changed

- README and SECURITY now state the network posture precisely: one exception to "no
  network", opt-in, one GET per configured provider, credential only in the request
  header, never refreshed or written back.

### Verified

- 375 → **388 tests** green; `verify: ok` with 13 modules.
- Live on `accverify` / DSH 0.2.3-alpha.3 against a local mock endpoint: `quota.list`
  returned `five_hour 37 %`, `seven_day 67 %`, `seven_day_sonnet 21 %`, window
  durations 18000 / 604800 s; the Codex provider without a credential file answered
  `unauthenticated` **without sending a request**; the fake token never appeared in
  the response; the browser rendered the block (title, providers, percentages,
  countdown, "Not signed in", rate-limit footnote) with 0 console errors.

## 0.7.1 — 2026-11-29

Patch release: the interaction regression assumed the editor holds a large file.

### Fixed

- `scripts/interaction-regression.py` asserted the AGENTS.md editor holds more than
  100 characters. That was true while the page opened the harness checkout's
  instruction file, but 0.7.0 binds the workspace updated most recently — a scratch
  workspace holds a 58-byte fixture, so the assertion failed on a healthy page.
  The assertion now only rejects an empty editor. Suite: **30/30** on 0.7.0.

## 0.7.0 — 2026-11-29

The settings pages used to pick their working directory by enumeration order, so a
page opened while working in project X could show — and write to — project Y's
instruction file. This release binds them to the workspace the user touched last,
and finishes the browser write-path regression.

### Fixed

- **Default workspace = the most recently updated session** (`updatedAt`, live
  sessions winning a tie). `agents.summary` and every method that resolves the
  working directory now report that workspace; the previous behaviour took the
  first enumerated session, which made the AGENTS.md page target another project
  and allowed a save to land there. New unit test
  `agents.summary: a settings page targets the workspace updated most recently`.
- Consequence for verification: with the fixture session active, the AGENTS.md page
  now opens `/tmp/acc-e2e-project/AGENTS.md` instead of the harness checkout's file.

### Added

- `scripts/ui-write-regression.py` — the **browser** write path: editor holds the
  target bytes, Save disabled pristine / enabled after an edit, the save asks for
  confirmation in the host modal, the disk grows by exactly the marker, a backup
  appears, restore returns the original bytes. **11/11**.
- `scripts/template-regression.py` — `templates.preview` → `templates.apply` →
  rendered bytes on disk (`nextHash`/`nextBytes`) → backup → restore. **8/8**.
- `docs/17-WRITE-PATH-E2E.md` — the full write-path matrix and why it was untestable
  before: a `settings.section` page receives only `{ id, close }`, and the only
  writable workspace held this session's own instruction file. The fix is a scratch
  workspace created through the host's in-page directory picker (`Add workspace` →
  `Edit path`).

### Verified

- 375 tests green; `verify: ok`.
- Real host 0.2.3-alpha.3: API write E2E 11/11, browser UI write E2E 11/11, template
  apply E2E 8/8, page interaction regression 30/30.
- Fixture file restored byte-identically after every run (58 bytes,
  sha256 `865d50f3…`).

## 0.6.2 — 2026-11-29

Patch release: the interaction regression now covers the AGENTS.md editor's write
state machine, and the write-path docs record where browser coverage stops.

### Added

- `scripts/interaction-regression.py` asserts the editor flow for the project
  instruction file: the editor binds that file's raw text (17,849 chars for the
  17,855-byte file), **Save is disabled while pristine**, **enabled after an edit**,
  **Revert restores the text and disables Save again**. These assertions never
  write to disk, so the script stays safe to run repeatedly. Suite result: **30/30**.
- `docs/15-WRITE-REGRESSION.md` gained a section on the two browser-save attempts:
  what they proved (the editor does show the raw file once the project row is
  selected) and why they were abandoned (the only writable session cwd holds the
  session's own instruction file, so a save re-delivers ~10 KB of instructions and
  can leave test markers behind).

### Fixed

- `docs/15-WRITE-REGRESSION.md` no longer claims the UI write path is merely
  "not yet attempted"; it states exactly which part is covered and which is not.
## 0.6.1 — 2026-11-29

Patch release: 0.6.0 shipped a regression script that could not run.

### Fixed

- `scripts/interaction-regression.py` was missing its `from playwright.sync_api import sync_playwright` line, so it failed with `NameError` before opening a browser. The script now runs end to end: **24/24 assertions** on 0.2.3-alpha.3 with the released client.

## 0.6.0 — 2026-11-29

Two things the 0.5.0 report called out as still open: the Tools page first paint, and
proof that the write path actually writes correctly.

### Changed

- **Tools first paint: 5.5 s → 90 ms.** The page now sends two parallel requests
  instead of one: a registry-only `tools.list({includeHistory:false})` that paints
  the list as soon as it arrives (~150 ms server-side), and the history-bearing
  request whose result swaps in when it is ready (~4 s on 357 sessions). Until it
  arrives the page says the call history is still loading instead of holding the
  whole page. Measured with a MutationObserver (grid appeared 90 ms after the nav
  click; history filled at 3,970 ms).
- A registry-only read must not touch sessions at all: new unit test asserts `listSessions`
  throws and `readSession` is never called on that path.

### Added

- `scripts/interaction-regression.py` — the 12-page interaction regression as a
  repeatable script (`--token` / `--base` / `--out`), asserting one or two real
  interactions per page (24 assertions).
- `scripts/write-regression.py` — the write-path end-to-end regression: save →
  on-disk bytes → backup → stale-hash refusal → restore → exact original bytes.
  It refuses to run on a missing file, so it can never create an instruction file.
- `docs/15-WRITE-REGRESSION.md` and `docs/16-TOOLS-FIRST-PAINT.md` record what was
  measured, including the part that is **not** covered yet (browser-driven writes).

### Verified

- 374 behaviour tests green; `verify: ok`.
- Write E2E **11/11** on `0.2.3-alpha.3`: 17,855-byte instruction file saved,
  backed up, restored byte-identically (sha256 `4c5ad6e8…`), stale-hash write refused
  with "disk not overwritten", repo left clean.
- Tools first paint 90 ms (was 4–5.5 s), history fills without blocking, 0 console
  errors.

## 0.5.0 — 2026-11-29

Closes the last gap in the v0.4 objective: the health module can now compare what
a profile declares with what the Loader is actually running.

### Added

- **`health.drift()`** — declared-vs-running comparison built only from host
  services: `pluginManager.listPlugins()` (enablement, fiber phase, startup
  diagnostics), `configEditor.entries()` (which rows this profile's patch owns),
  and `pluginManager.listBundles()` (bundles the profile asks for but the
  installation cannot provide). Bundle inspection is opt-in (`includeBundles: true`)
  because it walks every install location and costs seconds; the page turns it into
  an explicit button.
  * The patch file itself is never parsed: it may contain plugin secrets and the
    read fence refuses it. The response states that instead of implying YAML was
    read.
  * `include:` entry-id prefixes are normalized before comparing with profile ids,
    so a row is not reported as drift merely because the Loader and the patch name
    it differently.
  * Rows provided by a bundle or by the installation itself are counted
    (`inProfileRows`) and explained in a note — they are normal, not drift.
  * Drift kinds: `enabled-not-running`, `disabled-but-running`, `startup-failed`
    (the only one that ranks `error`), `declared-not-installed`.
- **Health page drift block** with four tiles (plugin rows / addressable /
  profile-owned / drift items), per-drift kind + detail + suggested action, a
  bundle-check trigger, and the mandatory "the patch file is not parsed" note.
- `health.summary()` folds the drift counts in and ranks a failed plugin above
  every warning.

### Live findings on the acceptance profile

225 plugin rows, 222 owned by the profile patch, 3 provided by bundles/installation;
with the bundle check enabled, two real drifts: `@deepseek-ai/dsh-subagent-claude-code`
and `@deepseek-ai/dsh-subagent-codex` are declared in the profile while the
installation reports `availability: missing`.

### Tests

- 373 behaviour tests (365 → 373): eight for drift (clean profile, three drift
  kinds, bundle accounting, `include:` normalization, missing services, throwing
  manager). All green.

## 0.4.1 — 2026-11-29

Compatibility release: DSH moved to `0.2.3-alpha.3` and renamed two host APIs the
plugin reads. Both are adapted, and that version is now a measured baseline.

### Fixed

- **Tools registry rename**: 0.2.3 replaced `tools.definitions(scope)` /
  `tools.schemas(scope)` with `getAll(scope)` / `get(name, scope)`. Module B (Tools)
  and module E (Agent info) read the registry through `lib/core/tools-view.js`, and
  the capability table accepts either complete method family, so `tools` is FULL on
  both hosts instead of BLOCKED on the new one. `schemas()` disappearing now only
  degrades the model-projection diagnostic.
- **Connection admission rename**: 0.2.2 exposed `connection.requestRejection()`;
  0.2.3 exposes `connection.admit()`, answering `{ rejection }` or `{ peer }`.
  `lib/core/http.js` reads both, and `connection` counts as present under either.
- **`tools.detail` on scoped tools**: a name registered only in an Agent or preset
  view used to report "the registry has no such name" while the same row said
  registered + visible. The definition is now read from the scoped view and
  `schemaSource`/`definitionAvailable` state where it came from.
- **Escape closed the Settings dialog**: pressing Escape while a tool row was
  expanded (or while the search box held focus) closed the whole panel. The page
  now consumes the Escape gesture in a window-capture listener, collapses the row
  or clears the query, and leaves the dialog open.
- `MAX_TESTED` compared versions before the version parser was initialised; it now
  computes after `compareVersions`, which the second `TESTED` entry exposed.

### Changed

- `TESTED` now lists `0.2.2-rc.5` and `0.2.3-alpha.3`; `evaluate()` reports
  `level: full`, `tested: true` on the new host (21/21 capabilities present,
  12 modules: 11 FULL + `recovery` PARTIAL by design).
- Tools history folds are shared between `summary` / `list` / `detail` with a
  60-second memo (`refresh: true` forces a re-read, `history.cached` reports
  freshness). Repeat reads of the Tools page drop from ~5.4 s to milliseconds.

### Tests

- 365 behaviour tests (361 → 365); live acceptance on `0.2.3-alpha.3`: 19/19
  browser checks, 0 console errors, 12 pages.

## 0.4.0 — 2026-11-29

Verified against DSH `0.2.2-rc.5` on an isolated profile. This release makes the
plugin's own installation auditable and records instruction size over time.

### Added

- **Plugin health (module L, page 12)**: four read-only facts in one verdict.
  *Plugins* from `pluginManager.listPlugins()` with `readOnlyReason` anomalies;
  *settings namespaces* from `settings.describe({redactSecrets:true})` projected
  to metadata only (`ns`/`revision`/`autoGenerate`/`secretKeys`) plus a
  `redactionVerified` flag; *section inventory* from a static scan of installed
  client bundles (`settings.section` + neighbouring `id`/`order` literals, sub-slots
  excluded) with duplicate-id conflicts and a documented-scan limitation; and the
  live compatibility verdict from `core.compatibility`.
  Measured live: 206 plugin rows (5 unaddressable build-ins), 22 namespaces,
  0 section conflicts, compat `full` @ 0.2.2-rc.5.
- **Instruction trend**: `instruction.trend({days})` groups size samples by local
  day (10-minute throttle per directory, 500-sample cap, 180-day retention) and
  reports delta, per-day max and over-budget days. Samples are written to the plugin
  state document; no instruction content is ever recorded.
- `health.sections().own` reports this plugin's own section id (source
  `plugin-constant`, `scanned:false` when its linked checkout sits outside the
  read fence), so a second package claiming the same id becomes a conflict instead
  of being invisible.

### Changed

- `store.updateState` now keeps the draft a `void` mutator edited. The mutator type
  documented both forms, but the clone was discarded, silently losing writes.
- The read fence admits `$DSH_HOME/profiles/<name>/node_modules/**` (plugin code the
  section scan needs) and directory traversal of `profiles`/`profiles/<name>`; profile
  files (`.npmrc`, `cordis.patch.yml`, …) stay refused.
- `core.compatibility` is exposed to modules so `health.compat` reports the live
  verdict instead of re-evaluating from an unknown version.
- Contract tests, the verify table and the health aggregate expect **12 modules**;
  the module-settle budget in tests grew from 4 s to 15 s (the contract is "settles",
  not "settles in four seconds").

### Tests

- 361 behaviour tests (332 → 361): 26 for plugin health, 2 for instruction trend,
  1 for the fence exception. All green.

## 0.3.1 — 2026-11-29

Patch release: brings the published artifact in line with the repository (0.3.0
shipped before the acceptance notes, module design docs and one label polish
landed).

### Changed

- Instruction preview labels read as `Files: {count}` / `Preview sections: {count}`
  / `Sessions loaded: {count}` instead of the longer "共 … 个…" phrasing.

## 0.3.0 — 2026-11-29

Verified against DSH `0.2.2-rc.5` on an isolated profile. This release answers the
question the 0.2.x pages could not: *what does the model actually receive?*

### Added

- **Instruction preview (module J, page 11)**: two read-only views.
  *By files* reassembles the exact host format (`<system-reminder>` frame,
  per-chain byte budget, `omitted`/`truncated` markers, compact-intro fallback)
  and reports whether the result is byte-exact (`exact`). *By session* replays a
  real session log and returns the `agent-instructions` blocks the host wrote,
  verbatim, with `seq`/time/`baseline` flags — no reconstruction, no guessing.
  A **compare** view shows the byte delta and explains it (files changed after the
  baseline, truncation, or a different budget).
- **Session export (module K, page 12)**: read-only Markdown or JSON export of one
  session's timeline inside a byte budget (256 KiB default, 1 MiB hard cap).
  Events are appended one at a time and the export stops *before* an event that
  would overflow, so a truncated export never contains half an event
  (`truncated` + `omittedEvents` state the cut). Tool results keep their error
  flag and a bounded preview; usage comes from the host's own counters. Fences
  inside message text are escaped. Nothing is deleted, archived, or uploaded.
- **`agents.render`**: module A now exposes the host-format instruction text it
  already knew how to compose, so the preview does not re-implement discovery or
  budget logic.
- **Navigation groups**: the settings nav is grouped into *Sessions & insights* →
  *Editing & instructions* → *Maintenance* (insight first so the landing page
  stays first). Wide layout shows group headings, the mid tab bar shows group
  separators, and the narrow `<select>` uses `optgroup`. Every page declares its
  group explicitly; order-based inference remains as a fallback.

### Changed

- Contract tests, the verify module table and the health payload now expect
  **11 modules** instead of 9.
- `probe()` for the two new modules returns an empty `detail` on FULL, matching
  the documented rule that a healthy module carries no explanation.
- Two page icons (`file-text`, `download`) were added to the icon table; unknown
  names still fall back to the dot glyph.

### Tests

- 332 behaviour tests (309 → 332): 12 for instruction preview, 11 for session
  export, plus the updated contract/registry expectations. All green.

## 0.2.0 — 2026-11-29

Verified against DSH `0.2.2-rc.5`. Everything below was exercised on an isolated
`accverify` profile; the numbers in the acceptance report come from that run.

### Added

- **Read-through cache** for the three expensive read-only views: `tools.list`
  (~5.5 s -> ~0.07 s on a hit), `diagnostics.run` (seconds -> ~14 ms), and
  `recovery.scan` (seconds -> ~8 ms). Same-key concurrency shares one scan,
  errors are never cached, `refresh: true` bypasses, `cacheTtlMs` tunes the TTL
  (null = module defaults, number = all, object = one module, 0 = off), and each
  module warms up after activation without blocking it.
- **Compatibility layer** (`lib/core/compat.js`): version detection from
  `profileContext`/argv/`DSH_INSTALL_DIR`, semver comparison, a capability ->
  module requirement matrix, and a verdict exposed as `compat` in `/health`
  (`full|degraded|unsupported`, `tested`, `readOnly`, per-module reasons). Host
  write methods are refused with 403 while the verdict is read-only, so an
  untested host version cannot corrupt host files; plugin-owned storage keeps
  working.
- **Refusals are audited**: a denied request now appends `http.rejected` to the
  plugin audit log instead of leaving no trail.
- **Documentation and community files**: rewritten `README.md`/`README.zh.md`,
  `docs/07-GUIDE.md` (task-oriented user guide), `docs/08-COMPATIBILITY.md`,
  `docs/09-ARCHITECTURE.md`, `CONTRIBUTING.md`, `SECURITY.md`, issue forms, PR
  template, CODEOWNERS, `.editorconfig`, `.nvmrc`, `.gitattributes`.
- **Release tooling**: `scripts/release.mjs` (gates -> version -> tag -> push ->
  publish) and a CI workflow that runs the build, the full suite, the contract
  gate and a packed-artifact smoke on Node 22 and 24.
- **Product roadmap** (`docs/ROADMAP.md`) with IA review, three release
  proposals, and the capabilities the host cannot support.

### Changed

- **UI/UX overhaul (two rounds, browser-verified)**: per-page titles and
  descriptions, icon navigation with text status pills, contrast-safe semantic
  colours (44 measurements, minimum 4.93:1 light / 5.09:1 dark), unified
  loading/error/empty states, sticky table heads, row hover, truncation with
  `title`, focus rings, reduced-motion support, responsive breakpoints driven by
  the panel width, English UI without Chinese leakage (host text is mapped per
  id, raw text stays in a labelled `Raw` region), line-level diff confirmation
  before writing AGENTS.md or applying a template, plural-aware confirmations,
  actionable empty states, scan progress with a cancel button, and unique
  accessible names for repeated controls.
- `sessions.archive`/`unarchive` confirm through the host dialog; archive stays
  the only session action because the host still exposes no delete API.
- Recovery scan ranges are capped at the backend limit (120 -> 100) and every
  explicit refresh now bypasses the cache.

### Fixed

- **Security**: `templates.preview` was an arbitrary-file read primitive inside
  the read roots (could return `~/.dsh/.credentials.yaml` and `~/.npmrc`); it is
  now restricted to real instruction files. Instruction files reached through a
  symlink are refused instead of reading/writing their target, and the path
  fence denies `$DSH_HOME` credentials, provider keys, profiles, storage and
  skills. The fallback HTTP fence now rejects non-loopback `Host` headers (DNS
  rebinding). Internal error hints are sanitized before they reach the page.
- Registry `refresh()` re-probes modules, so a module that reported BLOCKED
  before its host service mounted recovers instead of staying blocked for the
  process lifetime.
- `util.redact` covers hyphenated key prefixes (`sk-...`), so provider keys
  cannot reach the audit log in plaintext.
- The audit list, health aggregate and `updateState` edge cases found by the new
  contract suite.

### Tests

- 153 -> **309** behaviour tests (contract, capability matrix, HTTP limits,
  storage atomicity, compatibility, cache, security). All green.

## 0.1.0 — 2026-11-28

First release, verified against DSH `0.2.2-rc.5` (web profile).

### Added

- One settings entry ("Agent Control Center") with nine internal pages and a
  responsive narrow-screen layout.
- **Overview**: environment facts, capability presence, module states, real
  counts, internal navigation shortcuts.
- **AGENTS.md**: instruction-chain discovery (user global / project chain /
  `CLAUDE.md` / `*.local.md`, dedup and budget per host rules), byte-exact read
  (hash, bytes, EOL, BOM, trailing newline), version-guarded save with mandatory
  pre-write backup and read-back verification, backup list/restore, unified
  diff, 11 deterministic checks (empty file, BOM, mixed EOL, unclosed fence,
  heading jumps, duplicate headings, empty sections, duplicated rules,
  suspected conflicting rules, over budget, missing local references), audit
  trail.
- **Tools**: read-only inventory with three states (registered / visible to an
  agent / called in history), error clusters and recent failures from session
  events; never executes a tool to probe it.
- **Sessions**: list, title/id search with documented full-text fallback, group
  by workspace or flat, batched archive/unarchive with per-item results and
  retry of failures, expandable detail (turns, steps, messages, tool calls,
  tool distribution, attachments, produced files, web fetches, lineage) with
  response caps, pagination. Session deletion is intentionally absent because
  the host exposes no public API; the page says so.
- **Usage**: idempotent ledger keyed by `sessionId + seq` with per-session
  cursors, cold-start replay, live event increment, manual recompute, local-day
  pruning, six headline cells, 30-day provider/model CSS bar chart, date picker,
  explicit calibration notes, explicit "statistics start" notice when history
  cannot be replayed.
- **Agent info**: live agents, presets, default model, redacted export,
  field-level diff, import preview; import applies only to plugin-owned state.
- **Diagnostics**: 22 probes across ten groups with status/evidence/impact/action,
  Markdown and JSON export, safe repairs limited to the plugin's own storage,
  post-repair re-check.
- **Templates**: six bundled templates in five categories, source and rendered
  preview, variable fill with unresolved-variable reporting, line-level diff,
  apply through the AGENTS.md save pipeline, user template CRUD with import /
  export and executable-content rejection.
- **Restart & Resume**: read-only detection of interrupted sessions from event
  semantics (synthetic `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN` results,
  unclosed tail turns) with evidence; no automatic resume, no message injection,
  no log appends.
- Loopback- and same-origin-fenced HTTP transport with a JSON envelope, method
  whitelist, 1 MiB body cap, explicit status codes, serialized storage writes,
  atomic documents with corruption quarantine and version migration, and an
  append-only audit that never stores contents or credentials.

### Known limits

- Session deletion is unavailable (host API absent) and the page hides it.
- Full-text session search works only when the deployment enables the index;
  otherwise title/id substring matching is used and labelled.
- Usage cost estimation and provider balance/plan are not implemented (no
  trustworthy price list or currency).
- No AI analysis entry point is shipped; the plugin never calls a model.
