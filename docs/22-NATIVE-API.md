# DSH 原装 API 使用清单（0.41.0 现行版）

> 目的：每个功能要么走宿主提供的服务，要么说明为什么不能走。手搓的部分集中在这里，避免以后再出现「宿主明明有、插件自己又写一遍」的重复。

## 1. 已经用上的宿主服务

| 能力 | 宿主服务 | 插件位置 | 说明 |
| --- | --- | --- | --- |
| 会话列表 / 元数据计数 / 健康检查 | `sessionQuery`（`listSessions` / `readSession` / `listEvents`） | `lib/modules/h-overview.js`、`lib/modules/f-diagnostics.js`、`lib/modules/b-tools.js` | 只读查询；独立的 `sessions` 模块已于 0.41.0 退役 |
| 用量记账的事件源 | `ctx.on('session/event')` | `lib/modules/d-usage.js` | 实时追加，回放补历史 |
| 模型供应商清单 | **`llm.listProviders()`**（0.25.0 新增） | `lib/modules/m-quota.js` | 额度发现只认宿主真正在路由的供应商 |
| 凭据解析 | `credentials.resolve(ref)` | `lib/modules/m-quota.js` | 插件从不打开凭据文件，也不碰内联 key |
| 配置文档位置 | `configEditor.documentPath` | `lib/modules/m-quota.js` | compose 文件路径由宿主给 |
| HTTP 路由 | `webServer.register` | `index.js` / `lib/core/http.js` | 来源信任归宿主（见 `docs/01-CONTRACT.md` §9.5） |
| 客户端槽位 | `slots.register` + `slots.inject` | `src/client/app.js` | 侧栏脚注 chip 走 `sidebar.footer.action` |
| 本地化 | `locale` 服务 | `src/client/i18n/` | 文案走字典，不硬编码 |
| 文件系统 | `ctx.get('fs')` + 版本闸 | `lib/modules/a-agents.js` | 写入前校验宿主版本 |

## 2. 没有走宿主、且理由成立

| 能力 | 自建实现 | 为什么不用宿主 |
| --- | --- | --- |
| 账本持久化 | `lib/core/atomic.js`（临时文件 + rename + 目录锁） | 宿主的 `storage` 是**数据形态注册表**（domain / storages 等），不是通用 KV/blob 存储；账本是插件私有数据，落在 `usage-ledger.json` 更简单也更易备份 |
| 账本聚合 | `lib/core/usage-ledger.js` | 宿主的 token meter 是**单次请求计量**，没有「按天 / 供应商 / 模型 + 峰谷分桶」的窗口视图 |
| 价格表 | `lib/core/price-table.js` | 宿主没有定价服务；价格来源（配置 / 本地 LiteLLM 表 / 内置官方价）是插件配置面的一部分 |
| 额度探测 | `lib/core/quota*.js` | 宿主的 `llm` 只管路由与模型元数据，不暴露供应商的订阅窗口 / 余额接口 |
| 诊断报告（Markdown/JSON） | `lib/modules/f-diagnostics.js`（`diagnostics.export`） | 宿主 `/export` 只导出**当前会话日志**，不提供跨插件/宿主健康的诊断报告格式（工作区 ZIP 打包模块已于 0.41.0 删除） |

## 3. 待评估（有宿主服务，但改造代价大于收益）

| 能力 | 可能的宿主服务 | 现状与代价 |
| --- | --- | --- |
| 诊断日志 | `ctx.logger` / diagnostics 服务 | 插件已有自己的诊断汇总，改用宿主日志会丢掉「一次请求里的结构化字段」，收益不明 |
| 设置持久化 | `settings` 服务 | 目前配置全在 `cordis.patch.yml`，宿主 settings 面向用户可改项，账本类数据不适合放进去 |
| 连接鉴权 | `connection.admit` | 见 `docs/01-CONTRACT.md` §9.5/§13：路由在宿主 `webserver/authorize` 之后运行，插件只需透传宿主判定；没有 `inject(['connection'])` 时降级为放行，不自建围栏 |

## 4. 检测范围的硬规则（0.25.0）

额度发现**只采纳宿主真正在用的供应商**：

1. `llm.listProviders()` 返回的 id 集合是权威名单；配置文件里有、但宿主没在路由的供应商会被跳过，理由写进 `detection.skipped`；
2. 本机登录文件（`gh` / Claude / Codex / Gemini / Command Code）**默认不采纳**，需要显式打开 `quotaDetectLocalLogins`；OpenDesign 只走控制面（设备授权），不读本机实例；
3. 这样面板里出现的每一张额度卡，都能回答「这条额度在给哪条模型路由付钱」，不会把 `gh` 登录误当成这个 harness 的供应商。

**例外一条：额度来自本机 daemon 的供应商。** OpenDesign 的 AMR 网关（`amr-link.open-design.ai`）
只提供 `/v1/models`，额度只在本机 daemon（默认 `http://127.0.0.1:7457`）里。这类供应商仍按
「配置了 provider」触发，只是**数据源换成 daemon**：`quota.list` 会把 daemon 认作那条路由的
额度来源（`detectSource: 'model-provider-daemon'`），共用同一 daemon 的多个路由合并成一张卡并列出全部
路由名；daemon 未运行时按「daemon 未运行」写进 `detection.skipped`，不猜测。

## 5. OpenDesign 额度：三条云端 GET，一次授权

| 用途 | 端点 | 凭据 |
| --- | --- | --- |
| 发起设备授权 | `POST /api/v1/cli/device-authorizations` `{cliVersion,host,profile}` | 无 |
| 轮询结果 | `POST /api/v1/cli/device-authorizations/{deviceId}/token` `{deviceSecret}` | deviceSecret |
| 当前工作区 | `GET /api/v1/workspaces/current` | `Bearer <controlKey>` |
| 额度快照 | `GET /api/v1/workspaces/{id}/billing/snapshot` | 同上 |
| 账户余额 | `GET /api/v1/wallet/balance` | 同上 |

- `billing/snapshot` 返回 `plan`、`wallet.balanceUsd`、`designPlanWindows[{kind,resetsAt,remainingCredits,limitCredits}]`——**不需要本机实例**。
- `coding-plan-usage` 那条用 control key 会 401（它是浏览器会话路线），插件不走。
- `deviceSecret` 只保存在插件进程内（≤4 条、15 分钟），永不下发客户端、不写状态文档。
