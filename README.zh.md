# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**一个 DeepSeek Harness（DSH）profile 的统一控制台。** 在 `设置 → Agent 控制台` 一个一级入口里提供九个页面：
编辑并备份 `AGENTS.md`、查看工具、浏览与归档会话、读取真实 token 用量、导出 Agent 元信息、跑系统诊断、应用模板、检测中断会话。

插件只使用 DSH 官方服务，不伪造数据，不发起网络请求、不起子进程，自有数据全部放在 `$DSH_HOME` 下的一个目录里；
宿主没有安全写入路径的地方一律保持只读并说明原因。

目标宿主 DSH `>=0.2.1-rc.1 <0.3.0`；开发与验证版本为 **DSH 0.2.2-rc.5**。

![Agent 控制台总览页](docs/assets/overview.png)

*真实 DSH 0.2.2-rc.5 部署上的总览页：环境、21/21 宿主能力、模块状态，以及与各页面互链的真实计数。
截图位于 `docs/assets/`，不包含在 npm tarball 中。*

## 页面与状态

运行期状态来自 `GET /__agent-control-center/health`；下表记录 0.4.0 验收实际证明了什么
（逐条证据与等级见 [docs/05-ACCEPTANCE-EVIDENCE.md](docs/05-ACCEPTANCE-EVIDENCE.md)）。

| 页面 | 提供什么 | 状态 | 依据 / 数据来源 |
|---|---|---|---|
| **总览** | 环境、宿主能力、模块状态、关键计数、进入每个页面的入口 | FULL | 每个数字都来自宿主服务或兄弟模块摘要；拿不到时显示「不可用 + 原因」，绝不显示 0。已在真实部署验证。 |
| **AGENTS.md** | 指令链发现、字节级读取（hash/字节/换行/BOM）、版本守卫编辑、写前备份、恢复、统一 diff、11 条校验（10 条确定性 + 1 条疑似冲突分析建议）、预算 | FULL | 真实文件的读取/保存/备份/恢复与真实 409 已验证；写入经宿主 `fs` 服务并带版本守卫。仅当 `sessionQuery` 与 `sessions` 都不存在时降级为 PARTIAL（工作目录回退到默认目录）。 |
| **工具管理** | 三层互不替代的只读状态（已注册 / 对 Agent 可见 / 历史调用过）、错误聚类、最近失败 | FULL | 42 个工具清单与历史统计已验证；模块**从不执行工具探活**。缺 `sessionQuery` 时为 PARTIAL（历史统计不可用）。 |
| **会话管理** | 列表、标题/ID 搜索（含明确的全文降级）、按工作区分组、批量归档/取消归档、可展开详情（真实活动统计与谱系） | PARTIAL | 列表、搜索、归档状态与详情统计已验证；归档**写操作**往返只在假服务上验证过（未触碰真实会话）。本部署禁用了会话全文索引（`openAt: never`），搜索降级为标题/ID 子串并在页内标注。**无删除**：宿主没有公开的会话删除 API。 |
| **使用统计** | 真实 token 口径（输入 / 缓存读 / 缓存写 / 输出 / 调用次数）、近 30 天本地日趋势、provider/model 分布、日期选择、保留期、采集开关 | FULL | 总量、幂等回放、日期键校验与剪枝已验证。唯一未验证项是「真实模型调用前后 +1」的活体比对（会消耗一次付费调用）。 |
| **Agent 信息** | 活跃 Agent、预设、默认模型、脱敏导出、字段级 diff、导入预览 | FULL | Agent/预设/默认模型、脱敏导出与 diff 已验证。宿主配置导入按设计为 **BLOCKED**：宿主没有安全公开的写路径，导入只写本插件自有 state 并如实说明。 |
| **诊断** | 10 组共 22 项检查（证据/影响/建议）、Markdown 与 JSON 导出、仅限自有存储的安全修复、修复后复检 | FULL | 基线运行：19 通过 / 2 注意 / 1 未知。出网能力检查永久为 `unknown`：插件不会为了探测而发起网络请求。 |
| **指令预览** | 只读查看模型实际收到的指令：文件侧重组成（标注近似、附每条链预算）与会话侧宿主真实写入的字节，并给出逐字节差 | FULL | 真机：文件侧 76,621 B 精确（两条链都在预算内）；会话侧取出 29 个已落盘指令块（验证精确通道）；同一会话基线比今天磁盘小 19,483 B，页面给出差异原因。 |
| **会话导出** | 只读导出单个会话为 Markdown / JSON，带字节上限（默认 256 KiB、上限 1 MiB），按事件边界截断并标注 `truncated`/`omittedEvents` | FULL | 真机：一个 19,345 事件的会话导出 262,069 B 并标注省略 12,623 个事件；不存在删除/归档/上传路径。 |
| **插件体检** | 只读审计：插件清单、设置命名空间（密钥已脱敏）、`settings.section` id 冲突（静态扫描已装客户端 bundle）、宿主兼容结论 | FULL | 真机：206 条插件行（5 条内置不可寻址）、22 个设置命名空间且 `redactionVerified` 为真、section 清单 0 冲突、compat `full` @ 0.2.2-rc.5。 |
| **指令趋势** | 每次生成「按文件」视图时记录字节样本，按本地日期聚合（同目录 10 分钟节流、最多 500 条、保留 180 天） | FULL | 真机：样本已写入插件状态，趋势接口返回记录日。 |
| **模板** | 5 个分类共 6 个内置模板、源码与渲染双视图、变量填充、行级 diff、经 AGENTS.md 保存管线应用、用户模板 CRUD | FULL | 应用已端到端验证（先备份 + 回读 hash 一致）。模板只是数据，可执行内容会被拒绝。 |
| **中断恢复检测** | 从已记录的事件语义只读检测中断会话，给出证据与置信度；**绝不自动续跑** | PARTIAL | 按设计为检测档。事件语义检测在真实语料上验证且无误报；`kill -9` 崩溃现场本身未复现（需要隔离 profile 与明确授权）。 |

图例：**FULL** = 已在真实部署端到端验证。**PARTIAL** = 可用，但有已记录的部分受宿主限制或未能完全验证。
**BLOCKED** = 宿主没有安全能力，因此刻意隐藏或降级；页面会写出原因。

## 安装

只用宿主官方插件入口（不要手改 profile）。支持 `web` 与 `desktop` profile；桌面端加载的是同一个 Web 客户端。

```bash
# 1) 从 npm 安装
dsh plugin --profile web add dsh-agent-control-center

# 2) 从打包产物安装
npm pack
dsh plugin --profile web add ./dsh-agent-control-center-0.4.0.tgz

# 3) 从本地 checkout 安装
dsh plugin --profile web add /绝对路径/dsh-agent-control-center
```

重启 Web GUI（Host 半区在启动时挂载 HTTP 路由），打开 **Settings → Agent Control Center（设置 → Agent 控制台）**。
不打开浏览器也可以验证通道：

```bash
curl -s http://127.0.0.1:<GUI端口>/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.4.0", …, "modules":[ … 12 项 … ]}}
```

卸载：`dsh plugin --profile web remove dsh-agent-control-center`。
只想禁用而不卸载：把配置行的 `enabled` 设为 `false`（不建通道、不写存储）。卸载后数据目录保留，需要时手动删除。

Git checkout 可能比 npm 已发布版本更新，变更见 [CHANGELOG.md](CHANGELOG.md)。

## 权限与安全边界

本插件**运行在 DSH 宿主进程内**，因此共享宿主权限——它不是一个沙箱。它实际强制的边界是：

- **传输**：只通过宿主 Web 服务挂载一个 HTTP 前缀——`GET /__agent-control-center/health` 与
  `POST /__agent-control-center/api`。只接受 `application/json`（上限 1 MiB、读取超时 10 s），
  方法名必须在插件注册表里，未知方法返回 404。
- **请求围栏**：每个请求先经过宿主的 `connection.requestRejection(request)`（存在时）；不存在时插件用自己的回退判定：
  peer 地址必须是回环、`sec-fetch-site` 不能是 `cross-site`、带 `Origin` 时必须与请求 `Host` 同源。
  通过围栏的请求被视为「已认证的本地请求」——这也是破坏性方法（保存、恢复、归档、模板应用、导入应用、诊断修复）
  额外要求的级别。
- **没有插件级 CSRF token**：客户端依赖同源凭据（`credentials: 'same-origin'`）与宿主自身的会话处理。
  不要把 GUI 暴露在无认证的反向代理后面：插件的围栏不能替代宿主认证。
- **路径围栏**：路径先经 `realpath` 规范化（不存在的尾部按最近的已存在祖先解析），必须严格位于允许根内；
  写操作还要求目标文件在「指令链发现产生的白名单」里。符号链接逃逸会被拒绝。
- **写入经宿主**：保存/恢复指令文件使用宿主 `fs` 服务的 `replaceIfVersion`（乐观锁）、显式传入调用方 `sandboxPolicy`，
  并严格按「**先备份 → 写入 → 回读比对 → 不一致则用备份回滚**」；备份失败直接拒绝写入。
- **存储**：插件数据在 `$DSH_HOME/dsh-agent-control-center/`（可用绝对路径 `storageDir` 覆盖），目录 `0700`、文件 `0600`；
  JSON 文档原子写（临时文件 + fsync + rename）；损坏文档隔离保留、绝不静默覆盖；`version` 高于插件支持的文档切只读。
- **审计与脱敏**：`audit.jsonl` 只记 `{ts, op, target, result, detail}`——不含文件正文、会话正文或凭据值。
  诊断调用 `settings.describe({ redactSecrets: true })`，凭据只读**元数据**、绝不读凭据值；导出与报告不含密钥、
  不含会话标题与正文；预设 YAML 逐行遮蔽。
- **不出网、不起子进程**：插件不发起 HTTP 请求、不创建子进程、不加载第三方运行时代码（`dependencies` 为空，
  客户端只 `require('react')`），也从不调用模型。`aiAnalysisEnabled` 是保留位，入口不随包提供。

## 有意的限制

- **不提供删除会话**：DSH 0.2.2-rc.5 没有公开的会话删除 API（无 session-query 写方法、无 persistence 删除、无远端 action），
  因此页面隐藏删除并说明原因；归档是受支持的动作。
- **全文搜索可能被禁用**：本部署把会话索引配成 `openAt: never`；页面通过试调用探测搜索提供方，降级为不区分大小写的
  标题/ID 子串匹配并在界面标注，不会假装拥有它没有的覆盖范围。
- **只检测、不自动续跑**：中断恢复页读取会话事件并按证据列出候选；不续跑、不注入消息、不追加事件、不绕过写占用、
  不唤醒会话。要继续请在宿主原生会话界面操作。
- **不估算费用、不查 provider 余额/套餐**：没有可信价目表与币种，因此不显示金额。
- **不提供 AI 分析**：插件不调用模型；`aiAnalysisEnabled` 是保留位，未实现。
- **不写宿主 `settings`/`credentials`**：Agent 信息导入只写本插件 state；宿主配置对该文档格式没有安全公开写路径，
  因此返回 `not_supported`，不伪造成功。
- **AGENTS.md 只改已发现的链上文件**：不新建文件；写入带版本守卫且先备份；超过宿主单文件上限的文件在本页只读。
- **多标签页编辑是乐观并发**：其它标签页/进程先改文件时，后保存返回 409 且不覆盖任何内容。
- **单进程状态**：「未在本进程」只表示不在当前宿主进程内存中，不能证明该会话没有在别处运行。
- **性能**：首屏不是瞬时——验收部署上工具页约 5.6 s、恢复扫描在 340 个会话上约 17 s（两者都有加载/进度态与有界扫描）。
  用量历史只能回放宿主可读的部分，页面会标注统计起点。

## 配置

`cordis.patch.yml` 中 row `agent-control-center`。未知字段、类型错误或越界值会**在加载期直接报错**，不会静默兜底。

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 关闭整个插件：不建 HTTP 通道、不写存储。 |
| `storageDir` | `""` | 绝对存储根；空表示 `$DSH_HOME/dsh-agent-control-center`。必须是绝对路径。 |
| `exposeDelete` | `false` | 保留位。宿主没有删除 API 期间删除始终隐藏；该开关只允许 UI「提供」入口。 |
| `maxBackups` | `20` | 每个指令文件保留的写前备份数（1–200）。 |
| `usageRetentionDays` | `180` | 用量台账的本地日保留期（7–730）。 |
| `usageReplaySessions` | `200` | 冷启动回放的会话数上限（1–2000）。 |
| `usageReplayDays` | `30` | 冷启动回放的天数上限（1–365）。 |
| `aiAnalysisEnabled` | `false` | 保留位。AI 入口不随包提供；插件不发起模型调用。 |

## 存储

```text
$DSH_HOME/dsh-agent-control-center/       # 0700；storageDir 可覆盖
├── state.json            # 设置、忽略项、导入快照（version 1）
├── usage-ledger.json     # 幂等台账：每会话游标 + 每本地日合计
├── audit.jsonl           # 追加式审计（4 MiB 轮转）；不含正文、不含凭据
├── backups/<key>/        # 每次保存的 <时间戳>.md + <时间戳>.md.meta.json，受 maxBackups 限制
├── templates/            # 用户模板（JSON）
├── cache/                # 派生数据预留目录；可安全删除
└── tmp/                  # 原子写临时区与诊断探针；可安全清理
```

卸载插件**不会**删除该目录。插件只在用户显式保存/恢复指令文件或归档/取消归档会话时写到该目录之外——
且始终经宿主服务、带调用方沙箱策略、版本守卫与写前备份。

## 开发

Node `>=22.19`（`.nvmrc` 固定 `22.19`；CI 另外跑 24）。**没有运行时依赖**，因此不需要安装步骤：

```bash
node scripts/build-client.mjs   # 拼接 src/client → client.js，并做语法/factory/i18n/体积自检
node --test tests/*.test.mjs    # 行为测试
node scripts/verify.mjs         # 契约门禁：必需文件、模块完整性、客户端禁用模式、包元数据
```

`npm run verify` 会先构建再校验。CI（`.github/workflows/ci.yml`）在 Node 22 与 24 上跑
build → `node --test` → verify → 打包产物冒烟检查。测试不触碰真实 `$DSH_HOME`，也不联网。

发布（维护者操作，先更新 `CHANGELOG.md`）：

```bash
node scripts/release.mjs patch|minor|major [--dry-run] [--notes "text"]
```

依次执行 build → 全量测试 → verify → 版本号 → pack → commit/tag/push → 发布到 npm；任一门禁失败即停止，
不会留下半发布状态。

- 贡献规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略与报告渠道：[SECURITY.md](SECURITY.md)
- 架构、请求流、存储布局与扩展点：[docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md)
- 按任务组织的用户指南（中文）：[docs/07-GUIDE.md](docs/07-GUIDE.md)
- 内部实现契约与宿主能力事实：[docs/01-CONTRACT.md](docs/01-CONTRACT.md)

## 版本与兼容

| 项 | 值 |
|---|---|
| 插件版本 | `0.4.0` |
| 宿主区间 | `>=0.2.1-rc.1 <0.3.0`（`engines.dsh` 与 `dsh.compatibility.dsh`） |
| 验证环境 | DSH `0.2.2-rc.5`（web profile）、Node `v24.22.2`、Linux x86_64 |
| Node | `>=22.19`（CI：22 与 24） |
| 宿主 peer | `@deepseek-ai/cordis ^4.0.1`（由宿主提供） |
| Profile | `web`、`desktop`（同一 Web 客户端） |
| 存储文档版本 | `state.json` 1、`usage-ledger.json` 1、备份元数据 1、模板 `schemaVersion` 1 |

版本窗口、能力依赖矩阵与升级检查清单见 [docs/08-COMPATIBILITY.md](docs/08-COMPATIBILITY.md)。

DSH 公共 API 处于 pre-stable：插件对此是防御式的——某个服务缺失只让对应模块降级，不会让插件激活失败，
`/health` 与诊断页会如实报告当前到底有什么；但升级到声明区间之外仍可能改变接线。存储文档出现插件不认识的更高
`version` 时，插件对该文档切只读而不是覆盖。

## 致谢与许可

行为规格参考了 `dsh-archived-sessions`（MIT，Zephyr-vibe）与 `@linxin666/dsh-usage`（Apache-2.0，linxin666）。
实现为独立重写：未复制源代码、运行时不依赖、不读写其存储。见 [LICENSE](LICENSE) 与
[docs/02-REFERENCE-PROVENANCE.md](docs/02-REFERENCE-PROVENANCE.md)。

MIT © 240xu
