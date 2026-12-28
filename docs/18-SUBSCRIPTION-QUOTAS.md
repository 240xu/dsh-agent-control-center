# 订阅额度与账户余额（16 家提供方）

> 页面：设置左侧一级入口「**使用统计**」里的「订阅额度」卡（设置项在「**设置与关于 → 订阅额度**」）。方法：`quota.list` / `quota.catalog` 与 `quota.opendesign.status`/`start`/`poll`/`signOut`（`quota.summary` 已于 0.41.0 删除，前端从未调用）；模块 id：`quota`。

本地台账回答「我用掉了多少」，这块回答「套餐还允许多少 / 账户还剩多少钱」。两者来源不同，页面分开显示。

**默认离线**：`quotaProviders` 为空时插件**不发任何网络请求**。配置后每个提供方一次 GET/POST，结果缓存 300 秒。

## 支持矩阵

| flavor | 提供方 | 类型 | 端点 | 凭据来源 | 来源出处 |
|---|---|---|---|---|---|
| `anthropic-oauth` | Claude 订阅 | 窗口 | `GET /api/oauth/usage`（`claude.ai` 的设置页同源） | `~/.claude/.credentials.json` 的 `claudeAiOauth.accessToken` | dsh-usage-limits、dsh-provider-quota、OpenUsage |
| `codex-chatgpt` | ChatGPT / Codex 订阅 | 窗口 | `GET {base}/wham/usage`（base 含 `/backend-api`）或 `{base}/api/codex/usage` | `~/.codex/auth.json` 的 `tokens.access_token`（+ `account_id`） | usagenometer、dsh-provider-quota、OpenUsage |
| `zai-coding-plan` | Z.ai / 智谱编码套餐 | 窗口 | `GET {base}/api/monitor/usage/quota/limit` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `ZHIPU_API_KEY` / `BIGMODEL_API_KEY` | dsh-usage-dock、dsh-quota-monitor、OpenUsage |
| `command-code` | Command Code | 窗口+积分 | `GET /alpha/billing/credits` | `COMMANDCODE_API_KEY` 或 `~/.commandcode/auth.json` | dsh-provider-quota、OpenUsage |
| `opencode-go` | OpenCode Go | 窗口 | `GET https://opencode.ai/zen/go/v1/usage` | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` / `ZEN_API_KEY` | dsh-multi-quota、dsh-provider-quota、usagenometer |
| `minimax-coding-plan` | MiniMax 编码套餐 | 窗口 | `GET {base}/v1/api/openplatform/coding_plan/remains`（国内 `api.minimaxi.com`，国际 `api.minimax.io`） | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` | dsh-quota-monitor |
| `gemini-code-assist` | Gemini Code Assist | 窗口 | `POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` | `~/.gemini/oauth_creds.json` 的 `access_token` + Google Cloud `project` | dsh-provider-quota、OpenUsage |
| `github-copilot` | GitHub Copilot | 窗口 | `GET https://api.github.com/copilot_internal/user` | `COPILOT_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`，或 `~/.config/gh/hosts.yml` 的 `oauth_token` | aistat、OpenUsage |
| `openrouter` | OpenRouter | 余额 + Key 限额 | `GET /api/v1/credits`（账户总额/已用）+ `GET /api/v1/key`（Key 限额、`effective_budget`、免费模型每日请求） | `OPENROUTER_API_KEY`（或 `OPENROUTER*_API_KEY`） | OpenRouter API 文档、OpenUsage、dsh-quota-monitor |
| `deepseek` | DeepSeek | 余额 | `GET /user/balance` | `DEEPSEEK_API_KEY` | OpenUsage、dsh-quota-monitor |
| `moonshot` | Moonshot / Kimi API | 余额 | `GET {base}/v1/users/me/balance`（国内 `api.moonshot.cn`，国际 `api.moonshot.ai`） | `MOONSHOT_API_KEY` / `MOONSHOTAI_API_KEY` / `KIMI_API_KEY` | OpenUsage、dsh-quota-monitor |
| `xai` | xAI / Grok | 余额 | `GET {base}/api-key` | `XAI_API_KEY` | OpenUsage |
| `xiaomi-mimo` | 小米 MiMo | 余额 | `GET {base}/v1/platform/balance`（`tp-` 开头的套餐密钥走 `/v1/platform/token_plan`） | `XIAOMI_API_KEY` / `MIMO_API_KEY` | dsh-quota-monitor |
| `sub2api` | **Sub2API 中转站** | 窗口+余额 | `GET {base}/v1/usage`（钱包、Key 额度、`rate_limits[]` 的 5h/1d/7d 窗口，一次拿全） | `SUB2API_API_KEY`（sk- Key） | sub2api `handler/gateway_handler.go` |
| `new-api` | **New-API / One-API 家族中转站** | 余额 | `GET {base}/api/user/self` → `data.quota`（剩余）/`data.used_quota`（已用），单位 = `quota_per_unit`（默认 500000/USD） | 站点**访问令牌**（sk- Key 会被拒） | new-api `router/api-router.go`、`controller/user.go` |

`quota.catalog` 会把这张表（不含凭据值）直接返回给页面，所以前端不需要硬编码厂家名单。

> **OpenDesign 是本机唯一免凭据的一家**：`baseUrl` 默认 `http://127.0.0.1:7457`（portal），端口里的 daemon 地址由 `install-info` 动态发现，所以 OpenDesign 升级换端口也不用改配置。它给的是 Vela 订阅的 `designPlanWindows`（5 小时 / 每周的 `remainingCredits`/`limitCredits`）和 `balanceUsd`；**积分不是美元**（10000 credits = $1），页面只把 `balanceUsd` 当钱显示，积分数量放在备注里。

> 说明：只有 OpenRouter / DeepSeek / Moonshot / xAI / 智谱 的端点是**公开文档**里的；其余是各家客户端内部接口（网页控制台或 CLI 用的那个），随时可能变。因此解析失败一律返回 `invalid_response`，不会猜一个百分比。

## 自动识别（默认开启）

![历史截图：早期版本自动识别与跳过端点说明（当前布局见 README 与设置 → 使用统计）](assets/archive/usage-auto-detect.png)

*历史截图（0.9/0.10 时期独立卡片布局，归档于 `docs/assets/archive/`）：早期版本的「Auto-detected」徽标与跳过原因列表；当前额度摘要收进「使用统计 → 订阅额度」卡，完整检测结果在「额度详情」。*

不用把 key 再抄一遍：插件会读当前 profile 的模型 provider 配置，认出它已经指向哪一家，然后直接查额度。

| 来源 | 怎么认 | 凭据 |
|---|---|---|
| **模型 provider**（`cordis.patch.yml` / `cordis.yml` 的 `providers.*`） | 只读 `baseURL` 与 `apiKeyEnv` 两个字段：域名命中已知厂商就用对应 flavor；只有默认端点时才用 ref 名推断 | `credentials.resolve(ref)` —— 宿主自己的凭据服务解析，**不读凭据文件、不打印值** |

> 已知厂商的额度路径按**厂商根地址**拼（`vendorQuotaBase` = `baseURL` 的 origin），不沿用模型 provider 的路径前缀：`https://openrouter.ai/api/v1` 只取 origin `https://openrouter.ai`，再拼 `/api/v1/credits`；模型 provider 的 `baseURL` 带的是聊天接口的子路径（`/v1`、`/api/v1`、`/api/coding/paas/v4`），不能直接当额度根地址。未知中转站（指纹识别）保留路径，只去掉结尾 `/v1`，因为中转可以挂在子路径下。
| **未知中转站** | 两条指纹：`GET /v1/usage` 命中 Sub2API 的 `mode/quota/rate_limits`，或 `GET /api/user/self` 命中 New-API 的 `data.quota` | 同上 |
| **本地登录** | `~/.claude/.credentials.json`、`~/.codex/auth.json`、`~/.gemini/oauth_creds.json`、`~/.config/gh/hosts.yml`、`~/.commandcode/auth.json` 存在即接管 | 文件本身 |
| **本机 OpenDesign daemon** | `127.0.0.1:7457` 的 `install-info` 有响应就接管 | 不需要 |

界面上每家自动发现的提供方带「自动发现」徽标；底部一行写「自动发现 N 家，跳过 M 个端点」，并把每个跳过的**原因**列出来（例如 AMR 网关没有额度接口、未知中转站两条指纹都不匹配、凭据 `X` 解析不到）。**不会猜**：认不出来就不显示数字。

真机实测（本机 `web` profile 的 7 个 provider）：

| provider | 结果 |
|---|---|
| `opencode-go`（`OPENCODE_GO_API_KEY`） | 识别为 OpenCode Go，rolling 62% / weekly 24% / monthly 62% |
| `zen`（`ZEN_API_KEY`，自定义中转 `zen.sepic.space`） | 跳过：两条指纹都不匹配（错误地按 ref 名猜成 OpenCode Go 的旧逻辑已删除） |
| `myopendesign` / `opendesgin`（AMR 网关） | 跳过并说明「只有 /v1/models，没有额度接口」 |
| 本机 `gh` 登录 | 识别为 GitHub Copilot，Chat 0%（200 次额度） |
| 本机 OpenDesign daemon | 识别为 OpenDesign，`go` 计划、$1、5h 25%、weekly 68% |

关掉：`quotaAutoDetect: false`，此时插件不发任何检测请求，只按 `quotaProviders` 显式配置工作（与 0.10 行为一致）。检测结果与额度本身共用缓存（秒数 `quotaCacheSeconds` 默认 300，可在「设置与关于 → 订阅额度 → 高级」热改），`force` 会一起刷新。在界面修改/首次设置/重置 `quotaProxy` 或 `quotaProviders` 会立即清空探测缓存、结果缓存与负缓存（0.41.0 起旧 in-flight 探活也不会回写覆盖新缓存）。

## 配置

```yaml
- id: agent-control-center
  config:
    quotaProviders:
      # 本地登录型：不给凭据也能读（用官方客户端登录过即可）
      - { id: claude, flavor: anthropic-oauth, label: Claude Max }
      - { id: codex, flavor: codex-chatgpt, label: Codex Pro }
      - { id: copilot, flavor: github-copilot }
      # API key 型：从环境变量读，配置里不放明文
      - { id: or, flavor: openrouter, apiKeyEnv: OPENROUTER_API_KEY }
      - { id: ds, flavor: deepseek, apiKeyEnv: DEEPSEEK_API_KEY }
      - { id: glm, flavor: zai-coding-plan, apiKeyEnv: ZAI_API_KEY }
      - { id: go, flavor: opencode-go, apiKeyEnv: OPENCODE_GO_API_KEY }
      # 区域/网关由 baseUrl 决定，mock 与自建网关都走这一项
      - { id: ms, flavor: moonshot, baseUrl: https://api.moonshot.ai, apiKeyEnv: MOONSHOT_API_KEY }
    quotaCacheSeconds: 300
    quotaProxy: http://172.30.66.1:1091   # 需要 HTTP 代理出网时才写
```

每个条目可用字段：`id`、`flavor`、`label`、`enabled`、`baseUrl`、`apiKey`、`apiKeyEnv`、`credentialsPath`、`organization`、`project`（Gemini Code Assist 必填，或用 `GOOGLE_CLOUD_PROJECT`）。写错字段名、未知 `flavor`、重复 `id` 都会在**加载时**报错。

## 行为与安全边界

- **默认离线**、每提供方一次请求、300 秒缓存 + 单飞；429/5xx/网络失败按 `Retry-After`（上限 300 秒）负缓存。
- **凭据只进请求头**：从登录文件或环境变量读出的 token 只用于 `Authorization`，不落盘、不进日志、不回传（单元测试逐字节检查）。
- **失败是状态不是数字**：`unauthenticated` / `rate_limited` / `not_found` / `provider_error` / `invalid_response` / `unreachable`，页面显示徽标与原因。
- **不写别人的文件、不刷新 token**：只读登录文件，绝不改写；token 过期就报 `unauthenticated` 并提示重新登录。
- 需要第二个请求的：Gemini 的窗口（先 `loadCodeAssist` 取项目，再 `retrieveUserQuota`；项目 ID 可放配置避免多打一次）；OpenRouter（`/credits` 账户余额 + `/key` Key 限额与免费模型每日请求，两者互不阻塞——任一成功仍出卡片并注明另一半失败原因）。

## 界面

![历史截图：早期版本 OpenDesign 额度展示](assets/archive/usage-quota-opendesign.png)

*0.10.0 实测：OpenDesign 真实数据（`go` 计划、$1 余额、5 小时窗口 25%、每周 67.9%）；同块的 Claude / OpenRouter 分别因为未登录和没配 key 显示 `Not signed in` 并给出原因。*

![历史截图：早期版本多提供方额度块（mock 数据）](assets/archive/usage-quota-all.png)

*0.9.0 实测截图（mock 数据）：同一块里同时显示窗口型（Claude / Command Code / OpenCode Go / Copilot）与余额型（OpenRouter / DeepSeek / Moonshot / xAI），每行带重置倒计时与已用/总量。*

## 实测（隔离 profile `accverify`）

用本地 mock 端点起了一套「十家提供方」的假响应，走真实 HTTP、真实凭据文件读取、真实浏览器：

| 提供方 | 结果 |
|---|---|
| Claude | `5 小时窗口 37%`、`7 天窗口 67%`、额外用量 `$12.5` |
| Command Code | `5 小时窗口 20%`（12/60）、`每周窗口 25%`（150/600）、本月剩余积分 `27.5` |
| OpenCode Go | `rolling 42.5%`、`weekly 12%`、`monthly 3%` |
| GitHub Copilot | `Premium 请求 25%`（300 − 225）、`Chat 不限量` |
| Gemini Code Assist | `Gemini Pro 60%`、`Gemini Flash 10%`（POST 带 project） |
| Z.ai 编码套餐 | `5 小时窗口 42%`、`每周窗口 13%`（unit 3/5 → 5h，unit 6/1 → 周） |
| OpenRouter | 账户余额 `$15.75`（总额 20 − 已用 4.25）；Key 额度 24.5/100；免费模型每日请求 12/50 等（来自 `/key`，见 `tests/quota.test.mjs`） |
| DeepSeek | 余额 `¥12.3`（含赠金/充值拆分） |
| Moonshot | 余额 `¥88.5`（含代金券） |
| xAI | 余额 `$7.5`（已用 2.5 / 总额 10） |

`quota.list` 一次调用 10/10 成功、0 失败、0 凭据泄漏；浏览器块渲染全部通过、0 console error。单元测试 32 条覆盖 16 家的 URL/方法/鉴权头/字段映射、401/429/500、缓存与负缓存、配置校验，以及代理隧道（CONNECT 请求行 + 真实 HTTPS 穿越）。

**OpenDesign 真实环境验证（2026-11-30，本机 daemon）**：

| 项 | 值 |
|---|---|
| 状态 | `ok`（无需凭据） |
| 订阅 | `go` |
| 余额 | `$1.00`（10000 积分） |
| 5 小时窗口 | 已用 25%（剩余 37520 / 50000） |
| 每周窗口 | 已用 67.9%（剩余 48153 / 150000） |

同一次调用里未登录的 Claude / 未配 key 的 OpenRouter 分别返回 `unauthenticated` 并给出它找过的文件路径与变量名 —— 降级是可见的，不是 0。

## 已知未实现

| 提供方 | 原因 |
|---|---|
| Cursor | 额度在 `api2.cursor.sh` 的 gRPC 风格接口，鉴权 token 存在 Cursor 的 SQLite（`state.vscdb`）里；要实现得先读 SQLite。 |
| Perplexity | 只能靠浏览器会话 cookie（`Cookie` 头），不是 API key。 |
| Mistral 管理台 | 同上是 cookie + CSRF。 |
| Kimi 编码套餐 | 端点是 `GET {base}/coding/v1/usages`，但响应字段没有可交叉验证的来源，先不做，免得乱猜。 |
| Grok Build / Devin / Meta Muse | 端点在 `cli-chat-proxy.grok.com` / `server.codeium.com` / `api.meta.ai`，字段未核实。 |
| Antigravity CLI | 额度只在本地 statusline 或回环 gRPC 服务里，不是 HTTP 接口。 |
| 本地日志类（Amp、Codebuff、Crush、Droid、Goose、Kilo、Kiro、Mux、OpenClaw、Pi、Qwen CLI、Roo、Zed、Kimi CLI） | 数据来自各家本地 JSONL/SQLite，不是额度接口；属于「本地用量扫描」，与本期「额度查询」是两条路。 |

如果你手上有其中任一的真实响应样例，加一个 flavor 只需要在 `lib/core/quota.js` 加一条「URL + 凭据 + 解析函数」，其余（缓存、负缓存、鉴权、UI、i18n）都不用动。

> **界面编辑位置（0.41.0）**：`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy` 与 `quotaProviders` 均属于 16 项 `EDITABLE_CONFIG_FIELDS`，可在「设置与关于 → 订阅额度」（部分在「高级」折叠内）修改并热生效（存 `state.settings.configOverrides`）。`quotaProviders` 的 `apiKey` 在界面显示为 `[redacted]`，原样提交会保留已存密钥，推荐改用 `apiKeyEnv` 环境变量名。
