# DSH Agent Control Center · 产品路线图（0.1.0 → v0.5）

> **0.41.0 精简落地说明（现行路线已转向）**：0.41.0 已完成一轮「去除低价值功能」的收敛精简——后端收敛为 11 个模块、56 个 RPC、16 项 `HOST_WRITE_METHODS`；正式退役了工作区打包（`workspace`）、Cloudflare 隧道/Token 托管（`remote`）、运行时名册与伪导入导出（`meta`）、会话分析面板（`sessions`）与独立指令预览模块（`instruction`），移除了「忽略检查项」「生成 AI 追问」与来源回环自探测；「设置与关于」整合偏好设置并默认进入「模型与时区」。本文其余部分记录 0.1.0 → v0.5 时期的历史调研与候选方向，已不再作为当前执行路线图，现行功能以 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 范围：**只读分析，不含实现**。除本文件外未修改任何代码、未重启实例。
> 输入：当前工作树（`docs/`、`lib/modules/*`、`src/client/*`）；真实界面审计 `/tmp/ux/AUDIT.md`（173 张截图 + `getComputedStyle` 实测）；`docs/05-ACCEPTANCE-EVIDENCE.md`；`docs/06-UX-OPTIMIZATION.md`；`/tmp/ux/PAGES.md`；宿主源码 `/opt/dsh-0222/node_modules/@deepseek-ai/**`；只读实例 `http://127.0.0.1:38080`。
> 证据等级：**V** = 本机实测（VERIFIED）；**S** = 读到宿主源码/类型（SOURCE-CONFIRMED）；**I** = 推断；**?** = 需验证。

---

## 0. 三句话结论

1. **数据可信度已经站住，用户价值太集中**：21/21 宿主能力、153 条测试、真实 token 口径、不可用一律显示原因不伪造 0 —— 但九页里只有 AGENTS.md 形成了「看 → 改 → 校验 → 备份 → 回滚」的完整闭环，其余多数是"宿主对象清单"。
2. **三个真实缺口**：看不到 **Agent 实际收到的提示**；不能 **把会话带走**（导出/归档包）；多插件环境下没有 **配置体检**。三者都有宿主现成能力可复用，不需要发明数据。
3. **信息架构该收敛**：9 项 → 7 项、分「编辑 / 洞察 / 维护」三组；新能力一律做成既有页的 tab，**不再增加一级导航**。

---

## 1. 现状判断（≤ 1 页）

| 页面 | 用户问题 | 判断 |
|---|---|---|
| 总览 | 现在什么状态、先看哪 | 半成品：8 行环境表（含 `missing None`）占满首屏，关键数字在折叠线下（`/tmp/ux/after-design2/after-01-overview-light-1440.png`） |
| AGENTS.md | 指令写得对不对、会不会生效 | **够用**：发现→读取→校验→备份→保存→409 冲突→回滚闭环（`docs/05` §4.3 实测） |
| 工具 | Agent 能看到/调用哪些工具 | 半成品：首屏两条实现说明打头，"Current Agent" 是裸 sessionId（`after-02-tools-light-1440.png`） |
| 会话 | 会话去哪了、能带走吗 | 半成品：能看不能导出（宿主已有导出路由，见 §3） |
| 用量 | 用了多少 token、哪个 provider | 够用：口径诚实（未缓存/缓存读/缓存写分开） |
| Agent 信息 | Agent/预设/模型是什么 | 半成品：与工具/总览信息重叠，核心动作（导入）本身 BLOCKED |
| 诊断 | 哪里坏了、怎么修 | 够用：22 项分组/筛选/导出/安全修复；但检查多为"服务在不在"级别，深度浅 |
| 模板 | 快速套一份规则 | 够用：渲染/变量/行级 diff，走 AGENTS 保存管线 |
| 自动续跑 | 崩溃后哪些会话断了 | **已移除**：DSH 0.3.0 起由宿主 `dsh-session-auto-resume` 负责，本插件不再重复实现 |

**够用就停**：AGENTS.md 写盘链路、会话归档边界（只认 `workspaceRegistry.archivedSessionIds`，`dsh-workspace/src/index.ts:360`）、用量口径、三态与破坏性确认 —— 四块都已通过真实数据验收，不再投入。

**半成品的共同形态 = 首屏被解释占住 + 缺出口**：总览/工具/会话三页首屏都被"实现说明"占据（逐页记录见 `/tmp/ux/PAGES.md`）；会话缺"带走"，工具缺"按 Agent 视图"，恢复页缺"进度/取消"，导航上的 `Partial` 药丸没有解释入口。

**0.1.0 交付风险**：工作树未提交（23 个已跟踪文件 +2487/−375，另 2 个未跟踪：`docs/06-UX-OPTIMIZATION.md`、`lib/core/cache.js`）；`client.js` 547,135 B；9 页 / zh-en 各 **1222** 键 / 153 测试；tgz 在但未发布。**建议 v0.3 前先提交并打可回滚的 0.1.0 基线。**

---

## 2. 信息架构复盘

### 2.1 现状问题（4 条）

1. **无分组，顺序是历史产物**：`overview 10 / agents 20 / tools 20 / sessions 30 / usage 50 / meta 60 / diagnostics 70 / templates 80`（`src/client/pages/*.js` 的 `registerPage({ order })`）。`agents` 与 `tools` **order 都是 20**，当前靠注册顺序稳定，属隐性排序依赖。
2. **1440 视口的真实形态是两行横向 tab**（截图 `after-01-overview-light-1440.png`）；左侧 176px 竖栏只在更宽的容器下生效。9 项两行已接近横向容量上限，**再加页面必然换行到三行**。
3. **分类交错**：编辑型（AGENTS.md / 模板）、洞察型（会话 / 用量 / 工具 / Agent 信息 / 总览）、维护型（诊断 / 恢复）混排，用户扫视要靠记忆。
4. **命名与能力不符**：`Restart & Resume`（页面明确不 resume）、`Agent 信息`（实际是元信息 + 导入）、`Agent 控制台`（一级入口名与内部页名重复）。

### 2.2 目标 IA：7 项 / 3 组（总览置顶，不属于任何组）

| 组 | 页面 | 变化 |
|---|---|---|
| —（置顶） | 总览 | 保持第一个；状态摘要从导航迁到这里 |
| **编辑** | AGENTS.md、模板 | AGENTS.md 增加「实际提示」tab（v0.3） |
| **洞察** | 会话、用量、运行时 | 「运行时」= 工具 + Agent 信息合并（v0.4）；续跑已交还宿主，不再列入 |
| **维护** | 诊断 | 诊断内增加「设置与插件体检」「最近改动」两个 tab（v0.4） |

迁移分两刀，避免一次性大改：
- **第一刀（v0.3，S）**：数量仍是 9，只做 **分组标题/分隔 + 改名 + order 修正**。改名：`Restart & Resume → 中断检测`、`Agent 信息 → 运行时信息`（合并前的过渡名）。
- **第二刀（v0.4，M）**：合并为 7 项（详见 §2.3），迁移期间旧页保留 URL/位置不变直到新页验收。

### 2.3 合并判断

| 合并 | 判断 | 理由 / 代价 |
|---|---|---|
| **工具 + Agent 信息 → 运行时** | **赞成（v0.4）** | 两者回答同一个问题："当前 Agent 用什么预设/模型、它能看到和调用哪些工具"。证据：Tools 页已有 `Current Agent` 与按 Agent 的可见性表（`/tmp/ux/PAGES.md` §3.3），Agent 信息页已有预设组成与模型；拆开导致同一个 session id 出现在两页。代价：合并页要 sub-tab 懒加载，否则首屏更慢（Tools 已有 30 s TTL read-through cache，`lib/core/cache.js`，**缓存后首屏耗时未复测**） |
| ~~恢复检测 → 会话 tab~~ | 取消 | 该功能已移除（宿主 `dsh-session-auto-resume` 接管）；宿主自身的会话条目已标示中断状态 |
| 模板 → AGENTS.md | 反对 | 模板是"套用内容"，AGENTS.md 是"编辑内容"，动作不同；模板 apply 已走 AGENTS 保存管线，应用后跳转即可 |
| 用量 → 总览 | 反对 | 总览只放"今日关键数字 + 跳转"，明细不搬 |
| 诊断 → 总览 | 反对 | 诊断是维护动作，不是每日必看；但诊断**摘要**可以进总览"需要关注"条 |

### 2.4 状态与说明的层级：什么上移、什么下移

**上移（首屏必须看到）**
- 每页头部固定三段：**一句话结论 + 2–3 个关键数字 + 主操作**（现在只有 H2 + 描述，结论藏在正文）。
- 模块 `FULL/PARTIAL/BLOCKED` 状态与原因：从导航药丸上移到总览顶部"需要关注"条（带原因 + 跳转），导航只保留"异常"标记。
- 全局限制（无删除能力、全文搜索禁用）在**总览**出现一次并链到说明；各页不再各写一遍。

**下移（收进折叠/帮助层）**
- 能力口径说明、三层状态定义、"本页只读不执行"这类实现说明 → 「关于本页 / 限制」折叠块（默认收起，状态异常时自动展开）。
- 原始证据键值串（`files=3 bytes=… source=module-a`）→ 折叠的 Evidence 区 + 复制按钮（审计 `#3`，当前仍散落）。
- 模块编号（`模块 A`）从用户可见文案里彻底删掉。

### 2.5 导航可达性约束

- 宽屏竖栏阈值当前由**容器宽**判定（`src/client/app.js`；`docs/06` §1 记录从 360px 修到 564px）；1440 实际走横向 tab。分组标题在横向下用**组间 8px 分隔 + 12px 小节标签**，不引入第三行。
- 键盘顺序必须等于视觉顺序（审计 §5：从内容末尾 Tab 会跳回宿主左侧 Settings 导航，属宿主行为，不计入本插件缺陷）。
- 验收：1440 / 720 / 400 三档不出现被动横向滚动；EN 下无汉字（现有门禁）。

---

## 3. 三个版本提案

> 每个提案固定回答：用户问题 / 方案草图 / 复用哪些宿主能力 / 合规边界 / 工作量 / 验收 / 可逆性。
> 合规红线（所有版本）：**不删除会话、不自动续跑、不伪造数据、不写宿主配置、不外发数据**。

### v0.3 「看得见」（主题：把 Agent 实际看到的东西显示出来）

#### v0.3-1 指令预览：Agent 实际收到的提示（P0，M，只读）

**用户问题**
Agent 行为不符合预期时，用户只能改 AGENTS.md 试，却不知道：哪几个文件真正进了提示、有没有被预算截断、system prompt 里到底有哪些段、这次请求和上次有什么不同。

**方案草图**
1. 入口：AGENTS.md 页新增 **「实际提示」tab**；会话详情里加"查看本次请求的系统提示"跳转。
2. **视图 A（历史，精确）**：选会话 → `sessionQuery.readSession(id)`（`dsh-session-query/src/index.ts:196`）读事件，筛 `system/message`（宿主每次渲染后写入，见下）与 `user/message` 中 `source.kind === 'agent-instructions'` 的 baseline 指令块（`dsh-agent-instructions/src/index.ts:52-67`）→ 按 seq 列出版本、完整文本、时间。
3. **视图 B（活跃 Agent，分节）**：`agents.list()` 的活跃 Agent → `systemPrompt.assemble({ agent, scope: agent })`（宿主内部即 `assembleContextFor` 返回 `{ agent, scope: agent }`，`dsh-agent/src/dispatch.ts:174-175`；`assemble` 见 `dsh-system-prompt/src/index.ts:621`）→ 展示 sections 名称、字节、顺序（`renderPrompt` 在 `:297`，但**不复刻**，理由见"边界"）。
4. **视图 C（预算归因）**：复用 A 模块已有的指令链发现与 `budgetChain` 结果（`lib/modules/a-agents.js:160`），把"文件 → 提示段"对齐：每个文件贡献字节、是否 `budgetOmitted` / `budgetTruncated`、总预算 65,536 B（`dsh-base/cordis.patch.yml:308-310`）。
5. 每块都标注来源（会话事件 seq / assemble 时间）与"估算 vs 实测"。

**复用宿主能力**
- `systemPrompt.assemble`（`dsh-system-prompt/src/index.ts:621`）
- 会话日志 `system/message`：写入点 `dsh-agent-loop/src/agent.ts:466`，构造 `createSystemMessage`（`dsh-llm/src/message.ts:279`），落盘规则要求 `source.kind === 'system-prompt'`（`dsh-session/src/index.ts:366-370`）
- `sessionQuery.readSession`（`:196`）、`agents.list()`（`dsh-agent/src/index.ts:588`）
- `tokenMeter.contextPressure/measure`（`dsh-token-meter/src/index.ts:122/151`），会话可由 `inspectSession` 只读取得

**合规边界**
- 只读：不 assemble 历史会话（历史会话没有 Agent 实例，`scope` 无法构造）；不 resume、不 append、不写宿主。
- **不复刻 `renderPrompt`**：完整文本以日志里那份 `system/message` 为准；实时视图只给"分节 + 字节"，并写明"完整渲染以最近一次请求记录为准"。这样不会出现"看起来一样、实际不同"的假精确。
- 脱敏：system prompt 可能含工作目录/宿主路径/环境信息，展示前对 `key|token|secret|password|api[-_]?key` 做掩码，与现有导出策略一致。
- 历史会话若没有 `system/message`（首次请求前/格式旧），显示"未记录"，不补造。

**工作量 M**：1 个 Host 模块（`prompts.*` 3–4 个方法，需在 `index.js` 的 `MODULE_MANIFEST` 登记——共享文件，由内核 owner 改）+ 1 个页内 tab；预计 3–5 人日。

**验收标准**
1. 活跃 Agent 的分节列表与日志中最近一条 `system/message` 的分段可对上（段名 + 文本相等）。
2. 指令页与预览页对同一文件的字节/截断判定一致（同一份 `budgetChain` 结果）。
3. 3 个真实会话：有日志的显示精确文本；无日志的显示"未记录"；不出现空白页或 0 字节假数据。
4. 脱敏：构造含 `sk-…`/`DEEPSEEK_API_KEY=…` 的样本，页面不出现明文。
5. 无 console 错误；`/health` 模块状态不因新增模块降级。

**可逆性 高**：新增模块 + tab，方法前缀独立（`prompts.*`），删除后 AGENTS.md 页不受影响；不改宿主、不迁移数据。

#### v0.3-2 会话导出与归档清单（P1，S，只读）

**用户问题**
会话页能看不能带走：想交同事、离线归档、上报问题时只能截图。

**方案草图**
1. 会话行操作加 **「导出」**：两个入口 —— `ZIP（含子会话）`、`Markdown`；直接指向宿主已有路由（不经过插件服务端）。
2. 归档 tab 增加 **「归档清单」**：当前归档集合（`workspaceRegistry.archivedSessionIds`，`dsh-workspace/src/index.ts:360`）逐条显示标题/大小/归档时间 + 导出按钮；支持"复制清单为 Markdown"。
3. 明确写出：宿主聊天输入框的 `/export` 命令**已存在**（`dsh-session-log-export/src/index.ts:81-83`），本页只是把它带到批量浏览场景。

**复用宿主能力**
- `GET api/session.export?sessionId=<id>&includeDescendants=true|false`（`dsh-session-log-export/src/index.ts:173-229`；路由常量 `src/routes.ts`）
- `GET api/session.markdown?sessionId=<id>`（同文件 `:132-145`）
- Web bundle 已启用该插件（`dsh-web-app/cordis.patch.yml:66-68`）
- 鉴权沿用同源 cookie（与现有 `ACC.api` 一致），**不要**改成插件自己的路由去代理下载。

**合规边界**
- 不复制会话正文进插件存储；不提供"导出到插件目录"。
- 不做删除、不做批量 ZIP 自实现（见 §5"能做但不做"）。
- 导出包含敏感内容（工具参数/输出）：下载前给一次性脱敏提示，不做"自动脱敏后导出"（会破坏证据完整性）。

**工作量 S**：1–2 人日（纯客户端链接 + 清单视图；无需 Host 改动）。

**验收标准**
1. 真实会话 ZIP 可解压，含 `events.jsonl` 与 metadata；Markdown 可读。
2. `includeDescendants` 两种取值结果不同且与宿主行为一致（子会话被包含/不包含）。
3. 会话不存在/无权限时显示宿主返回的原因（400/401），不显示"成功"。
4. 归档清单条目数与归档 tab 计数一致。

**可逆性 高**：纯前端入口；移除后不影响任何数据。

#### v0.3-3 IA 第一刀：分组 / 改名 / 排序（P0，S）

**用户问题**
9 项两行、顺序无逻辑、名字误导；用户找一页要扫两行。

**方案草图**
1. 修正 order 冲突：`agents` 与 `tools` 都是 20（`src/client/pages/agents.js:1050`、`tools.js:657`），改为 10/20/30/… 连续。
2. 改名：`Restart & Resume → 中断检测`、`Agent 信息 → 运行时信息`（为 v0.4 合并做过渡）。
3. 导航加三组视觉分隔（编辑 / 洞察 / 维护），总览置顶不分组。
4. 模块状态与原因从导航药丸上移到总览"需要关注"条；导航只对异常页加标记。
5. 每页头部补"一句话结论 + 关键数字 + 主操作"。

**复用宿主能力**
- 纯客户端（`src/client/app.js`、`kernel.js`、`pages/*`、`i18n/*`）；不需新 Host 能力。

**合规边界**
- 不改页面能力、不改数据来源；仅信息层级与文案。
- 不合并页面（合并留 v0.4），避免一次 PR 同时改结构与内容。

**工作量 S**：1–2 人日（含 1440/720/400 三档截图验收与 EN 文案）。

**验收标准**
1. 三档视口无横向溢出、导航行数在 1440 下仍 ≤ 2 行。
2. 键盘 Tab 顺序 = 视觉顺序（导航内部）。
3. 每页 H2 = 页名，且首屏出现"结论 + 数字 + 主操作"。
4. EN 下无汉字；`node scripts/verify.mjs` 与 153 测试保持通过。

**可逆性 高**：文案与排序，回滚即恢复。

---

### v0.4 「体检」（主题：多插件环境下的可诊断性）

#### v0.4-1 设置与插件体检（P0，M，只读报告）

**用户问题**
装了几个插件后常见的三类疑难：设置里出现两个同名分区/顺序打架；配置改了但没生效（被更高优先层覆盖）；插件版本与宿主不匹配或"装了但没启用"。

**方案草图**
1. 诊断页新增 **「设置与插件体检」tab**（不新增导航），输出只读报告 + 可复制证据：
   - 插件清单：`pluginManager.listPlugins()`（`dsh-plugin-manager/src/index.ts:476`）→ 名称/版本/启用状态/兼容声明；与运行时版本做区间判断（`semver` 比较，只报"不匹配"，不报"可升级"——升级属于宿主 Plugins 页）。
   - 配置漂移：`settings.describe({ redactSecrets: true })`（`dsh-settings/src/index.ts:302`）的 `value / base / user` 三层差异 → 列出"当前生效值 ≠ 默认值 ≠ 用户覆盖"的条目（**必须脱敏**）。
   - 配置行来源：`configEditor.configuration()`（`dsh-config-editor/src/index.ts:49`）的 `inherited / override` → 找出"profile patch 里启用但实际未加载"与"加载了但 patch 未声明"的行。
   - 分区冲突：客户端枚举 `ctx.slots.entries('settings.section')`（`dsh-client-ui-renderer/src/client/registry.ts:403`，条目含 `options.id/order/label` 与 `registrant`，见 `dsh-cordis-client-runner/src/client/api-catalog.ts:1044`）→ 重复 id、order 冲突、缺 label。
2. 每条给"证据 → 影响 → 建议动作（可复制命令/配置片段）"。

**复用宿主能力**
- `pluginManager`（`:476` 插件、`:499` bundle）、`settings.describe`、`configEditor.configuration`、客户端 `slots.entries`
- 版本判断只需 `semver`（已在宿主依赖树中，插件侧可用轻量比较，无需新增依赖）

**合规边界**
- **只读**：不写 profile patch、不调用 `settings.update/replace/mutate`（宿主确实提供写路径，`dsh-settings/src/index.ts:348-376` → `dsh-config-editor/src/index.ts:87`，但那是宿主 Settings 页的职责，且写后会触发 reload，第三方插件不应触碰）。
- 不给"一键修复"；修复建议以文本给出，由用户执行。
- `settings.describe` 必须传 `redactSecrets`（`docs/01-CONTRACT.md` §9 #3：不传会返回明文 API key）。
- 分区枚举只在浏览器内进行，不上报、不落盘。

**工作量 M**：3–5 人日（Host 侧 `settings`/`pluginManager` 适配 2 天，客户端 slots 枚举 + 报告 UI 1–2 天，测试与降级 1 天）。

**验收标准**
1. 构造"两个插件都用 `settings.section` id `x`"的测试夹具，报告能列出两条并标为冲突（客户端单测，无需真实装两个插件）。
2. 真实 profile：报告条数与 `pluginManager.listPlugins()` 返回一致；`describe` 结果中不出现任何明文密钥（自动扫描断言）。
3. 任一能力缺失 → 该分组 BLOCKED 并给原因，不出空表。
4. 检查项可导出 Markdown/JSON（复用诊断现有导出）。

**可逆性 高**：新增 tab + Host 只读方法；不影响现有 22 项检查。

#### v0.4-2 最近改动时间线（P1，S，只读）

**用户问题**
"刚才那个改动是哪次操作、谁做的、什么时候？"现在只能靠翻日志或回忆。

**方案草图**
1. 数据源（诚实标注覆盖范围）：插件自有 `audit.jsonl`（所有保存/恢复/应用/归档/扫描动作，`docs/01-CONTRACT.md` §3.1）+ 宿主设置变更事件 `settings/document-updated`（`dsh-settings/src/index.ts` 内 `emit`）+ 可选：会话 `tool/call` 事件（"Agent 做了什么"另列）。
2. 视图：按时间倒序的条目（时间/动作/目标/结果/操作者=本插件），支持时间范围与动作类型过滤；导出 Markdown。
3. 明确写：**宿主没有全局审计服务**（337 个包中无 audit 包），本时间线只覆盖"本插件动作 + 设置变更"，不是系统全量审计；其它插件的操作显示为"未知来源"。

**复用宿主能力**
- 自有 `audit.jsonl`（已存在）；`settings` 事件（S）；`sessionQuery` 事件（可选）。

**合规边界**
- 只读自有存储 + 宿主事件；不写宿主；审计内容不含文件正文/凭据（现有约定）。
- 不把"插件没记录到"写成"没发生"。

**工作量 S**：1–2 人日。

**验收标准**
1. 执行一次 AGENTS.md 保存与一次归档，时间线出现两条且与 `audit.jsonl` 逐字段一致。
2. 宿主设置修改（在 Settings 里改一个值）后出现一条"设置变更"，标注来源为宿主。
3. 时间线不显示任何文件正文或凭据；容量上限时提示"已截断"。

**可逆性 高**：纯读取 + 新 tab。

#### v0.4-3 运行时合并（P1，M，IA 第二刀）

**用户问题**
同一个 session 的"它用什么模型/预设"和"它能调用什么工具"被拆在两页，排查问题要来回跳。

**方案草图**
1. 工具 + Agent 信息 → **运行时**，三个 sub-tab：`Agent / 预设`、`工具`、`组合`（预设组成文档 + 可见工具）。
2. 工具 tab 复用现有 B 模块；Agent 数据复用 E 模块能力（`agents.list()`、`agentPresets`）。
3. 增加"按 Agent 视角"：每个活跃 Agent 一行 → 状态（`running/idle/not-live`，`dsh-agent/src/index.ts:580`）、当前模型（`agent.model.current()`，`dsh-agent/src/model-selection.ts:98`）、预设（`agentPresets.presetForSession(session)`，`dsh-agent-preset-registry/src/index.ts:89`）、可见工具数。
4. ~~恢复检测并入会话页~~（功能已移除，宿主接管）。

**复用宿主能力**
- `agents.get/list`（`dsh-agent/src/index.ts:580/588`）、`Agent.model.current()`、`agentPresets.presetForSession/readDocument/compositionInventory`（`:89` / `:234` / `:403`）、`ctx.tools`

**合规边界**
- 不调用 `agents.resume`、不改预设（`agentPresets.select` 会写会话，`:364`，禁止）。
- 合并只改信息架构，不改任何数据读取路径；旧页面删除前保留一个版本。

**工作量 M**：3–4 人日（含导航迁移与三档验收）。

**验收标准**
1. 运行时页三个 tab 各自可用，首屏懒加载（工具 tab 首屏不拖慢 Agent tab）。
2. 每个活跃 Agent 的模型/预设与宿主聊天界面显示一致（同一 session 对照）。
3. 旧 Tools / Agent 信息入口在迁移期仍可访问（由导航项保留到下一版）。
4. 导航从 9 项变 7 项，三档视口 ≤2 行。

**可逆性 中**：页面级改动可回滚，但用户导航肌肉记忆有一次成本；建议保留一版过渡期。

---

### v0.5 「对比与扩展」（主题：趋势与差异，全部只读）

#### v0.5-1 模型 / 预设对比（P1，M）

**用户问题**
"同一个会话换预设/模型会差在哪？"——用户希望理解差异，而不是真的去跑实验。

**方案草图**
1. 只能对比**已记录的事实**（这是能力边界，不是简化）：两个会话之间，或同一会话的两个"模型/预设时代"。
2. 对比维度：模型/推理档（`agent.model.current()` 与 `modelSelection` 投影的 `lastUsed/pending`）、预设（`agentPresets.presetForSession` + `readDocument`）、请求头记录的工具清单（会话事件 `request/header`）、system prompt 段差异（日志 `system/message`）、token 用量。
3. 视图：并排 diff（段/工具/模型），每项标注来源 seq。

**复用宿主能力**
- `model-selection.ts:98/104`、`agentPresets`（`:89/234/403`）、`sessionQuery.readSession`、`tokenMeter`

**合规边界**
- 不模拟运行、不切换预设、不续跑；无法对比时明确"该会话没有另一时代的记录"。
- 不推断"哪个更好"。

**工作量 M**；**验收**：每条 diff 可点击回到源事件；无记录时为空态而非猜测；**可逆性 高**（新 tab）。

#### v0.5-2 prompt 预算趋势与归因（P1，M）

**用户问题**
"指令文件越来越大 / 上下文越用越满，是谁的责任？" 现在只看得到当天数字。

**方案草图**
1. 按日记录三组量：指令文件字节与是否超预算（A 模块已有）、system prompt 段字节（assemble/日志）、上下文占用（`tokenMeter.contextPressure`；宿主 `ContextMeter` 已展示单会话 `system/tools/messages` 三段，见 `dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx:1-8`，本页做历史与归因）。
2. 趋势图（复用现有 CSS `acc-bar` 风格）+ 超预算当日的"是哪个文件涨的"归因（A 模块备份/历史可得）。
3. 明确"宿主已有单会话仪表，本页不重复实现实时 meter"。

**复用宿主能力**：`tokenMeter.contextPressure/measure`、`agent-instructions` 预算（`maxBytes` 65,536 B）、自有台账。

**合规边界**：只读+自有存储；估算与实测分开标注；不贴第三方价目（无价目表，见 §5）。
**工作量 M**；**验收**：趋势点与当日字节/占用一致；估算数据标注"估算"；**可逆性 高**。

#### v0.5-3 AGENTS.md 历史与回滚强化（P2，S）

**用户问题**
"上周改的那版 AGENTS.md 长什么样？和现在差在哪？"备份已有，但只能逐条看。

**方案草图**
1. 备份时间线（任意两个备份之间 diff，不只是"当前 vs 备份"）。
2. 恢复前预览：显示将覆盖的 diff + 版本守卫结果；恢复后自动生成一条新备份（现有链路已保证）。
3. 与"实际提示"（v0.3-1）联动：点备份可看"如果当时保存，提示会是什么样"？**不做**——那需要重建提示，属于假精确。

**复用宿主能力**：自有备份目录（`docs/01-CONTRACT.md` §3.1）+ 现有 `agents.restore` 管线。
**合规边界**：只改已发现的链上文件、恢复前必备份（现有约定）。
**工作量 S**；**验收**：两备份 diff 行级正确；恢复失败 409 时磁盘不变；**可逆性 高**。

#### v0.5-4 多语言扩展（评估结论：**不建议本期投入**）

**事实**
- 宿主客户端支持 8 个语言（`dsh-client-locale/src/locales/index.ts`：zh/en/ja/es/fr/de/ru/pt），插件字典注册 API 接受任意 locale（`dsh-client-locale/src/client/index.ts:390-404`）。
- 插件当前 zh/en 各 **1222** 键，全量新增 6 语言 ≈ **7,300 条文案**；且每次改 UI 都要同步 8 份。
- 本地优先前提下不能引入云翻译；只能人工/社区贡献。

**建议**：本期不做；若 v0.5 后仍有需求，只做 `ja`（单语言，约 1,200 条，L），由社区 PR 承接。**不做**机器翻译回填。

---

## 4. 优先级表

评分：**价值** 1–5（用户价值）；**成本** 1–5（5 = 最贵）；**风险** 1–5（5 = 最高）；**分 = 价值×2 − 成本 − 风险**。

| 提案 | 价值 | 成本 | 风险 | 分 | 版本 | 一句话理由 |
|---|---:|---:|---:|---:|---|---|
| 会话导出与归档清单 | 4 | 1 | 1 | **6** | v0.3 | 宿主路由已存在，纯入口，1–2 天补齐"带走" |
| 指令预览 | 5 | 3 | 2 | **5** | v0.3 | 唯一能回答"模型到底看到什么"的能力，复用日志+assemble |
| IA 第一刀（分组/改名/排序） | 4 | 1 | 2 | **5** | v0.3 | 1–2 天显著改善扫视，且为后续合并铺路 |
| 最近改动时间线 | 3 | 2 | 1 | **3** | v0.4 | 自有审计已存在，几乎零新增数据源 |
| AGENTS.md 历史强化 | 3 | 2 | 1 | **3** | v0.5 | 备份数据已在，只补 UI |
| 设置与插件体检 | 4 | 4 | 3 | **1** | v0.4 | 价值高但跨 Host/Client 两侧，工作量最大 |
| prompt 预算趋势 | 3 | 3 | 2 | **1** | v0.5 | 依赖 v0.3 的归因数据先落地 |
| 运行时合并（IA 第二刀） | 3 | 3 | 3 | **0** | v0.4 | 结构收益真实，但导航变更有用户成本 |
| 模型/预设对比 | 3 | 3 | 3 | **0** | v0.5 | 只能对比历史，不能做实验，预期要管理 |
| 多语言（8 locale） | 2 | 5 | 4 | **−5** | 不做 | 7,300 条文案，维护成本远高于收益 |

**建议节奏**：v0.3 同时落地「指令预览（主题）」+「导出（1–2 天）+ IA 第一刀（1–2 天）」；v0.4 先做「时间线」（低成本可见）再攻「体检」；v0.5 视 v0.3/v0.4 数据决定对比与趋势。

---

## 5. 做不到的清单（含"能做但决定不做"）

### 5.1 宿主能力限制（真做不到）

| 想要 | 结论与证据 |
|---|---|
| **删除会话** | 宿主无公开删除 API。`SessionPersistence` 抽象方法只有 `create/open/flush/stat/list`（`dsh-session-persistence/src/index.ts:159-210`）；`dsh-session/src/index.ts:1347` 的 `store.delete` 是**内存 live session 记账**，不是删除日志。→ 归档是唯一受支持动作（现状已正确）。 |
| **自动续跑 / 自动修复** | 宿主 `dsh-session-auto-resume` 自 0.3.0 起承担续跑（`agents.resume` 仍会取写占用并追加合成事件）。→ 本插件不实现，避免两边同时写同一会话。 |
| **同一会话换预设/模型"重跑"做对比** | 无 dry-run / 模拟 API；`agentPresets.select` 会写入会话（`dsh-agent-preset-registry/src/index.ts:364`）。→ 只能做"已记录事实的对比"（v0.5-1）。 |
| **真实费用 / 余额 / 币种** | 宿主 LLM 层无价目表与币种，只有图片 token 的启发式定价（`dsh-llm/src/types.ts:199-226`）；`tokenMeter` 只输出 token。→ 继续不显示金额（README 已声明）。 |
| **全文搜索** | 本部署把 session-query backend 配成 `openAt: never`（`dsh-base/cordis.patch.yml:149-161`；`dsh-web-app/cordis.patch.yml:22-30`），`searchSessions/searchEvents` 抛 `SESSION_QUERY_SEARCH_DISABLED`。→ 降级标题/ID 子串（现状已正确，UI 已标注）。 |
| **跨 profile 管理/读取** | `pluginManager` 绑定当前 profile（`dsh-plugin-manager/src/index.ts:1,317`），无 profile 列表 API；会话/插件数据都按当前 `$DSH_HOME` 解析。→ 只做当前 profile。 |
| **把会话移动到其它工作区 / 改归属** | `workspaceRegistry` 只有 `archiveSession/unarchiveSession/pinSession/unpinSession`（`dsh-workspace/src/index.ts:381/420/450/477`），没有"把某个会话分配给某个工作区"的方法；工作区自身只有 `create/delete/insertBefore`。 |
| **Host 侧检测其它插件的 `settings.section` 冲突** | slot 注册发生在浏览器（`dsh-client-ui-renderer/src/client/registry.ts:160`），Host 没有注册表。→ 只能在 Client 半区用 `ctx.slots.entries('settings.section')`（`:403`）枚举，覆盖范围 = 已加载的客户端插件（这一限制写进报告口径）。 |
| **读取其它插件存储 / 其它 profile 的数据** | 无公开 API，私有格式，且违反"不写/不读其它插件目录"的既有约束（`docs/01-CONTRACT.md` §3.2 路径围栏）。 |
| **插件出网（更新检查 / 遥测 / 云端对比）** | 宿主没有给第三方插件用的 fetch 服务（web_search/web_fetch 是模型工具，不是服务）；且与本地优先冲突。→ 不做。 |

### 5.2 能做但决定不做（政策/风险）

| 想要 | 为什么不实现 |
|---|---|
| **修改宿主设置 / 一键修复配置冲突** | 宿主有写路径：`settings.update/replace/mutate`（`dsh-settings/src/index.ts:348-376`）→ `configEditor.edit` 写 profile patch（`dsh-config-editor/src/index.ts:87`）。但它是宿主 Settings 页的职责，写后触发 reload，第三方插件触碰风险高。→ 只读报告 + 可复制建议，由用户执行。 |
| **批量导出多个会话为单个 ZIP** | 宿主按会话导出（`/api/session.export`）；批量自实现 zip 意味着复制宿主的归档格式（JSONL/manifest/附件），格式漂移会产出"看起来能打开、实际不完整"的包。→ 用浏览器的多次下载 + 归档清单，不做自实现。 |
| **AI 分析 / 自动改写 AGENTS.md** | 需要模型调用与出网，违背"插件自身不发起模型调用"（`README.zh.md` §配置）与本地优先。 |
| **重命名会话标题** | 能力存在：`sessionTitle.rename(session, title)`（`dsh-session-title/src/index.ts:411`），但它要求会话**在内存中 live**，并向会话日志 append `session/title` 事件——属于写宿主数据（现有契约只允许 A/G/E/F 写），且历史会话无法重命名。→ 本期不做；若要做，需产品明确授权 + 审计 + 仅限 live 会话。 |
| **对历史备份"预测"当时的提示** | 提示由运行时的宿主组合产生，事后无法精确重建；预测即伪造。→ 只展示日志里真实记录的那份（v0.3-1）。 |

---

## 6. 需要 lead 决策的开放问题

1. **v0.3 主题取舍：指令预览优先，还是先补导出/IA？**
   推荐：**三者同版**，但开发顺序 = 导出（1–2 天，立刻可用）→ IA 第一刀（1–2 天，结构铺路）→ 指令预览（3–5 天，主题能力）。理由：前两项低风险、能立即提升观感，且不阻塞指令预览的验证。
2. **指令预览的"实时组装"要不要做？**
   推荐：**先做"日志精确版 + 分节版"，实时组装延后验证**。历史会话无法 assemble（没有 Agent 实例作 scope）；把 `scope: agent` 传给第三方插件属于宿主内部约定（`dsh-agent/src/dispatch.ts:174-175` 只能证明宿主自己这么调），需实测稳定性后再承诺。
3. **Tools + Agent info 合并是否在 v0.4 执行？**
   推荐：**执行，但保留 Tools 作为默认 tab 名**，并保留一个版本的旧入口。理由：同一 session 的信息被拆两页已被证据支持（`Current Agent` 裸 id），合并后"运行时"才成立；风险主要是导航肌肉记忆。同批原计划的"恢复检测并入会话页"已取消——该功能整体移除，宿主负责续跑。
4. **"设置与插件体检"是否允许任何写操作（一键修复）？**
   推荐：**不允许**。只读报告 + 可复制命令/配置片段；修复交由宿主 Settings 页或 CLI。若未来要做，必须单独授权 + 备份 + 审计（本插件已有备份基建）。
5. **多语言是否纳入 v0.5？**
   推荐：**不纳入**；如确有需求，只做 `ja` 并接受社区 PR，不做云翻译/机器翻译回填。

---

## 附录 A · 证据索引

| 结论 | 证据 | 等级 |
|---|---|---|
| 九页真实界面、对比度/ARIA/响应式/耗时 | `/tmp/ux/AUDIT.md`（173 张截图 + 计算值）；`docs/06-UX-OPTIMIZATION.md`；`/tmp/ux/PAGES.md` | V |
| 最终视觉状态 | `/tmp/ux/after-design2/after-01-overview-light-1440.png`、`after-02-tools-light-1440.png` 等 | V |
| 21/21 能力、22 项诊断、153 测试 | `docs/05-ACCEPTANCE-EVIDENCE.md` §1/§4；`docs/01-CONTRACT.md` §2.5 | V |
| system prompt 被写入会话日志 | `dsh-llm/src/message.ts:279`（createSystemMessage）；`dsh-agent-loop/src/agent.ts:466`（append `system/message`）；`dsh-session/src/index.ts:366-370`（落盘校验） | S |
| 实时 assemble 的调用方式 | `dsh-system-prompt/src/index.ts:621`；`dsh-agent/src/dispatch.ts:174-175` | S |
| 宿主已有系统提示 UI（需避重） | `dsh-client-ui-trajectory/src/client/TrajectoryTable.tsx:232`（`system-prompt` tab）；`dsh-web-app/cordis.patch.yml:494-495` | S |
| 宿主已有上下文占用 UI | `dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx:1-8`（system/tools/messages 三段） | S |
| 会话导出路由 | `dsh-session-log-export/src/routes.ts`；`src/index.ts:132-145/173-229`；`dsh-web-app/cordis.patch.yml:66-68` | S |
| 无会话删除 API | `dsh-session-persistence/src/index.ts:159-210`；`dsh-session/src/index.ts:1347`（内存记账，非删除） | S |
| 设置读取/写入路径 | `dsh-settings/src/index.ts:302`（describe）、`:348-376`（update/replace/mutate）；`dsh-config-editor/src/index.ts:49/87` | S |
| 客户端 slot 枚举 | `dsh-client-ui-renderer/src/client/registry.ts:160/403`；`dsh-cordis-client-runner/src/client/api-catalog.ts:1044` | S |
| 插件清单 | `dsh-plugin-manager/src/index.ts:476/499` | S |
| token 度量 | `dsh-token-meter/src/index.ts:122/151` | S |
| 预设读取/组成 | `dsh-agent-preset-registry/src/index.ts:89/210/234/403`；`select` 写会话 `:364` | S |
| 活跃 Agent 模型 | `dsh-agent/src/model-selection.ts:98/104`；`dsh-agent/src/index.ts:580/588` | S |
| 指令预算 | `dsh-agent-instructions/src/config.ts:26/60`；`dsh-base/cordis.patch.yml:308-310`（65,536 B） | S |
| 8 语言支持 | `dsh-client-locale/src/locales/index.ts`；`src/client/index.ts:390-404` | S |
| 需验证清单 | ① 历史会话是否每条请求都有 `system/message`（`systemPrompt.project` 只在变化/换代时写，需抽样）② 第三方插件传 `{agent, scope:agent}` 的稳定性 ③ 重复 `settings.section` id 的实际渲染后果 ④ 1440 下走横向 tab 的断点阈值（`src/client/app.js` 容器宽判定）⑤ Tools 缓存后的真实首屏耗时（`lib/core/cache.js` 已实现，未复测） | ? |

## 附录 B · 与宿主原生能力重叠（避免重复造）

| 宿主已有 | 位置 | 本插件该怎么用 |
|---|---|---|
| 聊天 `/export` 命令 + ZIP/Markdown 路由 | `dsh-session-log-export` | 只做入口与归档清单，不自实现打包 |
| Trajectory 面板的 System Prompt tab | `dsh-client-ui-trajectory` | 指令预览不重复"单请求逐条查看"，做指令文件归因 + 跨会话 + 预算 |
| 上下文占用环 + system/tools/messages 三段 | `ContextMeter` | 预算页只做历史趋势，不重做实时 meter |
| Plugins 设置页（安装/更新/版本） | `dsh-client-ui-plugin-manager` | 体检只做配置冲突/漂移/兼容，不做插件市场与升级 |
| Settings 页（读写配置） | `dsh-settings` | 体检只读，写操作留给宿主 |
| 归档 API（archive/unarchive/pin） | `dsh-workspace` | 继续作为唯一归档动作，不扩展删除 |

---

*本文件为只读分析的产物；实现前请先确认 §6 的开放问题与 §5 的能力边界。*
