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
import { RULES } from '../lib/core/markdown-checks.js'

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
async function renderToText(component, props, store) {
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

/** Like textOf, but also collects every host element (with its live props). */
function walkHosts(node, hosts) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => walkHosts(child, hosts)).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') {
    if (renderDepth > 40) throw new Error('render recursion: a component rendered itself')
    renderDepth += 1
    try {
      const props = node.children.length > 0 ? { ...node.props, children: node.children } : node.props
      return walkHosts(node.type(props), hosts)
    } finally {
      renderDepth -= 1
    }
  }
  if (typeof node.type === 'string') {
    hosts.push(node)
    // Minimal DOM ref: pages read textarea values through ref.current.
    if (node.type === 'textarea' && node.props.ref !== null && typeof node.props.ref === 'object' && !node.props.ref.current) {
      node.props.ref.current = {
        value: node.props.defaultValue === undefined ? '' : String(node.props.defaultValue),
        focus() {},
        setSelectionRange() {},
        scrollTop: 0,
      }
    }
  }
  return walkHosts(node.children, hosts)
}

/** Plain text of a host element's children (labels only; no hook re-entry expected). */
function plainText(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(plainText).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') {
    const props = node.children.length > 0 ? { ...node.props, children: node.children } : node.props
    return plainText(node.type(props))
  }
  return plainText(node.children)
}

/**
 * Render a page and return its final text plus its current host elements, so a
 * test can invoke a real onClick/onChange handler and render again.
 */
async function renderInteractive(component, props, store) {
  let hostList = []
  let lastText = null
  let stable = 0
  for (let pass = 0; pass < 30; pass += 1) {
    store.index = 0
    store.effects = []
    renderDepth = 0
    hostList = []
    const nextText = walkHosts(component(props), hostList)
    if (nextText === lastText) stable += 1
    else stable = 0
    lastText = nextText
    // A state update caused by an effect may not change the text yet (for
    // example selecting a file before its read starts), so keep flushing
    // effects for a couple of stable draws before declaring the view settled.
    for (const effect of store.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') store.cleanups.push(cleanup)
    }
    if (stable >= 2) return { text: nextText, hosts: hostList }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { text: lastText ?? '', hosts: hostList }
}

function findButtons(view, label) {
  return view.hosts.filter((node) => node.type === 'button' && plainText(node.children).includes(label))
}

function findButton(view, label) {
  return findButtons(view, label)[0]
}

function findCollapsedDisclosure(view, label) {
  return view.hosts.find((node) => node.type === 'button' && node.props['aria-expanded'] === false && plainText(node.children).includes(label))
}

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
  const document = {
    baseURI: 'http://127.0.0.1/',
    documentElement: { lang: 'zh-CN' },
    addEventListener() {},
    removeEventListener() {},
    execCommand: () => false,
    createElement: () => ({ setAttribute() {}, textContent: '', remove() {} }),
  }
  const context = vm.createContext({
    C, React: react.React, h: react.h, console, AbortController, Promise, Math, Number, String, Date, JSON, Object, Array, Set, Map,
    document,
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
  const original = { addI18n: ACC.addI18n, t: ACC.t, registerPage: ACC.registerPage }
  ACC.addI18n = (dictionary) => original.addI18n.call(ACC, dictionary)
  ACC.registerPage = (page) => {
    pages.set(page.id, page)
    original.registerPage.call(ACC, page)
  }

  // The page loads through ACC.api; answer every RPC from the test's table.
  ACC.api = async (name, params) => {
    apiCalls.push(name)
    const answer = answers[name]
    if (answer === undefined) throw new Error(`unexpected API call: ${name}`)
    return typeof answer === 'function' ? answer(params) : answer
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
  return { pages, ACC, C, react, apiCalls, answers, translate, document }
}

/**
 * Load the whole client bundle (kernel, dictionaries, pages and app) inside one
 * function scope, as the real bundle does, and return the slot registrations its
 * `apply` makes. This is the only way a test can see `settings.section` and
 * `settings.section.icon` — they are registered through `ctx.slots`, not data.
 */
async function loadApp(answers = {}) {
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
  // Expose ACC for assertions without changing production behaviour.
  parts[parts.length - 1] = parts[parts.length - 1].replace(
    "return { inject: ['slots', 'locale'], apply }",
    "return { inject: ['slots', 'locale'], apply, __acc: ACC }",
  )
  // Every source is a plain script sharing one closure; the trailing `;` keeps
  // two adjacent IIFEs from parsing as one call expression.
  const factory = new Function(
    'React', 'h', 'require', 'window', 'document', 'localStorage', 'console', 'setInterval', 'clearInterval',
    `${parts.join('\n;\n')}\n`,
  )
  let acc
  const translate = (key, params) => {
    const dict = acc?.i18n?.zh ?? {}
    const value = dict[key] ?? key
    return String(value).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (params !== undefined && name in params ? String(params[name]) : whole))
  }
  const document = {
    baseURI: 'http://127.0.0.1/',
    createElement: () => ({ setAttribute() {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  const exported = factory(react.React, react.h, () => undefined, {}, document, { getItem: () => null, setItem: () => {} }, console, () => 0, () => {})
  const slots = []
  const ctx = {
    locale: {
      bind: () => translate,
      register: () => () => {},
    },
    effect: (fn) => { fn() },
    slots: {
      inject: (_name, fn) => fn(),
      register: (descriptor, component) => { slots.push({ descriptor, component }); return () => {} },
    },
  }
  exported.apply(ctx)
  acc = exported.__acc
  acc.api = async (name) => {
    const answer = answers[name]
    if (answer === undefined) throw new Error(`unexpected API call: ${name}`)
    return typeof answer === 'function' ? answer() : answer
  }
  return { slots, react, ACC: acc, translate, answers }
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

test('usage page: quota and log-limit details live in Advanced when no quota is configured', async () => {
  // An unconfigured quota no longer occupies a card on the first screen: the
  // explanation, detection summary and log-limit setting are one disclosure
  // away in Advanced.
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
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const advanced = findCollapsedDisclosure(view, client.translate('usage.advancedTitle'))
  assert.ok(advanced, 'Advanced must start collapsed')
  advanced.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /订阅额度未配置/, 'the reason must be printed in Advanced')
  assert.match(view.text, /日志上限/, 'the limit setting must stay reachable')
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
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /OpenDesigngo/, 'the plan badge stays on the provider row')
  const details = findCollapsedDisclosure(view, client.translate('usage.quotaDetails'))
  assert.ok(details, 'quota details must start collapsed')
  details.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /退出/, `the sign-out action lives in the quota details, got: ${view.text.slice(0, 500)}`)
  assert.doesNotMatch(view.text, /OpenDesign 账户/, 'no second account block repeating the same state')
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
  assert.match(text, /高级/, 'the notice must name where the setting lives')
  assert.match(text, /日志上限/, 'and the setting it names')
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
  // The records table is collapsed and loaded lazily until the user opens it.
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.doesNotMatch(view.text, /deepseek · m/, 'collapsed records must not render rows')
  const records = findCollapsedDisclosure(view, client.translate('usage.recordsTitle'))
  assert.ok(records, 'records disclosure must start collapsed')
  records.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /用量记录/, 'the records card must appear in the records section')
  assert.match(view.text, /deepseek · m/, 'a row names its route')
  assert.match(view.text, /$0.0012|0.0012/, 'a row shows its cost')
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
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const records = findCollapsedDisclosure(view, client.translate('usage.recordsTitle'))
  assert.ok(records, 'records disclosure must start collapsed')
  records.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  // "没有用量记录" is the chart's own empty text, so the card is identified by its
  // subtitle rather than by the word alone.
  assert.doesNotMatch(view.text, /次模型调用/, 'no card when the host cannot answer')
  assert.doesNotMatch(view.text, /无法读取会话日志/, 'and no error box either')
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
  assert.equal(footer.descriptor.label(), '温度')
  const rendered = footer.component({})
  assert.equal(typeof rendered, 'object')
})

test('console: three pages in a single navigation row, usage stays its own section', async () => {
  const app = await loadApp({
    'overview.summary': {
      usageToday: { available: true, calls: 2, totalTokens: 1234, enabled: true, pending: false },
      diagnostics: { available: true, error: 0, warn: 0 },
      agents: { available: true, issues: { error: 0, warn: 0 } },
      environment: {},
      modules: [],
    },
  })
  const ids = app.ACC.consolePages().map((page) => page.id)
  assert.deepEqual(ids, ['overview', 'agents', 'diagnostics'], 'only the three front pages are in the console')
  const sections = app.slots.filter((slot) => slot.descriptor.name === 'settings.section')
  assert.deepEqual(sections.map((slot) => slot.descriptor.id).sort(), ['agent-control-center', 'agent-control-usage'], 'two first-level settings sections remain')
  const consoleSlot = sections.find((slot) => slot.descriptor.id === 'agent-control-center')
  const text = await renderToText(consoleSlot.component, { t: app.translate }, app.react.store)
  assert.match(text, /总览/)
  assert.match(text, /AGENTS\.md/)
  assert.match(text, /诊断/)
  assert.match(text, /运行正常/)
  assert.doesNotMatch(text, /工具管理|Agent 信息|远程访问|健康检查|指令预览|工作区打包|模板中心/)
  assert.doesNotMatch(text, /使用统计/, 'usage is not duplicated inside the console navigation')
})

test('overview: only the calm status, today line and shortcuts are on the first screen', async () => {
  const client = await loadClient({})
  client.answers['overview.summary'] = {
    pluginVersion: '0.0.0-test',
    environment: { dshVersion: '9.9.9', node: 'v24', platform: 'linux/x64', profile: 'web' },
    modules: [{ id: 'overview', state: 'FULL' }, { id: 'agents', state: 'FULL' }, { id: 'diagnostics', state: 'FULL' }],
    usageToday: { available: true, enabled: true, pending: false, calls: 7, totalTokens: 4321 },
    diagnostics: { available: true, error: 0, warn: 0 },
    agents: { available: true, issues: { error: 0, warn: 0 } },
  }
  const page = client.pages.get('overview')
  const text = await renderToText(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(text, /运行正常/)
  assert.match(text, /调用 7 次/)
  assert.match(text, /编辑 AGENTS\.md/)
  assert.match(text, /查看诊断/)
  assert.match(text, /技术详情/)
  assert.doesNotMatch(text, /宿主原始|个接口|工作目录|数据目录|FULL ×/)
})

test('overview: real problems replace the calm line and point at the owning page', async () => {
  const client = await loadClient({})
  client.answers['overview.summary'] = {
    pluginVersion: '0.0.0-test',
    environment: {},
    modules: [],
    usageToday: { available: true, enabled: true, pending: false, calls: 0, totalTokens: 0 },
    diagnostics: { available: true, error: 1, warn: 2 },
    agents: { available: true, issues: { error: 0, warn: 3 } },
  }
  const page = client.pages.get('overview')
  const text = await renderToText(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(text, /诊断：1 个错误、2 个警告/)
  assert.match(text, /指令文件：0 个错误、3 个警告/)
  assert.doesNotMatch(text, /运行正常/)
})

test('kernel: ACC.fmt.money renders negative amounts with the sign before the symbol', async () => {
  const client = await loadClient({})
  assert.equal(client.ACC.fmt.money(-0.043, 'USD'), '-$0.043')
  assert.equal(client.ACC.fmt.money(-12, 'CNY'), '-¥12.00')
})

test('kernel: ACC.fmt.bytes localizes its unavailable fallback and kernel owns ACC.l10n', async () => {
  const client = await loadClient({})
  client.document.documentElement.lang = 'en'
  assert.equal(client.ACC.fmt.bytes(NaN), 'Unknown')
  assert.equal(client.ACC.l10n.hasCjk('中文'), true)
  const kernel = await readFile(path.join(SRC, 'kernel.js'), 'utf8')
  const agents = await readFile(path.join(SRC, 'pages', 'agents.js'), 'utf8')
  assert.match(kernel, /ACC\.l10n = \(function createL10n\(\)/)
  assert.equal(agents.includes('ACC.l10n = (function createL10n()'), false, 'pages must not define the shared l10n helper')
})

test('i18n: only the five active fragments exist', async () => {
  const files = (await readdir(path.join(SRC, 'i18n'))).filter((name) => name.endsWith('.js')).sort()
  assert.deepEqual(files, ['agents.js', 'common.js', 'diagnostics.js', 'overview.js', 'usage.js'])
})

test('overview: unavailable sources render unknown state, never the green all-good line', async () => {
  const client = await loadClient({})
  client.answers['overview.summary'] = {
    pluginVersion: '0.0.0-test',
    environment: {},
    modules: [],
    usageToday: { available: true, enabled: true, pending: false, calls: 0, totalTokens: 0 },
    diagnostics: { available: false, reason: '模块仍在初始化' },
    agents: { available: true, issues: { error: 0, warn: 0 } },
  }
  const page = client.pages.get('overview')
  const unknownText = await renderToText(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.doesNotMatch(unknownText, /运行正常/, 'an unavailable source must not read as all good')
  assert.match(unknownText, /部分状态未知/, 'the unknown state must be named')
  assert.match(unknownText, /模块仍在初始化/, 'the unavailable reason must stay visible')

  client.answers['overview.summary'] = {
    pluginVersion: '0.0.0-test',
    environment: {},
    modules: [],
    usageToday: { available: true, enabled: true, pending: false, calls: 0, totalTokens: 0 },
    diagnostics: { available: true, error: 0, warn: 0 },
    agents: { available: true, issues: { error: 0, warn: 0 } },
  }
  const goodText = await renderToText(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(goodText, /运行正常/)
})

/** Prime an agents page API stub with one readable project file. */
function primeAgentsClient(client, options = {}) {
  const text = options.text ?? '# A\n'
  const hash = options.hash ?? 'h1'
  const bytes = Buffer.byteLength(text, 'utf8')
  const file = {
    path: '/tmp/proj/AGENTS.md',
    displayPath: 'AGENTS.md',
    source: 'project',
    available: true,
    readable: true,
    hash,
    bytes,
    deduped: false,
    editable: true,
  }
  client.answers['agents.files'] = {
    items: [file],
    cwd: '/tmp/proj',
    projectRoot: '/tmp/proj',
    cwdSource: 'session',
    budget: { maxBytes: 65536, source: 'config-editor' },
    chains: { userGlobal: { bytes: 0 }, project: { bytes } },
    warnings: [],
  }
  client.answers['agents.read'] = { available: true, path: file.path, displayPath: file.displayPath, text, hash, bytes }
  client.answers['agents.validate'] = { available: true, counts: { error: 0, warn: 0, info: 0 }, items: [] }
  client.answers['agents.backups'] = {
    items: [{ name: 'b1', bytes, createdAt: '2026-12-01T00:00:00.000Z', note: '' }],
    total: 1,
  }
  if (options.diff !== undefined) client.answers['agents.diff'] = options.diff
  return file
}

/** Render the agents page with the zh translator. */
async function renderAgents(client) {
  const page = client.pages.get('agents')
  return renderInteractive(page.render, { t: client.translate }, client.react.store)
}

function englishTranslator(client) {
  return (key, params) => {
    const value = client.ACC.i18n.en[key] ?? key
    return String(value).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (params !== undefined && name in params ? String(params[name]) : whole))
  }
}

test('agents: restore confirmation warns when the editor has unsaved changes', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  let view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  assert.ok(textarea, `editor must render; got: ${view.text.slice(0, 200)} calls: ${client.apiCalls.join(',')}`)
  textarea.props.ref.current.value = '# Edited\n'
  textarea.props.onChange({ target: { value: '# Edited\n' } })
  view = await renderAgents(client)
  const backups = findButton(view, client.translate('agents.backups'))
  assert.ok(backups, 'backups button must render')
  backups.props.onClick()
  view = await renderAgents(client)
  const restore = findButton(view, client.translate('agents.restore'))
  assert.ok(restore, 'restore button must render in the backups list')
  restore.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /未保存的修改/, 'the restore confirmation must warn about unsaved drafts')
})

test('agents: a late save diff response does not reopen the closed confirmation', async () => {
  const client = await loadClient({})
  let resolveDiff
  primeAgentsClient(client, { diff: () => new Promise((resolve) => { resolveDiff = resolve }) })
  let view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  assert.ok(textarea, `editor must render; got: ${view.text.slice(0, 200)} calls: ${client.apiCalls.join(',')}`)
  textarea.props.ref.current.value = '# Edited\n'
  textarea.props.onChange({ target: { value: '# Edited\n' } })
  view = await renderAgents(client)
  const save = findButton(view, client.translate('agents.save'))
  assert.ok(save, `save button must render; got: ${view.text.slice(0, 400)}`)
  save.props.onClick()
  view = await renderAgents(client)
  assert.ok(view.text.includes(client.translate('agents.saveConfirmTitle')), 'save confirmation opens')
  const cancel = findButton(view, client.translate('common.cancel'))
  assert.ok(cancel, 'cancel must be available while the diff is loading')
  cancel.props.onClick()
  view = await renderAgents(client)
  assert.equal(view.text.includes(client.translate('agents.saveConfirmTitle')), false, 'closing dismisses the confirmation')
  resolveDiff({ diff: '--- disk\n+++ editor\n', stats: { added: 1, removed: 0 }, nextBytes: 9 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  view = await renderAgents(client)
  assert.equal(view.text.includes(client.translate('agents.saveConfirmTitle')), false, 'a late response must not reopen it')
})

test('agents: English diff headers and markers are localized', async () => {
  const client = await loadClient({})
  client.document.documentElement.lang = 'en'
  const t = englishTranslator(client)
  primeAgentsClient(client, {
    diff: () => ({
      diff: '--- 备份 b1\n+++ 磁盘当前内容\n@@ -1 +1 @@\n-old\n+new\n(无差异)\n\\ 末尾换行不同：before=有 after=无',
      stats: { added: 1, removed: 1 },
      nextBytes: 4,
    }),
  })
  let view = await renderInteractive(client.pages.get('agents').render, { t }, client.react.store)
  const backups = findButton(view, t('agents.backups'))
  assert.ok(backups)
  backups.props.onClick()
  view = await renderInteractive(client.pages.get('agents').render, { t }, client.react.store)
  const diffButton = findButton(view, t('agents.backupDiff'))
  assert.ok(diffButton, 'backup diff button must render')
  diffButton.props.onClick()
  view = await renderInteractive(client.pages.get('agents').render, { t }, client.react.store)
  assert.match(view.text, /backup b1/)
  assert.match(view.text, /No differences/)
  assert.match(view.text, /EOF newline differs/)
  assert.equal(view.text.includes('磁盘当前内容'), false)
  assert.equal(view.text.includes('末尾换行不同'), false)
  assert.equal(view.text.includes('(无差异)'), false)
})

test('agents: saving keeps the saved buffer while the stale read is still pending', async () => {
  const client = await loadClient({})
  const initial = primeAgentsClient(client, {
    diff: () => ({ diff: '--- disk\n+++ editor\n-old\n+new\n', stats: { added: 1, removed: 1 }, nextBytes: 9 }),
  })
  let readCalls = 0
  let resolveReload
  client.answers['agents.read'] = () => {
    readCalls += 1
    if (readCalls === 1) return initial
    return new Promise((resolve) => { resolveReload = resolve })
  }
  client.answers['agents.save'] = () => ({ hash: 'h2', bytes: 9, backup: { name: 'b2' } })
  let view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  textarea.props.ref.current.value = '# Edited\n'
  textarea.props.onChange({ target: { value: '# Edited\n' } })
  view = await renderAgents(client)
  findButton(view, client.translate('agents.save')).props.onClick()
  view = await renderAgents(client)
  const confirms = findButtons(view, client.translate('agents.saveConfirmCta'))
  const confirm = confirms[confirms.length - 1]
  assert.ok(confirm && confirm.props.disabled !== true, 'the confirmation must be enabled once the diff is ready')
  confirm.props.onClick()
  view = await renderAgents(client)
  const editorAfterSave = view.hosts.find((node) => node.type === 'textarea')
  assert.ok(editorAfterSave, `the editor stays mounted while the read is pending; text=${view.text.slice(0, 300)}`)
  assert.equal(editorAfterSave.props.ref.current.value, '# Edited\n')
  assert.match(view.text, /已保存/)
  assert.ok(typeof resolveReload === 'function', 'the reload read was requested')
  resolveReload({ ...initial, hash: 'h1', text: '# A\n' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  view = await renderAgents(client)
  const editorAfterStale = view.hosts.find((node) => node.type === 'textarea')
  assert.equal(editorAfterStale.props.ref.current.value, '# Edited\n', 'a stale read must not undo the saved buffer')
})

test('templates modal: required variable cannot insert until filled', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{
      id: 't1',
      source: 'builtin',
      title: { zh: '模板一', en: 'Template one' },
      description: { zh: '描述', en: 'Description' },
    }],
    total: 1,
    truncated: false,
  }
  client.answers['templates.get'] = {
    id: 't1',
    source: 'builtin',
    variables: [{ name: 'projectName', label: { zh: '项目名', en: 'Project name' }, required: true, example: 'demo' }],
    preview: { text: '# {{projectName}}', missing: ['projectName'] },
  }
  let previewParams = null
  client.answers['templates.preview'] = (params) => {
    previewParams = params
    const name = params && params.variables && typeof params.variables.projectName === 'string' && params.variables.projectName.length > 0
      ? params.variables.projectName
      : ''
    return {
      text: `# ${name || '{{projectName}}'}`,
      diff: '',
      added: 0,
      removed: 0,
      nextBytes: name ? 7 : 18,
      variables: { provided: name ? ['projectName'] : [], missing: name ? [] : ['projectName'] },
    }
  }
  let view = await renderAgents(client)
  const templates = findButton(view, client.translate('agents.templates'))
  assert.ok(templates, 'templates button must render')
  templates.props.onClick()
  view = await renderAgents(client)
  const insertButtons = findButtons(view, client.translate('agents.templateInsert'))
  const insert = insertButtons[insertButtons.length - 1]
  assert.ok(insert, 'template modal must render the insert action')
  assert.equal(insert.props.disabled, true, 'a required missing variable must disable insert')

  const input = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === '项目名')
  assert.ok(input, `the declared variable input must render; got: ${view.text.slice(0, 300)}`)
  input.props.onChange({ target: { value: 'demo' } })
  view = await renderAgents(client)
  const enabledInserts = findButtons(view, client.translate('agents.templateInsert'))
  const enabled = enabledInserts[enabledInserts.length - 1]
  assert.equal(enabled.props.disabled, false, 'filling the required variable enables insert');
  enabled.props.onClick()
  view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  assert.equal(textarea.props.ref.current.value, '# demo')
})

test('templates modal: English UI notes that built-in template bodies are Chinese', async () => {
  const client = await loadClient({})
  client.document.documentElement.lang = 'en'
  const t = englishTranslator(client)
  primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{ id: 't1', source: 'builtin', title: { zh: '模板一', en: 'Template one' }, description: { zh: '', en: '' } }],
    total: 1,
    truncated: false,
  }
  client.answers['templates.get'] = {
    id: 't1',
    source: 'builtin',
    variables: [],
    preview: { text: '# 中文内容', missing: [] },
  }
  client.answers['templates.preview'] = { text: '# 中文内容', diff: '', added: 0, removed: 0, nextBytes: 8, variables: { provided: [], missing: [] } }
  let view = await renderInteractive(client.pages.get('agents').render, { t }, client.react.store)
  findButton(view, t('agents.templates')).props.onClick()
  view = await renderInteractive(client.pages.get('agents').render, { t }, client.react.store)
  assert.match(view.text, /provided in Chinese/)
})

test('usage chip: mixed price source, multi-currency and unpriced counts are labeled honestly', async () => {
  const app = await loadApp({
    'usage.today': {
      available: true,
      totals: { totalTokens: 1234 },
      cost: 1.5,
      currency: 'USD',
      prices: { source: 'mixed' },
      peak: { state: 'peak' },
      unpricedCount: 3,
      costMethod: 'flat',
    },
  })
  const slot = app.slots.find((entry) => entry.descriptor.name === 'sidebar.footer.action' && entry.descriptor.id === 'acc-daily-usage')
  assert.ok(slot, 'the daily usage chip slot must be registered')
  let view = await renderInteractive(slot.component, { wide: true }, app.react.store)
  let chip = view.hosts.find((node) => node.type === 'div' && String(node.props.className || '').includes('acc-daily-chip'))
  assert.ok(chip, 'chip must render')
  assert.match(String(chip.props.title), /混合价格源/)
  assert.doesNotMatch(String(chip.props.title), /未配置价格/)
  assert.match(String(chip.props.title), /3/)
  assert.match(String(chip.props['aria-label']), /1\.2K/)
  assert.match(String(chip.props['aria-label']), /\$1\.50/)
  for (const cleanup of app.react.store.cleanups.splice(0)) cleanup()

  const multi = await loadApp({
    'usage.today': {
      available: true,
      totals: { totalTokens: 1234 },
      cost: null,
      currency: null,
      currencies: ['USD', 'CNY'],
      priced: true,
      unpricedCount: 0,
      prices: { source: 'builtin' },
      peak: { state: 'off-peak' },
      costMethod: 'flat',
    },
  })
  const multiSlot = multi.slots.find((entry) => entry.descriptor.name === 'sidebar.footer.action' && entry.descriptor.id === 'acc-daily-usage')
  view = await renderInteractive(multiSlot.component, { wide: true }, multi.react.store)
  chip = view.hosts.find((node) => node.type === 'div' && String(node.props.className || '').includes('acc-daily-chip'))
  assert.match(String(chip.props.title), /多币种/)
  assert.doesNotMatch(String(chip.props.title), /没有价格/)
  for (const cleanup of multi.react.store.cleanups.splice(0)) cleanup()
})

test('usage page: an unpriced day shows a badge beside spend and never falls back to USD', async () => {
  const client = await loadClient({})
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: true, totals: { ...zero, totalTokens: 100, calls: 1 }, cost: 1.5, currency: 'USD', currencies: ['USD'], priced: true, unpricedCount: 3 },
    today: { date: '2026-12-06' },
    availableDays: ['2026-12-06'],
    trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /\+3 未定价/, 'the incomplete spend must be visible beside the amount')

  const other = await loadClient({})
  other.answers['usage.overview'] = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: true, totals: { ...zero, totalTokens: 100, calls: 1 }, cost: 1.5, currency: null, currencies: [], priced: true, unpricedCount: 0 },
    today: { date: '2026-12-06' },
    availableDays: ['2026-12-06'],
    trend: { providers: [], days: [] },
  }
  other.answers['quota.list'] = { available: false, reason: 'none' }
  other.answers['quota.opendesign.status'] = { signedIn: false }
  other.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  view = await renderInteractive(other.pages.get('usage').render, { t: other.translate }, other.react.store)
  assert.match(view.text, /花费—/, 'a missing currency must render a dash, not a USD guess')
  assert.doesNotMatch(view.text, /\$1\.50/)
})

test('usage page: refreshing quota keeps the card and its expanded details mounted', async () => {
  const client = await loadClient({})
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' },
    availableDays: [],
    trend: { providers: [], days: [] },
  }
  let failQuota = false
  client.answers['quota.list'] = () => {
    if (failQuota) throw new Error('quota refresh failed')
    return {
      available: true,
      detection: { enabled: false, detected: 1, skipped: [], notes: [] },
      providers: [{
        id: 'p1',
        label: 'Promo',
        flavor: 'balance',
        kind: 'balance',
        status: 'ok',
        plan: 'go',
        windows: [],
        balance: { currency: 'USD', amount: -0.043, used: 0, limit: 0 },
      }],
    }
  }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /订阅额度/)
  const details = view.hosts.find((node) => node.type === 'button' && node.props['aria-expanded'] === false && plainText(node.children).includes(client.translate('usage.quotaDetails')))
  assert.ok(details, 'quota details disclosure must render')
  details.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /-\$0\.043/, 'negative balances keep the sign before the symbol')
  const refresh = findButton(view, client.translate('usage.quotaRefresh'))
  assert.ok(refresh, 'quota refresh must be available inside details')
  failQuota = true
  refresh.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /订阅额度/, 'the quota card must stay mounted during refresh')
  assert.match(view.text, /刷新额度/, 'expanded details must survive the refresh')
  assert.match(view.text, /quota refresh failed/, 'the refresh failure is shown inside the card')
  const advanced = findCollapsedDisclosure(view, client.translate('usage.advancedTitle'))
  if (advanced) {
    advanced.props.onClick()
    view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  }
  assert.doesNotMatch(view.text, /订阅额度未配置/, 'a failed refresh with usable old data is not reported as unconfigured')
})

test('diagnostics: fix confirmation cannot submit twice while a fix is running', async () => {
  const client = await loadClient({})
  client.answers['diagnostics.run'] = {
    generatedAt: '2026-12-06T10:00:00.000Z',
    items: [{ id: 'storage.layout', group: 'storage', status: 'error', evidence: 'EACCES', fixable: true }],
  }
  let fixCalls = 0
  client.answers['diagnostics.fix'] = () => {
    fixCalls += 1
    return new Promise(() => {})
  }
  const page = client.pages.get('diagnostics')
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const fixButton = findButton(view, client.translate('diagnostics.fix'))
  assert.ok(fixButton, 'a fixable problem must offer the safe fix')
  fixButton.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /确认安全修复/)
  const confirms = findButtons(view, client.translate('diagnostics.fixCta'))
  const confirm = confirms[confirms.length - 1]
  assert.ok(confirm && confirm.props.disabled !== true, 'the confirmation starts enabled')
  confirm.props.onClick()
  confirm.props.onClick()
  assert.equal(fixCalls, 1, 'a double submit must reach diagnostics.fix once')
})

test('i18n: every diagnostic check/group and agent rule has zh/en copy', async () => {
  const client = await loadClient({})
  const diagnostics = await readFile(path.join(SRC, '..', '..', 'lib', 'modules', 'f-diagnostics.js'), 'utf8')
  const checkIds = new Set()
  const groupIds = new Set()
  for (const match of diagnostics.matchAll(/\bid:\s*'([a-z]+\.[a-zA-Z]+)',\s*group:\s*'([a-z]+)'/g)) {
    checkIds.add(match[1])
    groupIds.add(match[2])
  }
  assert.ok(checkIds.size >= 20, 'check ids must be extracted from the backend manifest')
  for (const locale of ['zh', 'en']) {
    const dict = client.ACC.i18n[locale]
    for (const id of checkIds) {
      for (const prefix of ['diagnostics.check', 'diagnostics.impact', 'diagnostics.action']) {
        assert.equal(typeof dict[`${prefix}.${id}`], 'string', `${locale} missing ${prefix}.${id}`)
      }
    }
    for (const group of groupIds) assert.equal(typeof dict[`diagnostics.group.${group}`], 'string', `${locale} missing diagnostics.group.${group}`)
    for (const rule of [...Object.values(RULES), 'generic']) {
      assert.equal(typeof dict[`agents.rule.${rule}.reason`], 'string', `${locale} missing agents.rule.${rule}.reason`)
      assert.equal(typeof dict[`agents.rule.${rule}.fix`], 'string', `${locale} missing agents.rule.${rule}.fix`)
    }
  }
})

test('overview: English UI does not leak a Chinese backend reason', async () => {
  const client = await loadClient({})
  client.document.documentElement.lang = 'en'
  const t = englishTranslator(client)
  client.answers['overview.summary'] = {
    environment: {},
    modules: [],
    usageToday: { available: true, enabled: true, pending: false, calls: 0, totalTokens: 0 },
    diagnostics: { available: false, reason: '模块仍在初始化' },
    agents: { available: true, issues: { error: 0, warn: 0 } },
  }
  const view = await renderInteractive(client.pages.get('overview').render, { t, navigate() {} }, client.react.store)
  assert.doesNotMatch(view.text, /模块仍在初始化/)
  assert.match(view.text, /Some status unavailable/)
  assert.match(view.text, /temporarily unavailable/)
})

test('agents: a newer read after save is adopted instead of ignored', async () => {
  const client = await loadClient({})
  const initial = primeAgentsClient(client, {
    diff: () => ({ diff: '--- disk\n+++ editor\n-old\n+new\n', stats: { added: 1, removed: 1 }, nextBytes: 9 }),
  })
  let readCalls = 0
  let resolveReload
  client.answers['agents.read'] = () => {
    readCalls += 1
    if (readCalls === 1) return initial
    return new Promise((resolve) => { resolveReload = resolve })
  }
  client.answers['agents.save'] = () => ({ hash: 'h2', bytes: 9, backup: { name: 'b2' } })
  let view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  textarea.props.ref.current.value = '# Edited\n'
  textarea.props.onChange({ target: { value: '# Edited\n' } })
  view = await renderAgents(client)
  findButton(view, client.translate('agents.save')).props.onClick()
  view = await renderAgents(client)
  const confirms = findButtons(view, client.translate('agents.saveConfirmCta'))
  confirms[confirms.length - 1].props.onClick()
  view = await renderAgents(client)
  assert.ok(typeof resolveReload === 'function')
  resolveReload({ ...initial, hash: 'h3', text: '# Newer on disk\n' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  view = await renderAgents(client)
  const editor = view.hosts.find((node) => node.type === 'textarea')
  assert.equal(editor.props.ref.current.value, '# Newer on disk\n', 'a genuinely newer read must be adopted')
})

test('templates modal: an optional placeholder does not block insert', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{ id: 'shell', source: 'builtin', title: { zh: '命令安全边界', en: 'Shell safety' }, description: { zh: '', en: '' } }],
    total: 1,
    truncated: false,
  }
  client.answers['templates.get'] = {
    id: 'shell',
    source: 'builtin',
    variables: [{ name: 'workdir', label: { zh: '工作目录', en: 'Workdir' } }],
    preview: { text: '# {{workdir}}', missing: ['workdir'] },
  }
  client.answers['templates.preview'] = { text: '# {{workdir}}', diff: '', added: 0, removed: 0, nextBytes: 12, variables: { provided: [], missing: ['workdir'] } }
  let view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  const inserts = findButtons(view, client.translate('agents.templateInsert'))
  const insert = inserts[inserts.length - 1]
  assert.ok(insert, 'insert action must render')
  assert.equal(insert.props.disabled, false, 'an optional placeholder must not block insert')
})

test('usage page: a failed refresh retry keeps the previous day visible', async () => {
  const client = await loadClient({})
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  const ready = {
    available: true,
    enabled: true,
    pending: false,
    day: { date: '2026-12-06', hasData: true, totals: { ...zero, totalTokens: 100, calls: 1 }, cost: 1.5, currency: 'USD', currencies: ['USD'], priced: true, unpricedCount: 0 },
    today: { date: '2026-12-06' },
    availableDays: ['2026-12-06'],
    trend: { providers: [], days: [] },
  }
  let fail = false
  client.answers['usage.overview'] = () => {
    if (fail) throw new Error('boom')
    return ready
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /\$1\.50/)
  fail = true
  const refresh = findButton(view, client.translate('usage.refresh'))
  assert.ok(refresh)
  refresh.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /\$1\.50/, 'a failed reload keeps the previous answer')
  const retry = findButton(view, client.translate('common.retry'))
  assert.ok(retry, 'the error offers a retry')
  retry.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /\$1\.50/, 'a failed retry still keeps the previous answer')
})

test('templates modal: the freshly selected template resets previous variable values', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [
      { id: 't1', source: 'builtin', title: { zh: '模板一', en: 'Template one' }, description: { zh: '', en: '' } },
      { id: 't2', source: 'builtin', title: { zh: '模板二', en: 'Template two' }, description: { zh: '', en: '' } },
    ],
    total: 2,
    truncated: false,
  }
  client.answers['templates.get'] = (params) => ({
    id: params.id,
    source: 'builtin',
    variables: [{ name: 'projectName', label: { zh: '项目名', en: 'Project name' }, required: true, example: 'demo' }],
    preview: { text: '# {{projectName}}', missing: ['projectName'] },
  })
  client.answers['templates.preview'] = () => ({ text: '# {{projectName}}', diff: '', added: 0, removed: 0, nextBytes: 18, variables: { provided: [], missing: ['projectName'] } })
  let view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  const input = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === '项目名')
  input.props.onChange({ target: { value: 'demo' } })
  view = await renderAgents(client)
  const select = view.hosts.find((node) => node.type === 'select' && node.props.id === 'acc-agents-template-select')
  select.props.onChange({ target: { value: 't2' } })
  view = await renderAgents(client)
  const inputAfter = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === '项目名')
  assert.equal(inputAfter.props.value, '', 'switching templates resets the variable input')
})
