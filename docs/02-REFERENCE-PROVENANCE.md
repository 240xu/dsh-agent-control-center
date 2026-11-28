# 参考对象来源登记（provenance）

> 规格 v2（2026-11-28 20:51）§3.0 明确规定：**参考插件在本环境不存在是预期情况**，不得 `npm install` / `dsh plugin add` / `git clone` / 读取其实现代码来「对照」。
> 本文件只登记**身份与链接**，用于交付报告的法务与溯源声明；本项目**没有**克隆、安装或阅读这些参考实现的代码。

## 1. 参考实现 A —— 会话管理页面

| 项 | 值 |
|---|---|
| 包名 / 版本 | `dsh-archived-sessions` / `0.1.2`（调查时 npm latest 同为 0.1.2） |
| 作者 / 许可 | `Zephyr-vibe` / **MIT**（`Copyright (c) 2026 Zephyr-vibe`） |
| 仓库（主） | https://github.com/Zephyr-vibe/dsh-archived-sessions |
| 仓库（npm 元数据指向，二者关系 **UNKNOWN**，两仓均在线） | https://github.com/Jxy-hy/dsh-archived-sessions |
| npm | https://www.npmjs.com/package/dsh-archived-sessions |
| 宿主内形态 | 一个 bundle（Host + Web Client 半区），无构建步骤；Host ≈880 行、Client ≈1150 行 |
| 入口 | 设置页一级分区，section id `archived-sessions`，order `200`，标题「会话管理」 |
| 已知缺陷（来源环境实测） | 详情接口两条分支均 500：`live.events is not iterable` / `persistence.inspect is not a function` |
| 本项目采用 | **仅采用其行为规格**（PROMPT-FINAL §3.1.2 F-A1…F-A9）与设计优点；**不复刻**其缺陷；实现为独立重写 |

## 2. 参考实现 B —— 使用统计页面

| 项 | 值 |
|---|---|
| 包名 / 版本 | `@linxin666/dsh-usage` / `0.4.21`（调查时 npm latest `0.4.22`，差异 UNKNOWN） |
| 作者 / 许可 | linxin666 / **Apache-2.0** |
| monorepo | https://github.com/zhu1090093659/dsh-web （包目录 `packages/dsh-usage`） |
| npm | https://www.npmjs.com/package/@linxin666/dsh-usage |
| 自有存储 | `$DSH_HOME/dsh-usage/usage-ledger.json`、`$DSH_HOME/dsh-usage/provider-snapshots.json` |
| 已知问题（需本项目改进） | 事件订阅实时折叠，重启后无法补齐历史；金额为估算；依赖第三方父级分组 |
| 本项目采用 | **仅采用其数据契约与交互规格**（PROMPT-FINAL §3.2 F-B1…F-B7）；台账格式独立实现，且**禁止**读写其存储目录（§5.1 v2） |

## 3. OpenCode / Restart & Resume（模块 I 依据）

| 项 | 值 |
|---|---|
| OpenCode | 开源编码 Agent，官网 https://opencode.ai ，仓库 https://github.com/anomalyco/opencode ，许可 MIT |
| OpenCode 2（V2） | 官方代际；npm `@opencode/cli`（V1 为 `opencode-ai`） |
| V2 迁移说明 | https://opencode.ai/docs/migrate-v1/ （证明「V2」是官方代际，非臆造） |
| CLI 文档 | https://opencode.ai/docs/cli/commands/ |
| Restart & Resume 源码 | https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/execution/restart.ts |
| 本项目采用 | **不安装、不运行、不修改该参考对象**（规格 §I.1 纪律）。模块 I 只实现 DSH 侧的「中断检测 + 呈现 + 用户确认后继续」；自动续跑默认 OFF 且不在本期交付范围 |

## 4. 宿主

| 项 | 值 |
|---|---|
| DSH 上游（规格作者标注「未核验」） | https://github.com/deepseek-ai/deepseek-harness |
| 本项目权威来源 | **本机安装包源码** `/opt/dsh-0222/node_modules/@deepseek-ai/*`（`@deepseek-ai/dsh@0.2.2-rc.5`，随包 `src/` + `docs/` + 类型声明）——比上游仓库更权威，因为它是实际运行版本 |

## 5. 致谢声明（将写入 README）

> 本插件的行为规格参考了 `dsh-archived-sessions`（MIT，Zephyr-vibe）与 `@linxin666/dsh-usage`（Apache-2.0，linxin666）两个插件的公开行为与交互设计；
> 实现为**独立重写**，未复制其源代码，不依赖其运行时，也不读写其存储目录。
