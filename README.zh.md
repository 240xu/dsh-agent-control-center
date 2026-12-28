# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**给 [DSH] profile 的克制控制台。** `设置 → Agent 控制台` 精简为 **三个入口**：**设置与关于**（默认进「模型与时区」，顶部紧凑身份名片 + 横向分类标签：模型与时区 / 用量采集 / 价格与峰谷 / 订阅额度 / 高级与备份 / 工具清单 / 环境与模块）、**AGENTS.md**、**诊断**；`设置 → 使用统计` 是独立一级纯数据看板。

只用宿主官方服务：不编造数字、不起子进程、不为探测而执行工具；自有状态全部放在 `$DSH_HOME` 下的一个目录。用量统计不发起网络请求；额度检查只访问 `quotaProviders` 显式配置的来源，或在 `quotaAutoDetect` 开启（默认）时从本 profile 实际路由自动发现的来源；把 `quotaAutoDetect` 设为 `false` 并清空 `quotaProviders` 即可让额度检查完全离线。0.41.0 起插件**不再修改外部 Cloudflare 隧道/DNS，也不再托管 Cloudflare Token**，只保留本地管理、只读检测与插件自有存储写入。

![Agent 控制台 · 设置与关于](docs/assets/about.png)

*设置与关于真机图：顶部紧凑身份名片与横向分类标签，默认进入「模型与时区」。*

---

## 它给你什么

### 设置 → Agent 控制台（三个入口）

- **设置与关于**（默认分类：**模型与时区**）—— 顶部紧凑身份名片（名称、版本、`11/11 模块就绪`、只读/可写状态、DSH/Profile/Node 一行信息、今日 tokens 与估算花费，以及「刷新 / AGENTS.md / 诊断」快捷按钮），下方是横向分类标签：
  - **模型与时区** —— 采样温度开关、快捷档位与数值（按钮「保存温度」，开启后下一轮模型请求生效）与模型 time-context 时区覆盖（按钮「保存时区」，改写宿主 `@deepseek-ai/dsh-time-context` 提醒的时区偏移与浏览器时区说明行，下一轮模型对话生效，无需重启，可恢复 `timeContextTimeZone` 配置默认）。温度与时区统一在这里管理，不再放在模型页底部。
  - **用量采集** —— 用量采集总开关（即时生效，`usage.setEnabled`）、单会话日志上限（以 **MiB** 输入，提交时换算为字节走 `prefs.set`）、台账保留天数（7–730 天）；「高级回放参数」折叠里放回放窗口天数、单次回放会话数与用量记录扫描会话数。
  - **价格与峰谷** —— 内置 DeepSeek 官方价开关（关闭时显示常驻警告：未命中配置/覆盖/价格表的模型都会显示为未定价）与谷时价格比例（0.1–1）；「高级」折叠里放异常价提示倍数（2–20）、节假日（按 `Asia/Shanghai` 日期）与峰谷时段编辑器（按 **UTC** 时间选择并实时显示对应的**北京时间**区间；窗口修改只影响新记录事件，历史重算在使用统计「数据维护」里）。「管理价格覆盖…」打开价格覆盖与未定价模型弹窗（增删改插件内价格覆盖 `usage.prices.set`，确认后立即按新价重算成本，不重跑会话回放）。
  - **订阅额度** —— 自动发现额度来源（`quotaAutoDetect`）、探测本机工具登录态（`quotaDetectLocalLogins`，默认关闭）；「高级」折叠里放额度缓存秒数、`quotaProxy` 出网代理与 `quotaProviders` 自定义来源 JSON（`apiKey` 在界面显示为 `[redacted]`，原样保存保留原值，推荐用 `apiKeyEnv`）；底部折叠提供只读「额度来源目录」（`quota.catalog`）。
  - **高级与备份** —— 每个文件最大备份份数 `maxBackups`（1–200 份，下次保存备份时清理）。
  - **工具清单** —— `src/client/components/tools-panel.js`：工具搜索、来源筛选、工具列表与点击查看描述 / Schema / 可见性详情（`tools.list` / `tools.detail`）；只读，插件绝不执行或探测工具。
  - **环境与模块** —— 放在最后且不与名片重复：只展示安装目录、工作目录、数据目录、宿主能力/计数摘要与 11 个后端模块的状态表（`overview.summary`）。
  - **统一设置交互**：所有 `prefs` 设置采用**统一分类草稿**——增量 `edits` 与暂存 `reset`（行级「恢复默认」只暂存，点保存才生效）、每行精确范围校验与行内错误提示、每个分类底部唯一的吸底保存条一次调用 `prefs.set({entries, reset})` 原子落盘；切换分类时若有未保存修改会弹出确认框，未保存草稿不会被其他保存或刷新冲掉。16 项可热改字段（`EDITABLE_CONFIG_FIELDS`）保存在插件 `state.json` 的 `settings.configOverrides`，不改动 `cordis.patch.yml`。
- **AGENTS.md** —— 文件选择器、编辑器、模板与备份工具栏（「查看生效指令」按钮已提升到工具栏，无需展开折叠即可点击）。11 条核心内容校验完整报告（错误/告警定位行，info 收在「全部检查」），不再提供「忽略检查项」。保存经过二次确认、写前备份、乐观锁（版本/hash 守卫）与回读校验，冲突弹窗支持重新加载或备份后覆盖，差异过长明确提示截断。「范围与预算」折叠展示工作目录、项目根、指令预算与文件链（路径、来源、字节、生效/重复/预算省略/截断 Badge）及超预算提示。「查看生效指令」直接调用 `agents.render({cwd})` 在弹窗展示只读文本与元信息，不写文件也不向 `state.json` 写趋势采样。「模板」弹窗支持「使用 / 管理」双模式：内置与用户模板、变量填写与必填校验、「预览写入」（`templates.preview` diff → 确认 → `templates.apply` 走备份 + 乐观锁保存管线），用户模板的新建、编辑、删除（确认）、导入（冲突覆盖）与导出 JSON 只写插件自有模板目录，内置模板只读。
- **诊断** —— 结论行（`系统正常` 或 `N 项需处理`）与「重新检查」「导出报告」按钮（**已移除「生成 AI 追问」**）。问题卡按严重程度（error / warn）带左侧色条强调，默认展开影响、建议与证据；「指令链」组提供「打开 AGENTS.md」跳转；「全部检查 (N)」折叠按组显示通过 `x/y` 且通过项不渲染样板「影响/建议」文案。导出报告支持 Markdown / JSON（`diagnostics.export`），预览超过 60,000 字符时标注截断但复制/下载仍为完整报告。「技术详情」首次展开才懒加载 `health.summary`，子视图（概览 / 插件 / 设置 / 分区 / 漂移 / 兼容 / 来源）按需调用 `health.plugins` / `health.settings` / `health.sections` / `health.drift` / `health.compat` / `health.origins`；漂移支持可选 `includeBundles:true` bundle 深检；「来源」只展示监听地址、对外地址与最近访问判定等本地只读信息（不再做回环自探测）。安全修复仅限插件自有存储且需确认。

### 设置 → 使用统计（独立一级纯数据看板）

- 顶部一行：日期导航（`‹ 日期 ›`，非今天时出现「回到今天」）、「采集用量」开关（保持 `role=switch` 与可见文案）、更新时间与「刷新」（同时刷新用量与额度）。
- 唯一主卡：**四指标网格与四桶小格都固定为 4 列等宽**（`.acc-metric-grid` / `.acc-bucket-grid`，配合 `.acc-usage-page` 容器查询在窄容器下回退 2×2）。指标为花费、总 tokens、调用次数、缓存命中率（带峰谷 Badge 与 `+N 未定价` 徽标），四桶为输入、缓存读、缓存写、输出；缺币种或多币种不可合并时显示 `—`，绝不猜成美元。
- 订阅额度卡仅在 `quota.list` 返回可用来源时出现：卡头显示来源数与「刷新额度」，每个来源两行（来源/套餐/状态 + 紧凑窗口摘要），完整窗口名、进度条、检测详情与 OpenDesign 登录收进「额度详情」。
- 三个默认收起的折叠区，首次展开才加载：
  - **趋势与模型**：**用量日历**（`usage.calendar`，4/13/26/52 周自然周热力图、Tokens/成本切换、紧凑小滑块 `.acc-heatmap-range` 与选中日期读数同行、峰值/连续天数/未定价天数统计）；模型 / Provider 切换（Provider 首次切换懒加载 `usage.byProvider`）；**模型表合并为 3 列**——① 模型（名称 + Provider 副行 + 副行 `$/M` 均价）② tokens（tokens + 副行调用次数）③ 成本（金额 + 环比 `delta.cost` + 异常高价徽标）。
  - **用量记录**：时间、模型/路由、分桶明细、tokens、费用（支持 50 / 200 条切换）。
  - **数据维护**（原「高级」改名，日志上限/价格设置已移入「设置与关于」）：台账自检（按钮触发 `usage.diagnose`）、统计范围/保留期/计价口径/回放/一致性 KeyValues，以及必须确认后才调用的增量 `window` 或完整 `full` 台账重算（`usage.recompute`）。
- 侧栏左下角 chip 显示今日 tokens 与估算花费（60 秒轮询，服务端 `usage.today` 缓存 TTL 90 秒，改价后立即失效）。

### 跑在哪些 DSH 版本上

插件声明 `>=0.2.1-rc.1 <0.3.0`，运行时给出 `full`、`degraded`（带可读原因）或 `unavailable`（只读回退）判定。发布前运行兼容矩阵：

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```

---

## 从旧版本升级到 0.41.0：退役功能去哪了？

0.41.0 按「去除用户用不到的功能」做了大幅精简：后端模块从 16 个减为 **11 个**，RPC 从 105 个减为 **56 个**（净减少 49 个），`client.js` 体积从约 983 KB 降到约 685 KB。以下功能已退役，老用户请按右列找到替代方式：

| 已退役功能 | 原模块 / RPC | 原因与现在的替代方式 |
| --- | --- | --- |
| 工作区 ZIP 打包与下载 | `workspace` 模块、`workspace.pack.*`、`GET /pack?token=…` | 普通用户用 `git` 或系统归档工具即可，投入产出比低；连同 ZIP 下载路由和 `lib/core/zip.js` 一起删除 |
| Cloudflare 隧道/DNS 创建与 Token 托管 | `remote` 模块、`remote.*`、`remoteProxy` | 涉及修改外部 Cloudflare 基础设施并在插件 `state.json` 存 Token，与只读为主的定位冲突。公网访问来源信任归宿主（`--trusted-host` / `publicUrl` / BrowserAuth），本机 nps/cloudflared/nginx 请用现有运维方式管理。升级读取 `state.json` 时会**自动清除旧 `state.remote`（含旧 Token）** |
| 运行时 Agent/Preset 名册与配置快照「导入导出」 | `meta` 模块、`meta.*` | 名册与宿主「设置 → Agent 预设」页重复；原导入只把快照写到插件自有 `meta/imports/`，并不修改宿主配置，属于易误解的「伪导入导出」 |
| 会话管理 / 会话分析面板 | `sessions` 模块、`sessions.*` | 会话列表、归档、删除已由官方侧栏与「设置 → 会话管理」（message-ops）承担。诊断里的会话健康检查仍保留（直接只读查询宿主 `sessionQuery` / `workspaceRegistry`） |
| 独立指令预览模块与「更多」页 | `instruction` 模块、`instruction.*`、More 指令面板 | 与 AGENTS 的 `agents.render` 重复。现在「查看生效指令」在 AGENTS 工具栏直接调用 `agents.render`，且不再往 `state.json` 写趋势采样 |
| AGENTS.md「忽略检查项」 | `agents.ignored`、持久化 `ignoredIssues` | 11 条核心校验规则始终完整报告，不再维护容易因文件改动失效的忽略指纹列表（`ignoredIssues` 自动清理） |
| 诊断「生成 AI 追问」 | `diagnostics.prompt`、`PromptPanel` | 在原生 Agent 对话环境里属于复制粘贴过渡工作流。需要分享或留档请用「**导出报告**」（Markdown / JSON，`diagnostics.export`） |
| 诊断来源回环自探测与 `allowedOrigins` | `health.origins({probe:true})`、回环自请求 | 当前设置页能打开，说明宿主来源信任已经放行；自请求只是自我验证。现在 `health.origins` 只返回监听地址、对外地址、最近请求统计等本地只读信息 |
| 死 RPC 与 `<id>.summary` 样板方法 | 见下方清单 | 无人调用或只是别名/仅测试引用的 RPC 全部清理，让 56 个 RPC 都有真实消费者 |
| 4 个死配置字段 | `exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy` | 从 `CONFIG_DEFAULTS` 移除并加入 `REMOVED_FIELDS`：旧 `cordis.patch.yml` 中仍含这些字段时**只打印警告并忽略，不会报错** |

**其他已删的独立死 RPC**：`agents.list`（请改用 `agents.files`）、`agents.summary`（改用 `agents.files` 或 `overview.summary`）、`diagnostics.summary`、`overview.summary.short`、`templates.render`（内部仍用 `renderTemplate` 供 `templates.get`/`preview`/`apply`），以及 `tools.summary`、`quota.summary`、`prefs.summary`、`temperature.summary`、`timezone.summary`、`templates.summary`（原 `templates.list` 已直接返回 `builtin`/`user`/`problem` 计数）。

**保留不受影响的核心数据**：AGENTS.md 历史备份、内置模板与你的用户模板（`templates/` 目录及 `templates.export`/`templates.import` 模板导入导出功能）完全保留。旧 `state.json` 中的 `settings.limits.maxLogBytes` 会自动迁移到 `settings.configOverrides.usageMaxLogBytes` 后删除旧键；`settings.workspacePack`、`state.trend`、`state.meta` 等遗留字段在读取时自动清理。

---

## 安装

只用宿主的插件入口，不手改 profile。`web` 与 `desktop` 加载同一份 Web client。

```bash
# 从 npm（推荐）
dsh plugin --profile web add dsh-agent-control-center@0.41.0

# 或从打包文件
npm pack                       # → dsh-agent-control-center-0.41.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.41.0.tgz

# 或从本地源码（绝对路径）
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

需要可复现时固定确切版本。安装后刷新 Web GUI（宿主半区首次挂载路由时需要重启），打开 **设置 → Agent 控制台**。

不经过浏览器检查通道：

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.41.0","modules":[ … 11 项 … ], …}}
```

### 升级

```bash
dsh plugin --profile web remove dsh-agent-control-center
dsh plugin --profile web add dsh-agent-control-center@<新版本>
```

### 卸载

```bash
dsh plugin --profile web remove dsh-agent-control-center
```

这会移除插件、HTTP 路由与客户端 bundle；自有数据（`$DSH_HOME/dsh-agent-control-center/`：台账、`state.json`、备份、用户模板、审计日志）保留，需要清理时手动删除。想保留安装但停用？在 profile 的 `cordis.patch.yml` 条目里设 `enabled: false`：不挂路由，也不采集。

### 核对装了什么

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## 上手五分钟

1. **设置 → Agent 控制台 → 设置与关于** —— 默认就在「模型与时区」；顶部横向标签切到「用量采集」「价格与峰谷」「订阅额度」「高级与备份」「工具清单」「环境与模块」。改完点底部吸底保存条一次生效。
2. **AGENTS.md** —— 选一个文件编辑并保存；**模板** 用来填入或写入内置/用户模板（支持变量与 diff 预览）；点工具栏的 **查看生效指令** 直接查看重组后的指令文本（调 `agents.render`），「范围与预算」看文件链与预算进度；**备份** 用来查看或恢复旧版本。
3. **诊断** —— 有问题时按 **重新检查**；展开问题卡看影响与建议，或展开「全部检查」与「技术详情」；需要留档或分享给 Agent 时点 **导出报告**（Markdown / JSON）。
4. **使用统计**（左侧一级入口）—— 插件启用后台账才开始记录；看主卡花费与四桶、订阅额度，按需展开「趋势与模型」（热力图 + 3 列模型表）、「用量记录」或「数据维护」（台账自检/重算）。价格与覆盖统一在「设置与关于 → 价格与峰谷」维护。

---

## 截图

| | |
|---|---|
| ![设置与关于](docs/assets/about.png) | ![模型与时区](docs/assets/about-model.png) |
| **设置与关于** —— 顶部紧凑身份名片、横向分类标签与统一设置行。 | **模型与时区** —— 温度与模型 time-context 时区集中管理，不再放在模型页底部。 |
| ![价格与峰谷](docs/assets/about-pricing.png) | ![工具清单](docs/assets/tools.png) |
| **价格与峰谷** —— 谷时比例、峰谷时段（UTC/北京时间对照）、节假日与价格覆盖入口。 | **工具清单** —— 工具搜索、来源筛选与描述/Schema/可见性详情，只读不执行工具。 |
| ![AGENTS.md](docs/assets/agents.png) | ![诊断](docs/assets/diagnostics.png) |
| **AGENTS.md** —— 编辑器、模板、备份、工具栏生效预览与范围预算。 | **诊断** —— 问题优先（严重度左色条），支持导出报告与技术详情子视图。 |
| ![使用统计](docs/assets/usage.png) | ![用量日历](docs/assets/usage-calendar.png) |
| **使用统计** —— 纯看板：四指标四桶稳定 4 列、订阅额度与用量记录。 | **用量日历** —— 4/13/26/52 周热力图、峰值与连续统计、3 列模型表（均价/环比/异常价）。 |

---

## 用量是怎么算的

| 问题 | 回答 |
| --- | --- |
| 数字从哪来？ | 插件运行期间的 `session/event`，加上启动时对会话日志的有界回放；不估算，也不调用远端 API。 |
| 为什么是四个桶？ | 宿主的 `TokenUsageProjection` 把未缓存输入、输出、缓存读、缓存写定义为互斥；推理已包含在输出里，不会重复相加。 |
| 如何避免重复计数？ | 每个会话的 `seq` 游标、跳过 fork 继承的前缀，以及幂等回放。 |
| 用哪个价格？ | `usagePrices`（配置）> 插件内价格覆盖（在「设置与关于 → 价格与峰谷 → 管理价格覆盖…」维护）> 本地 LiteLLM 表（YAML 配置 `usagePriceTablePath`）> 日期化的内置 DeepSeek 家族费率；内置表按模型家族匹配，`deepseek/…`、`~deepseek/…` 与 `-1017`、`-eco`、`-latest` 等后缀都按公开费率计价。供应商级条目优先于仅模型级条目。 |
| 为什么 token 很多却很便宜？ | 缓存读按输入费率的一小部分计价；主卡展示缓存命中率（只统计上报缓存的路由）。 |
| 峰谷？ | 按 DeepSeek 公布的 UTC 窗口、按事件时间分峰谷计价，不是整天一个价；节假日按 `Asia/Shanghai` 日期全天按谷时计。 |
| 未定价？ | 以 `+N 未定价` 计数提示；没有价格的条目不会显示为 `0`（若看到大量未定价，先检查「价格与峰谷」的内置 DeepSeek 官方价开关是否被关闭）。 |
| 怎么校验或重建台账？ | 使用统计「数据维护」折叠里可运行只读自检（`usage.diagnose`），并在确认后执行 `window` 或 `full` 重算（`usage.recompute`）。 |

---

## 配置

写在 profile 的 `cordis.patch.yml` 该行 `config` 下；未知字段或类型/范围错误会在加载时报错，但 **0.41.0 已移除的旧字段（`REMOVED_FIELDS`）只警告忽略、不报错**。

| 键 | 默认 | 作用 | 可在设置与关于热改？ |
| --- | --- | --- | --- |
| `enabled` | `true` | 挂载分区、路由与客户端 bundle | 否（改 `cordis.patch.yml`） |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | 台账、`state.json`、备份、模板与审计日志的位置 | 否 |
| `maxBackups` | `20` | 每个文件最大备份份数（1–200） | 是 |
| `usageMaxLogBytes` | `134217728`（128 MiB） | 单会话日志上限（字节，UI 以 MiB 输入） | 是 |
| `usageRetentionDays` | `180` | 台账保留天数（7–730） | 是 |
| `usageReplayDays` / `usageReplaySessions` | `30` / `200` | 回放窗口天数与单次回放会话数 | 是（高级折叠） |
| `usageRecordsSessions` | `20` | 用量记录扫描的最近会话数 | 是（高级折叠） |
| `usageBuiltinPrices` / `usageOutlierFactor` | `true` / `3` | 内置 DeepSeek 官方价开关与异常价倍数（2–20） | 是 |
| `usageOffPeakRatio` / `usagePeakWindows` / `usagePeakHolidays` | `0.5` / DeepSeek 官方 UTC 窗口 / `[]` | 谷时比例、峰谷时段（UTC）与节假日（Asia/Shanghai） | 是 |
| `quotaProviders` / `quotaAutoDetect` / `quotaDetectLocalLogins` / `quotaCacheSeconds` / `quotaProxy` | `[]` / `true` / `false` / `300` / `''` | 额度来源与自动发现/缓存/代理设置 | 是 |
| `usagePrices` | `[]` | 手写价格：`{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}`，单位 $/1M | 否（UI 价格覆盖优先于本地表与内置价，YAML `usagePrices` 优先级最高） |
| `usagePriceTablePath` | `''` | 本地 LiteLLM `model_prices_and_context_window.json` 路径（后端 20 MiB 有界读取，拒绝 `/proc`/`/sys`/`/dev`） | 否（已从 UI 覆盖列表移除，仅在 YAML 配置） |
| `cacheTtlMs` | `null` | 只读派生缓存 TTL（毫秒整数、null 或按模块对象；动态生效） | 否（已从 UI 覆盖列表移除，仅在 YAML 配置） |
| `timeContextTimeZone` | `''` | 模型 time-context 时区覆盖的默认 IANA 时区（界面覆盖存 `state.json`） | 通过 `timezone.set` |

`EDITABLE_CONFIG_FIELDS` 共 **16 项**：`maxBackups`、`usageMaxLogBytes`、`usageRetentionDays`、`usageReplayDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageBuiltinPrices`、`usageOutlierFactor`、`usageOffPeakRatio`、`usagePeakWindows`、`usagePeakHolidays`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`quotaProviders`。界面修改存于 `state.json` 的 `settings.configOverrides`；`core.config` 原地更新生效值，下一轮读取立即生效。

**只读闸 `HOST_WRITE_METHODS`（16 项）**：`agents.save`、`agents.restore`、`templates.apply`、`templates.create`、`templates.update`、`templates.delete`、`templates.import`、`diagnostics.fix`、`usage.prices.set`、`timezone.set`、`temperature.set`、`usage.setEnabled`、`prefs.set`、`quota.opendesign.start`、`quota.opendesign.poll`、`quota.opendesign.signOut`。兼容判定未就绪或为 `readOnly` 时，这 16 个方法返回 403 `forbidden`。

---

## 安全与隐私

- **不编造数据**：宿主服务缺失时给出 `PARTIAL` 或明确原因；量不到的值显示 `—` 或不可用原因，不会显示为 `0`。
- **写入有范围且需显式触发**：插件状态只存在自有存储目录。涉及宿主的写入只有你确认过的动作：保存/恢复指令文件（宿主 `fs`，写前备份 + 版本守卫）、把模板写入已存在的指令文件。其余写入只针对插件自有 `state.json` 或模板/备份目录（`prefs.set` 偏好覆盖、`timezone.set` 时区、`usage.setEnabled` 采集开关、`usage.prices.set` 价格覆盖、用户模板增删改导入、`diagnostics.fix` 自有存储修复、`quota.opendesign.*` 登录凭据）。
- **不托管外部基础设施凭据**：额度密钥通过宿主 `credentials` 解析；OpenDesign 登录把 control key 存在 `credentials`。0.41.0 起不再存储 Cloudflare API Token（旧 `state.remote` 自动清除）。
- **不自建来源信任围栏**：来源信任归宿主 `connection` 与 `--trusted-host` / `publicUrl` / BrowserAuth。`allowedOrigins` 已退役并加入 `REMOVED_FIELDS`（旧配置只警告忽略）；`health.origins` 只读返回本地监听与最近请求信息，不发起自探测。
- **不起子进程、不执行工具**：工具只列出和分析，绝不执行；诊断会话检查只读查询 `sessionQuery`；不做工作区压缩打包。
- **按需联网**：用量统计不发网络请求；额度检查只针对显式来源或自动发现的路由（设 `quotaAutoDetect: false` 并清空 `quotaProviders` 即完全离线）。

---

## 排障

| 现象 | 含义 |
| --- | --- |
| 设置里没有该分区 | 宿主半区没挂上：安装后刷新或重启 Web GUI。 |
| 探针显示 `unavailable` / `未知` | 宿主没有给出可判定依据；不可用都带原因，不给数字。 |
| 用量一直为空 | 插件启用后台账才开始记录；新安装要到产生一次模型调用后才有数据。 |
| 模型大量显示「未定价」 | 检查「设置与关于 → 价格与峰谷」的内置 DeepSeek 官方价是否被关闭；或在「管理价格覆盖…」补价。 |
| 没有「订阅额度」卡 | 未配置或未检测到额度来源；在「设置与关于 → 订阅额度」开启自动发现或添加来源。 |
| 写操作被以只读模式拒绝 | 兼容判定为 `readOnly`（未测或未知 DSH 版本）：`HOST_WRITE_METHODS` 中的 16 个方法被拦截；在诊断的「技术详情 → 兼容」里确认。 |
| 启动日志警告已移除配置字段 | `exposeDelete` / `aiAnalysisEnabled` / `allowedOrigins` / `remoteProxy` 或旧 `autoContinue*` 字段已退役；警告不影响运行，可顺手从 `cordis.patch.yml` 删掉。 |

---

## 文档

| 主题 | 文件 |
| --- | --- |
| 契约、宿主集成、来源信任 | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| 用户指南：每个页面的场景 | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| 功能与 API 地图 | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| 用量统计：桶、价格、峰谷、审计 | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| 每个功能使用哪个宿主服务 | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| 架构 | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |
| 历史文档说明（含早期模块设计存档） | [docs/11-EXPORT.md](docs/11-EXPORT.md)（历史存档，现行 API 见上文各链接） |

需要 DSH `>=0.2.1-rc.1 <0.3.0`。
[CHANGELOG.md](CHANGELOG.md) · MIT。
