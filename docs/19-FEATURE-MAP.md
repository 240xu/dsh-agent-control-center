# 功能全景（v0.40.0）

> 当前状态：16 个后端模块；客户端是 3 个控制台入口（**设置与关于**、AGENTS.md、诊断）+ 使用统计一级分区。6 个页面文件（about/agents/diagnostics/usage/more/overview）、8 个 i18n 片段。
> 复核方式：`node scripts/verify.mjs`（模块/页面/文案完整性）+ `/__agent-control-center/health`（真机状态）。

## 一、界面（0.40.0）

> 0.40.0 彻底去重：总览并入「设置与关于 → 概览信息」，原 More 非重复面板收进「设置与关于 → 工具箱」，指令精确对比与趋势并入 AGENTS.md 的「范围与预算」，温度与时区从模型页底部移入「设置与关于 → 模型与时区」。配置覆盖通过 `prefs.get`/`prefs.set` 保存在 `state.settings.configOverrides`（19 项，受只读闸限制）。

### 设置 → Agent 控制台（一层导航：总览 ｜ AGENTS.md ｜ 诊断 ｜ 更多）

| 页面 | 能力 | 数据来源 |
|---|---|---|
| **总览** | 关注区计入诊断问题与 `diagnostics.worst`、指令文件问题和非 `FULL` 模块，只留一个「查看诊断」入口；今日卡卡头放 `刷新` + `编辑 AGENTS.md`，展示紧凑指标（Tokens/调用/缓存命中率）、四桶、回放进度与更新时间；新增环境与状态 meta 条（模块 N/M、Profile · DSH 版本、会话/工具/预设、备份、能力缺失）；「技术详情」展开完整环境（含 `installDir`/`cwd`/`storageRoot`/`readOnly`）、能力、计数与模块表（state/detail/methodCount）。首屏仍只调用 `overview.summary`，支持 `{refresh:true}` | `overview.summary` |
| **AGENTS.md** | 文件选择、编辑器、保存/冲突/备份、11 条校验（校验项数与字节摘要）；「范围与预算」含指令文件链（路径/来源/字节/生效/重复/预算省略/截断 Badge、限高）、预算进度条、超预算提示，以及「查看生效指令」按需调用 `instruction.preview` 弹窗（只读）；`agents.diff` 截断时在保存确认/备份 diff 上方提示；「模板」弹窗在「使用 / 管理」双模式：模板列表（内置 + 用户，来源/分类/搜索）、变量填写（必填或未声明占位符阻塞，可选无默认不阻塞）、未保存草稿插入确认、「预览写入」`templates.preview` → 确认 → `templates.apply`（备份 + 乐观锁，成功刷新编辑器）、用户模板新建/编辑/删除/导入/导出（内置只读） | `agents.*`、`templates.*`、`instruction.preview` |
| **诊断** | 结论行、只展开问题项、全部检查按组显示通过 `x/y`；问题卡/检查行对 instructions 组提供「打开 AGENTS.md」跳转，影响/建议两列弱标签，`CopyButton` 带 `aria-live`；导出预览超过 60,000 字符提示截断（复制/下载仍全文）；「技术详情」首次展开才调 `health.summary`，聚合行 + 子视图 pills（概览/插件/设置/分区/漂移/兼容/来源），切换时按需调用 `health.plugins/settings/sections/drift/compat/origins` 并缓存于本次展开、独立错误重试；漂移支持 `checked=false` 显示未检查与可选 bundle 深检按钮（点击才发 `includeBundles:true`）；来源支持可选只读探测按钮（点击才发 `probe`）；AI 追问、导出、仅插件存储的安全修复 | `diagnostics.*`、`health.*` |
| **更多** | 页内分段分类，6 个紧凑面板按需加载并保留已访问状态；没有侧栏/二级页签组；写操作均需确认 | 见下表 |

#### 「更多」六个面板

| 面板 | 能力 | 数据来源 |
|---|---|---|
| **工具** | 工具清单搜索，来源/当前 Agent 可见性/调用次数/成功率/最近调用；详情含 schema、三层可见性、定义检查、历史与错误聚类；只读，不执行/探测工具 | `tools.list`、`tools.detail` |
| **运行时** | 活跃 Agent、预设清单、默认模型、预设详情（组合/脱敏 YAML）；脱敏 JSON 导出；导入差异预览与应用（只写插件自有 `meta/imports/` 快照，不改宿主配置，需确认且受只读闸限制） | `meta.agents`、`meta.presets`、`meta.preset`、`meta.export`、`meta.importPreview`、`meta.importApply` |
| **指令预览** | 预算与文件链、文件侧重组预览、会话精确块与文件对比（需先加载会话列表）、体积趋势按需展开；全程只读 | `instruction.summary/chain/preview/session/compare/trend`、`sessions.list` |
| **会话分析** | 只读深度分析（归档/删除归宿主侧栏与 message-ops 会话管理）：搜索、仅看已归档切换、刷新、分页；详情含 stats/toolUsage/files/web/lineage；不提供归档写按钮或删除 | `sessions.list`、`sessions.detail`（`sessions.archive`/`unarchive` 仅保留 RPC 兼容） |
| **工作区** | 观察到的根目录与忽略规则、干跑扫描、保存忽略、后台开始打包（确认）、轮询进度、取消/清除（确认）、下载 ZIP；上限文件 5,000 / 总量 256 MiB / 单文件 32 MiB / 深度 24 | `workspace.pack.info/scan/setIgnore/start/status/cancel/clear`、`GET /__agent-control-center/pack?token=…` |
| **远程** | 本地状态；Cloudflare API token 保存/清除（密码框永不回显、清除确认）；zones/tunnels 按需点击加载；preview → 确认 → apply（Cloudflare Tunnel/DNS，受只读闸限制）；connector 命令与公网 verify；不启动本机进程 | `remote.status/setToken/clearToken/zones/tunnels/preview/apply/connector/verify` |

### 设置 → 使用统计（`agent-control-usage`）

| 区域 | 能力 |
|---|---|
| 控制行 | 日期切换（可用日下拉）、采集开关（轻量 pill，保持 `role=switch` 与文案）、更新时间、刷新；顶部刷新同时刷新 usage 与 quota |
| 主卡 | 四指标网格（花费、总 tokens、调用次数、缓存命中率）、峰谷 Badge、四桶四个小格、更新时间、价格/未定价/多币种脚注；未定价 `+N` 徽标；缺币种/多币种显示 `—` |
| 订阅额度 | 仅当 `quota.list` 有可用来源时显示；卡头来源数 + 「刷新额度」；来源两行布局（来源/套餐/状态 + 短窗口名摘要）；完整窗口名、进度条、检测、OpenDesign 登录收进「额度详情」 |
| 趋势与模型 | 首次展开才加载；单焦点每日图表（`role=img`，汇总 `aria-label`）；模型 / Provider 切换，Provider 首次切换懒加载 `usage.byProvider({days:30})`，独立错误重试并跟随刷新；**用量日历**（`usage.calendar` 懒加载，4/13/26/52 周自然周热力图、Tokens/成本切换、选日读数与键盘滑块、峰值/连续天数/未定价天数统计） |
| 用量记录 | 首次展开才加载；时间、模型/路由、分桶明细、tokens、费用；50 / 200 条切换并保留 |
| 高级 | 日志上限；**价格与峰谷**（`usage.prices` 展示来源/已解析单价/峰谷/节假日与近期未定价模型；补价预填与 `usage.prices.set` 新增/编辑/删除插件内价格覆盖，锁内事务 + 只读闸，保存后按新价重算）；台账自检（按钮触发 `usage.diagnose`）；支持额度来源指南（展开时懒加载 `quota.catalog`）；统计范围、价格来源、一致性、回放详情；台账重算（`window` / `full`，必须确认后 `usage.recompute`，成功后刷新总览/自检/上限） |

### 设置 → 模型

- **温度** 小条（`settings.models.footer`）：开关、快捷档位（0.00–1.00）、0–2 数值（步进 0.05）、可见 warning 文案、保存；状态在 `state.json`。关闭时只移除本插件写入的 `temperature`。
- 模型页「时间上下文时区」小条（`timezone.get`/`timezone.set`）：查看/开关/选择任意 IANA 时区改写宿主 time-context 提醒的时区标签/偏移与浏览器时区说明行，下一轮模型对话热生效；初始读取 `config.timeContextTimeZone`（默认来源），可一键恢复配置默认；用户覆盖存 `state.json`。

## 二、后端模块（15 个，均有界面归属）

| 模块 | 文件 | UI | 方法前缀 / 入口 |
|---|---|---|---|
| A 指令文件 | `lib/modules/a-agents.js` | AGENTS.md | `agents.*` |
| B 工具 | `lib/modules/b-tools.js` | 更多 → 工具 | `tools.*` |
| C 会话 | `lib/modules/c-sessions.js` | 更多 → 会话（也被指令预览使用列表） | `sessions.*` |
| D 用量 | `lib/modules/d-usage.js` | 使用统计 | `usage.*` |
| E Agent 信息 | `lib/modules/e-meta.js` | 更多 → 运行时 | `meta.*` |
| F 诊断 | `lib/modules/f-diagnostics.js` | 诊断 | `diagnostics.*` |
| G 模板 | `lib/modules/g-templates.js` | AGENTS.md 模板弹窗（使用 / 管理） | `templates.*` |
| H 总览 | `lib/modules/h-overview.js` | 总览 | `overview.*` |
| J 指令预览 | `lib/modules/j-instruction.js` | 更多 → 指令预览（也被 AGENTS 生效预览使用） | `instruction.*` |
| K 工作区 | `lib/modules/k-workspace.js` | 更多 → 工作区 | `workspace.*`、`GET /pack` |
| L 健康 | `lib/modules/l-health.js` | 诊断「技术详情」及子视图 | `health.*` |
| M 额度 | `lib/modules/m-quota.js` | 使用统计（额度卡 / 高级指南） | `quota.*`、`usage.limits.*` |
| N 远程 | `lib/modules/n-remote.js` | 更多 → 远程 | `remote.*` |
| O 温度 | `lib/modules/o-temperature.js` | 模型页温度小条（`app.js`） | `temperature.*` |
| 时区 | `lib/modules/p-timezone.js` | 模型页时间上下文时区小条（`app.js`） | `timezone.*` |

HTTP 入口：`GET /__agent-control-center/health`（无鉴权只读状态，含 `compat`）、`POST /__agent-control-center/api`（已注册方法表）、`GET /__agent-control-center/pack?token=…`（工作区压缩包）。宿主写方法（`agents.save`/`agents.restore`、`sessions.archive`/`sessions.unarchive`、`templates.apply`/`templates.create`/`templates.update`/`templates.delete`/`templates.import`、`meta.importApply`、`diagnostics.fix`、`remote.apply`、`usage.prices.set`、`timezone.set`、`prefs.set`、`quota.opendesign.start`/`quota.opendesign.poll`/`quota.opendesign.signOut`）在兼容判定未就绪或 `readOnly` 时返回 403。

## 三、额度来源

窗口型：Claude、ChatGPT/Codex、Z.AI/GLM、Command Code、OpenCode Go、MiniMax、Gemini Code Assist、GitHub Copilot、OpenDesign（Vela）、Sub2API。
余额型：OpenRouter、DeepSeek、Moonshot、xAI、Xiaomi MiMo、New-API 家族。
详见 [18-SUBSCRIPTION-QUOTAS.md](18-SUBSCRIPTION-QUOTAS.md)。`quota.catalog` 提供只读的可用来源清单（名称、类型、登录文件/环境变量、是否需要 Key）。

## 四、配置字段

`enabled`、`storageDir`、`exposeDelete`（兼容保留的 no-op 字段）、`maxBackups`、`usageRetentionDays`、`usageReplaySessions`、`usageRecordsSessions`、`usageReplayDays`、`usageMaxLogBytes`、`aiAnalysisEnabled`（兼容保留的 no-op 字段）、`quotaProviders`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`cacheTtlMs`、`remoteProxy`、`usagePrices`、`usagePriceTablePath`、`usageBuiltinPrices`、`usageOutlierFactor`、`usagePeakWindows`、`usagePeakHolidays`、`usageOffPeakRatio`、`allowedOrigins`、`timeContextTimeZone`。
写错字段名/类型/范围 → 加载时直接报错；已删除的旧 `autoContinue*` 字段会给出警告后被忽略。

### 4.1 访问白名单 `allowedOrigins`（仅旧配置兼容）

来源信任完全归宿主：`--trusted-host` / `publicUrl` / BrowserAuth 决定请求能否进入；插件不自建 Host/Origin 围栏，只转发并记录宿主 `connection` 的判定。`config.allowedOrigins` 仍会通过配置校验，并出现在诊断「技术详情 → 来源」的「允许来源」一栏与 notes 中，但**不再参与来源判定**；它只是为旧配置保留的兼容展示。要让隧道域名或反代域名可访问，请在宿主侧配置可信 Host/`publicUrl` 与登录凭据，不要把地址写进 `allowedOrigins` 当作放行手段。

## 五、存储

默认 `$DSH_HOME/dsh-agent-control-center/`：`state.json`（含温度开关与数值、用量采集开关、工作区忽略规则、`pricing.overrides` 价格覆盖等）、`usage-ledger.json`、`audit.jsonl`、`backups/`、`templates/`、`meta/imports/`（导入快照）、`cache/`、`tmp/`（原子写临时区与工作区压缩包）。

## 六、测试与门禁

- `node scripts/build-client.mjs`：扫描 `src/client/` 拼接 `kernel.js → i18n/*.js → pages/*.js → app.js`，当前打包 5 个页面（overview/agents/diagnostics/usage/more）+ 7 个 i18n 片段（agents/common/diagnostics/more/overview/templates/usage，1921 个键）；构建期校验语法、factory 自检、zh/en key 对齐与 1.5 MiB 上限（当前产物约 983 KB）。
- `node scripts/verify.mjs`：16 个模块均登记 Host/页面/i18n/测试；tools/sessions/meta/instruction/workspace/remote 对应 `pages/more.js` + `i18n/more.js`，templates 对应 `pages/agents.js` + `i18n/templates.js`，health 对应 `pages/diagnostics.js`，temperature 对应 `app.js` + `i18n/common.js`；`REQUIRED` 含 `pages/more.js`、`i18n/more.js`、`i18n/templates.js`；同时校验 client 禁用模式、包元数据、动态 i18n key（诊断检查/分组/三条 impact-action + AGENTS 规则）和设计规则（字重 ≤500、字号尺度、页面根 gap、无 dimmed tertiary 文本色）。
- `node --test tests/*.test.mjs`：后端 + 客户端渲染/契约测试。
- `scripts/interaction-regression.py`：真实浏览器交互回归；视觉截图已在 0.40.0 真机重拍（about/about-model/about-pricing/more/agents/diagnostics/usage/usage-calendar.png）。
