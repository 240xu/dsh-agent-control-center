# 20 · 自动续跑（重启后继续）设计方案

> 0.28.0 起页面**只剩一个开关**：一行标题 + 一句说明 + 上次运行计数，没有表格、没有折叠、没有按钮。
> 扫描摘要、候选列表、续跑计划、策略参数、审计与写入记录**仍以方法保留**（`recovery.scan` /
> `resumePlan` / `resumeOnce` / `audit` / `writes`），由启动时的自动续跑与测试使用，只是不再渲染。
> 配置键一个没少：`autoContinue`、`autoContinueMode` 与 8 个预算参数。

> 状态：**v0.22.0**：三档续跑已实现 —— 失败轮用官方空续跑、崩溃中断轮**复刻官方 retry**、
> 有排队输入交给宿主恢复；自动开关（off/notify/auto + boot sweep）默认关闭。本文所有宿主 API 事实均来自对
> `/opt/dsh-0233`（DSH 0.2.3-alpha.3）源码的阅读，未在本仓库运行验证；
> 实现时必须逐条按 capability 探测，而不是假定存在。
>
> 目标：给中断检测（模块 I `recovery`，只读）加一个**开关**，
> 在终端/DSH 进程重启后自动继续被中断的工作，形态参考 opencode v2。

## 1. 目标与非目标

| 做 | 不做 |
| --- | --- |
| 开关默认关闭；打开后，插件在**下一次宿主启动**时扫描并续跑被中断的会话 | 重启 DSH 进程/终端本身（插件没有进程控制能力） |
| 续跑 = 追加一条**新的 user turn**（可审计、模型可见） | 「复活」原来那一轮（宿主语义里旧轮已终结） |
| 每会话尝试次数上限 + 跨启动退避 + 可见计数 | 自动批准审批请求、绕过权限/沙箱 |
| 只处理 crash 造成的 `interrupted` 尾巴 | 处理用户主动 `aborted`、正常 `completed`、`error`、子代理会话 |
| 手动「立即续跑一次」与自动共用同一代码路径 | 静默重放可能有外部副作用的工具调用 |

## 1.5 官方续跑能力矩阵（2026-12-01 逐行核对源码后的结论）

| 场景 | 官方是否支持 | 官方入口 | 本插件做法 |
| --- | --- | --- | --- |
| 最后一步**失败**（可续错误码） | ✅ 支持 | `sessionController.prompt({content: []})`；资格由 `conversationContinuation` 投影给出；原生 UI 显示「继续生成」 | 直接用官方空续跑 |
| 崩溃/关机**中断**轮（`turn/end{kind:'interrupted'}`） | ❌ 不支持 | 无（`interrupted` 不进可续集合） | **复刻官方 retry**：`resolveAgent` + `agent.followup` 空 retry 消息 |
| 崩溃时已有**排队输入** | ⚠️ 部分 | `restoreInterrupted()` 在恢复 agent 时把已 claim 未消费的消息放回 `next-turn`；**不唤醒** | 不追加；提示打开会话即由宿主恢复 |
| 会话级恢复 | ✅ 支持 | `resolveAgent` / `agentLoop.resume` | 复刻 retry 时使用 |

关键源码位置（0.2.3-alpha.3）：
- 空续跑实现：`@deepseek-ai/dsh-api-session-controller/lib/index.js:919-931`
  —— 门禁通过后执行 `agent.followup(createUserMessage({ content: [], source }))`
- 资格投影：`lib/index.js:471-530`（`turn/end.reason.kind === 'error'` + 7 个可续码 +
  已有人类输入 + 最后一步 `assistant/attempt`）
- retry 消息源：`lib/types/types.d.ts:379-386`（`{kind:'retry', rpcId, clientTimeZone?}`）
- 官方 UI：`dsh-client-ui-conversation/lib/client.js`（`retryableFailure = useProjection('conversationContinuation')` → 「继续生成」）
- inbox 恢复：`dsh-agent-loop/lib/index.js:186,1583`；`wakeDriver` 仅由 `followup/steer` 触发

**结论**：官方没有「断点续跑」；失败续跑的**动作**（空 retry 消息）可以复刻到中断轮，
但资格门禁必须由插件自己承担（会话闲置、非子代理、尝试上限、冷却、审计）。

## 2. 宿主事实（已核实）

### 2.1 如何判定「被中断」

- 会话持久化为 JSONL，header 无 in-flight 标记、无 watermark。
  `interruption` 完全由**不平衡的尾巴**推导：最后一个 `turn/start` 没有对应 `turn/end`。
- `TurnEndReasonMap` 中 `interrupted: { kind: 'interrupted' }` 的文档含义：
  崩溃遗留轮由 `agent-loop` 续接时补写，或由 `session-query` 冷读时合成；
  **活着的 loop 从不发这个标记**（`dsh-session/src/types.ts`）。
- 修复工具：`interruptedTurnClosers(events)` / `openTurnClosers()` /
  `ToolCallRecovery`（`dsh-session/src/repair.ts`，会合成 `TOOL_OUTCOME_UNKNOWN`/
  `TOOL_NOT_STARTED`）。
- 只读读法（模块 I 已在用）：`sessionQuery.listSessions()`、`readSession(id)`
  （冷读返回已平衡事件）、`observeSession`；原始尾巴走 `sessionPersistence.open(id,'read')`。

### 2.2 如何「续跑」（公开 API）

优先级从高到低，实现时按 capability 探测：

1. `ctx.sessionController.resolveAgent(sessionId)` → `{ agent }` 或错误
   （`session/agent-busy` 子代理占用、`session/writer-held` 写租约冲突）。
   **这是正确路径**：它从持久化恢复，并按会话预设组装 agent。
2. `ctx.agents.resume({ resumeSessionId })` → `AgentHandle`（`.agent`）；
   会拿写租约、补 `interruptedTurnClosers`、恢复 inbox claim，**但不启动任何轮**。
   缺点：`setup`（预设工具/模型组成）是 `@deepseek-ai/dsh-api-session-controller` 私有，
   直接用它可能得到「没有预设工具」的 agent。
3. 起轮：`agent.followup(createUserMessage({ content: [{type:'text',text}], source:{kind:'user'} }))`
   （`createUserMessage` 来自 `@deepseek-ai/dsh-llm`，本插件未声明该依赖 →
   需要用 `ctx.sessionController.prompt(...)` 作为等价公开入口，见下）。
4. `ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content })`
   —— `@Remote('prompt')` 公共 API，与原生 UI 走同一路径（先 resolveAgent 再起轮）。
   **优先用这个**：不需要插件 import 宿主内部包，也不需要自己持有 agent 句柄。

### 2.3 启动时机

- `ctx.appReady.onReady(listener)`：由 launcher 提供，在 `boot()` 完成、
  `loader.await()` 与 `auditStartupEntries` 之后触发；此时 WebServer 已绑定端口。
- 插件当前 `inject: []`（所有服务可选）；实现时用 `ctx.get('appReady')` 探测，
  缺失则退化为「延迟轮询 + 首次 `recovery.scan` 时补跑」。

### 2.4 宿主现有先例

- `dsh-schedule` 的 `recoverOutstandingExecution()` 就是重启续跑范本：
  `resolveAgent(sessionId)` → `agent.inbox.remove(id)` → `agent.followup(message)`，
  with 注释「restored inbox 不会自己唤醒空闲 agent，必须把同一身份重新排到下一轮」。
- `dsh-purge` 的 `continue-retry` 只在**活进程内**生效（内存 tracker），重启即失效。
- `dsh-goal` 重启后自动 `disarmed`（continuation 权限是 process-local 的）。
- 结论：宿主**没有**面向插件的「自动续跑」开关实现；本功能是插件侧的受控封装。

### 2.5 明确不可行（无宿主支持）

- 续接**同一轮**（只能是第 N+1 轮）。
- 续跑用户主动 `aborted` 的轮（设计上永不）。
- 重启/拉起 DSH 进程或终端。
- 自动解决审批。
- 可靠的「宿主 boot 完成」事件（`appReady` 存在但不在插件 compat 表里，需运行时探测）。
- 免宿主内部 import 的消息工厂（改用 `sessionController.prompt` 规避）。

## 3. 与 opencode v2 的对照

| opencode v2 做法 | 我们是否抄 | 理由 |
| --- | --- | --- |
| 每轮开始写 durable execution claim（写前意图），终止事件才释放 | **抄**（用 `turn/end{interrupted}` 作等价信号） | 不需要扫描历史就能判定「死在轮中」 |
| 每次启动做一次 sweep，自动续跑 | **抄**，但默认关 + 开关 | 无人在场时烧 token 是真实风险 |
| 续跑时注入一条「服务器重启了，从未完成的继续，不要重复已完成工作」的**可见消息** | **抄** | DSH 要求「模型可见 ⟺ 已记录」，用新 user turn 承载 |
| 每轮 attempt 计数 + 上限（默认 10）→ 超限终止 | **抄**，默认 2，范围 1..10 | 防崩溃循环 |
| 单 owner sweep（锁 + 死 PID 检查） | **抄** | 多 DSH 实例共享存储目录 |
| 用户取消/完成/失败的会话不续跑 | **抄** | 尊重用户意图 |
| 无常驻用户开关（无条件 sweep） | **不抄** | 我们默认 OFF + 三档模式 |
| 同轮内工具结果对账（不确定的标为 backgrounded，不重放） | **部分抄** | 续跑提示词明确禁止重复副作用调用；不自动重放 |

## 4. 设计

### 4.1 配置（`normalizeConfig` 白名单，加载期校验）

| 字段 | 类型 | 默认 | 范围 | 含义 |
| --- | --- | --- | --- | --- |
| `autoContinue` | bool | `true` | — | 部署级允许（默认允许）；实际是否运行由 UI 开关决定 |
| `autoContinueMode` | string | `'off'` | `off`/`notify`/`auto` | `notify` 只记候选；`auto` 续跑 |
| `autoContinueCopyRetry` | bool | `true` | — | 中断轮复刻官方 retry（空 retry 消息），UI 可再关 |
| `autoContinueTextFallback` | bool | `false` | — | 复刻不可用时是否退回追加可见文本 |
| `autoContinueMaxAttempts` | int | `2` | 1..10 | 每会话每次启动最多尝试 |
| `autoContinueCooldownMs` | int | `120000` | 60000..86400000 | 失败后的退避 |
| `autoContinueStaleMs` | int | `300000` | 60000..86400000 | 会话至少闲置这么久才考虑 |
| `autoContinueTurnTimeoutMs` | int | `600000` | 60000..3600000 | 单次续跑等待上限（官方入口带 AbortSignal） |
| `autoContinueMaxPerPass` | int | `3` | 1..20 | 单次 sweep 最多续跑几条 |
| `autoContinuePrompt` | string | 中文提示 | ≤200 字符 | **仅文本回退**使用 |

UI 开关持久化在 `state.settings`：`autoContinue` / `autoContinueMode` /
`autoContinueCopyRetry` / `autoContinueTextFallback` / `autoContinuePrompt`。

### 4.2 持久状态（独立文档，不改 `state.json` 版本语义）

新文档 `recovery-resume.json`（`withLock('recoveryResume')`，原子写，mode 600）：

```jsonc
{
  "version": 1,
  "bootId": "uuid-per-plugin-load",
  "lastPassAt": "iso",
  "lastPassResult": { "scanned": 0, "eligible": 0, "attempted": 0, "continued": 0, "skipped": 0, "failed": 0 },
  "sessions": {
    "<sessionId>": {
      "turn": 12, "lastEventSeq": 345, "lastEventType": "turn/end",
      "status": "detected|skipped|attempting|continued|failed|gave-up|timeout",
      "attempts": 1, "lastAttemptAt": "iso", "nextEligibleAt": "iso",
      "bootId": "uuid", "reason": "short-code"
    }
  }
}
```

约束：≤200 条会话记录，按 `lastAttemptAt` 修剪；**不存正文、不存提示词、不存会话标题**。

同时把开关镜像到 `state.settings.autoContinue`（和 usage 开关同一套 `updateState` 约定）。

### 4.3 分类与资格（每次执行前重新扫描）

| 顺序 | 条件 | kind | 资格 | 动作 |
| --- | --- | --- | --- | --- |
| 1 | 会话 live / 活动未知 / 子代理 | — | 否 | 跳过 |
| 2 | `conversationContinuation` 命中或本地折叠出可续错误结束 | `failed` | 是 | `prompt({content: []})`（官方空续跑） |
| 3 | inbox 有排队消息或 `claim.interrupted > 0` | `queued` | 否 | 不追加；等宿主恢复 |
| 4 | `turn/end{kind:'interrupted'}` 且 copyRetry | `interrupted` | 是 | `resolveAgent` + `agent.followup(空 retry)` |
| 5 | 同上但 textFallback 开 | `interrupted` | 是 | `prompt({content:[text]})` |
| 6 | 同上且两者都关 | `interrupted` | 否 | `interrupted-disabled` |
| 7 | 其它 | — | 否 | `not-interrupted` |

附加护栏（与 kind 独立）：冷却中、本启动尝试已达上限、中断太新（< `staleMs`）、
上次检测后会话有新事件（`progressed`）→ 一律跳过。

`requestId` 前缀：`acc-cont-`（官方空续跑）/ `acc-retry-`（复刻 retry）/ `acc-text-`（文本）。

### 4.4 执行流程（一次 sweep）

1. 读设置（部署允许 + UI 开关 + 策略）。
2. `scanValue(30, force)` 取候选（复用只读扫描缓存；候选极少，只有候选才做官方投影读取）。
3. 逐个分类，记录决策（含 kind / strategy / code / reason）。
4. `notify`：只写 `state.recoveryResume` 的记录；`auto`：按策略执行，最多 `maxPerPass` 条。
5. 审计一行：`mode / candidates / continued / skipped / failed`，不含正文。
6. 失败按 code 归类：写租约/占用 → `skipped`；其它 → `failed` + 冷却。

### 4.5 安全护栏

- 默认 OFF：无开关就完全没有行为（0 读 0 写）。
- 循环防护：attempts 上限 + 退避 + 全局 `maxPerPass` + 「续跑后依旧 `interrupted`
  且无 `assistant/message`/`tool/result` 进展 → 计失败」。
- 双实例：跨进程锁 + 写租约冲突跳过。
- 审批：自动续跑**绝不**自动批准；被中断的工具调用若需要审批，续跑后的轮照常弹审批。
- 幂等：`requestId` 稳定派生，重复 sweep 不会双发。
- 可见性：Recovery 页显示开关、模式、上限、上一轮结果、每会话 attempts/状态；
  Overview 只显示「上次续跑结果」。

### 4.6 UI（复用现有 Recovery 页，不加页面）

「中断恢复检测」页新增卡片「自动续跑」：

- 开关（`off` / `notify` / `auto` 三档；宿主无 Switch 原语，用 `C.Btn` + `C.Badge`
  与 usage 页的开关一致）；
- 策略回显：maxAttempts / cooldown / stale / timeout / 当前 `bootId`；
- 「立即扫描一次」与「对某候选续跑一次」（手动路径与自动共用，先 dry-run 展示将发送的文本）；
- 候选表每行显示：信号、置信度、attempts、状态、原因码；
- 现有「只读」横幅改为条件文案（`off` 时仍是只读；`auto` 时明确「会写会话日志并消耗 token」）。

新增方法（`recovery.*` 命名空间）：`recovery.autoContinue.get` / `set` /
`recovery.autoContinue.run`（手动 sweep） / `recovery.autoContinue.resume`（单会话）。

### 4.7 审计

`op: 'recovery.autoContinue'`，`target: sessionId`（截断/脱敏），
`result: 'ok|skipped|failed|timeout'`，`detail` 只含计数与原因码，**不含提示词与会话内容**。

## 5. 测试计划（`tests/recovery.test.mjs` 扩展 + 新文件按需）

1. 配置：默认 OFF、未知字段拒绝、范围边界、`mode` 枚举。
2. 资格真值表：`interrupted` vs `aborted`/`completed`/`error`/`forked`；
   live/running/写租约/parentSession/cwd 缺失/stale/seq 推进。
3. 开关持久化：读回、镜像 `state.settings`、`recovery-resume.json` 不越界修剪。
4. `maxAttempts` + 退避 + `bootId` 重置 + 全局 `maxPerPass`。
5. `prompt` 调用参数精确（sessionId、mode、requestId 派生稳定、文本 = 配置值）。
6. `SessionAlreadyOwned` / `writer-held` / capability 缺失 → 逐会话降级，不抛出、不写入。
7. 超时 → `cancel({kind:'hook'})` → 后续 `aborted` 永不再自动续跑。
8. 「续跑后仍 interrupted」→ 失败计数 → 放弃。
9. 审计只含计数，响应与日志不含会话正文/提示词。
10. `readOnly` 兼容性判定下拒绝 `remote` 式的外写（`HOST_WRITE_METHODS` 扩展点）。

## 5.5 验收与隔离规则（2026-12-02）

### 写入面

- 每次续跑都会写一条审计：`recovery.resume`（手动）或 `recovery.autoContinue`（自动），
  字段只有 `ts/op/target/result/detail`，**不含会话正文**；`recovery.writes` 把它们列出来，
  页面「最近写入」表就是这份数据。
- `recovery.resumeOnce` 支持 `dryRun: true`：走完整分类与策略选择后返回
  `{kind, strategy, requestId, wouldSend}`，**不写会话、不调宿主**，只落一条
  `recovery.resume.dryRun` 审计。任何验证脚本应先 dryRun，再决定是否真写。

### 隔离规则（血的教训）

验证续跑**必须**用独立的 `$DSH_HOME`：

```bash
DSH_HOME=/tmp/acc-e2e-home dsh --profile e2e ...
```

只改插件的 `storageDir` **不算隔离**——会话语料仍在 `~/.dsh/sessions`，
扫描会看到并续跑真实会话（2026-01 事故即此：两条真实会话被多写了一个失败轮，
且因 `storageDir` 指向临时目录并随后删除，审计也一起丢了，无法追溯）。

### 隔离环境实测（2026-12-02，0.23.0）

`DSH_HOME=/tmp/acc-e2e-home`，从 shipped 模板建 `e2e` profile，
`dsh plugin --profile e2e add …0.23.0.tgz`（bundles 正确、`@deepseek-ai/*` 副本 0），
假 provider（`openai-completions` → 本地 SSE）。

| 步骤 | 结果 |
| --- | --- |
| 会话中 `kill -9`（SSE 刚开始） | 日志尾部 `turn/start` 无 `turn/end` |
| 重启后冷读修复 | 合成 `turn/end {kind:'interrupted'}`（seq 17） |
| `resumePlan` | `counts {interrupted: 1}`，行 `kind=interrupted eligible=true strategy=retry` |
| `resumeOnce {dryRun:true}` | 返回 `wouldSend=retry-empty`，会话文件 sha256 **不变** |
| `autoContinue.run {mode:'notify'}` | 跳过（`too-fresh`，闲置未满 5 分钟）——守卫生效 |
| `autoContinue.run {mode:'auto',confirm:true}` | `continued: 1`，写 `turn/start` + `user/message source.kind=retry content=[]` |
| 随后模型调用 | `assistant/message` → `step/end` → `turn/end {'kind':'completed'}` |
| `recovery.writes` | 出现该会话的行：`recovery.resume ok auto kind=interrupted strategy=retry` |
| 已完成轮 | 不再成为候选（第二个会话在杀进程前已 `completed`，被跳过） |

真实 home 的 498 个会话文件在全程未被改动（`find` 计数与 mtime 核对）。

## 6. 风险与失败模式

| 风险 | 处理 |
| --- | --- |
| 崩溃循环（同一 bug 反复中断） | attempts + 退避 + 放弃 + 页面可见 |
| 无人在场烧 token | 默认 OFF + 三档模式 + 每次 sweep 上限 |
| 预设工具缺失导致续跑能力下降 | 优先 `sessionController.prompt`（走原生组装）；探测不到就 `unavailable` |
| 重复副作用（工具调用歧义） | 提示词禁止重复 + 候选卡显示 `unknownCallCount`/工具列表 |
| 多实例双发 | 跨进程锁 + 写租约跳过 + 稳定 requestId |
| 宿主 schema 漂移 | 运行时 capability 探测 + 失败大声报错，不静默 |

## 7. 分阶段实施

| 阶段 | 内容 | 风险 | 交付 |
| --- | --- | --- | --- |
| **P0** ✅ | 只读统计：`recovery.resumePlan`（复用现有 scan，输出「可续跑」布尔与原因码）+ 页面卡片 | 零 | v0.20.0 |
| **P1** ✅ | 手动「续跑一次」：`recovery.resumeOnce`（`sessionController.prompt` + 确认对话框 + 幂等 requestId + 审计） | 低（人点） | v0.20.0 |
| **P2** ✅ | 开关（off/notify/auto）+ 每次启动一次 sweep + 尝试上限/冷却/闲置门槛/每轮上限 + 超时守卫 | 中 | v0.21.0（`recovery.autoContinue.*`） |

建议顺序：P0 → P1 先在真实 GUI 验证 `prompt` 路径（这是唯一需要在真机确认的未知），
再开 P2。这样「自动」不会建立在没跑通的调用路径上。

## 8. 需要拍板的点

1. 续跑消息文本：默认中文；是否允许用户自定义（当前设计允许，≤200 字符）。
2. 默认模式：建议 `auto` 仍需显式打开总闸；`notify` 可作为首次开启的默认档。
3. 是否允许对「子代理会话」续跑：建议否。
4. 是否在 Overview 页显示续跑结果：建议只显示一行摘要。
