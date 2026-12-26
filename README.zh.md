# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**给 DeepSeek Harness profile 的克制控制台。** `设置 → Agent 控制台` 只有三页——**总览**、**AGENTS.md**、**诊断**；`设置 → 使用统计` 是独立的一级入口。编辑并备份 `AGENTS.md`、查看真实 token 用量与花费、关注订阅额度、检查需要处理的问题；其余内容默认收起，需要时再展开。

只用宿主官方服务：不编造数字、不起子进程、不为探测而执行工具；自有状态全部放在 `$DSH_HOME` 下的一个目录。用量统计不发起网络请求；额度检查只访问 `quotaProviders` 显式配置的来源，或在 `quotaAutoDetect` 开启（默认）时从本 profile 实际路由自动发现的来源；把 `quotaAutoDetect` 设为 `false` 并清空 `quotaProviders` 即可完全离线。

![Agent 控制台 · 总览](docs/assets/overview.png)

*真机总览：需要处理的事项、今日用量与两个快捷入口。*

---

## 它给你什么

### 设置 → Agent 控制台

- **总览** —— 一行状态、今日调用与 token、进入 `AGENTS.md` 与诊断的快捷按钮；底部「技术详情」默认收起，里面才是环境与模块状态。读取不到的数据源会显示「部分状态未知」，绝不伪装成绿色「运行正常」。首屏不再有模块表、接口数或宿主原文。
- **AGENTS.md** —— 文件选择器、编辑器与一行校验结果。保存、从内置模板填入内容（先填写必填变量，渲染结果只进编辑器，由你确认保存）、打开备份并恢复旧版本都放在紧凑弹窗里；恢复前若有未保存草稿会明确警告且不会把草稿写回。指令链范围与预算折叠在「范围与预算」。切换文件或离开页面时若有未保存内容，会先询问。
- **诊断** —— 先看结论（`系统正常` 或 `N 项需处理`），只展开失败/告警项；「全部检查」默认收起；「技术详情」首次展开时才读取插件、设置、配置漂移与兼容摘要。导出（Markdown/JSON）、「生成 AI 追问」与仅限插件自有存储的安全修复保留。

### 设置 → 使用统计

- 唯一主卡：**花费**、总 tokens、调用次数、缓存命中率、四桶明细与一行峰谷/价格脚注；若部分模型未定价，花费旁有 `+N 未定价` 徽标；缺少币种或多币种不可合并时显示 `—`，不会猜成美元。上方一行是日期切换与「采集用量」开关。
- 只有存在可用额度来源时才出现紧凑的「订阅额度」卡；检测、各窗口与 OpenDesign 登录收进「额度详情」。
- 三个默认收起、首次展开才加载的区域：「趋势与模型」、**用量记录**（最近调用）、**高级**（日志上限、统计范围、价格来源、一致性与回放信息）。
- 侧栏左下角 chip 显示今日 tokens 与估算花费，悬停可看峰谷与价格来源。

### 设置 → 模型

- 官方模型设置页底部的 **温度** 小条：一个开关、快捷档位（`0.00`–`1.00`）、0–2 自定义数值（步进 0.05）与保存。开启时所有 `agent/request` 带上该 `temperature`；关闭时只移除本插件此前写入的值，恢复服务商默认值。状态存在插件自己的 `state.json`。
- 可选的 **time-context 时区覆盖**（`timeContextTimeZone`）：把宿主 `@deepseek-ai/dsh-time-context` 提醒里的时间戳时区与浏览器时区说明行改写成固定 IANA 时区，真实时刻与 elapsed 保持不变。

### 后端接口保留

客户端不再显示工具、Agent 信息、指令预览、工作区打包、插件健康检查、远程访问与独立模板中心页面；这些模块的 HTTP 方法以及其它模块方法全部保留，只移除了 UI 入口。

### 跑在哪些 DSH 版本上

插件声明 `>=0.2.1-rc.1 <0.3.0`，运行时给出 `full`、`degraded`（带可读原因）或 `unavailable`（只读回退）判定。发布前运行兼容矩阵：

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```

---

## 安装

只用宿主的插件入口，不手改 profile。`web` 与 `desktop` 加载同一份 Web client。

```bash
# 从 npm（推荐）
dsh plugin --profile web add dsh-agent-control-center@0.38.2

# 或从打包文件
npm pack                       # → dsh-agent-control-center-0.38.2.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.38.2.tgz

# 或从本地源码（绝对路径）
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

需要可复现时固定确切版本。安装后刷新 Web GUI（宿主半区首次挂载路由时需要重启），打开 **设置 → Agent 控制台**。

不经过浏览器检查通道：

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.38.2","modules":[ … 14 项 … ], …}}
```

### 升级

```bash
dsh plugin --profile web remove dsh-agent-control-center
dsh plugin --profile web add dsh-agent-control-center@<新版本>
```

### 卸载

```bash
dsh plugin --profile web remove dsh-agent-control-center
```

这会移除插件、HTTP 路由与客户端 bundle；自有数据（`$DSH_HOME/dsh-agent-control-center/`：台账、状态、备份、模板）保留，需要清理时手动删除。想保留安装但停用？在 profile 的 `cordis.patch.yml` 条目里设 `enabled: false`：不挂路由，也不采集。

### 核对装了什么

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## 上手五分钟

1. **设置 → Agent 控制台 → 总览** —— 看状态行与今日调用；需要时才展开「技术详情」看环境与模块摘要。
2. **AGENTS.md** —— 选一个文件，编辑并保存；**模板** 把内置模板填入编辑器，**备份** 用来查看或恢复旧版本。
3. **诊断** —— 有问题时按 **重新检查**；需要完整情况就展开「全部检查」或「技术详情」，或者用 **生成 AI 追问** 获取第二意见。
4. **使用统计** —— 插件启用后台账才开始记录；没有记录的日期显示破折号，不伪造 0。需要金额时配置 `usagePrices` 或 `usagePriceTablePath`，否则使用内置 DeepSeek 日期化费率。

---

## 截图

| | |
|---|---|
| ![总览](docs/assets/overview.png) | ![使用统计](docs/assets/usage.png) |
| **总览** —— 状态、今日用量与快捷入口；技术详情收起。 | **使用统计** —— 唯一主卡：花费、四桶与采集开关。 |
| ![AGENTS.md](docs/assets/agents.png) | ![诊断](docs/assets/diagnostics.png) |
| **AGENTS.md** —— 编辑器优先，模板与备份在弹窗里。 | **诊断** —— 先给结论与失败项，其余收起。 |

---

## 用量是怎么算的

| 问题 | 回答 |
| --- | --- |
| 数字从哪来？ | 插件运行期间的 `session/event`，加上启动时对会话日志的有界回放；不估算，也不调用远端 API。 |
| 为什么是四个桶？ | 宿主的 `TokenUsageProjection` 把未缓存输入、输出、缓存读、缓存写定义为互斥；推理已包含在输出里，不会重复相加。 |
| 如何避免重复计数？ | 每个会话的 `seq` 游标、跳过 fork 继承的前缀，以及幂等回放。 |
| 用哪个价格？ | `usagePrices` > 本地 LiteLLM 表 > 日期化的内置 DeepSeek 家族费率；内置表按模型家族匹配，`deepseek/…`、`~deepseek/…` 与 `-1017`、`-eco`、`-latest` 等后缀都按公开费率计价。供应商级条目优先于仅模型级条目。 |
| 为什么 token 很多却很便宜？ | 缓存读按输入费率的一小部分计价；主卡展示缓存命中率（只统计上报缓存的路由）。 |
| 峰谷？ | 按 DeepSeek 公布的 UTC 窗口、按事件时间分峰谷计价，不是整天一个价。 |
| 未定价？ | 以未定价计数提示；没有价格的条目不会显示为 `0`。 |

---

## 配置

全部写在 profile 的 `cordis.patch.yml` 该行 `config` 下；写错字段会在加载时报错。

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 挂载分区、路由与客户端 bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | 台账、状态、备份、模板的位置 |
| `usagePrices` | `[]` | 手写价格：`{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}`，单位 $/1M |
| `usagePriceTablePath` | `''` | 本地 LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | 宿主 time-context 提醒使用的 IANA 时区（时间戳标签/偏移与浏览器时区行）；为空不改动宿主消息 |
| `usageRetentionDays` | `180` | 台账保留天数 |
| `usageOffPeakRatio` | `0.5` | 谷时比例，只对声明了谷时价的价格生效 |
| `quotaProviders` | `[]` | 显式额度来源；为空即无显式来源 |
| `quotaAutoDetect` | `true` | 自动采纳这个 profile 真正在用的供应商 |
| `STATE settings.endpoints` | `{}` | 使用统计页里改的端口（`opendesignPortal`） |

完整清单与语义：[docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md)。

---

## 安全与隐私

- **不编造数据**：宿主服务缺失时给出 `PARTIAL` 或明确原因；量不到的值不会显示为 `0`。
- **不写自有存储之外的任何东西**，除非你显式保存指令文件；保存走宿主 `fs` 服务，带版本守卫，并在写前备份。
- **不越权处理凭据**：额度密钥通过 `credentials` 解析；OpenDesign 登录也把密钥存在那里。插件不记录密钥。
- **不自建来源信任围栏**：宿主 `connection` 先判定每个路由，插件只转发结论。
- **不起子进程、不执行工具、不主动联网**（除非配置了额度检查）。

---

## 排障

| 现象 | 含义 |
| --- | --- |
| 设置里没有该分区 | 宿主半区没挂上：安装后刷新或重启 Web GUI。 |
| 探针显示 `unavailable` / `未知` | 宿主没有给出可判定依据；不可用都带原因，不给数字。 |
| 用量一直为空 | 插件启用后台账才开始记录；新安装要到产生一次模型调用后才有数据。 |
| 模型显示「未定价」 | 没有匹配到价格：加入 `usagePrices` 或配置价格表。 |
| 没有「订阅额度」区 | 未配置额度来源；在 profile 里添加 `quotaProviders` 后重载。 |

---

## 文档

| 主题 | 文件 |
| --- | --- |
| 契约、宿主集成、来源信任 | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| 用户指南：每个保留页面的场景 | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| 功能与 API 地图 | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| 用量统计：桶、价格、峰谷、审计 | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| 每个功能使用哪个宿主服务 | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| 架构 | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |

需要 DSH `>=0.2.1-rc.1 <0.3.0`。
[CHANGELOG.md](CHANGELOG.md) · MIT。
