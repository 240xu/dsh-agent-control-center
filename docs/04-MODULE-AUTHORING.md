# 模块作者指南（照抄即可）

> 读完 `01-CONTRACT.md` 再读本文件。下面每个骨架都是**已在仓库里跑通**的模式（总览模块 `h-overview.js` + `pages/overview.js` 就是活样例）。
> 你只能改自己模块那一列文件；共享文件（`index.js`、`lib/core/*`、`package.json`、`cordis.patch.yml`、`scripts/*`、`src/client/kernel.js`、`src/client/app.js`、`tests/helpers.mjs`）**一律不要动**。

---

## 1. Host 模块骨架

```js
/**
 * <模块代号> · <一句话职责>
 * 数据来源：<宿主服务/事件/文件>；降级：<缺失时怎么办>
 * @module dsh-agent-control-center/modules/<id>
 */
export default function createModule(core) {
  const { util, errors, storage, caps } = core

  /** 服务按需读取：缺失返回 undefined，绝不假设存在。 */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** 可复用的“不可用”结果：UI 直接显示 reason，不允许返回 0 冒充数据。 */
  function unavailable(reason, hint) {
    return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
  }

  return {
    id: 'xxx',
    title: 'nav.xxx',
    order: 20,
    requires: ['fs'],          // 用于自动判定 PARTIAL/BLOCKED
    async init() { /* 只做只读探测；不要在这里改宿主数据 */ },
    probe: () => (service('fs') === undefined
      ? { state: 'BLOCKED', detail: '宿主未提供 fs 服务' }
      : { state: 'FULL', detail: '' }),
    methods: {
      'xxx.summary': async () => ({ available: true, /* 供总览/诊断用的小统计 */ }),
      'xxx.list': async (params) => {
        const p = util.paramsObject(params)
        const limit = util.numParam(p, 'limit', { min: 1, max: 500, fallback: 100 })
        // ...真实数据...
        return { items: [], truncated: false, total: 0 }
      },
    },
  }
}
```

规则：
- 方法名必须以 `<id>.` 开头，否则运行时拒绝该模块。
- 参数一律 `util.paramsObject` + `strParam/numParam/boolParam/strListParam` 校验；字符串限长。
- 列表响应统一 `{ items, truncated, total }`，并在 UI 用 `C.Truncated` 说明截断。
- 任何宿主调用先 `typeof svc?.method === 'function'` 守卫；调用失败 → `unavailable(...)` 或 `ApiError`，不要吞掉错误。
- 所有路径必须过 `core.paths.resolveRead/resolveWrite`；写操作还要在模块自己的 allow-list 里。
- 破坏性写操作（保存/恢复/删除/应用）必须：先备份 → 串行化（`storage.withLock`）→ 回读校验 → `storage.audit({...})`。
- 每个模块**必须**提供 `<id>.summary`（供总览、诊断、导航徽标使用），字段自由，但要 `{available:true,...}` 或 `{available:false,reason,...}`。

## 2. 客户端页面骨架

```js
/* <模块> 页面。文件是脚本：共享闭包里的 h / C / ACC / React hooks。 */
(function xxxPage() {
  function XxxPage(props) {
    const { t, navigate } = props
    const state = ACC.useAsync((context) => ACC.api('xxx.list', { limit: 50 }, context), [])
    if (state.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (state.status === 'error') {
      return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('xxx.failed') })
    }
    const data = state.data
    if (data.items.length === 0) {
      return h(C.Empty, { title: t('xxx.empty'), hint: t('xxx.emptyHint') })
    }
    return h('div', { className: 'acc-content-inner' },
      h(C.Card, { title: t('xxx.title'), actions: h(C.Btn, { onClick: state.reload }, t('common.refresh')) },
        h(C.Table, {
          columns: [
            { key: 'name', label: t('xxx.name') },
            { key: 'state', label: t('xxx.state'), render: (row) => h(C.Badge, { tone: 'neutral' }, row.state) },
          ],
          rows: data.items,
          rowKey: 'name',
        })))
  }

  ACC.registerPage({ id: 'xxx', titleKey: 'nav.xxx', order: 20, render: (props) => h(XxxPage, props) })
})()
```

规则：
- 页面只通过 `ACC.api(method, params, {signal})` 取数据；不得直接 fetch 其它地址。
- 三态齐全：loading / error（可重试，显示 code+message）/ empty（给出下一步动作）。
- 所有文案走 i18n key；中文为主、英文齐全。
- 破坏性操作：`C.Modal` 二次确认，确认按钮写清后果（「永久删除」）。
- 长列表分页/截断；不要一次渲染 >200 行。
- 定时器/监听必须在 `useEffect` 清理；不要轮询快于 1 次/秒。
- 样式只用 `app.js` 里已有的 `acc-*` class 与宿主主题变量；需要新 class 时**不要改 app.js**，在自己页面里用内联 `style` 或复用现有 class。

## 3. i18n 片段骨架

```js
ACC.addI18n({
  zh: { 'nav.xxx': '××', 'xxx.title': '××', /* ... */ },
  en: { 'nav.xxx': 'XX', 'xxx.title': 'XX', /* ... */ },
})
```
- zh 与 en 的 key 集合必须**完全一致**，否则 `node scripts/build-client.mjs` 直接失败。
- key 前缀统一用模块 id；通用词用 `common.*`（已存在）。

## 4. 测试骨架

```js
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createModule from '../lib/modules/a-xxx.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

test('xxx: <行为描述>', async (t) => {
  const home = await makeTempHome(t)
  const ctx = fakeCtx({ services: { /* 用真实形状的假服务 */ } })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.registry = { list: () => [], dispatch: async () => { throw Object.assign(new Error('nope'), { code: 'not_found' }) } }
  const module = createModule(core)
  const result = await module.methods['xxx.list']({})
  assert.equal(result.total, 0)
})
```

必须覆盖：① 正常路径用真实形状数据；② 边界（空/超长/非法日期/`__proto__`）；③ 能力缺失时的降级（不返回假数据）；④ 至少一条失败路径。

## 5. 命令

```bash
node scripts/build-client.mjs     # 改了 src/client/** 必须跑；会校验 i18n key 对齐
node --test tests/<你的>.test.mjs # 只跑自己的
node --test tests/*.test.mjs      # 全量（提交前）
node scripts/verify.mjs           # 契约自检
```

## 6. 兼容性取证要求（每个模块都要写）

在本模块的**证据报告**（`/tmp/acc/module-reports/<id>.md`）里写清：

1. 你用了哪些宿主服务/方法，签名从哪里读到（`/opt/dsh-0222/node_modules/@deepseek-ai/<pkg>/src/<file>.ts:行号`）；
2. 一条真实数据的出处与对照（可以是本机只读调用输出，或从真实会话目录读到的内容）；
3. 失败路径的真实输出；
4. 能力缺失时的降级表现（测试里怎么模拟的）；
5. 你**没做**什么、为什么（例如「宿主无删除能力 → 隐藏删除」）。

等级标记：VERIFIED（实际跑过）/ SOURCE-CONFIRMED（读到源码/类型）/ INFERRED / UNKNOWN。
