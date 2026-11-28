# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

DeepSeek Harness（DSH）profile 的统一控制台：在一个设置页里编辑并备份 `AGENTS.md`、查看工具、浏览与归档会话、读取真实 token 用量、导出 Agent 元信息、跑系统诊断、应用模板。

目标宿主：DSH `>=0.2.1-rc.1 <0.3.0`（`peerDependencies`：`@deepseek-ai/cordis`）。开发与验证版本：**0.2.2-rc.5**。

## 安装

只用宿主官方插件入口（不要手改 profile）：

```bash
# 从 npm 安装
dsh plugin --profile web add dsh-agent-control-center

# 或本地目录 / 打包安装
dsh plugin --profile web add /绝对路径/dsh-agent-control-center
npm pack && dsh plugin --profile web add ./dsh-agent-control-center-0.1.0.tgz
```

重启 Web GUI（Host 半区在启动时挂载 HTTP 通道），打开 **设置 → Agent 控制台**。
卸载：`dsh plugin --profile web remove dsh-agent-control-center`。

## 功能

| 页面 | 能力 | 数据来源 |
|---|---|---|
| 总览 | 环境、模块状态、真实计数、页内快捷入口 | 宿主服务 + 兄弟模块摘要 |
| AGENTS.md | 发现指令链、读取字节/hash/换行/BOM、乐观锁编辑、备份、恢复、差异、11 条确定性校验、预算 | `dsh-agent-instructions` 规则 + 宿主 `fs`（版本守卫） |
| 工具 | 只读清单 + 三层状态（已注册/对 Agent 可见/历史调用过）+ 错误聚类 + 最近失败 | `ctx.tools` + 会话事件历史 |
| 会话 | 列表、搜索（标题+ID）、按工作区分组、批量归档/取消归档、行内详情（真实活动统计与谱系） | `sessionQuery`、`workspaceRegistry`、`sessionPersistence` |
| Agent 信息 | 活跃 Agent、预设、默认模型、脱敏导出、字段级 diff、导入预览 | `agents`、`agentPresets`、`agentDefaultModel` |
| 使用统计 | 真实 token 口径（输入/缓存读/缓存写/输出/调用次数）、本地日趋势、provider/model 分布、日期选择、保留期 | 会话事件 `assistant/message.usage` + 幂等台账 |
| 诊断 | 22 项检查（宿主身份/能力/预设/指令链/工具/会话/用量/配置/存储/权限）、Markdown/JSON 导出、仅安全修复 | 宿主服务 + 自有存储 |
| 模板 | 内置 AGENTS.md/约定/人格/工具配置/诊断清单模板、源码+渲染预览、变量填充、应用前 diff、用户模板 | 随包 JSON + 自有存储（经 AGENTS.md 保存管线应用） |
| 重启恢复 | 只读检测中断会话（未闭合 turn、结果未知的工具调用）并给证据；**绝不自动继续** | `sessionQuery` + `dsh-session` 修复语义 |

## 有意的限制

- **不提供删除会话**：DSH 0.2.2-rc.5 没有公开的会话删除 API，页面隐藏删除并明确说明；归档才是受支持的动作。
- **不自动续跑**：恢复页只列候选并提示到宿主原生会话界面继续，不注入消息、不追加事件。
- **不估算费用/不查余额**：没有可信价目与币种，因此不显示金额。
- **全文搜索可能被禁用**：部署把会话索引配成 `openAt: never` 时，降级为标题/ID 子串并标注。
- **不写宿主 `settings`/`credentials`**：Agent 信息导入只写自有 state；宿主配置无公开安全写路径时明确报 `not_supported`。
- **AGENTS.md 只改已发现的链上文件**：不新建文件；写入带版本守卫且先备份。

## 存储与残留

全部在 `$DSH_HOME/dsh-agent-control-center/`（可用 row 的 `storageDir` 覆盖）：

```
state.json            设置 + 忽略项 + 导入记录
usage-ledger.json     幂等台账（version + 每会话游标）
backups/<file-key>/   每次保存前的原文件副本（*.md + *.meta.json）
templates/            用户模板
audit.jsonl           追加式审计（不含文件正文、不含凭据）
cache/ tmp/           派生数据，可安全删除
```

卸载插件**不会**删除该目录；需要时手动清理。宿主的会话、配置、其它插件存储一律不写。

插件只在用户显式保存指令文件时写到自己的目录之外（写前先备份），且始终经宿主 `fs` 服务、带调用方沙箱策略与版本守卫。

## 配置

`cordis.patch.yml` 中 row `agent-control-center`：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 关闭整个插件（不建通道、不写存储） |
| `storageDir` | `""` | 绝对存储根；空 = `$DSH_HOME/dsh-agent-control-center` |
| `exposeDelete` | `false` | 保留位；宿主无删除 API 期间删除始终隐藏 |
| `maxBackups` | `20` | 每个指令文件保留的备份数 |
| `usageRetentionDays` | `180` | 台账本地日保留期（7–730） |
| `usageReplaySessions` | `200` | 冷启动回放的会话数上限 |
| `usageReplayDays` | `30` | 冷启动回放的天数上限 |
| `aiAnalysisEnabled` | `false` | 保留位；不随包提供 AI 入口（插件自身不发起模型调用） |

危险行为默认关闭：不删除、不续跑、不起子进程、插件自身不出网。

## 开发

```bash
node scripts/build-client.mjs   # 拼接 src/client 生成 client.js 并自检
node --test tests/*.test.mjs    # 153 条行为测试
node scripts/verify.mjs         # 契约门禁：文件、禁用项、i18n 对齐
```

客户端为手写 lazy-CJS（`window.__ModuleLoader__.load`），无打包器；只从客户端模块表 `require('react')` 与宿主 UI 原语。Host 为 `lib/` 下纯 ESM。

## 致谢与来源

行为规格参考了 `dsh-archived-sessions`（MIT，Zephyr-vibe）与 `@linxin666/dsh-usage`（Apache-2.0，linxin666）；实现为独立重写，未复制其代码、运行时不依赖、不读写其存储。见 [LICENSE](LICENSE) 与 [docs/02-REFERENCE-PROVENANCE.md](docs/02-REFERENCE-PROVENANCE.md)。
