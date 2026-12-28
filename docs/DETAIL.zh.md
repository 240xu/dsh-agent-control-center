# Agent 控制台 · 插件详情

> 本页由 DSH 插件管理器读取（`locale/zh.json` 的 `meta.detail`）。

## 它是什么（0.41.0 精简版）

`dsh-agent-control-center` 是一个克制、以本地管理为主的 DSH 插件：**3 个控制台入口 + 1 个使用统计一级看板**，管理 AGENTS.md 指令文件与模板、常用插件偏好（温度、模型时区、用量、价格峰谷、订阅额度、备份数）、只读工具清单、真实 token 用量与订阅额度，以及系统诊断。

- **只用 DSH 官方服务**：不依赖第三方插件、不起子进程、不为探测而执行工具、不修改 `cordis.patch.yml`、不写会话日志。
- **不做外部基础设施写操作**：0.41.0 起不再提供 Cloudflare 隧道/DNS 创建或 Token 托管；来源信任完全归宿主（`--trusted-host` / `publicUrl` / BrowserAuth）。
- **不伪造数字**：拿不到的数据显示 `—` 或明确的不可用原因，绝不填 `0`；多币种金额不强行合并。
- **热生效偏好**：16 项配置可在「设置与关于」直接改，保存在插件自有 `state.json` 的 `settings.configOverrides`，下一轮请求立即生效，不碰宿主 YAML。

## 界面入口

### `设置 → Agent 控制台`（3 个入口）

| 入口 | 一句话说明 |
|---|---|
| **设置与关于**（默认进「模型与时区」） | 顶部紧凑身份名片（版本、`11/11 模块就绪`、读写状态、今日 tokens/花费）+ 顶部横向分类标签：<br>• **模型与时区**：采样温度（「保存温度」）与模型 time-context 时区（「保存时区」，热生效、可恢复 `timeContextTimeZone`）。<br>• **用量采集**：采集总开关（即时生效）、日志上限（MiB）、保留天数；回放/扫描参数收在「高级回放参数」折叠。<br>• **价格与峰谷**：内置 DeepSeek 价开关（带关闭警告）与谷时比例；高级折叠放异常倍数、节假日与 UTC/北京时间对照峰谷窗口；「管理价格覆盖…」弹窗补价和增删覆盖。<br>• **订阅额度**：自动发现、本机登录探测；高级折叠放缓存秒数、代理与自定义来源 JSON（`apiKey` 显示 `[redacted]`）。<br>• **高级与备份**：每个文件最大备份份数。<br>• **工具清单**：搜索、来源筛选、工具描述/Schema/可见性详情（只读）。<br>• **环境与模块**：安装/工作/数据目录与 11 个模块状态表。<br><br>所有偏好设置共享**每个分类唯一的底部吸底保存条**，一次 `prefs.set({ entries, reset })` 原子保存；行级恢复默认先暂存，非法输入给行内精确范围提示且不丢草稿，切分类有未保存修改时弹确认框。 |
| **AGENTS.md** | 文件链发现与编辑器、11 条完整内容校验、保存前备份 + 乐观锁冲突检测 + diff + 备份恢复、工具栏「**查看生效指令**」（直接调 `agents.render`，只读预览）、「范围与预算」文件链与预算进度，以及「使用 / 管理」双模式模板弹窗（内置与用户模板、变量填写、预览写入 `templates.preview` → 应用 `templates.apply`、用户模板增删改与模板 JSON 导入/导出 `templates.import`/`templates.export`）。 |
| **诊断** | 结论优先，问题卡按严重程度带左侧色条；「全部检查」分组折叠且通过项无样板噪音；修复按钮仅限插件自有存储；**导出报告**（Markdown / JSON，脱敏）；「技术详情」按需懒加载插件/设置/分区/漂移/兼容/来源本地只读视图。 |

### `设置 → 使用统计`（独立一级入口，纯数据看板）

- **主卡**：花费、总 tokens、调用次数、缓存命中率四指标与输入/缓存读/缓存写/输出四桶均稳定 4 列排布（窄屏容器自动 2×2）；部分未定价有 `+N` 徽标，多币种显示 `—` 不猜汇率。
- **订阅额度卡**：有来源时显示窗口用量摘要与刷新，完整进度条和 OpenDesign 登录在「额度详情」里。
- **三个折叠区**（首次展开才加载）：
  - **趋势与模型**：4/13/26/52 周用量日历热力图（Tokens/成本切换、紧凑小滑块选日）+ 精简为 3 列的模型表（模型与 `$/M` 均价 ／ tokens 与调用 ／ 成本与环比和异常价徽标），支持切换 Provider 视图。
  - **用量记录**：逐笔调用明细（50/200 条切换）。
  - **数据维护**：台账自检（`usage.diagnose`）与确认后的 `window`/`full` 重算（`usage.recompute`）及统计口径信息。日志上限和价格设置已移到「设置与关于」。

## 0.41.0 退役了哪些功能？（老用户速查）

为了去掉普通用户用不到的重功能，本版后端模块从 16 减到 **11**、RPC 从 105 减到 **56**：

- **工作区 ZIP 打包**：已删除（请用 `git` 或系统压缩工具），`/pack` 下载路由同步移除。
- **Cloudflare 隧道/DNS 创建与 Token 托管**：已删除（不再改外部 Cloudflare 设施、不再存 Cloudflare Token；旧 `state.json` 里的 `remote` Token 会在升级读取时自动清除）。公网访问配置请用宿主的 `--trusted-host` / `publicUrl`，本机穿透沿用你现有的 nps/cloudflared/nginx。
- **运行时名册与「配置快照导入导出」**：已删除（名册在官方「设置 → Agent 预设」；旧「导入」只写插件快照、不改宿主配置，易误解）。**注意：AGENTS.md 的用户模板导入/导出 `templates.import` / `templates.export` 依然保留！**
- **会话管理/分析面板**：已删除（用官方侧栏或「设置 → 会话管理」）。诊断里的会话只读健康检查保留。
- **独立指令预览面板与「忽略检查项」**：已合并/移除。生效预览统一走 AGENTS 工具栏的 `agents.render`；11 条校验规则完整报告不再忽略。
- **诊断「生成 AI 追问」**：已删除（在 AI 对话环境里多一步复制粘贴没必要）；需要分享或留档请用「导出报告」。
- **4 个死配置字段**（`exposeDelete`、`aiAnalysisEnabled`、`allowedOrigins`、`remoteProxy`）：已从配置中移除；旧 `cordis.patch.yml` 里如果还留着它们，**只会收到一条警告日志并自动忽略，不会导致插件加载失败**。

## 数据、隐私与限制

- 自有数据在 `$DSH_HOME/dsh-agent-control-center/`（可用 `storageDir` 覆盖）：`state.json`、`usage-ledger.json`、`backups/`、`templates/`、`audit.jsonl`。审计只记操作、目标与结果，不含文件正文或凭据值。
- 用量统计不发任何网络请求；额度检查只访问显式 `quotaProviders` 或自动发现的路由（设 `quotaAutoDetect: false` 且清空 `quotaProviders` 即完全离线）。插件自身从不调用大模型。
- 成本计价优先级：`usagePrices`（YAML 配置）> 插件内价格覆盖（「价格与峰谷 → 管理价格覆盖…」维护）> 本地 LiteLLM 表（YAML `usagePriceTablePath`，限 20 MiB）> 内置 DeepSeek 日期化费率；内置价开关被关掉后未命中的模型会显示未定价（界面有警告）。
- 模板只能经备份 + 乐观锁管线写入已存在的指令文件；内置模板只读。
- 兼容判定为只读时，16 项 `HOST_WRITE_METHODS`（`agents.save`/`agents.restore`、`templates.apply`/`create`/`update`/`delete`/`import`、`diagnostics.fix`、`usage.prices.set`、`timezone.set`、`temperature.set`、`usage.setEnabled`、`prefs.set`、`quota.opendesign.start`/`poll`/`signOut`）会被拒绝（403 `forbidden`），只读页面不受影响。
- 宿主兼容 `dsh >=0.2.1-rc.1 <0.3.0`。

## 卸载

`dsh plugin --profile <name> remove dsh-agent-control-center`；自有数据目录（含历史备份与模板）保留，需要时手动删除。
