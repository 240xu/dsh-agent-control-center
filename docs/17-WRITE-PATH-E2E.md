# 写路径端到端回归：API / 浏览器 UI / 模板应用

> 历史存档说明：本文记录旧版本功能设计或验收证据。0.41.0 起插件精简了模块与设置中心（退役独立 instruction/meta/workspace/remote/sessions 模块及 AI 追问、忽略检查项），现行功能与 API 请以 [README.zh.md](../README.zh.md)、[07-GUIDE.md](07-GUIDE.md) 与 [19-FEATURE-MAP.md](19-FEATURE-MAP.md) 为准。

> 三个可复跑脚本，全部在隔离 profile `accverify`、真实宿主 0.2.3-alpha.3 上跑过。
> 目标文件是**一次性 fixture**（`/tmp/acc-e2e-project/AGENTS.md`，58 字节），脚本结束会把字节原样放回。

## 覆盖矩阵

| 通道 | 脚本 | 断言数 | 结果 |
|---|---|---|---|
| HTTP API（保存 / 备份 / 乐观并发 / 恢复） | `scripts/write-regression.py` | 11 | **11/11** |
| 浏览器 UI（编辑器 → 两步确认 → 保存 → 备份 → 恢复） | `scripts/ui-write-regression.py` | 11 | **11/11** |
| 模板应用（preview → apply → 备份 → 恢复） | `scripts/template-regression.py` | 8 | **8/8** |

三者合计 **30 条断言**，都验字节而不是文案。

## 为什么之前测不了，现在能测了

宿主给 `settings.section` 的渲染参数只有 `{ id, close }` —— **设置页拿不到「用户当前在哪个会话」**。因此插件只能自己挑一个默认工作目录；而写路径的授权又要求目标目录是某个真实会话的工作目录。本机唯一满足这一条的目录里，唯一的指令文件正是**本会话自己加载的 `AGENTS.md`**，于是浏览器保存会重刷整份指令、还可能留下测试标记。

两处改动把这个死结解开了：

1. **产品修正**（0.7.0）：默认工作目录改为「**最近更新过的会话**的工作目录」（`updatedAt` 最大，平手时 live 优先）。以前按枚举顺序取第一个，会把设置页打开到别的项目，甚至保存到那个项目去。
2. **测试环境**：用宿主的**页内目录选择器**（`Add workspace` → `Edit path` 输入 `/tmp/acc-e2e-project` → `Open`）建了一个指向 fixture 的工作区，再在其中开一个会话。于是 fixture 有了会话 cwd，写授权合法，保存的又是无关紧要的临时文件。

## 浏览器写路径的具体步骤（脚本做的事）

1. 打开设置 → Agent 控制台 → AGENTS.md；断言插件解析到 fixture cwd；
2. 选中链上「Project」行，断言编辑器里是 fixture 原文（38 字符 = 58 字节）；
3. 断言 **内容未改时 Save 禁用**；
4. 填入改动，断言 **Save 启用**；
5. 点 Save —— 页面先算磁盘 diff，再在**宿主模态框**里确认（`Back up, then save`）；断言模态框出现并点确认；
6. 断言磁盘上**多了正好一个标记**（58 → 84 字节）；
7. 断言 `agents.backups` 里**多出一条备份**；
8. 用 API 恢复最新备份，断言 **58 字节、sha256 回到 `865d50f3…`**；
9. 断言 0 console error。

注意第 5 步：确认按钮在宿主模态框里（portal 到 body），不在 `.acc-root` 内 —— 只查 `.acc-root` 会误以为「点了没反应」。

## 模板应用（同一 fixture）

`templates.preview` 给出 `currentHash` / `nextHash` / `nextBytes`；`templates.apply` 带 `expectedHash` 执行（先备份、再原子写），断言：

- 磁盘内容**逐字节等于**渲染结果（415 字节，sha256 `659cdf21…`）；
- 备份数量增长；
- 恢复后回到 58 字节原始 sha。

## 怎么跑

```bash
# 需要：运行中的验证实例（--profile accverify --port 38080）、Playwright、Chrome
python3 scripts/ui-write-regression.py     --token <token> --cwd /tmp/acc-e2e-project --file /tmp/acc-e2e-project/AGENTS.md
python3 scripts/template-regression.py     --token <token> --cwd /tmp/acc-e2e-project --file /tmp/acc-e2e-project/AGENTS.md --template agents-md-minimal
python3 scripts/write-regression.py        --token <token> --cwd <session cwd> --file <existing instruction file>
```

三条脚本都会**拒绝在不存在的文件上运行**，也都会把原始字节存到 `--out/original.bak`。它们不进 `verify.mjs`：需要 Playwright、Chrome 与运行中的宿主。
