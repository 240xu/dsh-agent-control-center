# 逐页浏览回归报告（12 页，真实 Chrome，accverify）

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 数据来源：本轮子代理在 17:36–17:51 于运行实例上采集的 `regression-data.json` / `probe_interact.json` / `extra-results.json`，其进程在环境重启后中断，报告由 lead 从原始数据重建。**不含逐页完整交互清单**（见「未覆盖」）。

## 首屏

| 页面 | 首屏 ms | 文本字符 | 出现 Loading | 错误态块 |
| --- | --- | --- | --- | --- |
| Overview | 334 | 1483 | False | 0 |
| AGENTS.md | 1576 | 1143 | True | 0 |
| Tools | 5712 | 4262 | True | 0 |
| Sessions | 2460 | 6423 | True | 0 |
| Usage | 405 | 2368 | True | 0 |
| Agent info | 708 | 1067 | True | 0 |
| Instruction preview | 2168 | 60137 | True | 0 |
| Templates | 402 | 1636 | True | 0 |
| Diagnostics | 2395 | 9616 | True | 0 |
| Export | 922 | 3251 | True | 0 |
| Restart & Resume | 343 | 663 | False | 0 |
| tools_esc | None | None | None | None |
| health_extra | None | 0 | None | None |

12 页全部 0 错误态块；慢页：Tools 5.7 s（对应 `tools.list` 实测 5.4 s）、Instruction 2.2 s、Diagnostics 2.4 s、Sessions 2.5 s。

## 交互证据（已采集到的部分）

- Sessions：Archived 切换后列表由 50 行变为 8/8 行；勾选一行出现 `1 selected` 工具条；展开一行出现详情。
- Agent info：Presets 视图由 1 行变 4 行；Export 视图渲染 `{schemaVersion, exportedAt, presets, agents, models}` 且声明不含密钥。
- Instruction preview：会话下拉 51 个选项；选中后进入 `by session` 视图（2,554 字符）；Compare 视图 2,654 字符。
- Templates：进入模板详情（2,390 字符）；Apply 打开确认对话框并出现 diff（3,670 字符）。
- Diagnostics：4 个统计卡（Error 0 / Warning 2 / Unknown 1 / OK 19）；点 Warning 过滤生效；展开「Most severe」组可读到证据切片。
- Health check：1,118 ms 进入、20,982 字符、就绪态。

## 发现的问题

| 级别 | 页面 | 现象 | 判断 |
| --- | --- | --- | --- |
| S2 | Tools | 首屏 5.7 s；`tools.list` 实测 **5,407 ms**，`tools.summary` 2,366 ms（357 个会话下冷启动） | 真实性能问题：首次扫描历史无上限，需分页/时间窗或预热缓存 |
| S3 | Sessions | 脚本按「Activity statistics」tab 定位超时 | 脚本假设错误：该页只有 All chats / Archived 两个 tab，统计是区块；非产品问题 |
| S3 | Diagnostics | `collapsed_evidence_present=false`（脚本期望默认折叠） | 默认展开，脚本断言方向错；非产品问题 |
| S3 | Tools | `tools_read_cold` 记录 95 s 且 ok=false | 与 `tools.callers` 方法不存在（`not_found`）相关，属脚本调用错误方法；非产品问题 |
| S4 | 全部 | 无 console error / pageerror | 通过 |

## 未覆盖（诚实缺口）

- Overview 的卡片跳转、AGENTS.md 的选中刷新、Usage 的日期切换、Restart & Resume 的扫描：脚本在环境重启后中断，未采到结果。
- 截图 23 张（`01-overview.png` … `12-*`）在 `/tmp/ux/regress/`，未逐张目视复核。
