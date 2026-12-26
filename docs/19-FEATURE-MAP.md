# 功能全景（v0.38.2）

> 当前状态：14 个后端模块；客户端只保留 3 个控制台页面 + 使用统计一级分区 + 模型页温度小条。
> 复核方式：`node scripts/verify.mjs`（模块/页面/文案完整性）+ `/__agent-control-center/health`（真机状态）。

## 一、界面（0.38.2）

### 设置 → Agent 控制台（一层导航：总览 ｜ AGENTS.md ｜ 诊断）

| 页面 | 能力 | 数据来源 |
|---|---|---|
| **总览** | 需要处理的事项（或“运行正常”；数据源不可用时显示“部分状态未知”而非正常）、今日调用/tokens、编辑 AGENTS.md / 查看诊断快捷入口；「技术详情」收起显示环境与模块状态；支持 `{refresh:true}` 强制刷新诊断摘要 | `overview.summary` |
| **AGENTS.md** | 文件选择、编辑器、保存/冲突/备份、11 条校验（info 收起）；「范围与预算」折叠；「模板」弹窗填写必填变量后填入内置模板（`templates.get` 声明变量 + `templates.preview` 渲染）；「备份」弹窗查看差异与恢复（草稿警告）；未保存切换确认 | `agents.*`、`templates.list/get/preview` |
| **诊断** | 结论行、只展开问题项、全部检查折叠；「技术详情」首次展开才调 `health.summary`；AI 追问、导出、仅插件存储的安全修复 | `diagnostics.*`、`health.summary` |

### 设置 → 使用统计（`agent-control-usage`）

| 区域 | 能力 |
|---|---|
| 主卡 | 花费（`usage.overview.day.cost`）、总 tokens、调用次数、缓存命中率、四桶明细、峰谷/价格脚注 |
| 控制行 | 日期切换（可用日下拉）、采集开关、刷新 |
| 订阅额度 | 仅当 `quota.list` 有可用来源时显示紧凑卡；检测、窗口、刷新、OpenDesign 登录收进「额度详情」 |
| 趋势与模型 / 用量记录 / 高级 | 默认收起、首次展开才加载；趋势与模型、最近调用表、日志上限/统计范围/价格来源/一致性/回放 |

### 设置 → 模型

- **温度** 小条（`settings.models.footer`）：开关、快捷档位、0–2 数值（步进 0.05）、保存；状态在 `state.json`。关闭时只移除本插件写入的 `temperature`。

### 从 UI 下架（后端 API 保留）

工具管理（`tools.*`）、Agent 信息（`meta.*`）、指令预览（`instruction.*`）、模板中心（`templates.*` 仅弹窗内使用 `list/preview`）、工作区打包（`workspace.*`）、健康检查（`health.*` 摘要并入诊断）、远程访问（`remote.*`）；`sessions.*` 没有独立页面。

## 二、后端模块（14 个）

| 模块 | 文件 | UI | 方法前缀 |
|---|---|---|---|
| A 指令文件 | `lib/modules/a-agents.js` | AGENTS.md | `agents.*` |
| B 工具 | `lib/modules/b-tools.js` | 无 | `tools.*` |
| C 会话 | `lib/modules/c-sessions.js` | 无 | `sessions.*` |
| D 用量 | `lib/modules/d-usage.js` | 使用统计 | `usage.*` |
| E Agent 信息 | `lib/modules/e-meta.js` | 无 | `meta.*` |
| F 诊断 | `lib/modules/f-diagnostics.js` | 诊断 | `diagnostics.*` |
| G 模板 | `lib/modules/g-templates.js` | AGENTS.md 模板弹窗 | `templates.*` |
| H 总览 | `lib/modules/h-overview.js` | 总览 | `overview.*` |
| J 指令预览 | `lib/modules/j-instruction.js` | 无 | `instruction.*` |
| K 工作区 | `lib/modules/k-workspace.js` | 无 | `workspace.*` |
| L 健康 | `lib/modules/l-health.js` | 诊断“技术详情” | `health.*` |
| M 额度 | `lib/modules/m-quota.js` | 使用统计 | `quota.*`、`usage.limits.*` |
| N 远程 | `lib/modules/n-remote.js` | 无 | `remote.*` |
| O 温度 | `lib/modules/o-temperature.js` | 模型页温度小条 | `temperature.*` |

另有 `GET /__agent-control-center/health`（无鉴权只读状态）与 `POST /__agent-control-center/api`（方法白名单）。

## 三、额度来源

窗口型：Claude、ChatGPT/Codex、Z.AI/GLM、Command Code、OpenCode Go、MiniMax、Gemini Code Assist、GitHub Copilot、OpenDesign（Vela）、Sub2API。
余额型：OpenRouter、DeepSeek、Moonshot、xAI、Xiaomi MiMo、New-API 家族。
详见 [18-SUBSCRIPTION-QUOTAS.md](18-SUBSCRIPTION-QUOTAS.md)。

## 四、配置字段

`enabled`、`storageDir`、`exposeDelete`、`maxBackups`、`usageRetentionDays`、`usageReplaySessions`、`usageReplayDays`、`aiAnalysisEnabled`、`quotaProviders`、`quotaAutoDetect`、`quotaDetectLocalLogins`、`quotaCacheSeconds`、`quotaProxy`、`cacheTtlMs`、`allowedOrigins`、`remoteProxy`、`timeContextTimeZone`。
写错字段名/类型/范围 → 加载时直接报错。

### 4.1 访问白名单 `allowedOrigins`

插件自己的 HTTP 通道默认只信任与监听地址同源、同 Host 的页面。通过隧道域名或反代访问时，把页面使用的 origin 写进 `allowedOrigins`：

```yaml
- id: agent-control-center
  config:
    allowedOrigins:
      - https://dsh.example.com
```

## 五、存储

默认 `$DSH_HOME/dsh-agent-control-center/`：`state.json`（含温度开关与数值）、`usage-ledger.json`、`audit.jsonl`、`backups/`、`templates/`、`cache/`。

## 六、测试与门禁

- `node scripts/build-client.mjs`：只打包 `src/client/pages/{overview,agents,diagnostics,usage}.js` + 5 个 i18n 片段。
- `node scripts/verify.mjs`：14 个模块；有 UI 的模块要求 Host/页面/i18n/测试齐全，纯 API 模块标 `api`；同时校验诊断检查/分组与 AGENTS 规则等动态 i18n key 在 zh/en 均存在。
- `node --test tests/*.test.mjs`：后端 + 客户端渲染/契约测试。
