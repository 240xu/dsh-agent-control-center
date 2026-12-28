# 21 · 用量面板：供应商 / 模型维度与成本

> 状态：**已实现（v0.21.0）**；本文记录数据来源、外部接口调研与取舍。
> 页面：Settings → Usage（一级入口）→ 「趋势与模型」折叠（模型 / Provider 表与用量日历）。价格与峰谷设置位于 Settings → Agent Control Center → Settings & About → Pricing & peak。

## 1. 问题

原用量页只有「某一天的 provider × model 表」和「趋势条」。用户真正想回答的两个问题是：

1. **这 30 天，每个供应商花了多少？它下面各模型各多少？**
2. **同一个模型跨供应商（官方 / 中转 / 免费池）分别用了多少？**

这两个问题不需要新的数据源：台账本来就是 `day → provider → model → bucket`
（见 `lib/core/usage-ledger.js`），缺的是**读侧的另一种分组**和**成本投影**。

## 2. 数据来源（已核实）

| 事实 | 位置 |
| --- | --- |
| 路由事件带 provider/model：`request/context`、`request/header`、`model/selection` | `usage-ledger.js` `routeFromEvent` |
| 用量事件：`assistant/message` 且带 `data.usage`，**每个 step 一条** | 宿主 `@deepseek-ai/dsh-session` 类型：`assistant/message { turn, step, message, stream, usage? }` |
| `TokenUsage` 字段：`inputTokens`（未缓存）、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens` | `@deepseek-ai/dsh-llm` |
| 台账桶字段：上述五项 + `calls`；不存单价、不存金额 | `usage-ledger.js` `BUCKET_FIELDS` |
| 计费输入 = 未缓存输入 + 缓存读 + 缓存写；总 tokens = 计费输入 + 输出 | `totalsOf()` |
| 幂等：每会话 `cursor.seq` 高水位，`event.seq > cursor` 才计入 | `foldSessionEvents()` |
| 迟到 seq：低于高水位的事件按「已计入」处理，宁可少计不重复计 | 见下方说明 |

### 为什么迟到 seq 宁可少计

高水位（`cursor.seq` 只增不减）是唯一能在有界存储下保证「同一日志回放两次不翻倍」的方案。
曾尝试用「已折叠 seq 稀疏集合」支持乱序补计，但真实日志里 usage 事实之间隔着大量非 usage 事件，
集合会持续增长并触发上限截断；截断后的条目在下次冷启动回放时被重新计入——实测 150 次调用
重放后变成 248 次。少计一条罕见的迟到事件，远好过长期把用量放大三分之一。

结论：**per-provider 和 per-model 用量都是既有事件的投影**，不需要额外埋点，
也不需要宿主新接口。成本是唯一需要新增输入的维度（单价表）。


宿主 `@deepseek-ai/dsh-llm`（0.2.3）只暴露**图片**请求计价（`LlmImageRequestPricing`），
没有任何文字 token 单价字段，因此插件不把它当价源；缺价时如实显示「未定价」，不猜。

## 3. 实现

### 3.1 读侧

- `modelSummaries(providers)`：把 provider 行翻成 model 行（同一 model 跨 provider 合并），
  provider 列表按 token 降序。
- `priceFor(prices, provider, model)`：精确 `provider+model` 优先于仅 `model` 的条目，
  这样同一模型在不同中转可以不同价。
- `costOf(totals, price)`：`(未缓存输入×input + 输出×output + 缓存读×cacheRead + 缓存写×cacheWrite) / 1e6`。
- `costRows(providers, prices)`：给每行挂 `cost`/`currency`，并返回 `unpriced` 清单与单币种合计。

### 3.2 新方法

| 方法 | 返回 |
| --- | --- |
| `usage.byProvider { days? }` | 窗口内 `totals`、`providers[]`（含 `models[]`、`cost`）、`models[]`、`unpriced[]`、`cost`、`currencies[]` |
| `usage.byModel { days? }` | 同上，`grouped: 'model'` |
| `usage.calendar { days? }` | 日历热力图：窗口内逐日 `totals` / `cost` / `currencies` / `costByCurrency` / `unpricedCount` 与统计起点、回放状态 |
| `usage.prices` | 价格来源/计数、已解析价格（含 `origin`）、覆盖项、`overridesError`、近期未定价模型与总数、峰谷配置 |
| `usage.prices.set { action, entry?/model/provider?/currency? }` | 写入 `state.json` 的 `pricing.overrides`（锁内读改写 + 校验；受只读闸限制；删除无 provider 仅移除未限定供应商的覆盖） |

两者共用 `windowUsage()`，因此与 `usage.overview` 的日表**同源**，数字不可能分叉。
窗口上限 370 天，默认 30 天。

### 3.3 配置 `usagePrices`

0.39.1 起价格解析优先级为：**`config.usagePrices` > 插件内价格覆盖（在「设置与关于 → 价格与峰谷 → 管理价格覆盖…」弹窗维护，存 `state.json` 的 `pricing.overrides`）> 本地 LiteLLM 表 > 内置 DeepSeek 日期化费率**（同一供应商+模型只允许一条覆盖；模型名匹配会去掉供应商前缀并忽略大小写；单条覆盖精确命中失败时也按规范化模型名参与回退查找，优先于内置族价），`DEEPSEEK_PRICE_AS_OF=2026-12-02`，Flash/Pro 按模型族匹配；仅 DeepSeek）。未定价条目成本为 `null`，不猜价格。配置写法：

```yaml
- id: agent-control-center
  config:
    usagePrices:
      - model: deepseek-v4.1-flash
        input: 0.28
        output: 0.42
        cacheRead: 0.028
        cacheWrite: 0.28
        currency: USD          # USD / CNY / EUR
      - provider: relay        # 可选：同一模型的中转价
        model: deepseek-v4.1-flash
        input: 0.2
        output: 0.3
```

校验（加载即失败）：字段白名单、每百万单价 `0..100000`、币种枚举、重复键拒绝、
最多 200 条；`cacheRead`/`cacheWrite` 缺省时取 `input`（常见计费方式）。

### 3.4 用量日历（0.39.1）

- `usage.calendar { days? }` 返回窗口内每天（含无数据日期）的 `hasData/totals/cost/currency/currencies/priced/unpricedCount`，窗口受保留期与统计起点限制，上限 730 天。
- 趋势区在展开时懒加载最多 182 天；前端生成 4/13/26/52 周日历热力图（7 行为周一至周日，列从每周一开始；最后一列为本周，`today` 落在末列自然位置），4 档颜色按非零值的 25/50/75 分位阈值；Tokens / 成本可切换；滑块与点击选日共用 `aria-live` 读数；切换周数或保存价格覆盖后会按对应窗口重新拉取。
- 统计条显示窗口汇总、峰值日、有数据天数、当前/最长连续与含未定价模型天数；单币种日直接按成本数值着色；同日出现多币种时，`cost=null` 但 `costByCurrency` 分别列出各币种金额（如 `$1.2 USD + ¥7 CNY`），格子颜色只取其中一个币种的金额作强度参考、绝不跨币种相加，底部说明提示多币种不可合计。

### 3.5 面板

- 四张 mini 卡：花费（未配置价格时显示「未配置价格」而不是 `$0`）、总 tokens、缓存读取占比、未定价模型数。
- 供应商表：`供应商 | 模型数 | tokens | 调用 | 缓存读占比 | 成本`，每个供应商下**内联**展开其模型行
  （`└ model`，无跳转、无新路由）。
- 模型表：`模型 | 供应商数 | tokens | 调用 | 缓存读占比 | 成本 | $/M tokens`。
- 未定价的 provider/model 组合在提示条里点名，**不计入总额**。

## 4. 同类项目调研结论（值得借鉴的部分）

| 来源 | 可借鉴 |
| --- | --- |
| `ccusage` | 缓存读/写作为一等列；成本模式区分「记录值」与「计算值」；日期层级用 `└─` 内联子行（正是本面板采用的形式） |
| OpenRouter Activity | 只暴露三个指标：Spend / Tokens / Requests；按 Model/Key 分组；`cache_hit_rate` 是核心指标 |
| OpenRouter 成本分析 | `$/M tokens` 与「相对混合单价的偏离」能直接发现异常昂贵模型 |
| LiteLLM UI | 行级列：requests/success-rate/tokens/spend；按 `model_group` + 原始 model 双维度分组（中转/回退会改变组） |
| Langfuse | `usage_details` 与 `cost_details` 分开存，按 usage type 拆分（input/output/cached/audio） |
| Portkey / Helicone | 明细保留期是可配的运维参数（30/365/无限），与汇总分开 |
| Arize Phoenix | 从 OpenTelemetry `llm.token_count.*` 汇总到 trace/session/project |

明确**不做**的（调研里被点名的伪指标）：总 token 单指标大标题（跨模型不可比）、
按请求数排模型占比（贵模型被稀释）、分钟级粒度默认开启、排行榜/3D 热力图/「年度总结」。

## 5. 已知限制

- **attribution 缺口真实存在**：宿主未发路由事件时归到 `unknown/unknown`（本机台账里 1097 次调用）。
  面板照实显示，不猜。
- **模型键不合并别名**：`deepseek-v4.1-flash` 与 `deepseek/deepseek-v4.1-flash` 是两个键。
  合并需要一张别名表，属于猜测，暂不做。
- **重试未计数**：`assistant/attempt`（失败/取消的尝试）不带 usage，`calls` 只统计成功提交的消息。
- **多币种**：不同币种各自求和；单一币种才给总额，否则只列分币种值。
- **成本是估算**：只按配置单价计算，不读供应商账单。

## 6. 后续（未实现）

- 周期对比（上一窗口 delta）与按模型的 `$/M tokens` 异常标记。
- 逐请求明细（当前台账是日桶聚合，逐请求需要新的明细层与保留策略）。
- 供应商侧账单接入（见 §7：只有少数供应商能用推理 key 拿到，且多数不支持按模型）。

## 7. 外部接口：额度可查，用量报表多数不可查（2026-12-01）

> **决定（写在这里，避免再被误读）：本页的用量数字一律来自本地会话台账（`usage.byProvider` /
> `usage.byModel` / 日表），不调用任何远程用量接口。** 远程接口只用于「额度窗口」那一块
> （`quota.list`，供应商自己报「还允许多少」）。两者是不同问题，不能互相替代。

### 7.1 两件事，分清

| | 额度窗口（插件已实现） | 用量/成本报表（本插件只用本地） |
| --- | --- | --- |
| 问题 | 「这个套餐/账户还剩多少」 | 「过去 N 天，每个供应商、每个模型用了多少」 |
| 来源 | 供应商接口（key 可查，很多是客户端私有端点） | **本地会话事件**（`assistant/message.usage`） |
| 插件方法 | `quota.list` | `usage.byProvider` / `usage.byModel` / `usage.overview` |
| 覆盖 | 16 种 flavour：Claude 订阅、Codex、Z.ai coding plan、Command Code、opencode-go、MiniMax coding plan、Gemini Code Assist、GitHub Copilot、OpenRouter、DeepSeek、Moonshot、xAI、小米 MiMo、OpenDesign/Vela、Sub2API、New-API | 所有 provider（含中转、免费池） |

**上一版文档写过「xAI / Cohere / Groq / Gemini 按 key / Z.ai / MiniMax / command-code /
opencode-go / Vela / Sub2API —— 这些只能本地记账」，把「额度接口」误当成「用量报表接口」，
是错的。** 事实是：这些供应商里大多数**能用 key 查额度窗口**（插件已实现并实测：
opencode-go 5h/周/月、Z.ai coding plan、MiniMax coding plan、Command Code credits、
Copilot、Gemini Code Assist 等）；但**按模型的用量/账单报表**多数没有公开 API，
所以用量仍由本地台账计算。

### 7.2 本轮实测（2026-12-01，本机真实凭据，只读 GET）

| 中转 | `/v1/models` | `/api/log/token`（sk- Key） | `/v1/usage`（sub2api） | 结论 |
| --- | --- | --- | --- | --- |
| `straitapi.com`（New-API） | 200 | **200，返回按模型日志**（`model_name`/`prompt_tokens`/`completion_tokens`/`quota`） | 404 | 用量可查，但本插件**不使用**（§7.0 决定） |
| `workbuddy.sepic.space` | 200 | 404 | 404 | 仅 OpenAI 兼容，无额度/用量接口 |
| `amr-link.open-design.ai` | 200 | 404 | 404 | 仅 OpenAI 兼容 |
| `zen.sepic.space` | 401（key 未通过） | 401 | 401 | 未证实 |

> 记录这些是为了说明「为什么不做远程用量」：即使某个中转能查，口径、单位、分页、
> 计费规则各不相同，混进本地台账会污染口径；本地台账对所有 provider 一致。

### 7.3 若将来要接远程用量（未实现，明确边界）

只考虑能用**推理 key** 拿到、且**按模型**给数的端点，并单独标注来源：

- OpenRouter `/api/v1/generation?id=`（单请求）、`/api/v1/key`（key 级）
- New-API `/api/log/token`（按模型日志，sk- Key 可用）
- Fireworks `/v1/accounts/{id}/billingUsage`（`modelName`、`costNanoUsd`）
- 其余（OpenAI / Anthropic / Mistral）需要管理员 key，不作为 BYO-key 的默认能力

接入时必须满足：独立字段 `source: 'provider'`、不并入本地总额、UI 明示来源与时间窗。

### 7.4 标准与数据模型（本地台账对齐这些命名）

- **OpenTelemetry GenAI semconv**：`gen_ai.usage.input_tokens` / `output_tokens` /
  `cache_read.input_tokens` / `cache_write.input_tokens`；**没有标准 cost 属性**。
- **LiteLLM spend-log**：`model_group` + `prompt/completion/total_tokens` + `spend`；
  回退/中转会改 group，需同时记录 `metadata.original_model_group`。
- **Langfuse**：`usageDetails` 与 `costDetails` 分开，按 usage type 建键，拒绝估算 token。
- **Fireworks**：金额用整数 `costNanoUsd`，避免浮点累加误差。
- 本插件对应：`inputTokens`（未缓存）/`outputTokens`/`cacheReadTokens`/`cacheWriteTokens`/
  `reasoningTokens`（展示子集，不重复计）；成本=单价×token，显式标注「估算」。

### 7.5 同类项目可借鉴的展示

- ccusage：缓存读/写是一等列；`└─` 内联子行；记录值 vs 计算值分开。
- OpenRouter Activity：只暴露 Spend / Tokens / Requests；`cache_hit_rate` 是核心指标。
- LiteLLM UI：行级 requests / success-rate / tokens / spend。
- Portkey / Helicone：明细保留期可配（30/365/无限），与汇总分离。
- 明确不做：总 token 大标题、按请求数排模型占比、分钟级默认粒度、排行榜/年度总结。

### 7.6 已知限制

- 宿主未发路由事件时归入 `unknown/unknown`（本机台账约 1,097 次调用），面板照实显示。
- 模型别名不合并（`deepseek-v4.1-flash` ≠ `deepseek/deepseek-v4.1-flash`）。
- `calls` 只统计成功提交且带 usage 的消息；失败重试的 `assistant/attempt` 不计。
- 多币种分别求和，单一币种才给总额。

## 9. 数据准确性：口径与已知边界（0.29.3）

| 维度 | 口径 | 现状 |
| --- | --- | --- |
| 供应商标识 | 事件里的 `request/context` / `request/header` / `model/selection` 提供 provider+model | 账本**按会话记住最后一次路由**（`routes`），重启后仍能归属；fork 会话从前缀继承 |
| 缓存命中率 | `cacheRead / (uncachedInput + cacheRead + cacheWrite)`，四桶按宿主 `TokenUsageProjection` 互斥 | 真实数据约 98.9% |
| 峰谷 | 每条事实按**事件时间**归窗；峰时价计峰段、谷段乘 `usageOffPeakRatio` | 新写入/重算覆盖的天为 100%；早于 0.24.1 且超出回放上限的天显示 `flat`（无法精确拆分） |
| 成本 | 价格来源优先级：配置 > 本地 LiteLLM 表 > 内置 DeepSeek 价；谷时折扣只给声明了 `offPeak` / `offPeakRatio` 的价格 | 每行带 `costMethod`（split / partial / flat） |
| 重算 | `usage.recompute` 最多读 `usageReplaySessions` 个会话 | 覆盖不到的更早日期**保留不删**（`carriedDays`）；活动会话的尾部由实时 fold 补齐 |

### 为什么要「按会话记住路由」

插件只在 `session/event` 上看到事件。一次请求的 provider/model 来自请求头事件，而用量事件
（`assistant/message`）不一定紧跟在它后面。进程重启时若某一轮正在进行，此刻只有用量事件、
没有可学的路由事件 —— 早期版本会把它们记成 `unknown/unknown`，且游标已推进，回放无法纠正。
现在账本自身保存 `routes[sessionId]`，实时 fold 优先用它。

## 10. 超大日志会话（0.30.1）

自动回放只读不超过 `usageMaxLogBytes` 的会话日志（默认 128 MiB，可在 `cordis.yml` 配、
也可在使用统计页的「统计上限」里按部署覆盖）。

- 超过上限的会话**不参与自动统计**，页面顶部会列出数量、合计大小、上限和**具体会话 id**；
- 提高上限后，下一次回放会把它们计入（不需要重算）；
- 本机实测：唯一被跳过的会话是 31.9 MiB（压缩）/ 105 MB JSON / 46,483 事件，
  折叠耗时不足 1 秒——旧默认 24 MiB 定低了，现在 128 MiB 下 skipped=1 → 0，
  当日调用数 274 → 521。
- `usage.recompute` 是显式全量重建，不受该上限约束（它由用户主动触发，慢一点可接受）。

> **0.41.0 设置位置变更**：日志上限（`usageMaxLogBytes`，UI 按 MiB 输入）、`usageRetentionDays`、`usageOffPeakRatio`、`usagePeakWindows`、`usagePeakHolidays`、`usageOutlierFactor`、`usageBuiltinPrices` 已移入「设置与关于」（`usage` / `pricing` 分类），通过 `prefs.set` 写入 `configOverrides`。`usage.limits.get` / `usage.limits.set` 后端 RPC 仍保留为兼容方法，但直接读写同一个 `configOverrides.usageMaxLogBytes`（与 `prefs` 同一存储，返回 `source: 'state'|'config'|'default'`），前端 `LimitsEditor` 已删除。使用统计页的「高级」改名为「数据维护」，只保留台账自检（`usage.diagnose`）、统计口径说明与确认后的台账重算（`usage.recompute`）。`usagePriceTablePath` 仍可在 `cordis.patch.yml` 中配置（本地表限 20 MiB 读取），但不再允许界面热覆盖。
