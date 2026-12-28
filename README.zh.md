# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**给 [DSH] profile 的克制控制台。** `设置 → Agent 控制台` 是三个入口——**设置与关于**（集成版本/运行状态名片 + 全量插件设置中心 + 按需工具箱）、**AGENTS.md**、**诊断**；`设置 → 使用统计` 是只读看板式一级入口（花费/四桶/订阅额度/日历热力图/用量记录/台账维护）。所有配置（温度、模型时区、用量上限、峰谷节假日、价格覆盖、额度自动探测与代理、备份数等）统一在「设置与关于」维护，不在模型页或看板页重复放置。

只用宿主官方服务：不编造数字、不起子进程、不为探测而执行工具；自有状态全部放在 `$DSH_HOME` 下的一个目录。用量统计不发起网络请求；额度检查只访问 `quotaProviders` 显式配置的来源，或在 `quotaAutoDetect` 开启（默认）时从本 profile 实际路由自动发现的来源；把 `quotaAutoDetect` 设为 `false` 并清空 `quotaProviders` 即可让额度检查完全离线。其它出站请求只在你显式操作时发生：「远程访问」面板的 Cloudflare 调用与一次性验证，以及诊断里只读的回环来源探测。

![Agent 控制台 · 设置与关于](docs/assets/about.png)

*设置与关于真机图：版本与 16 模块就绪名片，以及左侧分类列表 + 右侧设置行。*

---

## 它给你什么

### 设置 → Agent 控制台

- **总览** —— 首屏关注区统计诊断问题、指令文件问题与非 `FULL` 模块，指出 `diagnostics.worst` 最需关注项，并只提供一个「查看诊断」入口。**今日用量**卡卡头放「刷新」与「编辑 AGENTS.md」，展示紧凑指标（Tokens、调用次数、缓存命中率）、四桶明细、回放进度与更新时间。紧凑的**环境与状态**条显示模块就绪数（`N/M`）、Profile · DSH 版本、会话/工具/预设、备份与能力缺失。「技术详情」展开后显示完整环境（`installDir`、`cwd`、`storageRoot`、只读状态）、能力、计数与模块表（状态、方法数、说明）——全部来自唯一的 `overview.summary` 调用。
- **AGENTS.md** —— 文件选择器、编辑器与一行校验结果（含校验项数与文件字节摘要）。保存（确认、写前备份、乐观锁、回读校验）、冲突处理与备份恢复都在紧凑弹窗里完成。「范围与预算」展开后展示指令文件链——每个文件的路径、来源、字节与状态 Badge（生效、重复、预算省略、截断），列表限高——以及每条链的预算进度条、超预算提示，还有「查看生效指令」按钮：按需调用 `instruction.preview({})`，在弹窗里展示只读文本与元数据，不写任何文件。`agents.diff` 被截断时会在保存确认/备份 diff 上方明确提示，不再静默截断。**模板**弹窗扩展为「使用 / 管理」双模式：列出内置与用户模板（来源、分类、搜索过滤）；填写声明的变量后把渲染结果填入编辑器（必填或未声明占位符未填时不可填入）；有未保存草稿时替换前先确认。「预览写入」调用 `templates.preview`（diff、`currentHash`、可写性、是否有变化），确认后经 `templates.apply` 走保存管线（备份 + 乐观锁）；成功后刷新编辑器，冲突、只读目标与不支持的情况如实显示。「管理」视图支持用户模板新建、编辑、删除（确认）、导入（冲突覆盖）与导出下载，用户模板只存在插件自有模板目录；内置模板只读。
- **更多** —— 页面内六个紧凑分类面板（页内分段页签，无侧栏/二级页签组）；一次只挂载一个面板，首次打开才加载，所有写操作都先确认：
  - **工具** —— `tools.list` 清单，支持搜索、来源、当前 Agent 可见性、调用次数、成功率与最近调用；`tools.detail` 展示 schema、三层可见性（已注册 / 对 Agent 可见 / 历史调用过）、定义检查、历史与错误聚类。只读：插件绝不执行或探测工具。
  - **运行时** —— 活跃 Agent、预设清单与预设详情（`meta.agents` / `meta.presets` / `meta.preset`，含默认模型、组合行与脱敏 YAML）；`meta.export` 下载脱敏 JSON 快照；`meta.importPreview` 展示字段级差异，`meta.importApply`（需确认）只把导入快照写到插件自有的 `meta/imports/`，不改宿主预设、模型或 Agent 配置。与其它宿主写方法一样，兼容判定为只读时会被拒绝。
  - **指令预览** —— `instruction.summary` / `instruction.chain`（预算、文件链、生效/去重/省略/截断状态）、`instruction.preview`（文件侧重组文本与元数据，不是宿主真实注入的精确文本）、`instruction.session` / `instruction.compare`（会话日志里记录的精确指令块与对比，需先加载会话列表）、`instruction.trend`（按需展开）。
  - **会话分析** —— 只读分析面板（归档/删除交给宿主官方侧栏与设置 → 「会话管理」插件 message-ops，不再提供第三套重复管理入口）：`sessions.list` 支持按标题/ID 搜索、仅看已归档切换、分页与刷新；`sessions.detail` 展示深度统计（轮次/消息/工具调用错误/附件）、工具使用排名、产出文件、Web 记录与会话谱系。不提供删除，也不在面板里提供归档写按钮。
  - **工作区** —— 展示观察到的根目录与忽略规则（`workspace.pack.info`）、干跑扫描与跳过计数（`workspace.pack.scan`）、保存忽略规则（`workspace.pack.setIgnore`）、确认后在后台打包（`workspace.pack.start`）、轮询进度与取消/清除确认，以及从 `GET /__agent-control-center/pack?token=…` 下载 ZIP。上限：文件 5,000、总量 256 MiB、单文件 32 MiB、深度 24；一次只跑一个任务；读取走宿主 `fs` 服务，压缩包只存在插件存储里。
  - **远程访问** —— 初始只读本地状态（`remote.status`）；保存/清除 Cloudflare API 令牌（密码框永不回显已存令牌；清除需确认）；点击后才加载 `remote.zones` / `remote.tunnels`；`remote.preview` → 确认 → `remote.apply` 执行 Cloudflare Tunnel/DNS 操作。插件不启动本机进程，只返回连接器令牌与可直接使用的 `cloudflared`/Docker/systemd 命令。`remote.apply` 属于宿主写方法，受只读兼容闸限制；`remote.connector` 与 `remote.verify` 可读取连接器命令并探测公网地址。
- **诊断** —— 一行结论（`系统正常` 或 `N 项需处理`），只展开失败/告警项；「指令链」组的问题卡/全部检查行提供「打开 AGENTS.md」跳转。影响与建议改为两列弱标签；复制按钮通过 `aria-live` 宣告结果。导出预览超过 60,000 字符时显示截断说明，复制/下载仍为完整报告。「全部检查」分组显示通过 `x/y`。**技术详情**首次展开才调用 `health.summary`，展示聚合行与子视图 pills——**概览 / 插件 / 设置 / 分区 / 漂移 / 兼容 / 来源**——切换时按需调用 `health.plugins`、`health.settings`、`health.sections`、`health.drift`、`health.compat`、`health.origins`，结果缓存于本次展开、独立错误可重试。漂移在 `checked=false` 时显示「未检查」，并提供可选的 bundle 深检按钮（点击才发 `includeBundles:true`）；来源支持可选只读探测按钮（点击才发 `probe`）。最近访问结论映射真实的 `admitted` / `host-rejected` code（旧 legacy code 仍保留标签），说明中写明 `config.allowedOrigins` 仅为旧配置兼容保留并展示、不再参与来源判定。「生成 AI 追问」、导出报告（Markdown/JSON）与仅限插件自有存储的安全修复保留。

### 设置 → 使用统计

- 顶部一行：日期导航、采集开关（保持 `role=switch` 与可见文案的轻量 pill）、更新时间与「刷新」；顶部刷新同时刷新用量与额度。
- 唯一主卡采用四指标网格：**花费**、总 tokens、调用次数、缓存命中率，卡头有峰谷 Badge；下方四桶为四个小格（输入、缓存读、缓存写、输出），并显示更新时间与一行价格/峰谷脚注。部分模型未定价时花费旁有 `+N 未定价` 徽标；缺少币种或多币种不可合并时显示 `—`，不会猜成美元。
- 只有存在可用额度来源时才出现紧凑的「订阅额度」卡；卡头显示来源数与「刷新额度」按钮，每个来源两行布局（来源/套餐/状态 + 紧凑窗口摘要）。完整窗口名、进度条、检测详情与 OpenDesign 登录收进「额度详情」。
- 模型/Provider 表还会显示每百万 tokens 均价（`$/M`）、相对上一窗口的成本环比（`delta.cost`）以及异常高价提示徽标（偏离倍数超过 `usageOutlierFactor` 时显示，帮助发现单价单位配错）。
- 同一个容器里的三个默认收起区域，首次展开才加载：*趋势与模型*（单焦点每日图表带 `role=img` 与汇总 `aria-label`；**模型 / Provider** 切换，Provider 首次切换才懒加载 `usage.byProvider({days:30})`，有独立错误重试并跟随刷新）、*用量记录*（时间、模型/路由、分桶明细、tokens、费用，支持 50/200 条切换并保留所选条数）、*高级*（日志上限、按钮触发的台账自检 `usage.diagnose`、展开时懒加载额度来源指南 `quota.catalog`、统计范围/价格来源/一致性/回放信息，以及增量 `window` / 完整 `full` 的台账重算——必须先确认才调用 `usage.recompute`，成功后刷新总览/自检/上限，错误如实显示）。
- *趋势与模型* 内新增 **用量日历**（`usage.calendar`）：4/13/26/52 周热力图、Tokens / 成本切换、选中日期读数与 range 滑块键盘选日，并展示近 N 天汇总、峰值日、当前/最长连续天数与含未定价模型天数。
- *高级* 内新增 **价格与峰谷** 面板（`usage.prices`）：查看价格来源、已解析单价、峰谷/节假日配置与近期未定价模型；可为未定价模型一键补价，新增/编辑/删除插件内价格覆盖（`usage.prices.set`，写入插件自有 state，受只读闸限制，确认后保存并重新计算成本）。价格优先级：配置 `usagePrices` > 插件内覆盖 > 本地 LiteLLM 表 > 内置 DeepSeek 日期化费率；同一供应商+模型只保留一条覆盖，保存后立即按新价重算成本（不重跑会话回放），多币种日按币种分别展示不合并。
- 侧栏左下角 chip 显示今日 tokens 与估算花费，悬停可看峰谷与价格来源。

### 设置 → 模型

- 官方模型设置页底部的 **温度** 小条：一个开关、快捷档位（`0.00`–`1.00`）、0–2 自定义数值（步进 0.05）、可见的 warning 文案与保存。开启时所有 `agent/request` 带上该 `temperature`；关闭时只移除本插件此前写入的值，恢复服务商默认值。状态存在插件自己的 `state.json`。
- **时间上下文时区覆盖**（模型页「时间上下文时区」小条 + `timezone.get`/`timezone.set`）：把宿主 `@deepseek-ai/dsh-time-context` 提醒里的时间戳时区偏移与浏览器时区说明行改写成固定 IANA 时区，真实时刻与 elapsed 保持不变。界面可开关、选择或输入任意合法 IANA 时区（带自动补全与目标时区实时时钟预览）、一键恢复 `cordis.patch.yml` 的 `timeContextTimeZone`；保存在插件 `state.json`，**下一轮模型对话立即生效，无需重启**，初始默认值来自 `timeContextTimeZone`（例如 `America/Los_Angeles`）。

### 跑在哪些 DSH 版本上

插件声明 `>=0.2.1-rc.1 <0.3.0`，运行时给出 `full`、`degraded`（带可读原因）或 `unavailable`（只读回退）判定。发布前运行兼容矩阵：

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```

---

## 安装

只用宿主的插件入口，不手改 profile。`web` 与 `desktop` 加载同一份 Web client。

```bash
# 从 npm（推荐）
dsh plugin --profile web add dsh-agent-control-center@0.40.0

# 或从打包文件
npm pack                       # → dsh-agent-control-center-0.40.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.40.0.tgz

# 或从本地源码（绝对路径）
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

需要可复现时固定确切版本。安装后刷新 Web GUI（宿主半区首次挂载路由时需要重启），打开 **设置 → Agent 控制台**。

不经过浏览器检查通道：

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.40.0","modules":[ … 16 项 … ], …}}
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

这会移除插件、HTTP 路由与客户端 bundle；自有数据（`$DSH_HOME/dsh-agent-control-center/`：台账、状态、备份、模板、快照、临时压缩包、审计日志）保留，需要清理时手动删除。想保留安装但停用？在 profile 的 `cordis.patch.yml` 条目里设 `enabled: false`：不挂路由，也不采集。

### 核对装了什么

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## 上手五分钟

1. **设置 → Agent 控制台 → 总览** —— 看关注区、今日用量与环境/状态条；需要时才展开「技术详情」看环境与模块摘要。
2. **AGENTS.md** —— 选一个文件，编辑并保存；**模板** 用来填入内置或用户模板（也可预览并写入），「范围与预算」里的 **查看生效指令** 查看重组后的指令文本，**备份** 用来查看或恢复旧版本。
3. **更多** —— 只打开需要的分类：工具 / 运行时 / 指令预览 / 会话 / 工作区 / 远程；全部先读后写、按需加载，写操作需确认。
4. **诊断** —— 有问题时按 **重新检查**；需要完整情况就展开「全部检查」或「技术详情」（含子视图），或者用 **生成 AI 追问** 获取第二意见。
5. **使用统计** —— 插件启用后台账才开始记录；没有记录的日期显示破折号，不伪造 0。需要金额时可在高级区补价或配置 `usagePrices` / `usagePriceTablePath`，否则使用内置 DeepSeek 日期化费率。*高级* 里可做台账自检/重算、价格管理、峰谷规则查看与额度来源指南。

---

## 截图

| | |
|---|---|
| ![设置与关于](docs/assets/about.png) | ![模型与时区](docs/assets/about-model.png) |
| **设置与关于** —— 顶部版本与 16 模块就绪名片，左侧分类列表 + 右侧紧凑设置行。 | **模型与时区** —— 温度与模型 time-context 时区集中管理，不再散落在模型页底部。 |
| ![价格与峰谷](docs/assets/about-pricing.png) | ![工具箱](docs/assets/more.png) |
| **价格与峰谷** —— 峰谷时段（UTC/北京时间对照）、节假日、谷时比例与价格覆盖入口。 | **工具箱** —— 按需使用工具、运行时、会话分析、工作区与远程面板，不再占据一级页签。 |
| ![AGENTS.md](docs/assets/agents.png) | ![诊断](docs/assets/diagnostics.png) |
| **AGENTS.md** —— 编辑器、模板与范围预算（含会话对比与趋势）。 | **诊断** —— 问题优先，通过项不重复样板文案。 |
| ![使用统计](docs/assets/usage.png) | ![用量日历](docs/assets/usage-calendar.png) |
| **使用统计** —— 纯看板：花费、四桶、缓存命中与订阅额度。 | **用量日历** —— 4/13/26/52 周热力图、峰值与连续统计、$/M 均价与环比。 |

---

## 用量是怎么算的

| 问题 | 回答 |
| --- | --- |
| 数字从哪来？ | 插件运行期间的 `session/event`，加上启动时对会话日志的有界回放；不估算，也不调用远端 API。 |
| 为什么是四个桶？ | 宿主的 `TokenUsageProjection` 把未缓存输入、输出、缓存读、缓存写定义为互斥；推理已包含在输出里，不会重复相加。 |
| 如何避免重复计数？ | 每个会话的 `seq` 游标、跳过 fork 继承的前缀，以及幂等回放。 |
| 用哪个价格？ | `usagePrices` > 插件内价格覆盖（使用统计高级区维护）> 本地 LiteLLM 表 > 日期化的内置 DeepSeek 家族费率；内置表按模型家族匹配，`deepseek/…`、`~deepseek/…` 与 `-1017`、`-eco`、`-latest` 等后缀都按公开费率计价。供应商级条目优先于仅模型级条目。 |
| 为什么 token 很多却很便宜？ | 缓存读按输入费率的一小部分计价；主卡展示缓存命中率（只统计上报缓存的路由）。 |
| 峰谷？ | 按 DeepSeek 公布的 UTC 窗口、按事件时间分峰谷计价，不是整天一个价。 |
| 未定价？ | 以未定价计数提示；没有价格的条目不会显示为 `0`。 |
| 怎么校验或重建台账？ | *高级* 里可运行只读自检（`usage.diagnose`），并在确认后执行 `window` 或 `full` 重算（`usage.recompute`）。 |

---

## 配置

全部写在 profile 的 `cordis.patch.yml` 该行 `config` 下；写错字段会在加载时报错。

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 挂载分区、路由与客户端 bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | 台账、状态、备份、模板与快照的位置 |
| `usagePrices` | `[]` | 手写价格：`{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}`，单位 $/1M |
| `usagePriceTablePath` | `''` | 本地 LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | 宿主 time-context 提醒时区覆盖的默认 IANA 时区；模型页「时间上下文时区」卡片可查看、热修改或恢复此默认值（state 覆盖存 `state.json`） |
| `STATE settings.timezone` / `timezoneEnabled` | 未设置（跟随 `timeContextTimeZone`） | 模型页时区小条保存的开关与 IANA 时区，写入 `state.json` 后下一轮模型请求即生效 |
| `usageRetentionDays` | `180` | 台账保留天数 |
| `usageOffPeakRatio` | `0.5` | 谷时比例，只对声明了谷时价的价格生效 |
| `quotaProviders` | `[]` | 显式额度来源；为空即无显式来源 |
| `quotaAutoDetect` | `true` | 自动采纳这个 profile 真正在用的供应商 |
| `STATE pricing.overrides` | `[]` | 使用统计高级区维护的插件内价格覆盖（`usage.prices.set`）；优先级在配置之后、价格表/内置之前 |

完整清单与语义：[docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md)。

---

## 安全与隐私

- **不编造数据**：宿主服务缺失时给出 `PARTIAL` 或明确原因；量不到的值不会显示为 `0`。
- **写入有范围且需显式触发**：插件状态只存在自有存储目录。唯一涉及宿主或外部资源的写入都是你确认过的动作：保存/恢复指令文件（宿主 `fs`，写前备份 + 版本守卫）、把模板写入已存在的指令文件、用户模板新建/编辑/删除/导入（只写插件模板目录）、写入导入快照（只写插件自有 `meta/imports/`），以及远程访问里对 Cloudflare 隧道/DNS 的修改。兼容判定为只读时，所有宿主写方法（`agents.save`/`agents.restore`、`sessions.archive`/`sessions.unarchive`、`templates.apply`/`templates.create`/`templates.update`/`templates.delete`/`templates.import`、`meta.importApply`、`diagnostics.fix`、`remote.apply`、`usage.prices.set`、`timezone.set`、`prefs.set`、`quota.opendesign.start`/`quota.opendesign.poll`/`quota.opendesign.signOut`）返回 `forbidden`；只读页面与预览不受影响。
- **不越权处理凭据**：额度密钥通过 `credentials` 解析；OpenDesign 登录也把 control key 存在那里。Cloudflare API 令牌存在插件状态或读取 `CLOUDFLARE_API_TOKEN`，绝不在响应或审计中回显；连接器令牌只展示一次，由你自己启动连接器。
- **不自建来源信任围栏**：宿主 `connection` 先判定每个路由，插件只转发并记录结论。`config.allowedOrigins` 仍接受旧配置并在诊断中展示，但不再参与来源判定——请使用宿主的 `--trusted-host` / `publicUrl` / BrowserAuth。
- **不起子进程、不执行工具**：工作区打包通过宿主 `fs` 服务读取，压缩包只写到插件存储；工具只列出和分析，绝不执行；会话分析面板只读展示深度统计与谱系（不提供删除，也不重复提供归档按钮）；远程访问不启动本机进程，只返回连接器说明。
- **按需联网**：用量统计不发网络请求；额度检查只针对显式来源或自动发现的路由；远程访问只在显式点击后调用 Cloudflare；诊断的来源探测是本机只读回环请求。

---

## 排障

| 现象 | 含义 |
| --- | --- |
| 设置里没有该分区 | 宿主半区没挂上：安装后刷新或重启 Web GUI。 |
| 探针显示 `unavailable` / `未知` | 宿主没有给出可判定依据；不可用都带原因，不给数字。 |
| 用量一直为空 | 插件启用后台账才开始记录；新安装要到产生一次模型调用后才有数据。 |
| 模型显示「未定价」 | 没有匹配到价格：加入 `usagePrices` 或配置价格表。 |
| 没有「订阅额度」区 | 未配置额度来源；在 profile 里添加 `quotaProviders` 后重载。 |
| 写操作被以只读模式拒绝 | 兼容判定为 `readOnly`（未测或未知 DSH 版本）：宿主写方法被拦截；在诊断的「技术详情 → 兼容」里确认。 |
| 远程应用或导入应用被拒绝 | 它们属于宿主写方法，同样受只读闸限制；只读查询与预览仍可用。 |
| 工作区打包撞到上限 | 压缩包上限为文件 5,000、总量 256 MiB、单文件 32 MiB、深度 24；缩小根目录或调整忽略规则。 |

---

## 文档

| 主题 | 文件 |
| --- | --- |
| 契约、宿主集成、来源信任 | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| 用户指南：每个页面/面板的场景 | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| 功能与 API 地图 | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| 用量统计：桶、价格、峰谷、审计 | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| 每个功能使用哪个宿主服务 | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| 架构 | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |
| 工作区打包（以及已退役的会话导出模块） | [docs/11-EXPORT.md](docs/11-EXPORT.md) |

需要 DSH `>=0.2.1-rc.1 <0.3.0`。
[CHANGELOG.md](CHANGELOG.md) · MIT。
