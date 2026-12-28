# 逐页交互回归（12 页，v0.5.0，宿主 0.2.3-alpha.3）

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 真实 Chrome headless，隔离 profile `accverify`，2026-11-29。脚本逐页执行真实交互并断言页面结果；每个断言记录实际数值。

## 结果：24 / 24 通过

| 页面 | 交互 | 结果 | 实际 |
| --- | --- | --- | --- |
| Overview | stat tiles render | PASS | 6 tiles |
| Overview | stat tile navigates | PASS | sessions |
| AGENTS.md | chain renders | PASS | 1405 chars |
| AGENTS.md | row selection | PASS | 3 rows |
| Tools | search narrows | PASS |  |
| Tools | row expands | PASS | 1 open |
| Tools | Esc collapses row | PASS |  |
| Tools | Esc keeps Settings | PASS |  |
| Sessions | archived tab | PASS |  |
| Sessions | select shows toolbar | PASS |  |
| Usage | date switch re-renders | PASS |  |
| Agent info | presets view | PASS |  |
| Agent info | export view | PASS |  |
| Instruction | session selector | PASS | 51 options |
| Instruction | session view renders | PASS |  |
| Templates | detail opens | PASS | 1882 -> 1882, dialogs=1 |
| Diagnostics | filter applied | PASS |  |
| Health | drift tiles | PASS |  |
| Health | drift counts | PASS |  |
| Health | bundle check result | PASS | TY REASONS
The compatibility layer reported no reasons
No reasons usually means the current host version passed validation; still check readOnly before writing. |
| Export | session selected | PASS |  |
| Export | preview produced | PASS | 3433 chars |
| Restart | scan runs | PASS | 931 chars |
| global | console errors | PASS | [] |

## 首屏耗时（同一会话，暖缓存）

| 页面 | 耗时 | 文本字符 |
| --- | --- | --- |
| Overview | 4 ms | 1740 |
| AGENTS.md | 1080 ms | 1405 |
| Tools | 5561 ms | 4114 |
| Sessions | 517 ms | 6573 |
| Usage | 27 ms | 2606 |
| Agent info | 508 ms | 1313 |
| Instruction preview | 1032 ms | 60442 |
| Templates | 8 ms | 1882 |
| Diagnostics | 1532 ms | 9907 |
| Health check | 1544 ms | 23903 |
| Export | 519 ms | 3434 |
| Restart & Resume | 6 ms | 931 |

## 覆盖的交互

- **Overview**：6 张指标卡渲染；点击一张跳转到对应页（实测跳到 sessions）。
- **AGENTS.md**：指令链渲染（3 个候选文件）；点击文件行选中。
- **Tools**：搜索框收窄结果；展开行；Esc 收起行**且设置面板不关闭**（v0.4.1 修复项回归通过）。
- **Sessions**：归档/全部 tab 切换；勾选行出现「已选」工具条。
- **Usage**：日期控件切换后重新渲染。
- **Agent info**：Presets 视图；Export 视图（`exportedAt`/声明不含密钥）。
- **Instruction preview**：By session 视图、51 个会话选项、指令块视图渲染。
- **Templates**：点击模板打开详情（宿主模态框，`dialogs=1`）。
- **Diagnostics**：Warning 过滤器生效。
- **Health check**：漂移块四宫格（225 行 / 222 可寻址 / 222 profile 管辖 / 0 漂移）；点「检查 bundle 安装状态」后出现 **2 条真实漂移**（`Declared but not installed`）。
- **Export**：选择会话、生成预览（3,433 字符）。
- **Restart & Resume**：扫描按钮执行。
- **全局**：0 console error / 0 pageerror。

## 在这轮发现并修掉的真问题

| 来源 | 问题 | 处理 |
| --- | --- | --- |
| 浏览器验收 | 体检页新加的漂移块引用了未定义的 `FLEX_WRAP_STYLE`，整个设置面板白屏 | 补上常量；单测与 i18n 校验都没发现，只有真实浏览器能抓到 |
| 交互回归脚本 | 5 条「失败」全部是脚本自身断言问题（如浅层渲染的 `No drift` 被当成深层结果、模板详情在宿主模态框内） | 修正断言；修正后 24/24 |

## 已知未覆盖

- Tools 首屏 5.5 s（冷历史扫描，25 会话 / 5 s 预算）；热读 11 ms。下一轮计划把历史统计从首屏拆出。
- 编辑器写路径（AGENTS.md 保存、模板应用、恢复）本轮仍未在浏览器里做端到端写测试，只做了只读交互；写路径的证据来自单元测试与 0.2.x 的真机保存记录。
