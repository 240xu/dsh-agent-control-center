# 功能全景（v0.10.0）

> 自动汇总自源码：13 个后端模块 / 70 个 RPC 方法 / 12 个页面 / 21 个测试文件 / 21 篇文档 / 7 个脚本。
> 复核方式：`node scripts/verify.mjs`（模块完整性）+ `/__agent-control-center/health`（真机状态）。

## 一、页面（12 个，分三组）

| # | 页面 | 组 | 能力 | 数据来源 |
|---|---|---|---|---|
| 1 | **Overview** | 洞察 | 环境/宿主能力 21 项/模块状态/关键计数，每个数字可点进对应页；不可用来源给原因不给 0 | 各模块 summary |
| 2 | **Tools** | 洞察 | 工具清单三层状态（已注册 / 对 Agent 可见 / 历史调用过）、错误聚类、最近失败；**从不执行工具**做探测 | `tools.getAll/get`、会话事件 |
| 3 | **Sessions** | 洞察 | 列表/标题与 ID 搜索/工作区分组/批量归档与取消/详情（活动统计 + 血缘）；**无删除**（宿主无 API） | `sessionQuery`、`sessionPersistence` |
| 4 | **Usage** | 洞察 | 真实 token 记账（输入/缓存读/缓存写/输出/调用）、30 天本地日趋势、provider/model 拆分、日期选择、采集开关 | 会话事件 `assistant/message` 的 usage |
| 5 | **Agent info** | 洞察 | 在线 Agent、preset、默认模型、脱敏导出、字段级 diff、导入预览；**导入宿主配置被设计阻止** | `agents`、`agentPresets`、`configEditor` |
| 6 | **Export** | 洞察 | 单会话 Markdown/JSON 导出，默认 256 KiB / 上限 1 MiB，事件边界截断并报 `truncated`/`omittedEvents` | 会话事件 |
| 7 | **AGENTS.md** | 编辑 | 指令链发现、字节级读取（hash/bytes/EOL/BOM）、版本守卫编辑、写前备份、恢复、统一 diff、11 项检查、预算 | 宿主 `fs` + 插件存储 |
| 8 | **Instruction preview** | 编辑 | 只读对比「模型实际收到什么」：文件侧重装（标注近似）vs 会话侧记录字节 + 字节差 | 文件 + 会话事件 |
| 9 | **Templates** | 编辑 | 6 内置模板/5 类、源码与渲染预览、变量填充、行级 diff、经 AGENTS.md 保存管线 apply、用户模板 CRUD | 插件存储 + 保存管线 |
| 10 | **Diagnostics** | 维护 | 22 个探针/10 组，带证据/影响/动作，Markdown+JSON 导出，只允许修插件自身存储，修后复检 | 全部宿主服务 |
| 11 | **Health check** | 维护 | 插件行 vs Loader 实际运行（漂移）、`settings.section` id 冲突静态扫描、settings 命名空间（脱敏）、兼容判定 | `pluginManager`、`configEditor`、静态扫描 |
| 12 | **Restart & Resume** | 维护 | 只读检测被打断的会话（事件语义 + 证据 + 置信度），**从不执行恢复** | 会话事件 |

## 二、后端模块与方法（13 / 70）

| 模块 | 方法 | 说明 |
|---|---|---|
| `agents` (A) | `agents.summary` `agents.files` `agents.list` `agents.read` `agents.save` `agents.restore` `agents.backups` `agents.diff` `agents.validate` `agents.render` `agents.ignored` | 指令文件读写、备份、校验、渲染 |
| `tools` (B) | `tools.summary` `tools.list` `tools.detail` | 工具清单 + 历史统计（首屏可 `includeHistory:false`） |
| `sessions` (C) | `sessions.summary` `sessions.list` `sessions.detail` `sessions.trace` `sessions.archive` `sessions.unarchive` | 会话浏览与归档 |
| `usage` (D) | `usage.summary` `usage.overview` `usage.today` `usage.recompute` `usage.setEnabled` `usage.diagnose` `usage.byProvider` `usage.byModel` | token 台账（幂等回放 + 实时采集）+ 供应商/模型维度与成本 |
| `meta` (E) | `meta.summary` `meta.agents` `meta.presets` `meta.preset` `meta.export` `meta.importPreview` `meta.importApply` | Agent 元信息与脱敏导出 |
| `diagnostics` (F) | `diagnostics.summary` `diagnostics.run` `diagnostics.fix` `diagnostics.export` `diagnostics.prompt` | 22 探针诊断 + 一键生成可复制的 AI 追问提示词（按本次结果动态组装、脱敏、8 KB 上限） |
| `templates` (G) | `templates.summary` `templates.list` `templates.get` `templates.preview` `templates.render` `templates.apply` `templates.create` `templates.update` `templates.delete` `templates.export` `templates.import` | 模板 CRUD + 应用 |
| `overview` (H) | `overview.summary` `overview.summary.short` | 聚合首页 |
| `recovery` (I) | `recovery.summary` `recovery.scan` `recovery.audit` `recovery.resumePlan` `recovery.resumeOnce` `recovery.autoContinue.get` `recovery.autoContinue.set` `recovery.autoContinue.run` `recovery.writes` | 页面只有**一个开关**（关 / 重启后自动续跑）+ 上次运行计数；扫描、续跑计划、审计与写入核账仍以方法形式保留，由启动时的自动续跑与测试使用 |
| `instruction` (J) | `instruction.summary` `instruction.chain` `instruction.session` `instruction.preview` `instruction.compare` `instruction.trend` | 指令预览 + 字节趋势 |
| `export` (K) | `export.summary` `export.session` `export.sessions` `export.diagnostics` | 会话导出 |
| `health` (L) | `health.summary` `health.plugins` `health.settings` `health.sections` `health.drift` `health.compat` `health.origins` | 插件/设置体检 + 访问白名单诊断 |
| `quota` (M) | `quota.summary` `quota.list` `quota.catalog` `quota.opendesign.status` `quota.opendesign.start` `quota.opendesign.poll` `quota.opendesign.signOut` `quota.endpoints.get` `quota.endpoints.set` `usage.limits.get` `usage.limits.set` | 19 家订阅额度与余额（默认离线）；OpenDesign 可「纯协议」登录：只跳一次官网授权页，插件自己轮询并保存 control key |
| `remote` (N) | `remote.summary` `remote.status` `remote.setToken` `remote.clearToken` `remote.zones` `remote.tunnels` `remote.preview` `remote.apply` `remote.connector` `remote.verify` | Cloudflare Tunnel 一键搭建（不启动进程） |

另有 `GET /__agent-control-center/health`（无鉴权只读状态）与 `POST /__agent-control-center/api`（方法白名单）。

## 三、16 家额度提供方

窗口型：Claude 订阅、ChatGPT/Codex、Z.ai/智谱编码套餐、Command Code、OpenCode Go、MiniMax、Gemini Code Assist、GitHub Copilot、**OpenDesign（Vela）**、**Sub2API**。
余额型：OpenRouter、DeepSeek、Moonshot、xAI、Xiaomi MiMo、**New-API 家族**。
详见 `docs/18-SUBSCRIPTION-QUOTAS.md`（含端点与出处）。

## 四、配置字段（14）

`enabled`、`storageDir`、`exposeDelete`、`maxBackups`、`usageRetentionDays`、`usageReplaySessions`、`usageReplayDays`、`aiAnalysisEnabled`、`quotaProviders`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaDetectLocalDaemon`、`quotaCacheSeconds`、`quotaProxy`、`cacheTtlMs`、`allowedOrigins`、`remoteProxy`。
写错字段名/类型/范围 → 加载时直接报错（不做静默兜底）。

### 4.1 访问白名单 `allowedOrigins`

插件自己的 HTTP 通道默认只信任与监听地址同源、同 Host 的页面。通过隧道域名或反代
（`https://dsh.sepic.space`、SSH 端口转发、`http://192.168.0.5:3080`）访问时，把**页面
使用的 origin** 写进 `allowedOrigins`，插件 fence 才会把该 Host/Origin 当成自己的一部分：

```yaml
- id: agent-control-center
  config:
    allowedOrigins:
      - https://dsh.sepic.space
```

- 只接受 `http(s)://host[:port]`；带路径、查询、userinfo 或非 http(s) 协议在加载时报错。
- 去重并规范化（大小写、默认端口）；最多 20 条。
- 宿主层仍然独立判定：`--trusted-host <域名>` 与 `publicUrl` 由 DSH 启动参数/`web-runtime`
  行决定，插件白名单不会绕过它。
- Health 页的「访问白名单与 403 诊断」用当前页面地址实测两层判定，并列出最近 401/403。

## 五、写路径（唯一会改文件的四类动作）

| 动作 | 管线 | 证据 |
|---|---|---|
| 保存 AGENTS.md | 宿主 `fs` 版本守卫 + 先备份 + 原子替换 + `expectedHash` 乐观并发（冲突 409 不覆盖） | API 11/11、浏览器 11/11 |
| 恢复备份 | 备份读回 + 恢复自身再备份 | 同上，字节回原 sha |
| 模板 apply | 同一保存管线 | 8/8 |
| 模板 CRUD / 插件状态 | 只写插件自己的存储目录（原子写 + 审计） | 单测覆盖 |

其它一切只读：无删除、无上传、无子进程；网络仅限额度模块且默认关闭。

## 六、质量与工具

- 测试 23 个文件 / 400+ 用例（含契约、能力矩阵、限流、存储、配额…）
- `scripts/verify.mjs`：13 模块完整性 + 客户端注册 + i18n 双语键一致
- `scripts/build-client.mjs`：i18n 键集一致性硬门禁（缺 en 键即失败）
- 回归脚本：`interaction-regression.py`（12 页 30 断言）、`write-regression.py`（API 写 11）、`ui-write-regression.py`（浏览器写 11）、`template-regression.py`（模板 8）
- 文档 21 篇（契约、兼容、架构、健康、回归、额度…）

## 七、已知限制（诚实清单）

1. Sessions 归档的**真实**往返只在假服务上验证过（没动真实会话）。
2. 配置漂移看不到「只在 patch 里写、Loader 从未见过」的行（不解析 `cordis.patch.yml`）。
3. Export 对超大会话会截断（预算内设计）。
4. 设置页不能手动切换目标工作区（默认跟随最近会话）。
5. 额度：Cursor / Perplexity / Mistral 需 cookie 或 SQLite；Kimi 编码 / Grok / Devin / Meta 字段未核实；本地日志类未做。

## 额度来源：能做 / 不能做（0.29.0）

**A. 插件可做（API key / Bearer / 设备授权）**

| 来源 | 凭据 | 数据 |
| --- | --- | --- |
| OpenDesign（`opendesign-vela-cloud`） | `VELA_CONTROL_KEY`（设备授权一次） | 套餐、钱包余额、5h/7d 窗口 |
| OpenDesign（`opendesign-vela`） | 无（本机 daemon） | 同上，daemon 在跑即可 |
| ZenMux（`zenmux`） | `ZENMUX_MANAGEMENT_API_KEY` | 5h/7d 滚动窗口、PAYG 余额 |
| LiteLLM 代理（`litellm`） | `LITELLM_API_KEY` | key 预算窗口 / 已用金额 |
| 其余 15 家（claude / codex / gemini / copilot / opencode-go / minimax / zai / deepseek / moonshot / xai / mimo / openrouter / command-code / sub2api / new-api） | 各自声明 | 见 `lib/core/quota.js` 的 `CATALOG` |

**B. 只能靠浏览器 cookie —— 插件不做**

WorkBuddy、Cursor、Windsurf、Kiro、Warp、Amp、Factory、Augment、JetBrains、Devin、Manus、Qwen Cloud，
以及 OpenDesign 的 `coding-plan-usage` 端点（要 better-auth 会话 cookie）。

理由：插件拿不到宿主浏览器 cookie；按 `AGENTS.md` §13，插件也不接管宿主的 cookie/凭据。
这类供应商要显示额度，只能等宿主提供受控的 cookie 读取能力。

## 设置分区（0.30.0）

| 分区 id | 一级菜单 | 内容 |
| --- | --- | --- |
| `agent-control-center` | Agent 控制台 | 13 个页面 + 内部分组导航 |
| `agent-control-usage` | 使用统计 | 只有使用统计页，无内部分组导航（每天要看的东西不该先开控制台） |

同一页两处可达是有意的：一级入口给日常查看，控制台内的页面让站内链接仍然可用。

## 查询端点（0.30.0）

`quota.endpoints.get` / `quota.endpoints.set` 读写插件自有设置
`state.settings.endpoints.opendesignPortal`，用于把 OpenDesign 查询指到非默认端口：

- 优先级：设置 > 环境变量 `OPEN_DESIGN_PORTAL` > 内置 `http://127.0.0.1:7457`；
- 只接受 http/https + 有主机名的 URL，非法值直接拒绝且不落盘；
- 保存后清除发现缓存，下一次 `quota.list` 生效。

## 统计上限（0.30.1）

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `usageMaxLogBytes` | 128 MiB | 自动回放单会话日志上限；超过的会话不参与统计并在页面列出 |
| `state.settings.limits.maxLogBytes` | — | 页面「高级设置」里的按部署覆盖（优先于配置） |

## 工作区打包（0.31.0）

| 方法 | 作用 |
| --- | --- |
| `workspace.summary` | 概览页用：已知工作区数、最近一个、上次打包结果 |
| `workspace.pack.info` | 观察到的真实工作区根目录（来自会话 header 的 `cwd`）+ 忽略清单 + 上限 |
| `workspace.pack.scan` | 只读预演：会打进多少文件/字节，跳过哪些（不读文件内容） |
| `workspace.pack.start` / `status` / `cancel` | 后台打包，同一时刻只允许一个 |
| `workspace.pack.setIgnore` | 把忽略清单写进插件自有设置，扫描与打包共用 |

- 归档由 `lib/core/zip.js` 在**进程内**生成（插件不起子进程），`unzip -t` 校验通过；
- 走宿主 `fs` 服务（`resolve`/`listDir`/`readBytes`），不绕过沙箱，也不跟随符号链接；
- 上限：单文件 32 MiB、总量 256 MiB、5000 个文件、深度 24；超出的条目逐个计数并显示；
- 下载走 `GET /__agent-control-center/pack?token=…`，与 `/api` 共用宿主的准入与插件的 browser-auth 校验。

### 为什么不做「导出会话」

宿主自带 `@deepseek-ai/dsh-session-log-export`（`/export` 命令：当前会话 → ZIP，并可复制 Markdown）。
插件原来那页是重复实现，已删除，把位置让给宿主没有的能力：打包工作区文件。
