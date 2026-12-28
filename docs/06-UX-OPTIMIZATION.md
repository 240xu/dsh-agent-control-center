# UI/UX 优化记录（2026-11-28）

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

三个专项专家 + 两轮真实浏览器验证。所有结论都来自 `/usr/bin/google-chrome` + Playwright 的真实渲染，不是代码推断。

## 0. 分工

| 专家 | 角色 | 写作用域 |
|---|---|---|
| ux-audit | 只读审计：九页截图（173 张）、ARIA/键盘/对比度/响应式/耗时、交互流程实测 | 无（报告 `/tmp/ux/AUDIT.md`） |
| ux-design | 设计系统：排版尺度、导航与图标、卡片/表格/按钮/徽标/提示条/弹窗、三态视觉、焦点环、动效、断点 | `src/client/kernel.js`、`app.js`、`i18n/common.js` |
| ux-pages | 页面交互：信息层级、状态与空态、批量操作、diff 与代码块、日期/图表、诊断分组、恢复进度 | `src/client/pages/*.js`、`i18n/<page>.js` |

## 1. 第一轮成果（结构层）

- **导航**：每页 16px stroke SVG 图标 ×9；宽屏左侧 176px sticky 栏（选中态：左侧 2px 强调条 + 9% accent 浅底 + 600 字重）；中宽顶部条；窄屏带图标下拉。
- **断点按容器宽而非 viewport**：设置面板固定 800px、内容列 564px；按 viewport 判断会让 1440 视口永远走窄屏布局（改前内容区只有 360px，改后 564px，+57%）。
- **排版**：20/28 页面标题、14/22 卡片标题、11/16 小节标题（letter-spacing + uppercase）、13/20 正文、12/18 表格、11 代码；全站 `tabular-nums`；4/8/12/16/24 间距节奏。
- **三态统一**：loading = spinner + 骨架行；error = danger 描边 + tint + code 徽标 + Retry；empty = 虚线 + 图标圆底 + 标题 + 说明 + 行动按钮。
- **表格**：sticky 表头 + 斑马纹 + 行 hover + 数字右对齐（修掉 `.acc-align-right` 被 `.acc-table td` 覆盖的 bug）+ 长文本省略带 title；≥14 行才内滚（否则 sticky 表头无意义）。
- **组件**：按钮 28px/8px 圆角；badge 5 tone；notice 4 tone（左 3px 色条 + tint）；stat 数字 20/28 600；宿主 `Modal` 原语优先。
- **关键修复**：宿主把 Modal portal 到 `.acc-root` 之外，导致弹窗内表单拿不到 `--acc-*`（输入框无边框）；改为把调色板同时挂到 `body` 并补 `[class^="acc-"]` border-box。
- **页面**：Overview 关注条 + 能力比例条 + 可跳转计数卡；AGENTS 清单选中态 + 校验按 severity 分组 + 行号跳转 + 409 冲突主次按钮；Tools 记录行 + 三层状态徽标 + `/` 聚焦搜索 + 错误分布占比条；Sessions 稳定工具条 + 已选计数 + 行内两列统计卡 + 逐项批量结果与「只重试失败项」；Usage 口径折叠 + 日期步进/按月下拉 + 每日 strip + provider 占比条；Agent info 键盘 tab + 脱敏导出提示 + 双栏字段 diff；Diagnostics 分组折叠 + 状态筛选 + 证据复制 + 修复前后对比；Templates 分类芯片 + 源码/渲染双视图 + 必填变量高亮 + 行级 diff；Recovery 常驻「只检测不继续」+ 扫描进度 + 候选卡片。

## 2. 审计发现（Top 10，均带实测证据）

| # | 级别 | 问题 | 处置 |
|---|---|---|---|
| 1 | S1 | 对比度不达标：亮色 warn 2.15:1 / success 2.05:1 / 主按钮 4.23:1，暗色主按钮 2.33:1，Tools 单页 102 处 <3:1 | 第二轮：语义色只用于边框/图标，文字用 `color-mix` 与 label-primary 混合；主按钮成对达标；交付亮/暗实测表 |
| 2 | S2 | 英文 UI 中泄漏中文与调试串（诊断 title/impact/action、校验 message、Tools notes、相对时间） | 第二轮：页面 i18n 建「按宿主 id 的英文翻译表」，EN 下不得出现汉字；原始证据收进 Raw 折叠区 |
| 3 | S2 | 诊断页把 `files=3 … source=module-a` 调试串当结论 | 第二轮：`worst` 渲染为本地化标题 + 状态；evidence 解析成 key-value chips；加宽 Impact 列 |
| 4 | S2 | Sessions 首屏被 3–4 段实现说明占满，列表掉到折叠线下 | 第二轮：说明收进默认折叠的「About this page / limitations」；列表回到第一屏 |
| 5 | S2 | 危险操作确认：基线归档无确认（实测归档 1 条真实会话） | 已补宿主确认框；第二轮修正单复数并补 AGENTS 保存/Templates 应用前的 diff 确认 |
| 6 | S2 | 空态缺下一步动作；Overview「Backup files 2」与 AGENTS 备份空态观感矛盾 | 第二轮：空态给行动按钮；备份计数改为「跨全部文件」口径并在文案说明 |
| 7 | S2 | 状态只靠颜色（导航 PARTIAL 是 6×6 色点，无文字/图例） | 第二轮：改为文字药丸（tint 底 + 语义描边 + title） |
| 8 | S3 | 九页 H2 相同，无页面级标题 | 第二轮：每页独立 H2 + 描述，插件名缩为 eyebrow |
| 9 | S3 | 重名控件（2×Refresh、9×Open、51×Copy） | 第二轮：shell 改「Refresh status」；其余可读名唯一 |
| 10 | S3 | 长 ID/路径无省略与 title | 第二轮：`C.Table truncate` + `.acc-mono` 省略 + title |

**首屏耗时（审计实测）**：Tools 5.47s（唯一秒级长等待，有骨架）、Diagnostics 2.8s、Sessions 0.61s、其余 <2s；Restart & Resume 13s+（有扫描进度，第二轮补「已用秒数 + 取消」）。

## 3. 审计副作用与还原

- 审计基线测试「无确认直接归档」时**真实归档了 1 个会话**（`f2da1b10-…`）。已在验收后通过 `sessions.unarchive` **还原**（archived 9 → 8，durable `archivedSessionIds` 恢复为原 8 条），未造成持久数据变更。
- 审计期间未保存任何文件、未应用模板、未重启宿主、未改仓库。

## 4. 验证方法（可复现）

```bash
node scripts/build-client.mjs && node --test tests/*.test.mjs && node scripts/verify.mjs
# 隔离实例 + 真实 Chrome：
DSH_PROFILE=accverify dsh --profile accverify --port 38080 --no-open
python3 - <<'PY'   # 打开 token URL → 关首启弹窗 → Account menu → Settings → Agent Control Center
...                # 逐页截图 + getComputedStyle 取色算对比度 + 1440/720/400 断点
PY
```

验收判据：9 页 `settled`、`.acc-state-error` = 0、console/pageerror = 0、无横向溢出、EN 下无汉字、对比度 ≥4.5（正文）/≥3（大字号与徽标）。
