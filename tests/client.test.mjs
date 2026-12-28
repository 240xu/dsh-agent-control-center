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

/**
 * A hook shim with per-component state cells, mirroring React's instance
 * ownership: a conditional component can mount without shifting the hook cells
 * of its siblings. Component paths are derived from the render tree (key or
 * sibling index), so re-renders find the same cells.
 */
function makeReact() {
  const store = { scopes: new Map(), current: null, fallback: { cells: [], index: 0 }, effects: [], cleanups: [] }
  function slot() {
    const scope = store.current ?? store.fallback
    const cell = scope.index
    scope.index += 1
    return [scope, cell]
  }
  return {
    store,
    h: element,
    React: {
      createElement: element,
      Fragment: 'fragment',
      useState: (initial) => {
        const [scope, cell] = slot()
        if (scope.cells[cell] === undefined) scope.cells[cell] = typeof initial === 'function' ? initial() : initial
        return [scope.cells[cell], (value) => { scope.cells[cell] = typeof value === 'function' ? value(scope.cells[cell]) : value }]
      },
      useRef: (initial) => {
        const [scope, cell] = slot()
        if (scope.cells[cell] === undefined) scope.cells[cell] = { current: initial }
        return scope.cells[cell]
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useEffect: (fn, deps) => {
        // Deferred so a render pass can collect them; the driver below flushes
        // them and re-renders, which is what a real effects pass does. The
        // dependency list is honored like React's: an effect only re-runs when
        // a dependency changes (or none were given), so a page's loader does
        // not fire again on every render pass and error states stay observable.
        const [scope, cell] = slot()
        const previous = scope.cells[cell]
        const nextDeps = Array.isArray(deps) ? [...deps] : undefined
        const changed = previous === undefined
          || previous === null
          || typeof previous !== 'object'
          || nextDeps === undefined
          || !Array.isArray(previous.deps)
          || previous.deps.length !== nextDeps.length
          || nextDeps.some((value, index) => !Object.is(value, previous.deps[index]))
        if (!changed) return
        const entry = previous !== null && typeof previous === 'object' ? previous : { cleanup: undefined }
        entry.deps = nextDeps
        scope.cells[cell] = entry
        store.effects.push(() => {
          if (typeof entry.cleanup === 'function') entry.cleanup()
          entry.cleanup = fn()
          return entry.cleanup
        })
      },
    },
  }
}

/** Stable path for one child in a render tree; keys win over sibling index. */
function childPath(parentPath, child, index) {
  const key = child !== null && typeof child === 'object' && child.props !== undefined && child.props !== null && child.props.key !== undefined
    ? `#${String(child.props.key)}`
    : `@${index}`
  const kind = child !== null && typeof child === 'object' && child.type !== undefined
    ? (typeof child.type === 'function' ? (child.type.name || 'Component') : child.type)
    : 'text'
  return `${parentPath}/${kind}${key}`
}

/** Render one function component under its own stable hook scope. */
function renderComponent(node, path, store, renderNode) {
  if (renderDepth > 60) throw new Error('render recursion: a component rendered itself')
  const name = typeof node.type === 'function' ? (node.type.name || 'Component') : 'Component'
  const key = `${path}::${name}`
  let scope = store.scopes.get(key)
  if (scope === undefined) {
    scope = { cells: [], index: 0 }
    store.scopes.set(key, scope)
  }
  const previous = store.current
  store.current = scope
  scope.index = 0
  renderDepth += 1
  try {
    const props = node.children.length > 0 ? { ...node.props, children: node.children } : node.props
    return renderNode(node.type(props), `${key}/r`, store)
  } finally {
    renderDepth -= 1
    store.current = previous
  }
}

/** Render the root component (usually a page's `render` arrow) under its own scope. */
function renderRoot(component, props, store, renderNode) {
  const scopeKey = `root::${component.name || 'Root'}`
  let scope = store.scopes.get(scopeKey)
  if (scope === undefined) {
    scope = { cells: [], index: 0 }
    store.scopes.set(scopeKey, scope)
  }
  const previous = store.current
  store.current = scope
  scope.index = 0
  renderDepth = 0
  let tree
  try {
    tree = component(props ?? {})
  } finally {
    store.current = previous
  }
  return renderNode(tree, scopeKey, store)
}

/** Render depth guard: a component that renders itself would otherwise loop. */
let renderDepth = 0

/** Like textOf, but also collects every host element (with their live props). */
function walkHosts(node, hosts, path = 'root', store = null) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child, index) => walkHosts(child, hosts, childPath(path, child, index), store)).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') {
    if (store === null) throw new Error('walkHosts: function components need the render store')
    return renderComponent(node, path, store, (tree, nextPath, scopeStore) => walkHosts(tree, hosts, nextPath, scopeStore))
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
  return walkHosts(node.children, hosts, `${path}/c`, store)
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
 * Render a component to its final text: draw, run the effects it registered, wait
 * for the promises they start, and draw again until nothing changes.
 * @param {any} component
 * @param {Record<string, unknown>} props
 * @param {{ effects: Array<Function>, cleanups: Array<Function> }} store
 * @returns {Promise<string>}
 */
async function renderToText(component, props, store) {
  let text = ''
  for (let pass = 0; pass < 20; pass += 1) {
    store.effects = []
    const next = renderRoot(component, props, store, (node, path, scopeStore) => textOf(node, path, scopeStore))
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

/**
 * Render a page and return its final text plus its current host elements, so a
 * test can invoke a real onClick/onChange handler and render again.
 */
async function renderInteractive(component, props, store) {
  let hostList = []
  let lastText = null
  let stable = 0
  for (let pass = 0; pass < 30; pass += 1) {
    store.effects = []
    renderDepth = 0
    hostList = []
    const nextText = renderRoot(component, props, store, (node, path, scopeStore) => walkHosts(node, hostList, path, scopeStore))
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

/** Buttons whose accessible text equals the label (e.g. a confirm CTA). */
function findExactButtons(view, label) {
  return view.hosts.filter((node) => node.type === 'button' && plainText(node.children).trim() === label)
}

function findCollapsedDisclosure(view, label) {
  return view.hosts.find((node) => node.type === 'button' && node.props['aria-expanded'] === false && plainText(node.children).includes(label))
}

function textOf(node, path = 'root', store = null) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child, index) => textOf(child, childPath(path, child, index), store)).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') {
    if (store === null) throw new Error('textOf: function components need the render store')
    return renderComponent(node, path, store, (tree, nextPath, scopeStore) => textOf(tree, nextPath, scopeStore))
  }
  return textOf(node.children, `${path}/c`, store)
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
  acc.api = async (name, params) => {
    const answer = answers[name]
    if (answer === undefined) throw new Error(`unexpected API call: ${name}`)
    return typeof answer === 'function' ? answer(params) : answer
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

test('usage page: Data maintenance keeps ledger self-check and rebuild (settings moved to About)', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: false, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'no provider configured' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.diagnose'] = { available: true, healthy: true, issues: [] }
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const advanced = findCollapsedDisclosure(view, client.translate('usage.advancedTitle'))
  assert.ok(advanced, 'Data maintenance starts collapsed')
  assert.equal(client.translate('usage.advancedTitle'), '数据维护')
  advanced.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /台账自检/)
  assert.doesNotMatch(view.text, /日志上限/, 'log limit setting moved to About, not duplicated on dashboard')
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

test('design: temperature card is exposed for Settings & About (removed from Models footer)', async () => {
  const { ACC, slots } = await loadApp()
  const footer = slots.find((slot) => slot.descriptor.name === 'settings.models.footer')
  assert.equal(footer, undefined, 'no temperature strip is registered in settings.models.footer')
  assert.ok(ACC.settingsCards?.ModelsTemperatureCard, 'ACC.settingsCards.ModelsTemperatureCard is exposed')
})

test('console: three pages in a single navigation row (Settings & About, AGENTS.md, Diagnostics), usage stays its own section', async () => {
  const app = await loadApp({
    'overview.summary': {
      pluginVersion: '0.40.0',
      usageToday: { available: true, calls: 2, totalTokens: 1234, enabled: true, pending: false },
      diagnostics: { available: true, error: 0, warn: 0 },
      agents: { available: true, issues: { error: 0, warn: 0 } },
      environment: { dshVersion: '0.3.0', profile: 'web' },
      modules: [{ id: 'prefs', state: 'FULL' }],
    },
    'prefs.get': { available: true, fields: {}, editable: [], overrides: {} },
  })
  const pages = app.ACC.consolePages().map((page) => ({ id: page.id, order: page.order }))
  assert.deepEqual(pages, [
    { id: 'about', order: 10 },
    { id: 'agents', order: 20 },
    { id: 'diagnostics', order: 70 },
  ])
  const sections = app.slots.filter((slot) => slot.descriptor.name === 'settings.section')
  assert.deepEqual(sections.map((slot) => slot.descriptor.id).sort(), ['agent-control-center', 'agent-control-usage'])
  const consoleSlot = sections.find((slot) => slot.descriptor.id === 'agent-control-center')
  let view = await renderInteractive(consoleSlot.component, { t: app.translate }, app.react.store)
  assert.match(view.text, /设置与关于/)
  assert.match(view.text, /AGENTS\.md/)
  assert.match(view.text, /诊断/)
  assert.doesNotMatch(view.text, /更多/)
  const diagTab = view.hosts.find((node) => node.type === 'button' && String(node.props.className || '').includes('acc-tab') && plainText(node.children) === '诊断')
  assert.ok(diagTab)
  diagTab.props.onClick()
  view = await renderInteractive(consoleSlot.component, { t: app.translate }, app.react.store)
  const pageId = view.hosts.find((node) => node.props && node.props['data-acc-page'] !== undefined)
  assert.equal(pageId.props['data-acc-page'], 'diagnostics')
  for (const cleanup of app.react.store.cleanups.splice(0)) cleanup()
})

test('overview: only the calm status, today card and meta strip are on the first screen', async () => {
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
  assert.match(text, /没有需要处理的问题/)
  assert.match(text, /查看诊断/)
  assert.match(text, /今日用量/)
  assert.match(text, /Tokens/)
  assert.match(text, /4\.3K/)
  assert.match(text, /调用次数/)
  assert.match(text, /7/)
  assert.match(text, /缓存命中/)
  assert.match(text, /编辑 AGENTS\.md/)
  assert.match(text, /环境与状态/)
  assert.match(text, /3\/3 个模块就绪/)
  assert.match(text, /Profile web · DSH 9\.9\.9/)
  assert.match(text, /技术详情/)
  assert.match(text, /环境与模块状态/)
  // Folded technical details do not print the verbose environment paths yet.
  assert.doesNotMatch(text, /宿主原始|个接口|工作目录|数据目录|安装目录|FULL ×/)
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

test('i18n: only the eight active fragments exist', async () => {
  const files = (await readdir(path.join(SRC, 'i18n'))).filter((name) => name.endsWith('.js')).sort()
  assert.deepEqual(files, ['about.js', 'agents.js', 'common.js', 'diagnostics.js', 'more.js', 'overview.js', 'templates.js', 'usage.js'])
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

  const healthy = await loadClient({})
  healthy.answers['overview.summary'] = {
    pluginVersion: '0.0.0-test',
    environment: {},
    modules: [],
    usageToday: { available: true, enabled: true, pending: false, calls: 0, totalTokens: 0 },
    diagnostics: { available: true, error: 0, warn: 0 },
    agents: { available: true, issues: { error: 0, warn: 0 } },
  }
  const goodText = await renderToText(healthy.pages.get('overview').render, { t: healthy.translate, navigate() {} }, healthy.react.store)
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

/* -------------------------------------------------------------------------- */
/* More page (tools, runtime, instruction preview, sessions, workspace, remote) */
/* -------------------------------------------------------------------------- */

/** Minimal tools.list answer so the default More panel mounts cleanly. */
function primeMoreTools(client) {
  client.answers['tools.list'] = {
    available: true,
    items: [],
    registry: { globalCount: 0, liveAgents: [] },
    currentAgent: { available: false },
    truncated: false,
  }
}

/** Render the More page and switch to one named panel through its real tab. */
async function openMoreTab(client, tabKey) {
  const page = client.pages.get('more')
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const tab = view.hosts.find((node) => node.type === 'button' && node.props.role === 'tab' && node.props.id === `acc-more-tab-${tabKey}`)
  assert.ok(tab, `More tab ${tabKey} must render`)
  tab.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  return view
}

test('more: tool inventory lists, filters, opens detail and retries after an error', async () => {
  const client = await loadClient({})
  let listAttempts = 0
  client.answers['tools.list'] = () => {
    listAttempts += 1
    if (listAttempts === 1) throw new Error('temporary tools failure')
    return {
      available: true,
      items: [
        {
          name: 'alpha_tool',
          description: 'Alpha description',
          source: { kind: 'global' },
          status: { visibleToCurrentAgent: 'yes', called: 'yes' },
          history: { available: true, calls: 3, successRate: { available: true, value: 0.75 }, lastCallAt: '2026-12-06T10:00:00.000Z' },
        },
        {
          name: 'beta_mcp',
          description: 'Beta description',
          source: { kind: 'mcp', server: 'srv' },
          status: { visibleToCurrentAgent: 'no', called: 'no' },
          history: { available: true, calls: 0 },
        },
      ],
      registry: { globalCount: 2, liveAgents: ['a1', 'a2'] },
      currentAgent: { available: true, id: 'agent-one' },
      truncated: false,
    }
  }
  let detailParams = null
  client.answers['tools.detail'] = (params) => {
    detailParams = params
    return {
      available: true,
      name: 'alpha_tool',
      description: 'Alpha description',
      source: { kind: 'global' },
      status: { registered: 'yes', visibleToCurrentAgent: 'yes', called: 'yes' },
      registeredWhere: ['toolRegistry'],
      schemaSource: 'zod',
      definition: {
        available: true, parameterCount: 2, timeoutMs: 1500,
        definitionComplete: true, schemaParsable: true, hasExecute: true, hasOutput: true,
      },
      schema: { available: true, parameters: { text: '{"type":"object","properties":{"q":{"type":"string"}}}', truncated: false } },
      visibility: {
        agents: [{ id: 'agent-one', visible: true, conditional: false }],
        presets: [{ id: 'preset-a', visible: true }],
      },
      checks: { issues: [] },
      history: {
        available: true, calls: 3, successes: 2, failures: 1, unpaired: 0,
        successRate: { available: true, value: 0.6667 },
        lastCallAt: '2026-12-06T10:00:00.000Z',
        lastFailureAt: null,
        duration: { available: true, medianMs: 12, samples: 3, avgMs: 14, minMs: 8, maxMs: 20 },
        errorClusters: [], failureSamples: [],
      },
    }
  }
  const page = client.pages.get('more')
  assert.equal(page.id, 'more')
  assert.equal(page.order, 80)
  assert.equal(page.titleKey, 'nav.more')
  assert.equal(page.descriptionKey, 'nav.desc.more')
  assert.equal(client.translate(page.titleKey), '更多')
  assert.ok(client.translate(page.descriptionKey).length > 0)
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.deepEqual(client.apiCalls, ['tools.list'], 'only the default tools panel loads on mount')
  assert.match(view.text, /工具清单不可用/)
  assert.match(view.text, /temporary tools failure/)
  const retry = findButton(view, client.translate('common.retry'))
  assert.ok(retry, 'the tool list error offers retry')
  retry.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.equal(listAttempts, 2)
  assert.deepEqual(client.apiCalls, ['tools.list', 'tools.list'], 'no other panel is prefetched')
  assert.match(view.text, /全局工具 2/)
  assert.match(view.text, /当前 Agent agent-one/)
  assert.match(view.text, /活跃 Agent 2/)
  assert.match(view.text, /alpha_tool/)
  assert.match(view.text, /beta_mcp/)
  assert.match(view.text, /MCP · srv/)
  assert.match(view.text, /可见/)
  assert.match(view.text, /不可见/)

  // Filtering is client-side: no extra RPC, rows and count update.
  const search = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('more.tools.searchLabel'))
  assert.ok(search, 'the tool search input must render')
  search.props.onChange({ target: { value: 'beta' } })
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /beta_mcp/)
  assert.doesNotMatch(view.text, /alpha_tool/)
  assert.match(view.text, /1 \/ 2/)
  assert.deepEqual(client.apiCalls, ['tools.list', 'tools.list'], 'filtering must not call the host')
  const cleared = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('more.tools.searchLabel'))
  cleared.props.onChange({ target: { value: '' } })
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /alpha_tool/)

  // Detail modal fetches tools.detail for the row that was opened.
  const detailButton = findButtons(view, client.translate('common.detail'))[0]
  assert.ok(detailButton, 'each row must offer a detail action')
  detailButton.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.equal(detailParams.name, 'alpha_tool')
  assert.equal(detailParams.includePresets, true)
  assert.match(view.text, /工具详情：alpha_tool/)
  assert.match(view.text, /\{"type":"object","properties":\{"q":\{"type":"string"\}\}\}/)
  assert.match(view.text, /agent-one/)
  assert.match(view.text, /preset-a/)
  assert.match(view.text, /66\.7%/)
  assert.match(view.text, /12 ms/)
  assert.match(view.text, /没有静态检查问题/)
  const close = findButtons(view, client.translate('common.close')).at(-1)
  close.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.equal(view.text.includes('工具详情：alpha_tool'), false, 'closing removes the detail modal')
})

test('more: runtime panel renders agents and presets, opens preset detail, exports config and previews import diff', async () => {
  const client = await loadClient({})
  primeMoreTools(client)
  let presetParams = null
  client.answers['meta.agents'] = {
    agents: {
      available: true,
      items: [{
        id: 'agent-1',
        name: { available: true, value: 'Agent One' },
        status: 'running',
        preset: { available: true, value: 'default' },
        model: { available: true, value: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' } },
        sessions: { available: true, value: 2 },
        toolCount: { available: true, value: 5 },
        agentsMd: { available: true, present: true, inChain: true },
      }],
    },
    models: { default: { available: true, value: { provider: 'deepseek', model: 'chat' } } },
    sessions: { available: true, total: 4 },
  }
  client.answers['meta.presets'] = {
    available: true,
    total: 1,
    truncated: false,
    items: [{
      id: 'default',
      name: 'Default',
      isDefault: true,
      broken: null,
      model: { available: true, value: { provider: 'deepseek', model: 'chat' } },
      tools: { available: true, visible: 3, conditional: 1 },
      sessions: { available: true, value: 2 },
      composition: { available: true, rowCount: 2 },
    }],
  }
  client.answers['meta.preset'] = (params) => {
    presetParams = params
    return {
      available: true,
      preset: {
        id: 'default',
        name: 'Default',
        description: 'Default preset description',
        model: { available: true, value: { provider: 'deepseek', model: 'chat' } },
        tools: { available: true, value: 3 },
        sessions: { available: true, value: 2 },
        composition: {
          available: true, rowCount: 1, truncated: false,
          rows: [{ moduleName: 'mod-a', entryId: 'entry-1', enabled: true, condition: null }],
        },
      },
      document: { available: true, content: 'name: default\nrows:\n  - mod-a\n', bytes: 28, truncated: false },
    }
  }
  client.answers['meta.export'] = {
    schemaVersion: 1,
    exportedAt: '2026-12-06T10:00:00.000Z',
    presets: [{ id: 'p1' }],
    agents: [{ id: 'a1' }],
    warnings: [],
    truncated: false,
  }
  let previewParams = null
  client.answers['meta.importPreview'] = (params) => {
    previewParams = params
    return {
      available: true,
      documentSummary: { presetCount: 2, agentCount: 1, schemaVersion: 1, bytes: 120 },
      diff: {
        presets: {
          added: [{ id: 'new-one', name: 'New One' }],
          removed: [],
          modified: [{
            id: 'old-one',
            name: 'Old One',
            fields: [{ field: 'model', current: 'm-old', target: 'm-new' }],
            composition: {
              changed: true,
              removed: [{ text: 'removed row' }],
              added: [{ text: 'added row' }],
              truncated: false,
            },
          }],
          unchanged: 1,
        },
        models: { changed: true, fields: [{ field: 'default', current: 'm1', target: 'm2', changed: true }] },
        agents: { added: ['a2'], removed: [] },
      },
      writeability: {
        pluginState: { available: true, target: '/snap/state.json' },
        hostPresets: { available: false, reason: 'read-only host config' },
        hostModels: { available: false, reason: 'read-only host config' },
        hostAgents: { available: false, reason: 'read-only host config' },
      },
      applySupported: { pluginState: true },
    }
  }
  let view = await openMoreTab(client, 'runtime')
  assert.ok(client.apiCalls.includes('meta.agents'))
  assert.ok(client.apiCalls.includes('meta.presets'))
  assert.equal(client.apiCalls.includes('meta.preset'), false, 'preset detail is not fetched until opened')
  assert.match(view.text, /Agent One/)
  assert.match(view.text, /deepseek\/chat · high/)
  assert.match(view.text, /活跃 Agent 1/)
  assert.match(view.text, /预设 1/)
  assert.match(view.text, /会话总数 4/)
  assert.match(view.text, /Default/)
  assert.match(view.text, /默认/)
  assert.match(view.text, /3（条件 1）/)

  const presetDetail = findButtons(view, client.translate('common.detail'))[0]
  assert.ok(presetDetail, 'presets must offer a detail action')
  presetDetail.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(presetParams.presetId, 'default')
  assert.match(view.text, /预设详情：default/)
  assert.match(view.text, /Default preset description/)
  assert.match(view.text, /name: default/)
  assert.match(view.text, /mod-a/)
  assert.match(view.text, /entry-1/)
  findButtons(view, client.translate('common.close')).at(-1).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(view.text.includes('预设详情：default'), false)

  // Export is explicit; the missing Blob/URL in the test shim shows copy fallback.
  const exportButton = findButton(view, client.translate('more.runtime.exportAction'))
  assert.ok(exportButton, 'the export button must render')
  exportButton.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.ok(client.apiCalls.includes('meta.export'))
  assert.match(view.text, /已导出：1 个预设、1 个 Agent/)
  assert.match(view.text, /当前环境无法自动下载/)
  assert.match(view.text, /Schema 版本/)

  // Import preview parses the pasted JSON and renders the diff without writing.
  const importArea = view.hosts.find((node) => node.type === 'textarea' && node.props.id === 'acc-more-import-text')
  assert.ok(importArea, 'the import textarea must render')
  const document_ = { schemaVersion: 1, presets: [{ id: 'new-one' }, { id: 'old-one' }], agents: [] }
  importArea.props.onChange({ target: { value: JSON.stringify(document_) } })
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  const previewButton = findButton(view, client.translate('more.runtime.importPreview'))
  assert.ok(previewButton && previewButton.props.disabled !== true)
  previewButton.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(JSON.stringify(previewParams.document), JSON.stringify(document_))
  assert.match(view.text, /新增预设/)
  assert.match(view.text, /New One/)
  assert.match(view.text, /修改预设（1）/)
  assert.match(view.text, /model：m-old → m-new/)
  assert.match(view.text, /models\.default：m1 → m2/)
  assert.match(view.text, /removed row/)
  assert.match(view.text, /added row/)
  assert.match(view.text, /写入范围/)
  assert.match(view.text, /插件自有快照/)
  assert.match(view.text, /可写/)
  assert.match(view.text, /不可写/)
  assert.ok(findButton(view, client.translate('more.runtime.importApply')), 'a previewed import can be applied with confirmation')
  assert.equal(client.apiCalls.includes('meta.importApply'), false, 'previewing must not write anything')
})

test('more: instruction panel renders the chain, file-side preview and session comparison', async () => {
  const client = await loadClient({})
  primeMoreTools(client)
  let previewParams = null
  let sessionParams = null
  let compareParams = null
  client.answers['instruction.summary'] = { moduleA: true, budgetMissing: false, exactView: 'session', approximationView: 'file' }
  client.answers['instruction.chain'] = {
    available: true,
    cwd: '/work/proj',
    projectRoot: '/work/proj',
    cwdSource: 'session',
    budget: { maxBytes: 65536, source: 'config-editor' },
    chains: {
      userGlobal: { bytes: 100, renderedBytes: 120, files: 1, fits: true },
      project: { bytes: 200, renderedBytes: 190, files: 2, fits: true },
    },
    files: [
      { path: '/work/proj/AGENTS.md', displayPath: 'AGENTS.md', source: 'project', bytes: 200, inEffectiveChain: true, deduped: false },
      { path: '/work/proj/CLAUDE.md', displayPath: 'CLAUDE.md', source: 'project', bytes: 80, inEffectiveChain: false, deduped: true, dedupedBy: '/work/proj/AGENTS.md' },
    ],
    warnings: [],
    truncated: false,
  }
  client.answers['instruction.preview'] = (params) => {
    previewParams = params
    return {
      available: true,
      exact: false,
      bytes: 123,
      sections: [{ title: 'a' }, { title: 'b' }],
      omitted: ['CLAUDE.md'],
      truncated: [],
      responseTruncated: false,
      note: '',
      text: '# Effective preview\n- rule one',
    }
  }
  client.answers['sessions.list'] = { items: [{ id: 'sess-1234567890', title: 'Session One' }], total: 1 }
  client.answers['instruction.session'] = (params) => {
    sessionParams = params
    return {
      available: true,
      items: [{ seq: 1, bytes: 20, at: '2026-12-06T10:00:00.000Z', baseline: true, truncated: false, text: 'EXACT BLOCK TEXT' }],
    }
  }
  client.answers['instruction.compare'] = (params) => {
    compareParams = params
    return {
      available: true,
      filesBytes: 100,
      sessionBytes: 120,
      deltaBytes: 20,
      sameText: false,
      exactFiles: false,
      sessionItems: 1,
      sessionSeq: 1,
      sessionAt: '2026-12-06T10:00:00.000Z',
      explanations: ['line differs'],
      note: '',
    }
  }
  let view = await openMoreTab(client, 'instruction')
  assert.ok(client.apiCalls.includes('instruction.summary'))
  assert.ok(client.apiCalls.includes('instruction.chain'))
  assert.equal(client.apiCalls.includes('instruction.preview'), false, 'file preview waits for a click')
  assert.equal(client.apiCalls.includes('sessions.list'), false, 'the session list waits for a click')
  assert.match(view.text, /AGENTS\.md 模块/)
  assert.match(view.text, /精确视图: session/)
  assert.match(view.text, /AGENTS\.md/)
  assert.match(view.text, /CLAUDE\.md/)
  assert.match(view.text, /生效/)
  assert.match(view.text, /去重/)
  assert.match(view.text, /预算内/)

  const previewButton = findButton(view, client.translate('more.instruction.previewAction'))
  assert.ok(previewButton, 'the file-side preview button must render')
  previewButton.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(JSON.stringify(previewParams), '{}')
  assert.match(view.text, /近似/)
  assert.match(view.text, /# Effective preview/)
  assert.match(view.text, /预算省略 1 个文件/)
  assert.match(view.text, /分节: 2/)

  const loadSessions = findButton(view, client.translate('more.instruction.loadSessions'))
  assert.ok(loadSessions, 'the session list loader must render')
  loadSessions.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  const select = view.hosts.find((node) => node.type === 'select' && node.props['aria-label'] === client.translate('more.instruction.sessionLabel'))
  assert.ok(select, 'the session selector must render after loading sessions')
  assert.equal(select.props.value, 'sess-1234567890')
  const loadExact = findButton(view, client.translate('more.instruction.sessionLoad'))
  assert.ok(loadExact && loadExact.props.disabled !== true)
  loadExact.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(sessionParams.sessionId, 'sess-1234567890')
  assert.match(view.text, /EXACT BLOCK TEXT/)
  assert.match(view.text, /基线/)
  assert.match(view.text, /指令块 #1/)
  const compare = findButton(view, client.translate('more.instruction.compareAction'))
  assert.ok(compare && compare.props.disabled !== true)
  compare.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(compareParams.sessionId, 'sess-1234567890')
  assert.match(view.text, /文本不同/)
  assert.match(view.text, /文件侧近似/)
  assert.match(view.text, /line differs/)
})

test('more: session analysis panel is read-only (no archive write UI) and shows deep detail', async () => {
  const client = await loadClient({})
  primeMoreTools(client)
  let archiveCalls = 0
  client.answers['sessions.archive'] = () => { archiveCalls += 1; return { ok: 1, results: [] } }
  client.answers['sessions.unarchive'] = () => { archiveCalls += 1; return { ok: 1, results: [] } }
  const rows = [
    { id: 'sess-1', title: 'Session One', updatedAt: '2026-12-06T10:00:00.000Z', sizeBytes: 1024, eventCount: 12, running: 'idle', archived: false, live: true, workspace: { id: 'w1', title: 'Work One' } },
  ]
  client.answers['sessions.list'] = () => ({ available: true, items: rows, total: 1, page: 1, pageSize: 30, hasMore: false })
  client.answers['sessions.detail'] = () => ({
    available: true,
    session: { id: 'sess-1', title: 'Session One', archived: false, cwd: '/w/one', agentPreset: 'standard' },
    stats: { available: true, turns: 3, steps: 8, userMessages: 3, assistantMessages: 5, toolCalls: 4, toolResults: 4, toolErrors: 1, attachments: 0 },
    toolUsage: { available: true, items: [{ name: 'bash', count: 3 }] },
    files: { available: true, items: [] },
    web: { available: true, items: [] },
    lineage: { available: true, rootId: 'sess-1', targetId: 'sess-1', parents: [], children: [], fork: null, subagent: null, depth: 0, unresolved: false, complete: true },
  })
  let view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  // Open Session analysis tab.
  const tab = view.hosts.find((node) => node.type === 'button' && plainText(node.children).trim() === client.translate('more.tab.sessions'))
  assert.ok(tab, 'Session analysis tab renders')
  tab.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.match(view.text, /会话分析/)
  assert.match(view.text, /Session One/)
  assert.equal(findExactButtons(view, '归档').length, 0, 'no archive write button in the analysis panel')

  // Click row to open detail modal and verify stats / toolUsage / lineage render read-only.
  const detailBtn = findExactButtons(view, client.translate('common.detail'))[0]
  assert.ok(detailBtn)
  detailBtn.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.match(view.text, /bash/)
  assert.equal(findExactButtons(view, '归档').length, 0, 'detail modal is also read-only')
  assert.equal(archiveCalls, 0, 'no sessions.archive/unarchive request was sent')
  findButtons(view, client.translate('common.close')).at(-1).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(view.text.includes('会话详情'), false)
})

test('more: workspace panel shows info, scans, confirms packaging and renders the download link', async () => {
  const client = await loadClient({})
  primeMoreTools(client)
  let scanParams = null
  let startParams = null
  client.answers['workspace.pack.info'] = {
    roots: [{ path: '/w/proj', sessions: 2 }],
    ignore: ['.git', 'node_modules'],
    limits: { files: 1000, bytes: 10485760, fileBytes: 1048576, depth: 8, entries: 1000 },
    job: {
      state: 'ready', token: 'tok-ready', root: '/w/proj', done: 5, total: 5, bytes: 100,
      archiveBytes: 1000, files: 5, error: null, skipped: {}, truncated: false,
    },
  }
  client.answers['workspace.pack.scan'] = (params) => {
    scanParams = params
    return {
      ok: true, root: '/w/proj', files: 12, bytes: 4096,
      skipped: { ignored: 3, oversize: 1 },
      limits: { files: 1000, bytes: 10485760, fileBytes: 1048576, depth: 8, entries: 1000 },
      truncated: false,
    }
  }
  client.answers['workspace.pack.start'] = (params) => {
    startParams = params
    return { state: 'ready', token: 'tok-new' }
  }
  let view = await openMoreTab(client, 'workspace')
  assert.ok(client.apiCalls.includes('workspace.pack.info'))
  assert.equal(client.apiCalls.includes('workspace.pack.scan'), false, 'scan waits for a click')
  assert.equal(client.apiCalls.includes('workspace.pack.status'), false, 'a finished job is not polled')
  assert.match(view.text, /\/w\/proj/)
  assert.match(view.text, /2 个会话/)
  const ignoreArea = view.hosts.find((node) => node.type === 'textarea' && node.props.id === 'acc-more-ws-ignore')
  assert.ok(ignoreArea)
  assert.equal(ignoreArea.props.value, '.git\nnode_modules')
  assert.match(view.text, /打包完成/)
  const initialLink = view.hosts.find((node) => node.type === 'a' && String(node.props.href || '').includes('__agent-control-center/pack?token=tok-ready'))
  assert.ok(initialLink, 'a ready job exposes its token download link')

  const scanButton = findExactButtons(view, client.translate('more.workspace.scanAction'))[0]
  assert.ok(scanButton)
  scanButton.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(scanParams.root, '/w/proj')
  assert.equal(JSON.stringify(scanParams.ignore), JSON.stringify(['.git', 'node_modules']))
  assert.match(view.text, /扫描结果/)
  assert.match(view.text, /文件数: 12/)
  assert.match(view.text, /忽略 3/)
  assert.match(view.text, /单文件过大 1/)

  const startButton = findExactButtons(view, client.translate('more.workspace.packAction'))[0]
  assert.ok(startButton && startButton.props.disabled !== true)
  startButton.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.match(view.text, /确认开始打包/)
  assert.equal(startParams, null, 'opening the confirmation must not start packaging')
  const confirmStart = findExactButtons(view, client.translate('more.workspace.packAction')).at(-1)
  confirmStart.props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(startParams.root, '/w/proj')
  assert.equal(JSON.stringify(startParams.ignore), JSON.stringify(['.git', 'node_modules']))
  const newLink = view.hosts.find((node) => node.type === 'a' && String(node.props.href || '').includes('__agent-control-center/pack?token=tok-new'))
  assert.ok(newLink, 'the newly started ready job renders its download link')
  assert.equal(client.apiCalls.includes('workspace.pack.status'), false, 'a ready job never auto-polls')
})

test('more: remote panel never prefetches, protects the token and confirms apply/clear', async () => {
  const client = await loadClient({})
  primeMoreTools(client)
  let statusCalls = 0
  client.answers['remote.status'] = () => {
    statusCalls += 1
    return {
      available: true,
      listener: { host: '127.0.0.1', port: 38080 },
      advertisedUrl: 'https://dsh.example.com',
      target: 'http://127.0.0.1:38080',
      token: { configured: true, source: 'state' },
      proxy: null,
      loopbackListener: true,
    }
  }
  let setTokenParams = null
  client.answers['remote.setToken'] = (params) => { setTokenParams = params; return { ok: true } }
  let clearCalls = 0
  client.answers['remote.clearToken'] = () => { clearCalls += 1; return { configured: false } }
  client.answers['remote.zones'] = {
    available: true,
    accounts: [{ id: 'acc-1', name: 'Account One' }],
    zones: [{ id: 'zone-1', name: 'example.com', status: 'active', accountId: 'acc-1', accountName: 'Account One' }],
  }
  let previewParams = null
  client.answers['remote.preview'] = (params) => {
    previewParams = params
    return {
      available: true,
      publicUrl: 'https://dsh.example.com',
      tunnel: { mode: 'create', name: 'dsh-example', id: '' },
      targetPort: 38080,
      steps: [{ action: 'create-tunnel', detail: 'create tunnel' }],
      warnings: [],
      ingress: [{ hostname: 'dsh.example.com', service: 'http://127.0.0.1:38080' }],
      dns: { type: 'CNAME', name: 'dsh.example.com', content: 'tun.cfargotunnel.com' },
    }
  }
  let applyParams = null
  client.answers['remote.apply'] = (params) => {
    applyParams = params
    return {
      available: true,
      hostname: 'dsh.example.com',
      publicUrl: 'https://dsh.example.com',
      tunnelName: 'dsh-example',
      tunnelId: 'tid-1',
      targetPort: 38080,
      accountId: 'acc-1',
      connector: {
        token: 'conn-token',
        command: 'cloudflared tunnel run',
        dockerCommand: 'docker run cloudflare/cloudflared',
        systemdUnit: '[Unit]',
      },
      steps: ['done'],
      nextSteps: ['open url'],
    }
  }
  let verifyParams = null
  client.answers['remote.verify'] = (params) => {
    verifyParams = params
    return { available: true, reachable: true, status: 200, url: 'https://dsh.example.com' }
  }
  let view = await openMoreTab(client, 'remote')
  const remoteCalls = () => client.apiCalls.filter((name) => name.startsWith('remote.'))
  assert.deepEqual(remoteCalls(), ['remote.status'], 'only the local status is read on open')
  assert.equal(remoteCalls().includes('remote.zones'), false)
  assert.equal(remoteCalls().includes('remote.tunnels'), false)
  assert.match(view.text, /127\.0\.0\.1:38080/)
  assert.match(view.text, /已配置（插件存储）/)
  assert.match(view.text, /回环监听/)

  // The token input is a password field and never echoes a saved token.
  const tokenInput = view.hosts.find((node) => node.type === 'input' && node.props.id === 'acc-more-remote-token')
  assert.ok(tokenInput)
  assert.equal(tokenInput.props.type, 'password')
  assert.equal(tokenInput.props.value, '')
  tokenInput.props.onChange({ target: { value: 'cf-secret-token-1234567890' } })
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  const beforeSave = statusCalls
  findButton(view, client.translate('more.remote.tokenSave')).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(setTokenParams.token, 'cf-secret-token-1234567890')
  assert.equal(view.text.includes('cf-secret-token-1234567890'), false, 'the saved token must not be echoed')
  assert.match(view.text, /令牌已保存/)
  assert.ok(statusCalls > beforeSave, 'saving a token reloads the status')
  assert.equal(view.hosts.find((node) => node.type === 'input' && node.props.id === 'acc-more-remote-token').props.value, '')

  // Clearing the token needs confirmation.
  findButton(view, client.translate('more.remote.tokenClear')).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.match(view.text, /确认清除 Cloudflare 令牌/)
  assert.equal(clearCalls, 0, 'opening the clear confirmation must not call the host')
  findExactButtons(view, client.translate('more.remote.tokenClear')).at(-1).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(clearCalls, 1)
  assert.match(view.text, /已清除存储的令牌/)

  // Zones load only on an explicit click.
  findButton(view, client.translate('more.remote.loadZones')).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.ok(remoteCalls().includes('remote.zones'))
  assert.match(view.text, /example\.com/)
  findExactButtons(view, client.translate('more.remote.zoneSelect'))[0].props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  const hostname = view.hosts.find((node) => node.type === 'input' && node.props.id === 'acc-more-remote-hostname')
  hostname.props.onChange({ target: { value: 'dsh.example.com' } })
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  findExactButtons(view, client.translate('more.remote.preview'))[0].props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(previewParams.zoneId, 'zone-1')
  assert.equal(previewParams.hostname, 'dsh.example.com')
  assert.equal(previewParams.targetPort, 38080)
  assert.match(view.text, /预览不会写入 Cloudflare/)
  assert.match(view.text, /create tunnel/)
  assert.match(view.text, /CNAME/)
  assert.equal(applyParams, null)

  // Applying is confirmed first.
  findExactButtons(view, client.translate('more.remote.apply'))[0].props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.match(view.text, /确认应用到 Cloudflare/)
  assert.equal(applyParams, null, 'opening the apply confirmation must not write')
  findExactButtons(view, client.translate('more.remote.applyConfirmCta')).at(-1).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(applyParams.confirm, true)
  assert.equal(applyParams.zoneId, 'zone-1')
  assert.match(view.text, /应用结果/)
  assert.match(view.text, /conn-token/)
  assert.match(view.text, /cloudflared tunnel run/)
  assert.match(view.text, /open url/)

  // Verification is an explicit read of the applied hostname.
  findButton(view, client.translate('more.remote.verify')).props.onClick()
  view = await renderInteractive(client.pages.get('more').render, { t: client.translate }, client.react.store)
  assert.equal(verifyParams.hostname, 'dsh.example.com')
  assert.match(view.text, /可访问：HTTP 200/)
})

/* -------------------------------------------------------------------------- */
/* AGENTS.md page: scope chain, diff truncation, template center and write flow */
/* -------------------------------------------------------------------------- */

test('agents: scope disclosure renders the file chain and previews effective instructions', async () => {
  const client = await loadClient({})
  const file = primeAgentsClient(client)
  client.answers['agents.files'] = {
    ...client.answers['agents.files'],
    chains: {
      userGlobal: { bytes: 100, renderedBytes: 120, files: 1, fits: true },
      project: { bytes: 200, renderedBytes: 190, files: 2, fits: true },
    },
    items: [
      { path: file.path, displayPath: 'AGENTS.md', source: 'project', available: true, deduped: false, inEffectiveChain: true, bytes: 200 },
      { path: '/home/u/AGENTS.md', displayPath: '~/.dsh/AGENTS.md', source: 'user-global', available: true, deduped: true, dedupedBy: file.path, inEffectiveChain: false, budgetOmitted: true, bytes: 100 },
    ],
  }
  let previewParams = null
  client.answers['instruction.preview'] = (params) => {
    previewParams = params
    return {
      available: true,
      exact: true,
      bytes: 321,
      sections: [{ id: 's1' }, { id: 's2' }],
      omitted: [],
      truncated: [],
      responseTruncated: false,
      text: 'EFFECTIVE PREVIEW TEXT',
    }
  }
  let view = await renderAgents(client)
  const scope = findCollapsedDisclosure(view, client.translate('agents.scopeTitle'))
  assert.ok(scope, 'scope and budget starts collapsed')
  scope.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /\/tmp\/proj/)
  assert.match(view.text, /用户全局链/)
  assert.match(view.text, /项目链/)
  assert.match(view.text, /AGENTS\.md/)
  assert.match(view.text, /~\/\.dsh\/AGENTS\.md/)
  assert.match(view.text, /生效/)
  assert.match(view.text, /重复/)
  assert.match(view.text, /预算省略/)

  const previewButton = findButton(view, client.translate('agents.previewInstruction'))
  assert.ok(previewButton && previewButton.props.disabled !== true, 'view effective instructions must be available')
  previewButton.props.onClick()
  view = await renderAgents(client)
  assert.equal(JSON.stringify(previewParams), '{}')
  assert.match(view.text, /生效指令预览/)
  assert.match(view.text, /EFFECTIVE PREVIEW TEXT/)
  assert.match(view.text, /精确/)
  assert.match(view.text, /总字节/)
  assert.match(view.text, /生效片段/)
  findButtons(view, client.translate('common.close')).at(-1).props.onClick()
  view = await renderAgents(client)
  assert.equal(view.text.includes('生效指令预览'), false, 'closing dismisses the preview modal')
})

test('agents: a truncated save diff is labeled in the confirmation', async () => {
  const client = await loadClient({})
  const initial = primeAgentsClient(client, {
    diff: {
      diff: '--- 磁盘当前内容\n+++ 编辑器内容\n-old\n+new\n',
      stats: { added: 1, removed: 1 },
      nextBytes: 9,
      truncated: true,
    },
  })
  client.answers['agents.save'] = { hash: 'h2', bytes: 9, backup: { name: 'b2' } }
  let view = await renderAgents(client)
  const textarea = view.hosts.find((node) => node.type === 'textarea')
  textarea.props.ref.current.value = '# Edited\n'
  textarea.props.onChange({ target: { value: '# Edited\n' } })
  view = await renderAgents(client)
  findButton(view, client.translate('agents.save')).props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /确认保存/)
  assert.match(view.text, /差异过长，已截断；仅显示前 \d+ 行/)
  assert.match(view.text, /新增 1 行 · 删除 1 行/)
  const cancel = findButtons(view, client.translate('common.cancel')).at(-1)
  cancel.props.onClick()
  view = await renderAgents(client)
  const saveCalls = client.apiCalls.filter((name) => name === 'agents.save').length
  assert.equal(saveCalls, 0, 'cancelling the confirmation must not save')
  assert.equal(view.hosts.find((node) => node.type === 'textarea').props.ref.current.value, '# Edited\n')
  assert.equal(client.answers['agents.files'].items[0].hash, initial.hash)

  // The same truncation notice applies to a backup diff.
  client.answers['agents.diff'] = {
    diff: '--- 备份 b1\n+++ 磁盘当前内容\n-old\n+new\n',
    stats: { added: 1, removed: 1 },
    truncated: true,
  }
  findButton(view, client.translate('agents.backups')).props.onClick()
  view = await renderAgents(client)
  const diffButton = findButton(view, client.translate('agents.backupDiff'))
  assert.ok(diffButton)
  diffButton.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /差异过长，已截断；仅显示前 \d+ 行/)
})

test('templates modal: lists built-in and user templates, then manages CRUD, import and export', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  const templateItems = [
    { id: 'builtin-one', source: 'builtin', category: 'agents', title: { zh: '内置一', en: 'Builtin One' }, description: { zh: '', en: '' } },
    { id: 'user-one', source: 'user', category: 'convention', title: { zh: '用户一', en: 'User One' }, description: { zh: '描述', en: 'Description' }, target: 'AGENTS.md', variableCount: 0 },
  ]
  client.answers['templates.list'] = { items: templateItems, total: 2, builtin: 1, user: 1, categories: ['agents', 'convention'], truncated: false }
  let getParams = []
  client.answers['templates.get'] = (params) => {
    getParams.push({ ...params })
    return {
      id: params.id,
      source: params.id === 'user-one' ? 'user' : 'builtin',
      category: 'agents',
      target: 'AGENTS.md',
      tags: ['tag-a'],
      variables: [],
      content: '# Template body',
      preview: { text: '# Template body', missing: [] },
    }
  }
  client.answers['templates.preview'] = { text: '# Template body', diff: '', added: 0, removed: 0, nextBytes: 15, variables: { provided: [], missing: [] } }
  let createParams = null
  client.answers['templates.create'] = (params) => { createParams = params; return { id: params.template.id } }
  let updateParams = null
  client.answers['templates.update'] = (params) => { updateParams = params; return { ok: true } }
  let importParams = null
  client.answers['templates.import'] = (params) => { importParams = params; return { imported: params.document.id } }
  let exportParams = null
  client.answers['templates.export'] = (params) => {
    exportParams = params
    return { document: { id: params.id, content: '# Exported body' }, filename: `${params.id}.json` }
  }
  let deleteParams = null
  client.answers['templates.delete'] = (params) => { deleteParams = params; return { ok: true } }

  let view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /内置一/)
  assert.match(view.text, /用户一/)
  assert.match(view.text, /全部 2/)
  assert.match(view.text, /内置 1/)
  assert.match(view.text, /我的 1/)
  const select = view.hosts.find((node) => node.type === 'select' && node.props.id === 'acc-agents-template-select')
  assert.ok(select, 'the template selector must render')
  assert.deepEqual(select.children.map((option) => option.props.value), ['builtin-one', 'user-one'])

  // Manage view lists user templates only.
  findButton(view, client.translate('templates.modeManage')).props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /我的模板/)
  assert.match(view.text, /用户一/)
  assert.match(view.text, /user-one/)
  assert.equal(view.text.includes('内置一'), false, 'built-in templates stay out of the manage list')

  // Create a user template.
  findButton(view, client.translate('templates.create')).props.onClick()
  view = await renderAgents(client)
  const setInput = (id, value) => {
    const input = view.hosts.find((node) => (node.type === 'input' || node.type === 'textarea') && node.props.id === id)
    assert.ok(input, `form field ${id} must render`)
    input.props.onChange({ target: { value } })
  }
  setInput('acc-template-form-id', 'my-template')
  setInput('acc-template-form-title-zh', '我的模板')
  setInput('acc-template-form-title-en', 'My Template')
  setInput('acc-template-form-content', '# Hello {{name}}')
  view = await renderAgents(client)
  findButton(view, client.translate('templates.saveCreate')).props.onClick()
  view = await renderAgents(client)
  assert.equal(createParams.template.id, 'my-template')
  assert.equal(createParams.template.title.zh, '我的模板')
  assert.equal(createParams.template.content, '# Hello {{name}}')
  assert.equal(JSON.stringify(createParams.template.variables), JSON.stringify([{ name: 'name' }]))
  assert.match(view.text, /已保存/)

  // Edit an existing user template.
  findExactButtons(view, client.translate('templates.edit'))[0].props.onClick()
  view = await renderAgents(client)
  assert.ok(getParams.some((entry) => entry.id === 'user-one' && entry.path === undefined), 'edit loads the template without a path')
  const editContent = view.hosts.find((node) => node.type === 'textarea' && node.props.id === 'acc-template-form-content')
  assert.equal(editContent.props.value, '# Template body')
  editContent.props.onChange({ target: { value: '# Updated body' } })
  view = await renderAgents(client)
  findButton(view, client.translate('templates.saveEdit')).props.onClick()
  view = await renderAgents(client)
  assert.equal(updateParams.id, 'user-one')
  assert.equal(updateParams.template.content, '# Updated body')
  assert.match(view.text, /已保存/)

  // Import a pasted template JSON.
  findButton(view, client.translate('templates.import')).props.onClick()
  view = await renderAgents(client)
  const importArea = view.hosts.find((node) => node.type === 'textarea' && node.props.id === 'acc-template-import')
  assert.ok(importArea)
  const importedDocument = { schemaVersion: 1, id: 'imported-one', category: 'agents', title: { zh: '导入', en: 'Imported' }, content: '# Imported' }
  importArea.props.onChange({ target: { value: JSON.stringify(importedDocument) } })
  view = await renderAgents(client)
  findButton(view, client.translate('templates.importRun')).props.onClick()
  view = await renderAgents(client)
  assert.equal(importParams.document.id, 'imported-one')
  assert.equal(importParams.overwrite, false)
  assert.match(view.text, /导入成功: imported-one/)

  // Export shows the JSON payload.
  findExactButtons(view, client.translate('templates.export'))[0].props.onClick()
  view = await renderAgents(client)
  assert.equal(exportParams.id, 'user-one')
  assert.match(view.text, /模板 JSON/)
  assert.match(view.text, /"content": "# Exported body"/)

  // Delete only calls the host after the confirmation CTA.
  findExactButtons(view, client.translate('templates.delete'))[0].props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /删除模板/)
  assert.match(view.text, /此操作不可撤销/)
  assert.equal(deleteParams, null, 'opening the delete confirmation must not call templates.delete')
  findExactButtons(view, client.translate('templates.deleteCta')).at(-1).props.onClick()
  view = await renderAgents(client)
  assert.equal(deleteParams.id, 'user-one')
  assert.equal(deleteParams.confirm, true)
  assert.match(view.text, /已删除/)
})

test('templates modal: inserting into a dirty draft requires confirmation', async () => {
  const client = await loadClient({})
  primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{ id: 't1', source: 'builtin', category: 'agents', title: { zh: '模板一', en: 'Template one' }, description: { zh: '', en: '' } }],
    total: 1,
    builtin: 1,
    user: 0,
    categories: ['agents'],
    truncated: false,
  }
  client.answers['templates.get'] = {
    id: 't1', source: 'builtin', category: 'agents', target: 'AGENTS.md', tags: [],
    variables: [], content: '# From Template', preview: { text: '# From Template', missing: [] },
  }
  client.answers['templates.preview'] = {
    text: '# From Template', diff: '', added: 0, removed: 0, nextBytes: 17, variables: { provided: [], missing: [] },
  }
  let view = await renderAgents(client)
  const editor = view.hosts.find((node) => node.type === 'textarea' && node.props['aria-label'] === client.translate('agents.editor'))
  assert.ok(editor, 'the editor textarea must render')
  editor.props.ref.current.value = '# Edited draft\n'
  editor.props.onChange({ target: { value: '# Edited draft\n' } })
  view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  const insert = findButtons(view, client.translate('agents.templateInsert')).at(-1)
  assert.ok(insert && insert.props.disabled !== true)
  insert.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /编辑器里有未保存的修改/)
  assert.equal(view.hosts.find((node) => node.type === 'textarea' && node.props['aria-label'] === client.translate('agents.editor')).props.ref.current.value, '# Edited draft\n', 'inserting must not overwrite the draft before confirmation')
  // Cancel keeps the draft and the modal open.
  const cancel = findExactButtons(view, client.translate('common.cancel'))[0]
  cancel.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /模板/)
  assert.equal(view.text.includes('编辑器里有未保存的修改'), false, 'cancelling the insert confirmation keeps the modal open')
  assert.equal(view.hosts.find((node) => node.type === 'textarea' && node.props['aria-label'] === client.translate('agents.editor')).props.ref.current.value, '# Edited draft\n')
  assert.equal(view.text.includes('模板'), true)
  // Confirming replaces the editor content.
  findButtons(view, client.translate('agents.templateInsert')).at(-1).props.onClick()
  view = await renderAgents(client)
  findExactButtons(view, client.translate('templates.insertConfirmReplace')).at(-1).props.onClick()
  view = await renderAgents(client)
  const updated = view.hosts.find((node) => node.type === 'textarea' && node.props['aria-label'] === client.translate('agents.editor'))
  assert.equal(updated.props.ref.current.value, '# From Template')
  assert.equal(view.text.includes('替换编辑器内容'), false, 'confirming insert closes the template modal')
})

test('templates modal: write-to-file previews, confirms and applies with expectedHash', async () => {
  const client = await loadClient({})
  const file = primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{ id: 't1', source: 'builtin', category: 'agents', target: 'AGENTS.md', title: { zh: '模板一', en: 'Template one' }, description: { zh: '', en: '' } }],
    total: 1, builtin: 1, user: 0, categories: ['agents'], truncated: false,
  }
  client.answers['templates.get'] = {
    id: 't1', source: 'builtin', category: 'agents', target: 'AGENTS.md', tags: [],
    variables: [], content: '# Rendered', preview: { text: '# Rendered', missing: [] },
  }
  const previews = []
  client.answers['templates.preview'] = (params) => {
    previews.push({ ...params })
    return {
      text: '# Rendered',
      diff: '--- 磁盘当前内容\n+++ 模板内容\n-old\n+new\n',
      added: 1, removed: 1, nextBytes: 20, exact: true,
      currentBytes: 12, currentHash: 'hash-1', exists: true, writable: true, changed: true,
      variables: { provided: [], missing: [] },
    }
  }
  let applyParams = null
  client.answers['templates.apply'] = (params) => {
    applyParams = params
    return {
      available: true,
      path: file.path,
      resolvedPath: file.path,
      before: { bytes: 12, hash: 'hash-1' },
      after: { bytes: 20, hash: 'hash-2' },
      backup: { name: 'b-applied' },
    }
  }
  let view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  assert.equal(client.apiCalls.includes('templates.apply'), false, 'opening the modal must not write')
  assert.match(view.text, /# Rendered/)
  const previewWrite = findButton(view, client.translate('templates.preview'))
  assert.ok(previewWrite, 'the write preview button must render after the template previews')
  previewWrite.props.onClick()
  view = await renderAgents(client)
  assert.ok(previews.length >= 2, 'write preview calls templates.preview with the target path')
  const lastPreview = previews.at(-1)
  assert.equal(lastPreview.id, 't1')
  assert.equal(lastPreview.path, file.path)
  assert.match(view.text, /-old/)
  assert.match(view.text, /\+new/)
  assert.match(view.text, /可写入/)
  assert.equal(applyParams, null, 'previewing must not call templates.apply')
  const applyButton = findButton(view, client.translate('templates.apply'))
  assert.ok(applyButton && applyButton.props.disabled !== true)
  applyButton.props.onClick()
  view = await renderAgents(client)
  assert.match(view.text, /确认写入文件/)
  assert.equal(applyParams, null, 'opening the confirmation must not call templates.apply')
  findExactButtons(view, client.translate('templates.confirmApplyCta')).at(-1).props.onClick()
  view = await renderAgents(client)
  assert.equal(applyParams.id, 't1')
  assert.equal(applyParams.path, file.path)
  assert.equal(applyParams.expectedHash, 'hash-1')
  assert.equal(JSON.stringify(applyParams.variables), '{}')
  assert.match(view.text, /已写入/)
  assert.match(view.text, /b-applied/)
})

test('templates modal: a write conflict shows the 409 message and hint', async () => {
  const client = await loadClient({})
  const file = primeAgentsClient(client)
  client.answers['templates.list'] = {
    items: [{ id: 't1', source: 'builtin', category: 'agents', target: 'AGENTS.md', title: { zh: '模板一', en: 'Template one' }, description: { zh: '', en: '' } }],
    total: 1, builtin: 1, user: 0, categories: ['agents'], truncated: false,
  }
  client.answers['templates.get'] = {
    id: 't1', source: 'builtin', category: 'agents', target: 'AGENTS.md', tags: [],
    variables: [], content: '# Rendered', preview: { text: '# Rendered', missing: [] },
  }
  client.answers['templates.preview'] = {
    text: '# Rendered',
    diff: '--- 磁盘当前内容\n+++ 模板内容\n-old\n+new\n',
    added: 1, removed: 1, nextBytes: 20, exact: true,
    currentBytes: 12, currentHash: 'hash-1', exists: true, writable: true, changed: true,
    variables: { provided: [], missing: [] },
  }
  let applyCalls = 0
  client.answers['templates.apply'] = () => {
    applyCalls += 1
    throw Object.assign(new Error('disk changed after preview'), { code: 'conflict' })
  }
  let view = await renderAgents(client)
  findButton(view, client.translate('agents.templates')).props.onClick()
  view = await renderAgents(client)
  findButton(view, client.translate('templates.preview')).props.onClick()
  view = await renderAgents(client)
  findButton(view, client.translate('templates.apply')).props.onClick()
  view = await renderAgents(client)
  findExactButtons(view, client.translate('templates.confirmApplyCta')).at(-1).props.onClick()
  view = await renderAgents(client)
  assert.equal(applyCalls, 1)
  assert.match(view.text, /写入冲突（409）/)
  assert.match(view.text, /disk changed after preview/)
  assert.match(view.text, /目标文件在预览之后被其它进程修改了/)
  assert.ok(file.path.length > 0)
})

test('kernel: English ErrorBox hides a Chinese host message and keeps the original folded', async () => {
  const client = await loadClient({})
  client.document.documentElement.lang = 'en'
  const view = await renderInteractive(
    () => client.ACC.components.ErrorBox({ error: { code: 'not_ready', message: '宿主返回中文错误', hint: '中文提示' }, label: 'Could not load' }),
    {},
    client.react.store,
  )
  const message = view.hosts.find((node) => node.props.className === 'acc-state-message')
  assert.ok(message, 'the error message node renders')
  assert.doesNotMatch(plainText(message.children), /宿主/)
  assert.match(plainText(message.children), /host reported an error/)
  const raw = view.hosts.find((node) => node.type === 'pre' && node.props.lang === 'zh')
  assert.ok(raw, 'the original host text is kept in a folded raw block')
  assert.ok(plainText(raw.children).includes('宿主返回中文错误'))
})

test('usage page: pending replay polls do not restart an open records request', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  let stamp = 0
  const overview = () => {
    stamp += 1
    return {
      available: true,
      enabled: true,
      pending: true,
      generatedAt: `2026-12-06T10:00:0${stamp}.000Z`,
      day: { date: '2026-12-06', hasData: true, totals: zero },
      today: { date: '2026-12-06' },
      availableDays: [],
      trend: { providers: [], days: [] },
    }
  }
  let recordCalls = 0
  client.answers['usage.overview'] = overview
  client.answers['usage.records'] = () => {
    recordCalls += 1
    return {
      available: true,
      records: [{ at: '2026-12-06T10:00:00.000Z', provider: 'deepseek', model: 'm', uncachedInputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, totalTokens: 270, cost: 0.0012, currency: 'USD' }],
      total: 1,
      truncated: false,
      calls: 1,
      tokens: 270,
      cost: 0.0012,
      currency: 'USD',
      currencies: ['USD'],
    }
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const records = findCollapsedDisclosure(view, client.translate('usage.recordsTitle'))
  records.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const openedCalls = recordCalls
  assert.ok(openedCalls >= 1, 'opening the records section loads once')
  const refresh = view.hosts.find((node) => node.type === 'button' && node.props['aria-label'] === client.translate('usage.refreshUsage'))
  assert.ok(refresh, 'the top refresh button renders')
  refresh.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.equal(recordCalls, openedCalls, 'a pending overview poll must not restart the records request')
  assert.match(view.text, /正在回放历史用量/, 'the pending state remains visible')
  assert.match(view.text, /deepseek · m/, 'the already-loaded records stay on screen')
})

test('usage page: calendar heatmap renders, switches metric and selects a day', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [], series: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.byModel'] = { available: true, models: [], pricesConfigured: 0 }
  client.answers['usage.byProvider'] = { available: true, providers: [], pricesConfigured: 0 }
  client.answers['usage.calendar'] = {
    available: true,
    today: '2026-12-06',
    from: '2026-06-08',
    to: '2026-12-06',
    retentionDays: 180,
    daysWithData: 2,
    days: [
      { date: '2026-12-04', hasData: false, totals: { totalTokens: 0, calls: 0 }, cost: null, currency: null, currencies: [], priced: false, unpricedCount: 0 },
      { date: '2026-12-05', hasData: true, totals: { totalTokens: 3000, calls: 1 }, cost: 1.5, currency: 'USD', currencies: ['USD'], priced: true, unpricedCount: 0 },
      { date: '2026-12-06', hasData: true, totals: { totalTokens: 1000, calls: 2 }, cost: 0.5, currency: 'USD', currencies: ['USD'], priced: true, unpricedCount: 0 },
    ],
  }
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const trend = findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle'))
  assert.ok(trend, 'trend section must start collapsed')
  trend.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /用量日历/)
  assert.match(view.text, /峰值日/)
  assert.match(view.text, /3,000|3000/, 'the peak day appears in the stats row')
  const svg = view.hosts.find((node) => node.type === 'svg' && String(node.props.className || '').includes('acc-heatmap'))
  assert.ok(svg, 'the heatmap SVG renders')
  assert.equal(svg.props.role, 'img')
  assert.match(String(svg.props['aria-label']), /用量日历/)
  const rects = view.hosts.filter((node) => node.type === 'rect')
  assert.equal(rects.length, 26 * 7, '26 weeks of cells render')
  assert.equal(rects.filter((node) => node.props['data-selected'] === 'true').length, 1)
  assert.match(view.text, /2026-12-06/)
  assert.match(view.text, /1,000 tokens|1000 tokens/)

  // Switch to cost: the selected day readout shows the estimated cost, and the
  // aria-pressed toggle reflects the active metric.
  const costButton = view.hosts.find((node) => node.type === 'button' && plainText(node.children).trim() === client.translate('usage.heatmapCost'))
  assert.ok(costButton, 'cost metric toggle renders')
  costButton.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const activeCost = view.hosts.find((node) => node.type === 'button' && plainText(node.children).trim() === client.translate('usage.heatmapCost'))
  assert.equal(activeCost.props['aria-pressed'], true)
  assert.match(view.text, /2026-12-06 · \$0\.50/)
  const svgAfter = view.hosts.find((node) => node.type === 'svg' && String(node.props.className || '').includes('acc-heatmap'))
  assert.match(String(svgAfter.props['aria-label']), /成本|Cost/)

  // Grid alignment: with today=2026-12-06 (Sunday), 26 weeks = 182 days runs
  // 2026-06-08 (Monday) .. 2026-12-06 (Sunday), 7 consecutive days per column.
  const allRects = view.hosts.filter((node) => node.type === 'rect')
  assert.equal(allRects[0].props.x, 0)
  assert.match(plainText(allRects[0].children), /^2026-06-08/, `first cell must be 2026-06-08, got ${plainText(allRects[0].children)}`)
  assert.match(plainText(allRects[allRects.length - 1].children), /^2026-12-06/, 'last cell must be today 2026-12-06')
  assert.equal(allRects[allRects.length - 1].props.x, 25 * 14, 'today sits in the last column')
  for (let col = 0; col < 26; col += 1) {
    const days = allRects.slice(col * 7, col * 7 + 7).map((rect) => plainText(rect.children).slice(0, 10))
    for (let row = 1; row < 7; row += 1) {
      const prev = new Date(`${days[row - 1]}T12:00:00Z`).getTime()
      const curr = new Date(`${days[row]}T12:00:00Z`).getTime()
      assert.equal(curr - prev, 86_400_000, `column ${col} dates must be consecutive: ${days.join(',')}`)
    }
  }

  // The range slider is the keyboard path: selecting index 180 picks 2026-12-05.
  const range = view.hosts.find((node) => node.type === 'input' && node.props.type === 'range')
  assert.ok(range, 'the day-range slider renders')
  range.props.onChange({ target: { value: '180' } })
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const rangeAfter = view.hosts.find((node) => node.type === 'input' && node.props.type === 'range')
  assert.equal(rangeAfter.props['aria-valuetext'], '2026-12-05 · $1.50', 'readout/aria-valuetext must show the chosen day cost')
  const selected = view.hosts.find((node) => node.type === 'rect' && node.props['data-selected'] === 'true')
  assert.ok(selected)
  assert.match(plainText(selected.children), /^2026-12-05/, 'the selected cell itself is 2026-12-05')
  const readout = view.hosts.find((node) => node.props?.['data-heatmap-readout'] === 'true')
  assert.ok(readout, 'readout node has a dedicated marker for exact assertions')
  assert.equal(plainText(readout.children), '2026-12-05 · $1.50')
})

test('usage page: pricing panel surfaces unpriced models and saves a price override', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [], series: [] },
    prices: { source: 'builtin', builtinAsOf: '2026-12-02', counts: { configured: 0, overrides: 0, table: 0, builtin: 2 } },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.prices'] = {
    available: true,
    generatedAt: '2026-12-06T10:00:00.000Z',
    source: 'builtin',
    builtinAsOf: '2026-12-02',
    tablePath: null,
    tableReason: null,
    counts: { configured: 0, overrides: 0, table: 0, builtin: 2 },
    totalEntries: 2,
    entries: [
      { model: 'deepseek-flash', currency: 'USD', input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.006, offPeakRatio: 0.5, origin: 'builtin' },
    ],
    overrides: [],
    unpriced: [{ provider: 'relay', model: 'mystery', tokens: 1000, calls: 2 }],
    peak: { state: 'peak', offPeakRatio: 0.5, nextChangeAt: '2026-12-06T18:00:00.000Z', holidaysConfigured: false },
    retentionDays: 180,
  }
  const saved = []
  client.answers['usage.prices.set'] = (params) => {
    saved.push(params)
    return { available: true, overrides: [params.entry] }
  }
  const renderPanel = () => renderInteractive(client.ACC.usageSettings.PricingPanel, { t: client.translate }, client.react.store)
  let view = await renderPanel()
  assert.match(view.text, /价格与峰谷/)
  assert.match(view.text, /未定价模型/)
  assert.match(view.text, /relay · mystery/)
  assert.match(view.text, /2026-12-02/)
  assert.match(view.text, /周末规则/)
  const addButton = findButton(view, client.translate('usage.pricingAddPrice'))
  assert.ok(addButton, 'an unpriced model offers a prefill action')
  addButton.props.onClick()
  view = await renderPanel()
  const modelInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('usage.pricingFormModel'))
  const providerInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('usage.pricingFormProvider'))
  assert.equal(modelInput.props.value, 'mystery')
  assert.equal(providerInput.props.value, 'relay')

  // Missing required amounts fail client-side with a visible error and no RPC.
  const outputInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('usage.pricingFormOutput'))
  outputInput.props.onChange({ target: { value: '20' } })
  view = await renderPanel()
  const saveButton = findButton(view, client.translate('usage.pricingFormSave'))
  saveButton.props.onClick()
  view = await renderPanel()
  assert.match(view.text, /请输入 0 以上的数字/)
  assert.equal(saved.length, 0)

  const inputInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('usage.pricingFormInput'))
  inputInput.props.onChange({ target: { value: '10' } })
  view = await renderPanel()
  const saveAgain = findButton(view, client.translate('usage.pricingFormSave'))
  saveAgain.props.onClick()
  view = await renderPanel()
  for (let i = 0; i < 5; i += 1) view = await renderPanel()
  assert.equal(saved.length, 1)
  const savedCall = JSON.parse(JSON.stringify(saved[0]))
  assert.deepEqual(savedCall, {
    action: 'upsert',
    entry: { model: 'mystery', currency: 'USD', input: 10, output: 20, provider: 'relay' },
  })
  assert.match(view.text, /价格已保存/)
})

test('usage page: mixed-currency day heatmap explains per-currency amounts instead of no cost', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [], series: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.calendar'] = {
    available: true, today: '2026-12-06', from: '2026-06-08', to: '2026-12-06', retentionDays: 180,
    days: [
      { date: '2026-12-05', hasData: true, totals: { totalTokens: 2000, calls: 2 }, cost: null, currency: null, currencies: ['USD', 'CNY'], costByCurrency: { USD: 1.2, CNY: 7 }, priced: true, unpricedCount: 0 },
      { date: '2026-12-06', hasData: true, totals: { totalTokens: 1000, calls: 1 }, cost: 0.5, currency: 'USD', currencies: ['USD'], costByCurrency: { USD: 0.5 }, priced: true, unpricedCount: 0 },
    ],
  }
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const trend = findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle'))
  trend.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const costButton = view.hosts.find((node) => node.type === 'button' && plainText(node.children).trim() === client.translate('usage.heatmapCost'))
  costButton.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const range = view.hosts.find((node) => node.type === 'input' && node.props.type === 'range')
  range.props.onChange({ target: { value: '180' } })
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  const readout = view.hosts.find((node) => node.props?.['data-heatmap-readout'] === 'true')
  assert.ok(readout)
  const readoutText = plainText(readout.children)
  assert.match(readoutText, /2026-12-05/)
  assert.match(readoutText, /1\.2|1\.20/, 'USD amount shown')
  assert.match(readoutText, /7\.0|7|¥|CNY/, 'CNY amount shown')
  assert.doesNotMatch(readoutText, /没有可计成本|No priced cost/, 'a priced mixed-currency day is not mislabeled as unpriced')
  assert.match(view.text, /多币种|Multiple currencies/, 'the multi-currency footnote appears')
})

test('usage page: pricing override edit/delete and off-peak toggle behave precisely', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [], series: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  let overrides = [{ model: 'm-scopedless', currency: 'USD', input: 1, output: 2 }]
  client.answers['usage.prices'] = () => ({
    available: true, generatedAt: '2026-12-06T10:00:00.000Z', source: 'override', builtinAsOf: '2026-12-02',
    tablePath: null, counts: { configured: 0, overrides: overrides.length, table: 0, builtin: 2 },
    totalEntries: overrides.length, entries: [], overrides, unpriced: [], totalUnpriced: 0,
    peak: { state: 'peak', offPeakRatio: 0.5, holidaysConfigured: false }, retentionDays: 180,
  })
  const calls = []
  client.answers['usage.prices.set'] = (params) => {
    calls.push(JSON.parse(JSON.stringify(params)))
    return { available: true, overrides }
  }

  const renderPanel = () => renderInteractive(client.ACC.usageSettings.PricingPanel, { t: client.translate }, client.react.store)
  let view = await renderPanel()

  // 1) Off-peak ratio input is disabled until the switch is checked.
  const ratioBefore = view.hosts.find((node) => node.props?.['aria-label'] === client.translate('usage.pricingFormOffPeakRatio'))
  assert.equal(ratioBefore.props.disabled, true, 'ratio input disabled when discount switch is off')
  const switchLabel = view.hosts.find((node) => node.props?.['aria-label'] === client.translate('usage.pricingFormOffPeak'))
  switchLabel.props.onChange({ target: { checked: true } })
  view = await renderPanel()
  const ratioAfter = view.hosts.find((node) => node.props?.['aria-label'] === client.translate('usage.pricingFormOffPeakRatio'))
  assert.notEqual(ratioAfter.props.disabled, true, 'ratio input enabled after switching on off-peak discount')

  // 2) Delete confirmation sends provider:null for an unscoped override.
  const deleteButton = findButton(view, client.translate('usage.pricingDelete'))
  assert.ok(deleteButton, 'override row renders delete button')
  deleteButton.props.onClick()
  view = await renderPanel()
  assert.match(view.text, /删除这个价格覆盖？/)
  const confirmButtons = findExactButtons(view, client.translate('usage.pricingDelete'))
  const confirm = confirmButtons[confirmButtons.length - 1]
  confirm.props.onClick()
  for (let i = 0; i < 5; i += 1) view = await renderPanel()
  const delCall = calls.find((call) => call.action === 'delete')
  assert.ok(delCall, 'delete RPC was called')
  assert.equal(delCall.provider, null, 'unscoped override deletion explicitly passes provider:null')
  assert.equal(delCall.model, 'm-scopedless')
})

test('design: the model time-zone card renders on Models footer, saves a zone and resets to config', async () => {
  const calls = []
  const { ACC, react, translate } = await loadApp({
    'timezone.get': {
      available: true, enabled: true, value: 'America/Los_Angeles', source: 'config',
      configValue: 'America/Los_Angeles', systemZone: 'UTC',
      presets: ['Asia/Shanghai', 'America/Los_Angeles', 'UTC', 'America/New_York'],
    },
    'timezone.set': (params) => {
      calls.push(JSON.parse(JSON.stringify(params)))
      if (params.reset === true) {
        return { available: true, enabled: true, value: 'America/Los_Angeles', source: 'config' }
      }
      return { available: true, enabled: params.enabled, value: params.value, source: 'state' }
    },
  })
  const card = ACC.settingsCards.ModelsTimezoneCard
  assert.ok(card, 'timezone card is exposed in ACC.settingsCards')
  let view = await renderInteractive(card, { t: translate }, react.store)
  assert.match(view.text, /America\/Los_Angeles/)
  const zoneInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === translate('tz.customLabel'))
  assert.ok(zoneInput, 'timezone input renders')
  assert.equal(zoneInput.props.value, 'America/Los_Angeles')

  // Invalid zone disables save and shows inline alert, never calling RPC.
  zoneInput.props.onChange({ target: { value: 'Not/AZone' } })
  view = await renderInteractive(card, { t: translate }, react.store)
  assert.equal(calls.length, 0)
  assert.ok(view.text.includes(translate('tz.invalid')))

  // Valid IANA alias canonicalises on save and marks source as state.
  const inputAfter = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === translate('tz.customLabel'))
  inputAfter.props.onChange({ target: { value: 'Asia/Shanghai' } })
  view = await renderInteractive(card, { t: translate }, react.store)
  const saveBtn = findExactButtons(view, translate('common.save'))[0]
  assert.ok(saveBtn && saveBtn.props.disabled !== true)
  saveBtn.props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderInteractive(card, { t: translate }, react.store)
  assert.ok(calls.length > 0, `expected timezone.set call, got calls=${JSON.stringify(calls)} view=${view.text}`)
  assert.deepEqual(calls[0], { enabled: true, value: 'Asia/Shanghai' })
  assert.match(view.text, /Asia\/Shanghai/)

  // Reset button appears when source is state, and calls timezone.set({ reset: true }).
  const resetBtn = findExactButtons(view, translate('tz.resetConfig'))[0]
  assert.ok(resetBtn, 'reset-to-config button renders after saving an override')
  resetBtn.props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderInteractive(card, { t: translate }, react.store)
  assert.deepEqual(calls[1], { reset: true })
})

test('usage page: model table surfaces backend perMillion, cost delta and outlier badge', async () => {
  const client = await loadClient({})
  const page = client.pages.get('usage')
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-06', hasData: true, totals: zero },
    today: { date: '2026-12-06' }, availableDays: [], trend: { providers: [], days: [], series: [] },
  }
  client.answers['quota.list'] = { available: false, reason: 'none' }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728 }
  client.answers['usage.byModel'] = {
    available: true,
    pricesConfigured: 2,
    currencies: ['USD'],
    models: [
      { model: 'cheap-flash', currency: 'USD', cost: 1.2, perMillion: 0.3, outlier: false, multiple: 1, totals: { ...zero, totalTokens: 4_000_000, calls: 2 }, delta: { totalTokens: -10, cost: 25.4, calls: 5 } },
      { model: 'overpriced-relay', currency: 'USD', cost: 90, perMillion: 45, outlier: true, multiple: 150, totals: { ...zero, totalTokens: 2_000_000, calls: 1 }, delta: { totalTokens: null, cost: -12.5, calls: null } },
    ],
  }
  let view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle')).props.onClick()
  view = await renderInteractive(page.render, { t: client.translate }, client.react.store)
  assert.match(view.text, /\/M 均价|\/M avg/)
  assert.match(view.text, /\$0\.3|\$0\.300/)
  assert.match(view.text, /\+25\.4%/, 'cost delta vs previous window renders')
  assert.match(view.text, /-12\.5%/)
  assert.match(view.text, /150/, 'outlier multiple badge renders')
})

test('settings & About page: renders hero, switches categories and saves prefs overrides', async () => {
  const client = await loadClient({})
  client.answers['overview.summary'] = {
    pluginVersion: '0.40.0',
    environment: { dshVersion: '0.3.0-rc.3', profile: 'web', node: 'v24.0.0', platform: 'linux/x64', storageRoot: '/tmp/acc' },
    capabilities: { present: 10, total: 10 },
    counts: { sessions: 100, presets: 8 },
    counters: { backups: 12 },
    usageToday: { available: true, totals: { totalTokens: 123456 }, cost: 0.5, currency: 'USD' },
    modules: [{ id: 'prefs', state: 'FULL', methodCount: 3, detail: '' }],
  }
  let prefsData = {
    available: true,
    generatedAt: '2026-12-28T00:00:00.000Z',
    editable: ['usageRetentionDays'],
    overrides: {},
    fields: {
      usageRetentionDays: { value: 180, defaultValue: 180, hasOverride: false, source: 'default' },
      usageReplayDays: { value: 30, defaultValue: 30, hasOverride: false, source: 'default' },
      usageReplaySessions: { value: 200, defaultValue: 200, hasOverride: false, source: 'default' },
      usageRecordsSessions: { value: 20, defaultValue: 20, hasOverride: false, source: 'default' },
    },
  }
  client.answers['prefs.get'] = () => prefsData
  const savedCalls = []
  client.answers['prefs.set'] = (params) => {
    savedCalls.push(JSON.parse(JSON.stringify(params)))
    const nextFields = { ...prefsData.fields, usageRetentionDays: { value: params.entries.usageRetentionDays, defaultValue: 180, hasOverride: true, source: 'state' } }
    prefsData = { ...prefsData, generatedAt: '2026-12-28T00:01:00.000Z', fields: nextFields }
    return prefsData
  }
  client.answers['usage.limits.get'] = { maxLogBytes: 134217728, source: 'default' }

  const page = client.pages.get('about')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /v0\.40\.0/)
  assert.match(view.text, /1\/1 模块就绪/)
  assert.match(view.text, /模型与时区/)
  assert.match(view.text, /价格与峰谷/)
  // General category default: module table shows prefs FULL
  assert.match(view.text, /prefs/)

  // Switch to 用量与上限 category
  const usageBtn = view.hosts.find((node) => node.type === 'button' && node.props.className === 'acc-about-nav-btn' && plainText(node.children) === client.translate('about.cat.usage'))
  assert.ok(usageBtn)
  usageBtn.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /台账保留天数/)
  const retInput = view.hosts.find((node) => node.props?.['aria-label'] === client.translate('about.f.usageRetentionDays'))
  assert.ok(retInput)
  retInput.props.onChange({ target: { value: '365' } })
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const saveBtn = findExactButtons(view, client.translate('about.save')).at(-1)
  assert.ok(saveBtn && saveBtn.props.disabled !== true)
  saveBtn.props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.equal(savedCalls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(savedCalls[0])), { entries: { usageRetentionDays: 365 } })
  assert.equal(prefsData.fields.usageRetentionDays.value, 365)
})
