# 21 · 用量面板：供应商 / 模型维度与成本

> 状态：**已实现（v0.21.0）**；本文记录数据来源、外部接口调研与取舍。
> 页面：Settings → Agent Control Center → Usage → 「Usage by provider and model」。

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
| 幂等：每会话 `cursor.seq` 水位，`event.seq > cursor` 才计入 | `foldSessionEvents()` |

结论：**per-provider 和 per-model 用量都是既有事件的投影**，不需要额外埋点，
也不需要宿主新接口。成本是唯一需要新增输入的维度（单价表）。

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

两者共用 `windowUsage()`，因此与 `usage.overview` 的日表**同源**，数字不可能分叉。
窗口上限 370 天，默认 30 天。

### 3.3 配置 `usagePrices`

插件**不内置价格表**（价格随供应商/时间变化，内置即过时且会误导）。只有用户配置单价才显示成本：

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

### 3.4 面板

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

## 7. 外部用量接口调研（2026-12-01）

结论先行：**能用「推理 key」直接拿到用量/账单的供应商很少**；大部分要管理员 key
或根本没有 API。这也印证了本插件的选择：**本地台账是默认口径，外部接口只作可选补充**。

### 7.1 有 API 的

| 供应商 | 端点 | key 要求 | 按模型 | 可信度 |
| --- | --- | --- | --- | --- |
| OpenAI | `GET /v1/organization/usage/completions`（`group_by[]=model`）、`/v1/organization/costs` | **管理员 key**（`sk-admin-`） | 用量是；成本 `group_by` **不支持 model** | 已验证（官方 OpenAPI 规范） |
| Anthropic | `GET /v1/organizations/usage_report/messages`、`/cost_report` | **管理员 key**（Enterprise 需 Analytics key） | 是（含 `cache_creation`/`cache_read`/`uncached_input`） | 已验证 |
| OpenRouter | `GET /api/v1/key`、`/api/v1/generation?id=`（推理 key 可用）；`/api/v1/activity`、`POST /api/v1/analytics/query`（`dimensions:["model"]`，管理 key） | 推理 key / 管理 key | `/generation` 单请求；`/analytics/query` 是聚合 | 已验证（openapi.json） |
| Fireworks | `GET /v1/accounts/{account_id}/billingUsage` | 账户 key | **是**（`modelName`、`costNanoUsd`、缓存 token 分列） | 已验证 |
| New-API / one-api | `GET /api/log/token`（`TokenAuthReadOnly`，**推理 key 可用**）；`/api/log/self/stat` | 推理 key（部分端点要用户会话） | **是**（`model_name`/`quota`） | 已验证（源码） |
| LiteLLM proxy | `GET /spend/logs`、`/global/spend/report?group_by=model` | 代理 master/管理 key | 是（`model_group`） | 已验证 |
| DeepSeek / Moonshot | `/user/balance`、`/v1/users/me/balance` | 推理 key | 否（只有余额） | 已验证 |
| Mistral | `/v1/admin/usage` | 管理员 key，**仅 Enterprise** | 否（按类别） | 已验证 |
| GitHub Copilot | `/orgs/{org}/copilot/metrics` | 组织管理员 + 策略开关 | 否（席位聚合） | 已验证 |

### 7.2 没有任何 API 的（本插件的真实覆盖范围）

xAI、Cohere、Groq（普通 key）、Google Gemini（按 key）、Together（文档被 Cloudflare 挡，
未证实）、Z.ai coding plan、MiniMax、command-code、opencode-go、OpenDesign Vela、Sub2API。

⇒ 这些**只能本地记账**。本插件的台账正是这么做的：从会话事件的 `usage` 折叠，
再用 `usagePrices` 折算成本。不要为了「看起来有接口」去猜一个远程端点。

### 7.3 标准与数据模型

- **OpenTelemetry GenAI semconv**（仍为 Development）：`gen_ai.provider.name`、
  `gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.usage.input_tokens`、
  `gen_ai.usage.output_tokens`、`gen_ai.usage.cache_read.input_tokens`、
  `gen_ai.usage.cache_write.input_tokens`。**没有标准化的 cost 属性** —— 成本永远要算或查账单。
- **LiteLLM `spend/logs`** 是事实标准形状：`model_group` + `prompt/completion/total_tokens` + `spend`，
  外加 `metadata.original_model_group`（回退/中转会改 group，两个都要记）。
- **Langfuse** 把 `usageDetails` 与 `costDetails` 分开，按 usage type 建键，
  并且**拒绝估算 token**：没有 usage 就没有成本。
- **Fireworks 用 `costNanoUsd` 整数**存金额，避免浮点累加误差（本插件目前用 1e-6 舍入的数值，
  量级够用，若要长期累计建议改整数微元）。
- 金额与成本口径：**记录值**（供应商账单）与**计算值**（单价×token）必须分开标注，
  本插件当前只有后者，UI 上也明确写「估算」。

### 7.4 据此的产品取舍

1. **不新增远程用量面板**（除已实现的额度窗口外）：管理员 key 不属于 BYO-key 用户的常态，
   强行做会让面板在多数部署里是空的。
2. **保留扩展点**：`usage.byProvider` 的返回结构已按「本地台账 + 可选外部补充」设计，
   未来接 OpenRouter `/key`、New-API `/api/log/token`、Fireworks `billingUsage` 时
   只需增加一个 `source: 'local' | 'provider'` 标记行，不影响现有聚合。
3. **价格表外部化**：后续可提供「从 LiteLLM `model_prices_and_context_window.json`
   生成 `usagePrices` 片段」的辅助命令，但价格仍由用户确认后才写入配置。
