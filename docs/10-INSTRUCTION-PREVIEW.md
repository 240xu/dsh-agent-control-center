# 模块 J · 指令预览（Instruction preview）

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 只读。本模块从不写入、备份、恢复或修改任何指令文件。

## 为什么需要它

`AGENTS.md` 页面告诉你磁盘上有什么；本页告诉你**模型实际收到了什么**。两者常常不同：预算会省略/截断文件，内容去重会只保留一份，`*.local.md` 覆盖层会追加，而会话里保存的是**写入当时的快照**——之后你改了文件，模型看到的就是旧的。

## 三个视图

| 视图 | 数据来源 | 性质 | 何时可信 |
|---|---|---|---|
| 按文件重组（近似） | 当前 cwd 的指令链 + 宿主预算规则 | `mode:'files'` | `exact:true` 时（两条链都在预算内）与宿主注入字节一致；否则是近似 |
| 按会话精确 | 真实会话日志里 `user/message` 且 `source.kind==='agent-instructions'` 的记录 | `mode:'session'` | 始终精确——这是宿主**已经写进日志**的原文，含 `seq`/时间/`baseline` 标记 |
| 对比 | 两者 | `mode:'compare'` | 同 cwd 且两侧都未被截断时，`sameText` 才有判断意义 |

## API

- `instruction.chain({cwd?})` → 指令链（来源 user-global / agents-home / project / project-local；每文件字节、hash、是否进入有效链、是否被去重（`dedupedBy` 指向胜出文件）、是否被预算省略/截断）+ 每条链的预算。
- `instruction.preview({cwd?})` → `{mode:'files', exact, text, bytes, budget, sections, omitted, truncated, note}`。
- `instruction.session({sessionId, includeChanges?})` → `{mode:'session', exact:true, items:[{seq, at, baseline, bytes, text, truncated}], count}`；`includeChanges:false` 只留最后一条基线。
- `instruction.compare({cwd?, sessionId})` → `{filesBytes, sessionBytes, deltaBytes, sameText, exactFiles, sessionSeq, sessionAt, explanations[]}`。
- `instruction.summary()` → 两个视图名、模块 A 是否可用、预算是否缺失。

## 实现依据

- 宿主格式：`@deepseek-ai/dsh-agent-instructions/src/render.ts` —— `<system-reminder>` 框架、`Instructions from: <displayPath>` 段落、`Workspace instruction budget N bytes: omitted …; truncated …` 标记、预算内用完整 intro、超预算退回 compact intro。
- 注入判定：同包 `src/index.ts` —— 基线消息 `source.kind === 'agent-instructions'` 且 `source.baseline === true`；后续变更批次同 kind 但无 baseline。
- 文本组装与预算判定由模块 A 的 `agents.render` 提供，本模块不重复实现发现/去重逻辑。

## 真机观察（accverify，2026-11-29）

- 文件侧：76,621 B，`exact:true`（用户全局 58,423 B + 项目 17,855 B，预算 65,536）。
- 会话侧：某真实会话取出 29 个指令块，首块 31,472 B 且 `baseline:true`。
- 对比：同一会话 `files 76,621 B` vs `session 57,138 B` → `deltaBytes -19,483`，`sameText:false`，解释为「基线写入后文件变大」。

## 限制

- 只能看到**已落盘**的会话；正在运行的会话若尚未写入指令块，会话视图会给 `available:false` + 原因。
- 重组视图不复制宿主的 candidate-group 去重与截断二分搜索的全部细节，因此超预算时只能标近似；此时以会话视图为准。
- 单响应上限 2 MiB；超长指令块会按序截断并标 `truncated`。
