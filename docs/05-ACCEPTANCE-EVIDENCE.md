# 交付报告 · DSH Agent Control Center 0.1.0

> 按 PROMPT-FINAL §13.5 / 附录 C.5 模板填写。目标环境：DSH `0.2.2-rc.5`（`/opt/dsh-0222`），Node `v24.22.2`，Linux x64，`profile=accverify`（隔离验收 profile）。
> 证据等级沿用规格：**VERIFIED**（本机实际运行观察）/ **SOURCE-CONFIRMED**（读到宿主源码/类型）/ **INFERRED** / **UNKNOWN**。

## 0. 规范符合性

| 项 | 结论 |
|---|---|
| 是否持有《最高优先级约束 V2》 | **否**。包内未随附；按 PROMPT-FINAL §13.0 使用等效条款，并在本表逐条声明 |
| 使用等效条款的条目 | §13.0（缺文档处理）、§13.1（可自主/必须授权边界）、§13.4（停止条件）、§13.5（交付清单）；未持有原文，故无「依约束文档增补」项 |
| 原任务书模块覆盖 | A–I **全部实现**（I 为检测档，见 §1） |
| §3 行为规格 | 会话页 F-A1…F-A9 实现（F-A6 删除按 C1-8 隐藏）；统计页 F-B1…F-B7 实现（B5 侧边栏脚卡未做，见 §1） |
| §4 / §5 / §6 / §7 | 逐条落实；降级矩阵见 §1 与各模块 `probe()` |
| 禁止清单 §11（10 条） | 10/10 未违反（见 §6 与 `scripts/verify.mjs` 门禁） |

## 1. 功能完成情况

宿主能力表（`GET /__agent-control-center/health`，VERIFIED）：**21/21 能力全部存在**（`fs`、`sessionQuery`、`sessionPersistence`、`sessionProjections`、`workspaceRegistry`、`workspaceController`、`workspaceFiles`、`tools`、`settings`、`credentials`、`configEditor`、`agentPresets`、`agents`、`tokenMeter`、`workingDirectory`、`pluginManager`、`storage`、`webServer`、`connection`、`commands`、`systemPrompt`）。

| 模块 | 优先级 | 状态 | 已验证 | 未验证 | 备注 |
|---|---|---|---|---|---|
| 骨架 / 入口 | P0 | **FULL** | 设置在真实 GUI 渲染、页面可点开、HTTP 通道、健康检查 | —— | 主入口 `settings.section` id=`agent-control-center`，order 200 |
| A AGENTS.md | P0 | **FULL** | 发现/读取/保存/备份/409/恢复/11 条校验（真实文件往返，见 §4.3）；与宿主 `dsh-agent-instructions` 发现结果 3/3 一致 | 浏览器内逐项交互（AG-01…AG-12 交互项）；`workspace-write` 模式下的 `FS_SANDBOX_DENIED` 真机分支（本机为 danger-full-access） | A1-5 实时预览、A1-6 新建/另存、AI 分析**未实现**（P1/P2，显式不可用） |
| B 工具 | P0 | **FULL** | 42 个工具清单、三层状态、历史调用与错误聚类、真实会话对照（31 calls 逐项一致） | —— | 不执行任何工具探活（测试用抛错 spy 断言零调用） |
| C 会话 | P0 | **PARTIAL** | 330 条真实会话列表、标题/ID 搜索、归档集合 8 条与 durable 状态一致、详情 11 项统计与独立计数一致、分页与上限 | 归档往返的真实写操作（只在假服务验证，未动真实会话）；重启后归档状态持久性 | **宿主无删除 API → 不提供删除**（C1-8）；全文搜索本 profile 禁用 → 标题/ID 子串降级 |
| D 使用统计 | P0 | **FULL** | 真实令牌 1,622,387,450 / 6,683 calls（今日）、台账回放幂等（两次回放不翻倍）、日期键校验、剪枝、未知路由归桶 | 真实"新发一次模型调用前后 +1"比对（需消耗一次真实模型调用） | TokenUsage 计数互斥口径已按源码实现 |
| E Agent 信息 | P1 | **FULL** | Agent/预设/默认模型、脱敏导出、字段级 diff、导入预览 | 宿主配置导入（无安全公开写路径 → BLOCKED，见 §6） | 导入只写自有 state |
| F 诊断 | P1 | **FULL** | 22 项检查（19 OK / 2 warn / 1 unknown）、Markdown/JSON 导出、安全修复后复检（损坏 state 隔离、tmp 清理） | 出网能力（无宿主 API → unknown） | 修复仅限自有存储 |
| G 模板 | P2 | **FULL** | 6 个内置模板、变量填充、diff、经 A 真实写盘（备份+回读 hash 一致）、用户模板 CRUD、可执行内容拒绝 | —— | 应用走 A 的保存管线 |
| H 总览 | P1 | **FULL** | 环境/能力/模块状态/计数全部真实；不可用项显示原因 | —— | 兄弟摘要 2.5 s 超时降级 |
| I 重启恢复 | P2 | **PARTIAL**（按规格即为检测档） | 真实语料发现 7 个含崩溃修复事件的会话；尾部语义检测、运行中排除、审计 | 隔离 profile 的 `kill -9` 现场（规格要求隔离环境与授权，本期未做） | 只检测不动作；P1 FULL / P2 PARTIAL / P3 FULL / P4 PARTIAL / P5 PARTIAL |
| F-B5 侧边栏脚卡 | P1 | **DEFERRED** | —— | —— | 宿主侧栏槽可注册，但本期优先保证页面；未实现不隐藏（README 未声称支持） |
| 模块 I B 档（自动续跑） | P3 | **未交付（有意的）** | —— | —— | 规格要求用户书面授权 + 预算 + 审计；本期不实现，代码中不存在该路径 |

## 2. 实现说明

### 2.1 结构

- **Host**：`index.js` + `lib/core/`（配置校验、原子写、存储、路径围栏、能力表、JSON 信封 HTTP、模块注册表）+ `lib/modules/{a…i}.js`（9 个模块）。
- **Client**：`src/client/{kernel,app}.js` + `pages/*.js` + `i18n/*.js`，由 `scripts/build-client.mjs` 拼接为单文件 lazy-CJS `client.js`（无打包器）；只 `require('react')` 与宿主 UI 原语。
- **传输**：唯一前缀路由 `/__agent-control-center`（`GET /health`、`POST /api`）；信封 `{ok,value}` / `{ok:false,error:{code,message,hint}}`；方法白名单；1 MiB 体积上限；围栏优先 `connection.requestRejection`，缺失时回环 + 同源 + `sec-fetch-site` 自实现。

### 2.2 关键决策（ADR 式）

1. **不硬注入任何宿主服务**（`inject = []`）：任一族群缺失只降级对应模块，插件本体不因缺 `connection`/`workspaceRegistry` 而不激活；能力表按需探测且**负结果不缓存**（启动顺序）。
2. **写盘守卫用宿主版本而不是自算 hash**：`fs.writeText(..., {kind:'replaceIfVersion', version}, signal, sandboxPolicy)`；`FS_STALE_VERSION` → 409。`expectedHash` 只用于用户可见冲突提示（双条件都校验）。
3. **写入必须携带调用方沙箱策略**：`sandboxPolicy.resolve({session})`，避免省略时只看部署默认 mode（本机 danger-full-access，换机 read-only 会全线失败/或越权）。
4. **AGENTS.md 备份先于写、写后回读**：任何一步失败用备份回滚；备份失败则拒绝保存。
5. **用量采集幂等**：键 `sessionId + seq` + 每会话游标；台账与游标同一 `updateLedger` 事务；`recompute` 在锁内重建。
6. **不实现会话删除**：宿主无公开 API（326 个包全检索），删除入口隐藏并在页面/摘要里说明；归档是唯一批量动作。
7. **模块独立降级**：注册表逐个 `try/catch` 初始化，`BLOCKED` 只影响自己；状态随能力表刷新（`registry.refresh()`）。
8. **客户端零第三方依赖**：不 `require` 宿主业务包（禁止清单 §11.8），样式只用真实 `--dsw-alias-*` token，无暗色分支（宿主在 `<body>` 覆盖同名变量）。

### 2.3 代码位置

| 关注点 | 位置 |
|---|---|
| Host 入口 / 路由挂载 | `index.js` |
| HTTP 信封 / 围栏 / 体积上限 | `lib/core/http.js` |
| 模块注册表与状态 | `lib/core/registry.js` |
| 能力表 | `lib/core/caps.js` |
| 原子写 / 损坏隔离 | `lib/core/atomic.js` |
| 存储（state/ledger/backups/templates/audit） | `lib/core/store.js` |
| 路径围栏 | `lib/core/paths.js` |
| 客户端内核（注册表/i18n/api/三态组件） | `src/client/kernel.js` |
| 页面外壳与主题 | `src/client/app.js` |

## 3. 参考调查

- **参考实现 A / B**：按 v2 §3.0 纪律，**未安装、未克隆、未阅读其实现**；只使用 PROMPT-FINAL §3 的行为规格。身份与链接登记在 `docs/02-REFERENCE-PROVENANCE.md`。
- **OpenCode / Restart & Resume**：未安装、未运行、未修改。模块 I 的事实基线取自 DSH 自身源码（`dsh-session/src/repair.ts`、`dsh-checkpoint-policy/README`），研究结论见 `/tmp/acc/module-reports/COMPAT-RECOVERY.md`：DSH **崩溃只修日志不重试**（"unknown outcome, not automatic retry"）。
- **前置条件判定**（模块 I）：P1 FULL、P2 PARTIAL（无 shutdown 钩子，仅 `ctx.effect` + 5 s 退出预算）、P3 FULL、P4 PARTIAL、P5 PARTIAL（`agents.resume` 存在但调用即拿写占用、append 合成事件，无只读形态 → 不调用）。
- **是否触发证伪**：否。没有任何模块因「必须改宿主核心」而停止；唯一的硬阻塞是宿主**没有会话删除 API**，按规格 C1-8 降级为隐藏删除。

## 4. 测试报告

### 4.1 环境与隔离

隔离验收 profile：`$DSH_HOME/profiles/accverify`（bundle：`@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` + 本插件），端口 38080，`cwd=/tmp/acc-e2e-project`。**未**安装到用户正在使用的 `web` profile（该 profile 是本会话宿主，重启会中断会话；也避免未经授权改动生产环境）。

### 4.2 自动化测试（VERIFIED）

```
node scripts/build-client.mjs  → client.js 351934 bytes, pages=9, i18n keys=904（含构建期 factory 执行自检）
node --test tests/*.test.mjs   → tests 153 / pass 153 / fail 0
node scripts/verify.mjs        → modules: 9×ready / verify: ok
```

覆盖：配置校验、原子写与损坏隔离、并发状态更新、路径围栏（含 symlink 逃逸）、HTTP 信封/白名单/405/409/413/415/403、能力缺失降级、AGENTS.md 11 条检查与保存/备份/冲突/恢复、会话统计与归档逐项结果、用量幂等/剪枝/日期键、工具三层状态与错误聚类、预设导出脱敏、诊断探针与安全修复、模板渲染/变量/可执行内容拒绝、恢复检测语义。

### 4.3 真实数据验收（VERIFIED，隔离实例）

| 验收 | 命令/操作 | 实际输出 |
|---|---|---|
| 健康检查 | `GET /__agent-control-center/health` | 21/21 能力；9 模块 FULL×7 / PARTIAL×2 |
| 总览真实数据 | `POST /api {"method":"overview.summary"}` | dsh 0.2.2-rc.5、node v24.22.2、profile accverify、sessions 340、presets 4、usage 可用 |
| AGENTS.md 读取 | `agents.read {path:/tmp/AGENTS.md,cwd:/tmp}` | bytes 97、hash 与 `sha256sum` 一致、eol lf、bom false |
| AGENTS.md 保存 | `agents.save {…expectedHash}` | 写盘成功、返回新 hash、磁盘含追加行 |
| 备份 | `agents.backups` | 1 条，meta hash = 保存前原文件 hash |
| 冲突 | 外部改写后 `agents.save`（旧 hash） | `409 conflict`，磁盘**未被覆盖** |
| 恢复 | `agents.restore` | 内容与 sha256 **完全还原**为原始 |
| 会话 | `sessions.list` | total 330，分页 50，`ebs`/`fulltext:false` 标注；归档 tab total 8，与 durable `archivedSessionIds` 一致 |
| 用量 | `usage.overview` | 今日 1,622,387,450 tokens / 6,683 calls；`availableDays` 19 天；台账 32 KB |
| 工具 | `tools.list` | total 42；三层状态字段齐全；失败聚类来自真实 `tool/result.error.code` |
| 诊断 | `diagnostics.run` | 22 项：19 OK / 2 warn / 1 unknown；evidence 含 `dsh=0.2.2-rc.5 profile=accverify` |
| 模板 | `templates.list` / `apply` → A | 6 内置；应用真实写盘并经 A 备份/回读 |
| 恢复检测 | `recovery.scan` | 真实语料 0 候选（无中断会话）；17 s（含 200k 事件预算） |

### 4.4 浏览器（真实 Chrome headless，VERIFIED）

`/usr/bin/google-chrome` 157 + Playwright（`executable_path` 指向系统 Chrome），打开设置面板后逐页点击：

- 设置面板打开 ✓、本插件分区可见可点 ✓、**控制台/页面错误 0** ✓；
- 9 个页面全部渲染（首屏耗时：AGENTS.md ≈1.5 s、Tools ≈5.6 s、Agent info ≈1.0 s、Templates ≈0.5 s、其余已缓存 ≈0–1.5 s；Restart & Resume 首次扫描 ≈17 s 且有「Scanning sessions…」进度态）；
- 截图：`docs/assets/{overview,usage,sessions,diagnostics,agents}.png`（真实 340 会话、1.6 B tokens、22 项诊断）。

**未做视觉验证的部分**：颜色对比度、暗色主题逐项目视、窄屏（<720px）实际布局、键盘 Tab 顺序目视；这些只在代码层按宿主 token 与 ARIA 约定实现（无浏览器断言）。

## 5. 证据映射

| 决策/结论 | 证据 | 等级 | 未验证原因 |
|---|---|---|---|
| 21 个宿主能力全部存在 | `GET /health` capabilities 输出 | VERIFIED | —— |
| 全文搜索在本 profile 禁用 | `COMPAT-HOST.md §1.4`（`openAt: never`，`SESSION_QUERY_SEARCH_DISABLED`）；诊断项试调用后 warn | VERIFIED | —— |
| 无公开会话删除 API | 326 个 `@deepseek-ai/*` 包检索；`SessionPersistence`/`SessionHandle` 方法表；`COMPAT-HOST.md §4.1` | SOURCE-CONFIRMED | 宿主行为为「不支持」，只能以源码完整性为证 |
| 归档判据 = `workspaceRegistry.archivedSessionIds` | 真实实例 archived tab 8 条与 durable 状态逐一对上 | VERIFIED | —— |
| 运行中判据 = `agents.get(id)?.status==='running'` | 源码 `archive-admission.ts:27-33` + 页面三态输出 | SOURCE-CONFIRMED | 无法构造真实 running 会话做归档拒绝验证 |
| TokenUsage 互斥口径 | `dsh-llm/src/types.ts:174-196` + 真实会话独立 Python 聚合逐字段一致 | VERIFIED | —— |
| 保存守卫用宿主版本 | 真实 409（外部改写）且磁盘不变 | VERIFIED | —— |
| 备份先于写 | 备份 meta hash = 原文件 hash；恢复后 sha 还原 | VERIFIED | —— |
| 会话详情统计正确 | 130 事件真实会话 11 项统计与独立计数全部一致 | VERIFIED | —— |
| 恢复检测不误报 | 真实语料 7 个含修复事件的会话中，尾部语义判定 0 误报；截断到中断现场的合成样本命中 | VERIFIED | `kill -9` 现场未做（隔离环境+授权前提） |
| 出网能力 | 无宿主 API；诊断固定 unknown | UNKNOWN | 无可行探测手段（不发起网络请求） |
| `not-live` 不等于「没在跑」 | 跨进程语义，宿主判据也只覆盖本进程 | SOURCE-CONFIRMED | 单进程部署无法观测多进程情形 |

## 6. 限制与风险

| 项 | 类型 | 影响 | 处置 |
|---|---|---|---|
| 宿主无会话删除 API | 能力缺失 | 用户不能在本插件删会话 | 隐藏删除 + 页面说明 + 摘要 `delete.available:false`；归档替代 |
| 全文搜索禁用（本 profile） | 能力缺失 | 搜索仅标题/ID 子串 | 试调用探测 + UI 明示降级原因 |
| 恢复扫描较慢（17 s / 340 会话） | 性能 | 首次进入恢复页等待 | 有进度态；受 `limit`(30/100) 与事件预算约束；审计记录 |
| Tools 页 5.6 s | 性能 | 首次加载等待 | 有 loading 态；历史扫描有 5 s 软预算与 `truncated/skipped` |
| 宿主配置导入无安全写路径 | 能力缺失 | E 的导入只写自有 state | 明确返回 `not_supported`，UI 标 BLOCKED，不伪造成功 |
| 未做浏览器逐项交互回归 | 验证缺口 | AG-01…AG-12 的点击级验证缺失 | 已有真实文件级往返 + 浏览器页面级渲染；交付后按清单人工过一遍 |
| `kill -9` 恢复现场 | 验证缺口 | 模块 I 仅源码+语料级证据 | 需隔离 profile + 用户授权；文档写明步骤 |
| 单进程假设 | 设计边界 | `not-live` 不能证明无其它进程 | UI/文档明确措辞 |
| 多标签页并发编辑 | 风险 | 后写者 409 | 版本守卫 + 串行队列 + 双 hash 校验 |

## 7. 部署与回滚

### 安装

```bash
dsh plugin --profile <name> add /absolute/path/dsh-agent-control-center
# 或 npm pack 后：dsh plugin --profile <name> add ./dsh-agent-control-center-0.1.0.tgz
```

### 启用与验证

重启 GUI → Settings → Agent Control Center → 应看到 9 个页面；或
`curl -s http://127.0.0.1:<port>/__agent-control-center/health` 返回 `ok:true` 且 `modules` 含 9 项。

### 卸载 / 回滚

```bash
dsh plugin --profile <name> remove dsh-agent-control-center
```

残留：仅 `$DSH_HOME/dsh-agent-control-center/`（state/ledger/backups/templates/audit），删除即彻底清理；宿主会话、配置、其它插件存储不受影响。禁用而不卸载：把 row `agent-control-center` 的 `enabled` 设为 `false`（不建通道、不写存储）。

### 升级

数据文档均带 `version` + 迁移；未知高版本 → 只读 + 明确报错（不覆盖）。备份/台账向后兼容的验证方法：用旧版数据文件启动新版，`/health` 与 `usage.summary` 正常即通过。

## 8. 附录

### 复现命令

```bash
node scripts/build-client.mjs
node --test tests/*.test.mjs
node scripts/verify.mjs

# 隔离实例
mkdir -p /tmp/acc-e2e-project && cd /tmp/acc-e2e-project
dsh plugin --profile accverify add /home/ova/dsh/.artifacts/dsh-plugins/dsh-agent-control-center
DSH_PROFILE=accverify dsh --profile accverify --port 38080 --no-open
curl -s http://127.0.0.1:38080/__agent-control-center/health
```

### 文件清单

- 源码：`index.js`、`lib/`、`src/`、`templates/`
- 产物：`client.js`、`package.json`、`cordis.patch.yml`、`icon.svg`、`locale/{zh,en}.json`
- 文档：`README.md`、`README.zh.md`、`LICENSE`、`CHANGELOG.md`、`docs/`
- 截图：`docs/assets/{overview,usage,sessions,diagnostics,agents}.png`

### 证据文件

- 宿主契约：`/tmp/acc/module-reports/COMPAT-HOST.md`（3285 行）
- 客户端契约：`/tmp/acc/module-reports/COMPAT-CLIENT.md`（802 行）
- 恢复研究：`/tmp/acc/module-reports/COMPAT-RECOVERY.md`
- 各模块证据：`/tmp/acc/module-reports/{agents,sessions,usage,tools-meta,diag-templates}.md`

---

# 附：0.2.0 验收补充（2026-11-29）

0.1.0 的结论仍然有效；0.2.0 在其上完成了一轮 UX 重构、性能缓存、兼容层与安全修复。本节只记录**新增证据**。

## 测试

- `node --test tests/*.test.mjs` → **309 / 309 pass**，0 fail，0 skip（0.1.0 为 153）。
- 新增套件：`contract`（17）、`capability-matrix`（13）、`http-limits`（15）、`storage`（30）、
  `compat`（35）、`perf`（29）、`security`（17）。
- `scripts/verify.mjs` 新增两项门禁：`lib/core/{cache,compat}.js` 必须在清单内；
  `index.js` 的 `VERSION` 必须等于 `package.json.version`。

## 真机（隔离 profile `accverify`，重启后实测）

| 项 | 结果 |
|---|---|
| `/health` | `version 0.2.0`；`compat {status:ready, level:full, version:0.2.2-rc.5, tested:true, readOnly:false}`；能力 21/21 |
| 模块状态 | 8×FULL + `recovery=PARTIAL`（按规格即为检测档）；`sessions` 由 BLOCKED 恢复为 FULL（`refresh()` 重新 probe 的修复） |
| `tools.list` | 首次 5.8 s → 缓存命中 **73 ms**；`refresh:true` 回到 5.4 s |
| `diagnostics.run` | 首次冷启动 46.7 s（与并行构建争 CPU）→ 缓存命中 **14 ms**；`refresh:true` 1.2 s |
| `recovery.scan(30)` | 首次 8.3 s → 缓存命中 **8 ms**；`refresh:true` 8.9 s |
| 安全 H1 | `templates.preview` 指向 `~/.dsh/.credentials.yaml` / `~/.npmrc` → **403**（修复前会整份回传） |
| 安全 H2 | 工作区 `AGENTS.md` 符号链接指向凭据文件 → `agents.read` **403**（fence 拒绝宿主凭据路径） |

## 浏览器（真实 Chrome headless）

- 9 页渲染、`console/pageerror` **0**；页面级 H2 与描述逐页不同；状态显示为文字药丸。
- 对比度：44 个测量点，亮色最小 **4.93:1**、暗色最小 **5.09:1**（审计报告要求 ≥4.5）。
- 英文界面汉字泄漏：UI 文本 **0 处**（会话标题等用户数据保留原文并标 `lang="zh"`）。
- 截图已更新：`docs/assets/{overview,agents,sessions,usage,diagnostics}.png`。

## 未验证 / 已知限制（0.2.0 新增部分）

- 兼容层只对 `0.2.2-rc.5` 标记为 `tested`；`0.2.3+` / `0.3.x` 会被判为 `degraded + readOnly`，
  写方法 403——这是**有意的保守行为**，没有真机验证过高版本。
- 安全审计的 M2（`cwd` 可切到任意历史会话以扩大读根）与 L2–L8 未修复，已记录在
  `/tmp/acc/security.md`；其中 M2 是「查看历史会话指令链」这一功能的固有代价，
  现在由 `$DSH_HOME` 敏感路径拒绝清单兜底。
- 安全审计 H1/H2/M1/M3/L1 已修复并有回归测试。

---

# 附：0.3.0 验收补充（2026-11-29）

0.1.0 / 0.2.0 的结论仍然有效。0.3.0 新增两个只读模块（指令预览 J、会话导出 K）与导航分组；本节只记录新增证据。

## 测试

- `node --test tests/*.test.mjs` → **332 / 332 pass**（0.2.0 为 309）。
- 新增：`tests/instruction.test.mjs`（12）、`tests/export.test.mjs`（11）；
  `tests/contract.test.mjs` 的模块清单、order 序列与 `overview.summary.short` 计数同步到 11 模块。
- `scripts/verify.mjs` 的模块表扩充到 11 项（`instruction` / `export` 就绪才显示 ready）。

## 真机（隔离 profile `accverify`，重启后 11 模块实测）

| 项 | 结果 |
|---|---|
| `/health` | `version 0.3.0`；11 模块：`instruction=FULL(5)`、`export=FULL(4)`，其余与 0.2.0 一致（`recovery=PARTIAL`） |
| `agents.render` | 346 ms，`exact=true`，76,621 B；两条链均在预算内（用户全局 58,423 B / 项目 17,855 B，maxBytes 65,536） |
| `instruction.chain` | 581 ms，3 个候选文件；`CLAUDE.md` 与 `AGENTS.md` 内容相同被去重（`dedupedBy` 指向 `AGENTS.md`） |
| `instruction.preview` | 572 ms，`mode=files`，`exact=true`，76,621 B（与 `agents.render` 逐字节一致） |
| `instruction.session` | 真实会话取出 **29** 个 `agent-instructions` 块，`exact=true`；首块 31,472 B 且 `baseline=true` |
| `instruction.compare` | 同一会话：files 76,621 B vs session 57,138 B → `deltaBytes=-19,483`，`sameText=false`，并给出「基线写入后文件变大」等解释 |
| `export.summary` | 19,345 事件 / 443 用户消息 / 2,470 助手消息 / 2,674 工具调用 / 14 错误；估算 markdown 3,351,935 B、json 5,399,348 B |
| `export.session` | 6.2 s，输出 262,069 B（默认 256 KiB 上限），`truncated=true`，`omittedEvents=12,623`（按事件边界截断） |

## 浏览器（真实 Chrome headless）

- 导航 **11 项**、mid 布局 **2 个组分隔符**、顺序 `Overview, Tools, Sessions, Usage, Agent info, Export | AGENTS.md, Instruction preview, Templates | Diagnostics, Restart & Resume`。
- `Instruction preview` 页渲染真实数据（57.4 KiB / 64 KiB 预算条、指令链表、`In effect` 徽标），42,427 字符；`Export` 页进入空态（未选会话），340 字符。
- 两页均 **0 个错误态块**、**0 console/pageerror**。
- 截图：`/tmp/ux/v3-instruction.png`、`/tmp/ux/v3-overview.png`。

## 未验证 / 已知限制（0.3.0 新增部分）

- `instruction.compare` 的 `sameText` 只对「同一 cwd 且两侧都未被截断」有意义；跨 cwd 比较时差异来自不同目录的指令链，页面已用解释文案区分。
- 会话导出对超大会话（1.9 万事件）耗时 6.2 s，且必然截断；这是只读导出的固有代价，未做流式/分页。
- 两个新页面只由各自作者做过 mock 与旧实例降级验证，**合并后未做逐项交互回归**（本轮只做了渲染/空态/错误态断言）。

---

# 附：0.4.0 验收补充（2026-11-29）

0.1.0 / 0.2.0 / 0.3.0 的结论仍然有效。0.4.0 新增「插件与设置体检」模块与指令趋势记录。

## 测试

- `node --test tests/*.test.mjs` → **361 / 361 pass**（0.3.0 为 332）。
- 新增：`tests/health-check.test.mjs`（26）、instruction 趋势 2 个用例、路径围栏例外 1 个用例。
- 修了两个真实缺陷并同步更新其测试：`store.updateState` 丢弃 `void` mutator 的草稿（静默丢写）、测试里 400×10ms 的模块就绪预算在并行下会误报（改为 15s 上限）。

## 真机（隔离 profile `accverify`，12 模块）

| 项 | 结果 |
|---|---|
| `/health` | `version 0.4.0`，12 模块：`health=FULL(5)`；其余与 0.3.0 一致 |
| `health.plugins` | 161 ms，206 行；5 条 anomaly 全部 `unaddressable`（`cordis:include` 等内置行不能用 profile patch 控制） |
| `health.settings` | 34 ms，22 个命名空间；`own:{ns:'acc',declared:true,enabled:true}`；`redactionVerified:true`（`secrets` 均已脱敏，响应里只有键名） |
| `health.sections` | 285–430 ms，静态扫描 37 个包 / 5 个文件；命中 `websearch`（`@240xu/dsh-websearch`）+ 本插件常量行；0 冲突；跳过原因如实返回（见限制） |
| `health.compat` | `level:'full'`、`version:'0.2.2-rc.5'`、`readOnly:false`、`source:'compatibility.current'` |
| `instruction.trend` | 生成一次「按文件」视图后 `totalSamples:1`、`recordedDays:1`，样本写入插件状态 |
| `instruction.preview` | 76,631 B、`exact:true`（与 0.3.0 一致） |

## 浏览器（真实 Chrome headless）

- 导航 **12 项**、mid 布局 2 个组分隔符。
- `Health check` 页：21,276 字符，4 个状态块（206 插件 / 22 命名空间 / 0 冲突 / compat full）、插件表、命名空间表、section 表、anomalies 与 note 全渲染，**0 错误态、0 console/pageerror**。
- `Instruction preview` 页在 12 页下仍渲染 60,432 字符（012 页共存无回归）。
- 验收脚本最终 **8/8**：首轮曾因固定等待 4s 而误判 Instruction 页（实际 60,432 字符、0 错误），改为轮询「Loading 消失」后通过。
- 截图：`docs/assets/health.png`。

## 未验证 / 已知限制（0.4.0 新增部分）

- `health.sections` 是**静态扫描**：只覆盖构建产物里的字面量注册，注释中的 `settings.section` 与 `id:` 也会被计入（噪声可能）；动态生成 id 的插件会漏检。
- 本插件自身 bundle 若以 `link:` 装在被围栏拒绝的路径（当前即如此），其 section 行来自插件常量并标 `scanned:false`，不是扫描结果。
- 「声明未装 / 装了未启用」两类异常仍由 `readOnlyReason` 与 profile patch 行间接推断，未读取插件运行态。
- 逐页交互回归：12 页首屏全部 0 错误态，但完整交互清单未跑完（子代理进程在环境重启后中断）。已采集的部分与问题清单见 `docs/13-PAGE-REGRESSION-0.4.0.md`；其中最实的问题是 **Tools 首屏 5.7 s**（`tools.list` 实测 5,407 ms / `tools.summary` 2,366 ms，357 个会话冷启动）。
- 「配置漂移」（profile 的 cordis.patch.yml 行 vs 运行时挂载）**未实现**：读取 `$DSH_HOME/profiles/<p>/cordis.patch.yml` 被路径围栏按设计拒绝（该文件可含插件密钥），本轮只放行了 `profiles/<p>/node_modules/**` 与目录遍历。要做这个功能必须先决定是否接受读取该文件，或改由 `configEditor` 提供等价信息。

---

# 附：0.4.1 验收补充（2026-11-29，宿主 0.2.3-alpha.3）

0.4.1 是一次兼容性发布：宿主从 `0.2.2-rc.5` 换成了 `0.2.3-alpha.3`（`/opt/dsh-0233`），两处被本插件读取的 API 改了名。

## 漂移与适配

| 能力 | 0.2.2 | 0.2.3 | 适配 |
|---|---|---|---|
| tools | `definitions()` / `schemas()` | `getAll()` / `get()`（`schemas()` 不再公开） | `lib/core/tools-view.js` + `caps.js` 的 `ALTERNATES` |
| connection | `requestRejection()` | `admit()` → `{rejection}` / `{peer}` | `lib/core/http.js` |

未适配时的实测症状：`tools` 能力缺失 → 模块 Tools **BLOCKED**、`tools.list` 404；`connection` 缺失 → 21 项能力只剩 20 项。

## 真机（隔离 profile `accverify`，12 模块）

| 项 | 结果 |
|---|---|
| `/health` | `version 0.4.1`；宿主 `0.2.3-alpha.3`；`compat {level:'full', tested:true, readOnly:false, reasons:[]}`；能力 **21/21**；12 模块 **11 FULL + recovery PARTIAL** |
| `tools` 能力 | `{present:true, methods:['getAll','get']}` |
| `connection` 能力 | `{present:true, methods:['admit']}` |
| `tools.list` 冷 / 热 | 3,873 ms / **11 ms**（共享历史折叠 + 60 s memo；`refresh:true` 强制重扫） |
| `tools.detail`（scoped） | `schemaSource:'scoped'`、`definitionAvailable:true` —— 修复了「行说已注册、详情说注册表没有该名称」 |
| `instruction.trend` | 写入成功（`totalSamples:4`），证明写入路径在新宿主上仍可用 |
| `instruction.preview` | 136 ms，76,631 B，`exact:true` |

## 浏览器（真实 Chrome headless，v0.4.1）

**19/19 通过**，0 console error、0 pageerror：

- 12 页全部渲染且 0 错误态；首屏：Overview 4 ms、Usage 30 ms、Restart 3 ms、Agent info 508 ms、Sessions 510 ms、Export 510 ms、Instruction 1,018 ms、Diagnostics 1,013 ms、AGENTS.md 1,190 ms、Health 1,561 ms、Tools 5,570 ms（冷历史扫描，见下「已知」）
- 展开一个真实工具行后按 Esc：**收起该行且 Settings 保持打开**；搜索框有内容时按 Esc：清空输入且 Settings 保持打开

## 已知 / 未解决

- **Tools 首屏仍 5.5 s（冷）**：历史折叠默认扫 25 个会话、5 s 时间预算；热读 11 ms。下一步计划把历史统计拆成首屏后加载（页面先出注册表，历史徽标随后填充），而不是降低默认扫描上限。
- `tools.schemas()` 在 0.2.3 不再公开，因此 `schemaProjection` 诊断项在新宿主上恒为 `available:false`（已标注原因，不影响工具清单与 schema 详情）。

---

# 附：0.5.0 验收补充（2026-11-29，宿主 0.2.3-alpha.3）

0.5.0 补齐 v0.4 目标的最后一项：**声明与运行时的漂移对比**。

## 测试

- `node --test tests/*.test.mjs` → **373 / 373 pass**（0.4.1 为 365）。
- 新增 8 个 `health.drift` 用例：干净 profile、三种漂移类型、bundle 记账、
  `include:` 前缀归一、服务缺失降级、manager 抛错兜底。
- 说明：整套测试在极端 CPU 争用下（同时构建客户端 + 跑浏览器）曾出现 1–2 个
  瞬时失败，随后连续 3 次全量重跑（每次约 2.8–3.0 s）均 373/373 通过。

## 真机（隔离 profile `accverify`）

| 项 | 结果 |
|---|---|
| `health.drift`（默认，不查 bundle） | 225 行 / 222 行受 profile 管辖 / 3 行由 bundle 或安装自带 / 0 漂移；`self: {entryId:'include:agent-control-center', profileId:'agent-control-center', inProfile:true, enabled:true, fiberPhase:'active'}` |
| `health.drift({includeBundles:true})` | 6.6 s，新增 **2 条真实漂移**：`@deepseek-ai/dsh-subagent-claude-code`、`@deepseek-ai/dsh-subagent-codex` 在 profile 中声明但 `availability:'missing'` |
| `health.summary` | `drift:{rows:225, mounted:222, count:2}`；`worst:{severity:'warn',id:'plugins'}`；`compat:full` |

## 未验证 / 已知限制

- 漂移对比**不解析 `cordis.patch.yml`**：该文件可能含插件密钥，围栏按设计拒绝。因此
  「声明」一侧来自 `pluginManager` 与 `configEditor` 的投影，无法覆盖「patch 里写了但
  Loader 从未见过」的行（两类服务都看不到它们）。
- bundle 检查单次 6.6 s，因此默认关闭；页面用按钮显式触发。

---

# 附：0.6.0 验收补充（2026-11-29，宿主 0.2.3-alpha.3）

0.6.0 处理 0.5.0 报告里挂着的两项：Tools 首屏 5.5 s，以及写路径的端到端证据。

## 测试

- `node --test tests/*.test.mjs` → **374 / 374 pass**（0.5.0 为 373）。
- 新增 1 个契约用例：注册表视图（`includeHistory:false`）**完全不读会话**——
  让 `listSessions` 直接抛错并断言 `readSession` 零调用。

## Tools 首屏（真机，357 个会话）

| 指标 | 改前 | 改后 |
|---|---|---|
| 首屏出现工具行 | 5,561 ms（接受脚本）/ 4,125 ms（轮询测量） | **90 ms**（MutationObserver） |
| 历史块填充 | 阻塞首屏 | 3,970 ms，不阻塞 |

浏览器侧 0 console error；历史未到达时显示「历史调用统计加载中」而不是整页 Loading。

## 写路径 E2E（真机，脚本 `scripts/write-regression.py`）

`11 / 11` 通过，目标为 17,855 字节的既有指令文件：

- 保存接受 → 磁盘内容**逐字节**等于提交内容；备份 3 → 4 条；
- 过期 `expectedHash` 再次保存被拒（`conflict`，提示「磁盘未被覆盖」）；
- 从最新备份恢复 → 17,855 字节、sha256 回到 `4c5ad6e8…`；恢复自身也留下备份；
- 结束后仓库 `git status` 干净、sha256 与测试前一致。

## 交互回归脚本化

`scripts/interaction-regression.py` 固化 12 页 24 条断言（`--token/--base/--out`），
0.5.0 的成绩 24/24 可用该脚本复跑；它不进 `verify.mjs`（需要 Playwright + 运行中的宿主）。

## 未验证 / 已知限制

- **浏览器驱动的写路径尚未覆盖**：UI 编辑器展示的是组装后视图（实测 41,104 字符 ≠ 文件 17,855 字节），
  按原文 hash 比对必然失败；这一轮只做到 API 级 E2E。详见 `docs/15-WRITE-REGRESSION.md`。
- 写路径要求目标是**会话工作目录内的既有指令文件**；`/tmp` fixture 不是会话 cwd 时写入会被拒（既有边界）。
- Tools 历史块仍需 3.9–5.4 s（冷）；本轮只解决了「不阻塞首屏」，没有降低扫描成本。
