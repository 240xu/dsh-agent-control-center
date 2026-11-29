# 订阅额度窗口（Claude / Codex / GLM）

> 页面：**Usage** 页里的「订阅额度窗口」块；方法：`quota.list` / `quota.summary`；模块 id：`quota`。

本地台账回答「我用掉了多少」，这块回答「套餐还允许我多少」。两者算法不同、来源不同，页面分开显示。

## 三个提供方端点（社区逆向，非官方文档）

| 提供方 | 端点 | 关键字段 | 来源 |
|---|---|---|---|
| Claude（Pro/Max 订阅） | `GET https://api.anthropic.com/api/oauth/usage`，头 `Authorization: Bearer <~/.claude/.credentials.json 的 claudeAiOauth.accessToken>` + `anthropic-beta: oauth-2025-04-20` | `five_hour` / `seven_day` / `seven_day_opus` / `seven_day_sonnet` 各带 `utilization`（0–100）与 `resets_at`；`extra_usage` 为按量积分池；任一 bucket 可为 `null` | [claudeops-tui 文档](https://github.com/FullFran/claudeops-tui/blob/main/docs/oauth-usage-endpoint.md)、[claude-usage-display](https://github.com/btobiasde/claude-usage-display/blob/main/docs/ANTHROPIC_API.md) |
| OpenAI Codex（ChatGPT 套餐） | base 含 `/backend-api` 时 `GET {base}/wham/usage`，否则 `GET {base}/api/codex/usage`（官方 base `https://chatgpt.com/backend-api/`） | `plan_type`、`rate_limit.{primary,secondary}_window` 的 `used_percent` / `limit_window_seconds` / `reset_after_seconds` / `reset_at`，`additional_rate_limits[]` 为额外命名额度；窗口语义（5h/周）由时长推导 | [codex 源码引用整理](https://jackin.tailrocks.com/research/product/desktop/usage-provider-apis/02-codex-api/) |
| 智谱 GLM Coding Plan | 国内 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`，国际 `https://api.z.ai/api/monitor/usage/quota/limit` | `data.limits[]` 的 `type`（`CREDIT_LIMIT`/`TOKENS_LIMIT`/`TIME_LIMIT`）、`percentage`、`usage`/`currentValue`/`remaining`、`nextResetTime`（Unix ms），`unit`+`number` 编码窗口（`unit=3,number=5`→5 小时；`unit=6,number=1`→每周） | [dsh-usage-dock 中文文档](https://github.com/baozhadepiqiu/dsh-usage-dock/blob/main/zhipu-coding-plan-balance-query.md)、[coding-plan-usage](https://github.com/since2006/coding-plan-usage) |

三个端点都**没有官方文档**，属于逆向出来的私有接口，提供方可以随时改动。因此这里的实现原则是：字段对不上就报 `invalid_response`，绝不猜。

## 配置（默认关闭，开启前插件不发任何网络请求）

```yaml
- id: agent-control-center
  config:
    quotaProviders:
      - id: claude
        flavor: anthropic-oauth        # 读 ~/.claude/.credentials.json
        label: Claude Max
      - id: codex
        flavor: codex-chatgpt          # 读 ~/.codex/auth.json
        label: Codex Pro
      - id: glm
        flavor: zai-coding-plan        # 需要 key
        apiKeyEnv: GLM_CODING_PLAN_KEY # 或在配置里写 apiKey（不推荐）
    quotaCacheSeconds: 300             # 0–3600，默认 300
    quotaProxy: http://172.30.66.1:1091  # 可选；只在需要 HTTP 代理出网时设置
```

每个提供方还可以写 `baseUrl`（换网关/镜像站）、`credentialsPath`（自定义登录文件）、`organization` + `project`（智谱团队版）、`enabled: false` 临时停用。写错字段名、写错 `flavor`、重复 `id` 都会在**加载时**报错（配置是显式契约，不做静默兜底）。

## 行为与安全边界

- **默认离线**：`quotaProviders` 为空时不发请求，页面说明如何开启。
- **凭据只在请求头里**：从登录文件或配置读到的 token 只用于 `Authorization`，不出现在任何响应、日志或审计里（单元测试逐字节检查）。
- **缓存**：成功结果按提供方缓存 `quotaCacheSeconds`；429/5xx/网络失败按 `Retry-After`（上限 300 s）做负缓存，避免面板每次刷新都去打第一方客户端也在用的端点。
- **失败是状态，不是数字**：`unauthenticated`（没登录/过期，或只有 API key）、`rate_limited`、`not_found`、`provider_error`、`invalid_response`、`unreachable`（含代理配置）。页面按状态渲染徽标与原因，不显示 0%。
- **不写任何东西**：只 GET；不刷新 token、不改第一方客户端的凭据文件（否则会与其自身写入冲突，见 claudeops 文档的加锁警告）。

## 界面

![Usage 页的订阅额度块](assets/usage-quota.png)

*0.8.0 实测截图：Claude mock 三个窗口（37% / 67% / 21%）与倒计时；Codex mock 缺凭据文件时显示 `Not signed in` 与原因；底部是限流脚注。*

## 实测（隔离 profile `accverify`，0.8.0）

用本地 mock 端点验证整条链路（真实 HTTP、真实凭据文件读取、真实浏览器）：

| 用例 | 结果 |
|---|---|
| `quota.list` 命中 mock（Claude payload） | `five_hour 37%` / `seven_day 67%` / `seven_day_sonnet 21%`，窗口时长 18000 / 604800 秒，`resetsIn` 正确 |
| 缺凭据文件（Codex mock） | `unauthenticated` +「找不到 …先用官方客户端登录」，**没有发请求** |
| 响应里 token 泄漏检查 | `sk-ant-mock-token` 未出现 |
| 浏览器 Usage 页 | 块标题、两个提供方、37%/67%、倒计时、`Not signed in`、限速脚注全部渲染，0 console error |

单元测试 13 条（tests/quota.test.mjs）覆盖三家字段映射、路径风格切换、401/429/超时/尺寸上限、缓存与负缓存、配置校验。
