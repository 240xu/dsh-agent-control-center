# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**给一个 DeepSeek Harness profile 的控制台——`设置 → Agent 控制台` 的 13 个页面，外加 `设置 → 使用统计` 这个一级入口。**
编辑并备份 `AGENTS.md`、检查工具、浏览与导出会话、读取**真实**的 token 用量（含成本与订阅窗口）、
套用模板、跑 22 项诊断，还让中断的回合在重启后能接上。

只用宿主官方服务：不编造数字、不起子进程、不为探测而执行工具，自有状态全部放在
`$DSH_HOME` 下的一个目录里。联网是**可选**的——`quotaProviders` 为空时不发任何请求。

![Agent Control Center · 总览](docs/assets/overview.png)

*真机总览页：环境指纹、宿主能力、模块状态，以及会跳到各自页面的计数。*

---

## 它给你什么

**安全地改指令**

- 跨用户级与项目级 `AGENTS.md` 的指令链发现、字节精确读取（hash / 字节数 / 换行 / BOM）、
  版本校验的保存、写前备份、恢复与统一 diff；10 项确定性检查 + 1 项启发式冲突提示。
- 五类的 6 个内置模板：源码与渲染预览、变量填充、行级 diff，再走同一条保存管线
  （备份 + 回读 hash）应用。
- 两侧指令预览：文件侧「模型会收到什么」vs 宿主**实际记录的字节**，并给出字节差异。

**调校请求**

- 官方 *设置 → 模型* 页（`settings.models.footer`）里的**温度**卡片：一个开关，加 0–2、步进 0.05 的档位控制与快捷档位。开启后每个 `agent/request` 都带上该 `temperature`；关闭时只移除本插件此前写入的值以恢复服务商默认值，不改动其他来源的值。开关与数值存在插件自己的 `state.json`。
- 可选的 **time-context 时区覆盖**（`timeContextTimeZone`）：把宿主 `@deepseek-ai/dsh-time-context` 提醒里的时间戳时区与浏览器时区说明行改写成固定的 IANA 时区，真实时刻与经过时长保持不变；手机/桌面浏览器报告的时区因此不会再进入模型的时间上下文。

**看清用量**

- 从会话事件读取真实 token：未缓存输入 / 缓存读 / 缓存写 / 输出 / 调用次数，按
  `本地日 → 供应商 → 模型` 聚合；重启与重复回放都不重复计数。
- 成本按这四个桶拆开显示，并给出缓存命中率——所以「token 很多但钱很少」这件事能自己解释清楚。
  价格来源按优先级：你的 `usagePrices` → 本地 LiteLLM 表 → 宿主自带的模型目录 → 内置 DeepSeek 官方价。
  匹配是**供应商感知**的：同一个模型名在两条路由上就是两个价。
- 环比：总量 / 供应商 / 模型都有前一同等窗口的 delta；`$/M` 偏离窗口中位数到
  `usageOutlierFactor` 倍会被标成异常（最常见的病因是价格单位写错）。
- DeepSeek 峰谷按官方 UTC 窗口判断，并且**按事件时间计价**（峰段峰价、谷段按
  `usageOffPeakRatio` 折价），不是整天一个价。
- 侧栏左下角一个小 chip：`今日 648.06M tok  $2.21`，tooltip 里写峰谷态与价格来源。

**盯订阅额度**

- 19 种额度来源：Claude、ChatGPT/Codex、Z.AI/GLM、MiniMax、Gemini Code Assist、GitHub Copilot、
  OpenRouter、DeepSeek、Moonshot/Kimi、xAI、小米 MiMo、OpenCode Go、Command Code、
  ZenMux、LiteLLM、sub2api、new-api，以及 OpenDesign 的两种形态。
- **OpenDesign 登录在插件里完成**：浏览器只跳一次官方设备授权页，插件自己轮询、
  把 `controlKey` 存进宿主凭据，然后直接向控制面读套餐、钱包与 5 小时/每周窗口——
  **不需要跑一个 OpenDesign 实例**。
- **OpenDesign 只有一条路，而且是授权那条**：存下 control key 后直接向账号的控制面读套餐、
  钱包与额度窗口；没有「本机 daemon」这条路要配置，所以要么授权过一次，要么页面给出登录按钮。

**运维**

- 22 项诊断，每项给出证据 / 影响 / 建议，可导出 Markdown 与 JSON，安全修复只碰插件自有存储，
  修完自动复检。
- **「生成 AI 追问」**把这次诊断的现场组装成一段提示词：只写真正失败的分组、配置只列与默认
  不同的项、密钥自动脱敏——复制就能粘给任意 AI 要第二意见。
- 中断续跑只有一个开关：引擎仍保留三条官方续跑路径、次数/冷却/陈旧/超时预算与审计流水，
  页面只呈现你要做的那个决定。
- **工作区打包**：先扫描，看清会装进什么、跳过什么，再在进程内打成一个 ZIP 下载。
  会话日志导出用宿主自带的 `/export`；这一页补的是它不做的部分——工作区文件。
- 插件健康：清单、设置命名空间（密钥已脱敏）、`settings.section` id 冲突、活的兼容判定。

### 跑在哪些 DSH 版本上

插件声明 `>=0.2.1-rc.1 <0.3.0`，运行时给出判定：`full`、`degraded`（带可读原因）、
`unavailable`（只读降级）。判定只是声明，除非真的跑过——所以 `npm run compat:matrix`
会把本包逐个装进 `/opt/dsh-*` 下每个已安装宿主，用宿主自己的配对令牌完成鉴权，
记录判定与五个核心读取。

最近一次实测（`0.35.0`）：

| 宿主 | 判定 | 读取 |
| --- | --- | --- |
| `0.2.2-rc.5`（npm `latest`） | full | 5/5 |
| `0.2.3-alpha.4` | full | 5/5 |
| `0.3.0-alpha.1` | full | 5/5 |

发版前跑一次；答不出 full 的宿主，要么修到兼容，要么移出声明窗口。脚本失败时返回非零，
可直接当门禁：

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```


---

## 安装

只用宿主自己的插件入口，不要手改 profile。`web` 与 `desktop` 加载的是同一个 Web 客户端。

```bash
# 从 npm 安装（推荐）
dsh plugin --profile web add dsh-agent-control-center

# 或从打包产物安装
npm pack                       # 在本仓库执行 → dsh-agent-control-center-0.36.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.36.0.tgz

# 或从本地 checkout 安装（用绝对路径）
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

需要可复现时钉住确切版本：

```bash
dsh plugin --profile web add dsh-agent-control-center@0.36.0
```

然后**重启 Web GUI**（Host 半区在启动时才挂载 HTTP 路由），打开
**设置 → Agent Control Center（Agent 控制台）**，每个页面都会带实时状态（`FULL` / `PARTIAL`）。

不打开浏览器也能验证通道：

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.36.0","modules":[ … 14 项 … ], …}}
```

### 升级

```bash
dsh plugin --profile web remove dsh-agent-control-center
dsh plugin --profile web add dsh-agent-control-center@<新版本>
# 重启 Web GUI，再刷新页面
```

### 卸载

```bash
dsh plugin --profile web remove dsh-agent-control-center
```

这会移除插件、它的 HTTP 路由与客户端 bundle。**数据会保留**在
`$DSH_HOME/dsh-agent-control-center/`（账本、状态、备份、模板）——要彻底清掉请自己删这个目录。

只想让它安静下来而不卸载？在 profile 的 `cordis.patch.yml` 里把该行 `enabled` 设为 `false`：
不挂路由、不采集任何数据。

### 核对装了什么

```bash
dsh plugin --profile web why dsh-agent-control-center
# → dsh-agent-control-center@0.36.0
```

---

## 上手五分钟

1. **设置 → Agent Control Center → 总览**：确认宿主能力齐（`21/21`），诊断项数符合预期。
2. **使用统计**：从插件启用那一刻开始记账；某天没有记录时会写「该日没有用量记录」，
   而不是把 0 当数据。想要金额就配价格：`usagePrices` 手写、
   `usagePriceTablePath` 指向本地 LiteLLM `model_prices_and_context_window.json`，
   或者什么都不配，用宿主自带的模型目录。
3. **诊断**：点「运行诊断」；哪里不对就用「生成 AI 追问」拿一段可直接粘的提示词。
4. **中断续跑**：一个开关。默认关；打开表示「重启后按官方 retry 的方式把中断的回合接上」。

---

## 效果展示

| | |
|---|---|
| ![使用统计](docs/assets/usage.png) | ![成本构成](docs/assets/usage-cost.png) |
| **使用统计**——按本地日、供应商、模型统计真实 token；四个桶互斥，缓存命中不会按未命中价重复计费。 | **成本**——同一个总数按桶拆开，附缓存命中率、每模型 `$/M`、环比与异常标记。 |
| ![订阅额度](docs/assets/usage-quota.png) | ![诊断](docs/assets/diagnostics.png) |
| **订阅额度**——各家窗口与重置倒计时；OpenDesign 直接读控制面，登录入口就在这一块。 | **诊断**——22 项检查含证据、影响与处置，可导出、可安全修复。 |
| ![AI 追问](docs/assets/diagnostics-prompt.png) | ![插件健康](docs/assets/health.png) |
| **诊断**——22 项探针，证据 / 影响 / 建议，可导出，可安全修复。 | **AI 追问**——按现场组装：只写失败分组、密钥脱敏，复制即用。 |

更多页面：[AGENTS.md 编辑器](docs/assets/agents.png) ·
[指令预览](docs/assets/instruction.png) · [模板](docs/assets/templates.png) ·
[工具管理](docs/assets/tools.png) ·
[Agent 信息](docs/assets/meta.png) · [会话导出](docs/assets/export.png) ·
[插件健康](docs/assets/health.png) · [侧栏 chip](docs/assets/sidebar-chip.png)

---

## 用量是怎么算的

| 问题 | 回答 |
| --- | --- |
| 数字哪来的？ | 插件运行时的 `session/event`，加上启动时对会话日志的有界回放；不估算，也不调用任何远端用量接口。 |
| 为什么是四个桶？ | 宿主自己的 `TokenUsageProjection` 把未缓存输入、输出、缓存读、缓存写定义为互斥；reasoning 已含在输出里，所以只展示、绝不二次相加。 |
| 怎么防重复？ | 每个会话一个 `seq` cursor、fork 继承前缀跳过、回放本身幂等。 |
| 用哪套价格？ | `usagePrices` > 本地 LiteLLM 表 > 宿主自带模型目录 > 内置 DeepSeek 官方价；带 provider 的条目永远优先于只带 model 的。 |
| 为什么 token 这么多钱这么少？ | 缓存读的单价远低于未缓存输入。成本卡直接把占比摆出来，数字自己解释自己。 |
| 峰谷呢？ | DeepSeek 官方 UTC 窗口。每条事实在折叠时就被打上峰/谷标签，所以是分开计价，而不是按天猜。 |
| 未定价的行？ | 明确列出（「未定价模型 7」）；未定价绝不渲染成 `0`。 |

---

## 配置

全部写在 profile 的 `cordis.patch.yml` 该行 `config` 下；写错会在加载时直接报错，而不是悄悄少一个页面。

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 是否挂载分区、路由与客户端 bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | 账本、状态、备份、模板的位置 |
| `usagePrices` | `[]` | 手写价格：`{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}`，单位 $/1M；`offPeak: true` 让该价格参与 DeepSeek 谷时段（比例取 `usageOffPeakRatio`），写数值则用该价自己的比例 |
| `usagePriceTablePath` | `''` | 本地 LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | 宿主 time-context 提醒使用的 IANA 时区（时间戳偏移/标签与浏览器时区行）；为空则不介入宿主消息 |

| `usageMaxLogBytes` | 128 MiB | 自动回放单个会话日志的上限 |
| `usageRetentionDays` | `180` | 账本保留天数 |
| `usageOffPeakRatio` | `0.5` | 谷时折扣，只对声明了谷时价的价格生效 |
| `quotaProviders` | `[]` | 显式额度来源；为空即「不发任何请求」 |
| `quotaAutoDetect` | `true` | 自动采纳这个 profile 真正在用的供应商 |
| `STATE settings.endpoints` | `{}` | 使用统计页里改的端口（`opendesignPortal`） |

完整清单与语义：[docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md)。

---

## 安全与隐私

- **不编造数据**：宿主缺服务就是 `PARTIAL` 或明确理由；没测量到的值绝不显示成 `0`。
- **不写插件自有存储以外的地方**（除非你显式保存指令文件，那也走宿主 `fs` 的版本校验，且先备份）。
- **不越权碰凭据**：额度 key 走宿主的 `credentials`；OpenDesign 登录的 key 也存在那里。
  插件不读 `~/.amr`、不读浏览器 cookie、不把密钥写进日志。
- **不自建来源围栏**：宿主 `connection` 先对所有路由做准入，插件只转发这个结论
  （见本 profile 的插件规则）。
- **不起子进程、不执行工具、不联网**——除非你配置了额度来源。

---

## 排障

| 现象 | 含义 |
| --- | --- |
| 设置里没有这个分区 | Host 半区没挂载：装完要重启 Web GUI。 |
| 某项 `unknown` / `冻结` | 宿主没有给出判定依据；出网探测永远是 `unknown`，因为插件**不会**为了探测而发请求。 |
| 用量一直是空的 | 账本从插件启用时开始记；全新安装要等一次真实的模型调用。 |
| 某模型显示「未定价」 | 没匹配到价格：加到 `usagePrices`、指向本地表，或用目录别名钉住。 |
| 额度卡显示「未登录」/「daemon 未运行」 | OpenDesign 要么点按钮登录，要么起本机 daemon。 |

---

## 文档

| 主题 | 文件 |
| --- | --- |
| 契约、宿主集成、来源信任规则 | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| 每个页面的验收证据（到底证明了什么） | [docs/05-ACCEPTANCE-EVIDENCE.md](docs/05-ACCEPTANCE-EVIDENCE.md) |
| 用户指南：每页一个场景 | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| 功能与 API 地图 | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| 用量分析：四桶、价格、峰谷、审计 | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| 每个功能用了哪个宿主服务（以及哪些是刻意自建） | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |

需要 DSH `>=0.2.1-rc.1 <0.3.0`；开发与验证基于 **DSH 0.2.3-alpha.3**。
[CHANGELOG.md](CHANGELOG.md) · MIT。
