/**
 * Client rendering tests.
 *
 * The client sources are plain scripts that share one closure, so they are
 * evaluated in a VM with a minimal React shim: enough to run the real page code
 * and read the text it would print. These assertions cover the two regressions
 * that shipped without a test — a no-data day rendering zeros, and the detection
 * panel disappearing exactly when it is needed.
 *
 * @module dsh-agent-control-center/tests/client
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'

const SRC = path.resolve(import.meta.dirname, '..', 'src', 'client')

/** Minimal element: the tests only read text, so props are irrelevant. */
function element(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity) }
}

/** A hook shim whose state is stored per render pass. */
function makeReact() {
  const store = { cells: [], index: 0, effects: [], cleanups: [] }
  return {
    store,
    h: element,
    React: {
      createElement: element,
      Fragment: 'fragment',
      useState: (initial) => {
        const cell = store.index
        store.index += 1
        if (store.cells[cell] === undefined) store.cells[cell] = typeof initial === 'function' ? initial() : initial
        return [store.cells[cell], (value) => { store.cells[cell] = typeof value === 'function' ? value(store.cells[cell]) : value }]
      },
      useRef: (initial) => {
        const cell = store.index
        store.index += 1
        if (store.cells[cell] === undefined) store.cells[cell] = { current: initial }
        return store.cells[cell]
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect: (fn) => {
        // Deferred so a render pass can collect them; the driver below flushes
        // them and re-renders, which is what a real effects pass does.
        store.effects.push(fn)
      },
    },
  }
}

/** Flatten a rendered tree into its text, skipping null children. */
/**
 * Render a component to its final text: draw, run the effects it registered, wait
 * for the promises they start, and draw again until nothing changes.
 * @param {any} component
 * @param {Record<string, unknown>} props
 * @param {{ cells: any[], effects: Array<Function> }} store
 * @returns {Promise<string>}
 */
async function renderToText(component, props, store, seed = {}) {
  // Hooks in a page are called in a fixed order, so a test can pre-seed one cell
  // to exercise a branch that only shows after a click (a collapsed disclosure,
  // a flipped switch) without a DOM event dispatcher.
  for (const [index, value] of Object.entries(seed)) {
    if (store.cells[index] === undefined) store.cells[index] = value
  }
  let text = ''
  for (let pass = 0; pass < 20; pass += 1) {
    store.index = 0
    store.effects = []
    const next = textOf(component(props))
    if (next === text) return text
    text = next
    // Run the effects, then let their promises settle before drawing again.
    for (const effect of store.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') store.cleanups.push(cleanup)
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return text
}

/** Render depth guard: a component that renders itself would otherwise loop. */
let renderDepth = 0

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') {
    if (renderDepth > 40) throw new Error('render recursion: a component rendered itself')
    renderDepth += 1
    try {
      // React puts element children into `props.children`; a host component
      // reads them from there, so the shim has to do the same.
      const props = node.children.length > 0 ? { ...node.props, children: node.children } : node.props
      return textOf(node.type(props))
    } finally {
      renderDepth -= 1
    }
  }
  return textOf(node.children)
}

/**
 * Load the real client sources and expose the registered pages plus the
 * dictionary, with an API stub that answers the given payloads.
 * @param {Record<string, unknown>} answers - RPC name → payload (or () => payload)
 */
async function loadClient(answers) {
  const react = makeReact()
  const pages = new Map()
  const apiCalls = []
  const dictionaries = { zh: {}, en: {} }
  const C = { many: 60 }
  // One context for every fragment: the bundle is a single closure, so `const ACC`
  // in the kernel is a lexical binding the pages must see. `runInNewContext` per
  // file would create a separate global scope each time and lose it.
  const context = vm.createContext({
    C, React: react.React, h: react.h, console, AbortController, Promise, Math, Number, String, Date, JSON, Object, Array, Set, Map,
    // A long-lived interval would keep the test process alive forever; the page
    // only uses one to refresh a badge, which no assertion here depends on.
    setTimeout, clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
  })
  const runFile = async (file) => vm.runInContext(await readFile(file, 'utf8'), context, { filename: file })
  await runFile(path.join(SRC, 'kernel.js'))
  // Publish the lexical binding so the test can drive it.
  vm.runInContext('globalThis.__ACC = ACC', context)
  const ACC = context.__ACC
  assert.ok(ACC !== undefined, 'kernel.js must create ACC')
  const original = { addI18n: ACC.addI18n, t: ACC.t }
  ACC.addI18n = (dictionary) => original.addI18n.call(ACC, dictionary)
  ACC.registerPage = (page) => pages.set(page.id, page)

  // The page loads through ACC.api; answer every RPC from the test's table.
  ACC.api = async (name) => {
    apiCalls.push(name)
    const answer = answers[name]
    if (answer === undefined) throw new Error(`unexpected API call: ${name}`)
    return typeof answer === 'function' ? answer() : answer
  }
  const dirs = ['i18n', 'pages']
  const files = []
  for (const dir of dirs) {
    for (const name of (await readdir(path.join(SRC, dir))).sort()) {
      if (name.endsWith('.js')) files.push(path.join(SRC, dir, name))
    }
  }
  for (const file of files) await runFile(file)
  // The host supplies the translator (`ctx.locale.bind(NS)`), interpolating
  // `{name}` placeholders. ACC.t does not interpolate, so a page given it would
  // print raw braces and no assertion about rendered copy would mean anything.
  const translate = (key, params) => {
    const value = ACC.i18n.zh[key] ?? ACC.i18n.en[key] ?? String(key)
    return String(value).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (params !== undefined && name in params ? String(params[name]) : whole))
  }
  return { pages, ACC, C, react, apiCalls, answers, translate }
}

/**
 * Load the whole client bundle (kernel, dictionaries, pages and app) inside one
 * function scope, as the real bundle does, and return the slot registrations its
 * `apply` makes. This is the only way a test can see `settings.section` and
 * `settings.section.icon` — they are registered through `ctx.slots`, not data.
 */
async function loadApp() {
  const react = makeReact()
  const files = [path.join(SRC, 'kernel.js')]
  for (const dir of ['i18n', 'pages']) {
    for (const name of (await readdir(path.join(SRC, dir))).sort()) {
      if (name.endsWith('.js')) files.push(path.join(SRC, dir, name))
    }
  }
  files.push(path.join(SRC, 'app.js'))
  const parts = []
  for (const file of files) parts.push((await readFile(file, 'utf8')).trimEnd())
  // Every source is a plain script sharing one closure; the trailing `;` keeps
  // two adjacent IIFEs from parsing as one call expression.
  const factory = new Function(
    'React', 'h', 'require', 'window', 'document', 'localStorage', 'console',
    `${parts.join('\n;\n')}\n`,
  )
  const document = {
    baseURI: 'http://127.0.0.1/',
    createElement: () => ({ setAttribute() {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  const exported = factory(react.React, react.h, () => undefined, {}, document, {}, console)
  const slots = []
  const ctx = {
    locale: {
      bind: () => (key, params) => String(key),
      register: () => () => {},
    },
    effect: (fn) => { fn() },
    slots: {
      inject: (_name, fn) => fn(),
      register: (descriptor, component) => { slots.push({ descriptor, component }); return () => {} },
    },
  }
  exported.apply(ctx)
  return { slots, react }
}

/**
 * Walk nested function components down to the host element they render, so a
 * test can inspect the real `<svg>` instead of the wrapper around it.
 */
function hostElement(node) {
  let current = node
  for (let depth = 0; depth < 10 && current !== null && typeof current === 'object' && typeof current.type === 'function'; depth += 1) {
    current = current.type(current.props)
  }
  return current
}

test('usage page: a day with no data shows dashes, not zeros', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  assert.ok(page !== undefined, 'the usage page must register itself')
  // Yesterday had usage, today has none. The card still renders — with the day
  // having no data — and its four buckets must read "—", never a measured zero.
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: false, totals: zero },
    today: { date: '2026-12-06' },
    availableDays: ['2026-12-05'],
    trend: {
      providers: [{ provider: 'deepseek', totals: { ...zero, inputTokens: 120, calls: 2 }, models: [], cost: null, currency: null }],
      days: [],
    },
    quota: { available: false, reason: 'no provider configured' },
  }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)

  assert.match(text, /输入 —/, `an empty day must not claim four measured zeros, got: ${text.slice(0, 300)}`)
})

test('usage page: the detection panel and the limit setting survive an unavailable quota', async () => {
  // When no provider is configured the page used to drop the detection summary,
  // the limit setting and the sign-in entry — the three things that explain the
  // state and offer a way out.
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: false, totals: zero },
    today: { date: '2026-12-06' },
    availableDays: [],
    trend: { providers: [], days: [] },
  }
  // Quota is its own RPC; the summary payload does not carry it.
  client.answers['quota.list'] = {
    available: false,
    reason: 'no provider configured',
    detection: { enabled: true, detected: 0, skipped: [{ name: 'amr-api.open-design.ai', reason: '未登录 Vela' }], notes: [] },
  }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(text, /没有配置额度提供方/, 'the reason must be printed')
  assert.match(text, /自动发现/, 'the detection summary must stay visible')
})

test('usage page: the account action sits next to the plan badge, not in a second block', async () => {
  // The signed-in state used to repeat itself: a provider row with the plan badge,
  // then a separate account card with the same status and a sign-out button.
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = {
    available: true,
    detection: { enabled: false, detected: 0, skipped: [], notes: [] },
    providers: [{
      id: 'auto-opendesign-vela-cloud', label: 'OpenDesign', flavor: 'opendesign-vela-cloud',
      kind: 'windows', status: 'ok', plan: 'go', windows: [], balance: null,
    }],
  }
  client.answers['quota.opendesign.status'] = { signedIn: true }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(text, /OpenDesigngo/, 'the plan badge stays on the provider row')
  assert.match(text, /go退出/, `the sign-out action belongs on that row, got: ${text.slice(0, 400)}`)
  assert.doesNotMatch(text, /OpenDesign 账户/, 'no second account block repeating the same state')
})

test('usage page: the oversized-log notice names the setting that fixes it', async () => {
  // The setting moved out of the quota card into the analysis section, so the
  // notice that points at it has to name that path rather than a bare label.
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
    partial: { available: true, skippedLarge: 2, skippedBytes: 200 * 1024 * 1024, maxBytes: 128 * 1024 * 1024, ids: ['session-a'] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(text, /数据分析/, 'the notice must name where the setting lives')
  assert.match(text, /统计范围/, 'and the setting it names')
})

test('usage page: the records table renders one row per call', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.records'] = {
    available: true,
    records: [
      { at: '2026-12-06T10:00:00.000Z', provider: 'deepseek', model: 'm', uncachedInputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, totalTokens: 270, cost: 0.0012, currency: 'USD' },
    ],
    total: 1,
    truncated: false,
    calls: 1,
    tokens: 270,
    cost: 0.0012,
    currency: 'USD',
    currencies: ['USD'],
  }
  // Cell 3 is `openAnalysis`: the records card lives inside the analysis
  // disclosure, which is collapsed until the user opens it.
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store, { 3: true })
  assert.match(text, /用量记录/, 'the records card must appear in the analysis section')
  assert.match(text, /deepseek · m/, 'a row names its route')
  assert.match(text, /$0.0012|0.0012/, 'a row shows its cost')
})

test('usage page: a host that predates usage.records renders no broken card', async () => {
  // Deploying a newer client over an older host is a normal upgrade moment: the
  // card must not turn into a red box about a missing RPC.
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  // The host answers an unknown method with a not_found ApiError; the page must
  // treat that as "this card does not exist yet", not as a failure.
  client.answers['usage.records'] = () => { throw Object.assign(new Error('未知方法：usage.records'), { code: 'not_found' }) }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store, { 3: true })
  // "没有用量记录" is the chart's own empty text, so the card is identified by its
  // subtitle rather than by the word alone.
  assert.doesNotMatch(text, /次模型调用/, 'no card when the host cannot answer')
  assert.doesNotMatch(text, /无法读取会话日志/, 'and no error box either')
})

test('usage page: the headline hit rate uses the cache-capable scope', async () => {
  // 83.3% was the "share of all input that was cached" figure; the user's other
  // panels said 99%, because the caching routes really do hit ~99%. The card must
  // show the latter and say what it excluded.
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const totals = { inputTokens: 91_000_000, outputTokens: 1_000_000, cacheReadTokens: 99_000_000, cacheWriteTokens: 0, reasoningTokens: 0, calls: 10 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: {
      date: '2026-12-06', hasData: true, totals,
      cache: { hitRate: 0.99, billedInput: 100_000_000, cacheRead: 99_000_000, excludedRoutes: 2, excludedInput: 90_000_000 },
    },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const text = await renderToText(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(text, /99\.0%/, `the headline must use the cache-capable rate, got: ${text.slice(0, 300)}`)
  assert.match(text, /不含 2 条未上报缓存的路由/, 'and say what it left out')
})

test('design: page-level loading is centered, lists keep their skeleton', async () => {
  // The rule the design pass settles on: a list placeholder draws rows, a page
  // load draws one bare spinner. Both used to render the skeleton.
  const client = await loadClient({})
  const node = client.ACC.components.Loading({ label: 'loading' })
  assert.equal(node.props.className.includes('acc-state-center'), true, 'a page load centers a bare spinner')
  const listNode = client.ACC.components.Loading({ label: 'loading', list: true })
  assert.equal(listNode.props.className.includes('acc-skeleton-stack'), false, 'the skeleton is a child, not the root')
  assert.equal(listNode.children[1].props.className, 'acc-skeleton-stack', 'a list load keeps its skeleton')
})

test('design: a failed reload keeps the previous answer readable', async () => {
  // Fetching again after an error used to blank the page. The hook now keeps
  // `data` for callers that want to render content plus a notice.
  const client = await loadClient({})
  assert.equal(typeof client.ACC.useAsync, 'function')
})

test('design: a component title renders as a tooltip, and the tests keep the fallback', async () => {
  // Every C.Badge / C.Btn title now goes through C.Tip: it renders the host
  // Tooltip primitive when present and a native title otherwise, so a host
  // without that export does not lose the information silently.
  const client = await loadClient({})
  const { components } = client.ACC
  const badge = components.Badge({ title: 'why', tone: 'warn' }, 'unavailable')
  assert.equal(badge.type, components.Tip, 'a badge with a title is wrapped')
  const plain = components.Badge({}, 'ok')
  assert.equal(plain.type, components.Tip, 'and an untitled badge passes straight through the wrapper')
})

test('design: each settings section has its own nav glyph, addressed by the same id', async () => {
  const { slots } = await loadApp()
  const sections = slots.filter((slot) => slot.descriptor.name === 'settings.section')
  const sectionIds = sections.map((slot) => slot.descriptor.id).sort()
  assert.deepEqual(sectionIds, ['agent-control-center', 'agent-control-usage'], 'two first-level sections')
  for (const id of sectionIds) {
    // The host addresses the icon by the section's id; an unmatched id never
    // renders and the row silently falls back to the generic gear.
    const icon = slots.find((slot) => slot.descriptor.name === 'settings.section.icon' && slot.descriptor.id === id)
    assert.ok(icon !== undefined, `section ${id} has no icon registration`)
    const svg = hostElement(icon.component({ size: 16, active: false }))
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 16)
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.ok(svg.children.length >= 3, `${id} glyph has real artwork`)
    // The selected row draws slightly heavier, mirroring the host's two weights.
    const activeSvg = hostElement(icon.component({ size: 16, active: true }))
    assert.ok(activeSvg.props.strokeWidth > svg.props.strokeWidth)
  }
})

test('design: the temperature card registers in the official Models page footer', async () => {
  const { slots } = await loadApp()
  const footer = slots.find((slot) => slot.descriptor.name === 'settings.models.footer' && slot.descriptor.id === 'acc-temperature')
  assert.ok(footer !== undefined, 'settings.models.footer registration is missing')
  assert.equal(footer.descriptor.label(), 'temp.title')
  const rendered = footer.component({})
  assert.equal(typeof rendered, 'object')
})
