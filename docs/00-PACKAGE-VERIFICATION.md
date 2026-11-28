# 交付包核对报告（2026-11-28）

核对对象：`dsh-agent-control-center-20261128.tar.gz`（103077 B，sha256 `3a964658…`）
解包位置（只读副本）：`/tmp/acc-spec/dsh-agent-control-center/`
核对环境：本机 DSH `0.2.2-rc.5`（`/opt/dsh-0222`），Node `v24.22.2`，Linux x86_64，`profile=web`

---

## 1. 完整性核对（全部通过）

| 项 | 结果 |
|---|---|
| `sha256sum -c SHA256SUMS.txt` | **10/10 OK**（PROMPT-FINAL + 01/02/03/04/05/07/08/09 + README） |
| `MANIFEST.txt` 的字节数与 sha 前缀 | **10/10 一致** |
| MANIFEST 列出但磁盘缺失 | **无** |
| 磁盘多出但未列 | `MANIFEST.txt`、`SHA256SUMS.txt`（清单文件自身不参与自校验，正常） |
| 文件编号 | `01 02 03 04 05 07 08 09`——**缺 06**；全文检索无任何文档引用 `06-*`，属编号空号，不影响使用 |
| 引用的随包文件 | README 表格/正文引用的 9 个文档全部存在 |

**内部不一致（不影响开发）**：README 第 20 行标题为「六个结论」，第 54 行写成「读本页五个结论」；正文实际列 6 条。

---

## 2. 包内声明 vs 本机实际

| 包内声明 | 本机实际 | 判定 | 处置 |
|---|---|---|---|
| DSH `0.2.2-rc.5` | `@deepseek-ai/dsh@0.2.2-rc.5` | ✅ 一致 | 直接按此版本实现 |
| Node `v26.4.0` | `v24.22.2` | ⚠️ 不同 | 只用 Node 22+ 广泛可用 API，不用 26 专有特性 |
| Termux / Android Web profile | Linux x86_64，`profile=web`，web GUI `127.0.0.1:3080` | ⚠️ 不同 | 「打开文件夹」「子进程」按 Linux 判定；桌面端不存在 |
| 109 个 Host 服务 | 实测 **109** | ✅ 一致 | — |
| 附录 B 点名的 17 个服务 | `sessionQuery` / `sessionPersistence` / `sessionProjections` / `tokenMeter` / `workspaceRegistry` / `workspaceFiles` / `fs` / `webServer` / `settings` / `credentials` / `configEditor` / `tools` / `systemPrompt` / `agents` / `agentPresets` / `clientModules` / `pluginManager` **全部存在** | ✅ 一致 | 逐个取到精确签名（见 COMPAT 文档） |
| 事件 `assistant/message` 携带 `usage` | `dsh-session/src/types.ts:355` `usage?: TokenUsage` | ✅ 一致 | 模块 D 数据源成立 |
| 无插件优雅关闭钩子 | 仍未发现 | ✅ 一致 | 模块 I 走「写时持久化 + 只读检测」 |
| React 18 客户端 | `react ^18.2.0`（`dsh-web-frontend` / 各 client 包） | ✅ 一致 | `require('react')` 可用 |
| 客户端产物 `window.__ModuleLoader__.load({id,factory})` | 在装插件 `dsh-agent-alliance/client.js`、`dsh-purge-community/client.js` 均为该格式 | ✅ 一致 | 采用同一格式，无需构建工具链 |
| `settings.section` 注册选项 `id/order/label/locale/inject/children` | `dsh-client-ui-settings/src/client/contract/slots.ts:57` + 5 个官方注册点实证 | ✅ 一致 | 入口按官方 idiom 注册 |
| 主题变量 `--dsw-alias-*` | 需在 CSS 层复核（Inspect Theme 需页面连接，当前超时） | ⏳ 待核 | 先只用 CSS 变量回退链 |
| HTTP 路由 `ctx.webServer.register(kind:'prefix')` | 存在；`dsh-reasoning-effort` 已发布且在装实现给出可用 idiom | ✅ 一致 | 采用 `ctx.inject(['connection','webServer'])` + `connection.requestRejection()` 围栏 |
| 参考插件 `dsh-archived-sessions@0.1.2` / `@linxin666/dsh-usage@0.4.21` | **本机均未安装** | ⚠️ 缺失 | 只按功能规格独立重写；不依赖、不参照其代码 |
| 会话删除公开能力 | 109 服务目录中**未见** session 删除方法（详见 COMPAT-HOST） | ⏳ 待核 | 若确认缺失，按规格 C1-8 **隐藏删除**，只留归档 |

---

## 3. 包里没有、必须由我们自己补的

| # | 缺什么 | 影响 | 我们的补法 |
|---|---|---|---|
| 1 | **实现代码** | 包是「规格 + 提示词」，含 0 行插件代码 | 全部自建（Host + Client + 测试 + 文档） |
| 2 | **《最高优先级约束 V2》** | PROMPT-FINAL §13.0 已声明缺失并给等效条款 | 采用 §13.0 等效条款，交付报告逐条声明 |
| 3 | **参考插件源码** | 无法对照实现，只能按行为规格复刻 | 行为规格实现 + README 注明「行为规格参考 X(MIT)/Y(Apache-2.0)，独立重写」 |
| 4 | **精确 API 类型**（`SessionRecord`、`SessionLogSnapshot`、`SessionEventMap`、`FsTarget`/`FsWriteIntent`/`FsVersion`、`TokenUsage`、`Workspace`、`BundleInfo` …） | 写代码的硬前提 | 从 `/opt/dsh-0222/node_modules/@deepseek-ai/*/src` 抽取 → `docs/COMPAT-HOST.md` / `COMPAT-CLIENT.md` |
| 5 | **隔离验收环境** | 不能拿生产 profile（本会话所在）做破坏性验收 | 自建 `profiles/acc-verify` + 独立端口 + 独立 `$DSH_HOME` 沙箱 |
| 6 | **视觉验收环境** | 规格来源机无浏览器 | 本机 **有 `/usr/bin/google-chrome`** → 可做真实浏览器验收（若 Playwright 可用） |
| 7 | **模板/图标/文案** | 包内只有规范，无素材 | 自绘 SVG 图标；zh/en 字典自写 |

---

## 4. 结论

- 交付包**完整、可校验、自洽**，可直接作为开发输入；`PROMPT-FINAL.md` 单独交付即足够（其余 8 份仅用于评审与背景）。
- 唯一的真实缺口是**规格来源环境与本机不同**（Node 版本、平台、参考插件是否存在、删除能力、主题变量），已在上表逐条标记，全部进入本机勘察与 COMPAT 文档，不做假设。
- 「包里没有实现代码」意味着本项目是**从零实现**，不是补丁式改造。

---

## 5. 更新版包核对（v2，2026-11-28 20:51）

用户在开发启动后提供了更新版 `dsh-agent-control-center-20261128.tar (1).gz`（103840 B，sha256 `75f66b7c…`）。已解包至 `/tmp/acc-spec-v2/dsh-agent-control-center/`。

| 项 | v1 | v2 | 结论 |
|---|---|---|---|
| 文件数 | 10 + 清单 | 10 + 清单 | 相同 |
| `sha256sum -c` | 10/10 OK | **10/10 OK** | 通过 |
| `PROMPT-FINAL.md` | 78885 B | **80557 B** | 唯一实质变更 |
| 其余 9 个文档 | — | 字节未变（hash 前缀一致） | 未变 |
| `MANIFEST.txt` / `SHA256SUMS.txt` / `README.md` | — | 时间戳与 PROMPT hash 更新 | 随动更新 |

**PROMPT-FINAL.md 的差异（全量 diff 仅 37 行）**：

1. 新增 **§3.0「你的环境里没有这些插件 —— 这是预期情况」**：
   - 明确禁止 `npm install` / `dsh plugin add` / `git clone` 两个参考包或其仓库；
   - 禁止用插件管理器搜索它们；禁止因为找不到就标 BLOCKED；禁止读其实现代码做「对照」；
   - 若环境里恰有同名/相似插件：当作**可能冲突的邻居**，不得读实现、不得复用存储、不得卸载；冲突时 **你让位**（换 id/前缀）并记录；
   - 给出「30 秒自检」：读完 §3 应能回答 A 的 section id/order/标题、B 的「总 tokens」口径、台账键结构。
2. §5.1 存储新增一条硬规则：**禁止读取或写入参考插件的存储**（如 `$DSH_HOME/dsh-usage/`、`$DSH_HOME/dsh-session-archive/`），也不得假设它们存在。

**对本项目的影响**：零冲突——我们本来就按「只用行为规格、独立重写」执行；已把该纪律写进 `docs/02-REFERENCE-PROVENANCE.md`。参考对象链接已按用户提供的清单登记（A: `Zephyr-vibe/dsh-archived-sessions`（MIT）+ `Jxy-hy/dsh-archived-sessions` 归属 UNKNOWN；B: `zhu1090093659/dsh-web` 的 `packages/dsh-usage`（Apache-2.0）；OpenCode / OpenCode 2 / `restart.ts`；DSH 上游），**未克隆、未安装、未阅读其实现**。
