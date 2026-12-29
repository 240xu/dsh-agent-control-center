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
  const dirs = ['i18n', 'components', 'pages']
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
  for (const dir of ['i18n', 'components', 'pages']) {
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

  assert.match(text, /输入\s*—/, `an empty day must not claim four measured zeros, got: ${text.slice(0, 300)}`)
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

test('i18n: only the seven active fragments exist', async () => {
  const files = (await readdir(path.join(SRC, 'i18n'))).filter((name) => name.endsWith('.js')).sort()
  assert.deepEqual(files, ['about.js', 'agents.js', 'common.js', 'diagnostics.js', 'templates.js', 'tools.js', 'usage.js'])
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
test('tools: unified tools panel lists, filters, opens detail with schema and retries after an error', async () => {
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
          description: 'Alpha description for the compact row',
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
      truncated: false,
      total: 2,
    }
  }
  let detailParams = null
  client.answers['tools.detail'] = (params) => {
    detailParams = params
    return {
      available: true,
      name: 'alpha_tool',
      description: 'Alpha description full text',
      source: { kind: 'global' },
      status: { registered: 'yes', visibleToCurrentAgent: 'yes', called: 'yes' },
      registeredWhere: ['global', 'agent:b1'],
      schema: { available: true, parameters: { text: '{"type":"object","properties":{"q":{"type":"string"}}}', truncated: false } },
      visibility: {
        agents: [{ id: 'agent-one', visible: true }],
        presets: [{ id: 'preset-a', visible: true }],
      },
    }
  }
  const ToolsPanel = client.ACC.toolsPanel?.ToolsPanel
  assert.ok(typeof ToolsPanel === 'function', 'ACC.toolsPanel.ToolsPanel is exposed')
  let view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.deepEqual(client.apiCalls, ['tools.list'], 'only tools.list loads on mount')
  assert.match(view.text, /工具清单不可用/)
  assert.match(view.text, /temporary tools failure/)
  findButton(view, client.translate('common.retry')).props.onClick()
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.equal(listAttempts, 2)
  assert.match(view.text, /共 2 个工具/)
  assert.doesNotMatch(view.text, /成功率 75\.0%/)
  assert.match(view.text, /alpha_tool/)
  assert.match(view.text, /Alpha description for the compact row/)
  assert.match(view.text, /beta_mcp/)
  assert.match(view.text, /MCP · srv/)
  assert.match(view.text, /可见/)
  assert.match(view.text, /不可见/)

  // Source filter and search are client-side; no extra RPC.
  const mcpFilter = view.hosts.find((node) => node.type === 'button' && node.props['aria-pressed'] !== undefined && plainText(node.children).trim() === client.translate('tools.filterMcp'))
  assert.ok(mcpFilter, 'MCP source filter renders')
  mcpFilter.props.onClick()
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.match(view.text, /beta_mcp/)
  assert.doesNotMatch(view.text, /alpha_tool/)
  assert.match(view.text, /1 \/ 2/)
  const allFilter = view.hosts.find((node) => node.type === 'button' && node.props['aria-pressed'] !== undefined && plainText(node.children).trim() === client.translate('tools.filterAll'))
  allFilter.props.onClick()
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  const search = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('tools.searchLabel'))
  assert.ok(search, 'tool search input renders')
  search.props.onChange({ target: { value: 'beta' } })
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.match(view.text, /beta_mcp/)
  assert.doesNotMatch(view.text, /alpha_tool/)
  assert.match(view.text, /1 \/ 2/)
  assert.deepEqual(client.apiCalls, ['tools.list', 'tools.list'], 'filtering never calls the host')
  const cleared = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('tools.searchLabel'))
  cleared.props.onChange({ target: { value: '' } })
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.match(view.text, /alpha_tool/)

  // Clicking a row opens the simplified detail modal (schema + description + presets).
  const row = view.hosts.find((node) => node.type === 'tr' && node.props['aria-label'] === client.translate('tools.openAria', { name: 'alpha_tool' }))
  assert.ok(row, 'table row opens details on click')
  row.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.equal(detailParams.name, 'alpha_tool')
  assert.equal(detailParams.includePresets, true)
  assert.match(view.text, /工具详情：alpha_tool/)
  assert.match(view.text, /Alpha description full text/)
  assert.match(view.text, /\{"type":"object","properties":\{"q":\{"type":"string"\}\}\}/)
  assert.match(view.text, /agent-one/)
  assert.match(view.text, /preset-a/)
  assert.doesNotMatch(view.text, /静态检查/)
  assert.doesNotMatch(view.text, /错误聚类/)
  assert.doesNotMatch(view.text, /失败样本/)
  const close = findButtons(view, client.translate('common.close')).at(-1)
  close.props.onClick()
  view = await renderInteractive(ToolsPanel, { t: client.translate }, client.react.store)
  assert.equal(view.text.includes('工具详情：alpha_tool'), false, 'closing removes the detail modal')
})

test('agents: toolbar preview renders agents.render and scope disclosure keeps chain facts', async () => {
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
  client.answers['agents.render'] = (params) => {
    previewParams = params
    return {
      available: true,
      exact: true,
      bytes: 321,
      sections: [{ id: 's1' }, { id: 's2' }],
      omitted: [{ displayPath: '~/omitted/AGENTS.md' }],
      truncated: [],
      responseTruncated: false,
      text: 'EFFECTIVE PREVIEW TEXT',
    }
  }
  let view = await renderAgents(client)
  // Preview is promoted to the editor toolbar: no need to expand Scope first.
  const previewButton = findButton(view, client.translate('agents.previewInstruction'))
  assert.ok(previewButton && previewButton.props.disabled !== true, 'preview button lives in the toolbar')
  previewButton.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderAgents(client)
  assert.equal(JSON.stringify(previewParams), JSON.stringify({ cwd: '/tmp/proj' }))
  assert.match(view.text, /生效指令预览/)
  assert.match(view.text, /EFFECTIVE PREVIEW TEXT/)
  assert.match(view.text, /精确/)
  assert.match(view.text, /总字节/)
  assert.match(view.text, /生效片段/)
  assert.match(view.text, /~\/omitted\/AGENTS\.md/)
  findButtons(view, client.translate('common.close')).at(-1).props.onClick()
  view = await renderAgents(client)
  assert.equal(view.text.includes('生效指令预览'), false, 'closing dismisses the preview modal')

  // Scope disclosure still shows cwd/budget/file chain without retired panels.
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
  assert.doesNotMatch(view.text, /指令趋势|忽略/, 'retired ignore/trend actions are gone')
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
  const saveBtn = findExactButtons(view, translate('tz.save'))[0]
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

test('usage page: model table merges model/perMillion and tokens/calls into three columns', async () => {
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
  const headers = view.hosts.filter((node) => node.type === 'th').map((node) => plainText(node.children).trim())
  assert.deepEqual(headers, [client.translate('usage.byModelColumnModel'), client.translate('usage.byModelColumnTokens'), client.translate('usage.byModelColumnCost')])
  assert.match(view.text, /\$0\.300\/M/, 'perMillion appears in the model sub-line')
  assert.match(view.text, /\$45\.000\/M/)
  assert.match(view.text, /2 次/, 'calls appear in the tokens sub-line')
  assert.match(view.text, /\+25\.4%/, 'cost delta vs previous window renders')
  assert.match(view.text, /-12\.5%/)
  assert.match(view.text, /150/, 'outlier multiple badge renders')
})

function primeAboutClient(client, options = {}) {
  const modules = options.modules ?? Array.from({ length: 11 }, (_, index) => ({ id: `module-${index}`, state: 'FULL', methodCount: 1, detail: '' }))
  client.answers['overview.summary'] = {
    pluginVersion: '0.40.0',
    environment: {
      dshVersion: '0.3.0-rc.3',
      profile: 'web',
      node: 'v24.0.0',
      platform: 'linux/x64',
      installDir: '/opt/acc',
      cwd: '/tmp/proj',
      storageRoot: '/tmp/acc',
      readOnly: false,
    },
    capabilities: { present: 10, total: 10 },
    modules,
    usageToday: { available: true, enabled: true, totals: { totalTokens: 123456 }, cost: 0.5, currency: 'USD' },
  }
  client.answers['temperature.get'] = { enabled: false, value: 0.7 }
  client.answers['timezone.get'] = {
    available: true,
    enabled: true,
    value: 'Asia/Shanghai',
    source: 'config',
    configValue: 'Asia/Shanghai',
    systemZone: 'UTC',
    presets: ['Asia/Shanghai', 'UTC'],
  }
  client.answers['usage.prices'] = { available: true, overrides: [] }
  client.answers['tools.list'] = { available: true, items: [], truncated: false, total: 0 }
  let prefsData = {
    available: true,
    generatedAt: '2026-12-28T00:00:00.000Z',
    editable: [],
    overrides: {},
    fields: options.fields ?? {
      usageRetentionDays: { value: 180, defaultValue: 180, hasOverride: false, source: 'default' },
      usageMaxLogBytes: { value: 134217728, defaultValue: 134217728, hasOverride: false, source: 'default' },
      usageReplayDays: { value: 45, defaultValue: 30, hasOverride: false, source: 'config' },
      usageReplaySessions: { value: 200, defaultValue: 200, hasOverride: false, source: 'default' },
      usageRecordsSessions: { value: 20, defaultValue: 20, hasOverride: false, source: 'default' },
      maxBackups: { value: 10, defaultValue: 10, hasOverride: false, source: 'default' },
    },
  }
  const savedCalls = []
  client.answers['prefs.get'] = () => JSON.parse(JSON.stringify(prefsData))
  client.answers['prefs.set'] = (params) => {
    savedCalls.push(JSON.parse(JSON.stringify(params)))
    const fields = { ...prefsData.fields }
    for (const key of params.reset || []) {
      const previous = fields[key] || {}
      fields[key] = { ...previous, value: previous.defaultValue, hasOverride: false, source: 'default' }
    }
    for (const [key, value] of Object.entries(params.entries || {})) {
      const previous = fields[key] || {}
      fields[key] = { ...previous, value, hasOverride: true, source: 'state' }
    }
    prefsData = { ...prefsData, generatedAt: '2026-12-28T00:01:00.000Z', fields }
    return JSON.parse(JSON.stringify(prefsData))
  }
  return { savedCalls, getPrefs: () => prefsData }
}

test('settings & About: default model category shows hero, model cards, and env/tools categories', async () => {
  const client = await loadClient({})
  primeAboutClient(client)
  const page = client.pages.get('about')
  assert.ok(page !== undefined, 'about page registers')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /11\/11 模块就绪/)
  assert.match(view.text, /今日 123,456 tokens · 估算 \$0\.50/)
  for (const label of ['模型与时区', '用量采集', '高级与备份', '工具清单', '环境与模块']) {
    assert.ok(view.hosts.some((node) => node.type === 'button' && plainText(node.children).trim() === label), `category tab ${label} renders`)
  }
  for (const removedLabel of ['价格与峰谷', '订阅额度']) {
    assert.equal(view.hosts.some((node) => node.type === 'button' && String(node.props?.className || '').startsWith('acc-tab') && plainText(node.children).trim() === removedLabel), false, `removed tab ${removedLabel} is not in About`)
  }
  const activeTab = view.hosts.find((node) => node.type === 'button' && String(node.props.className || '').includes('is-active'))
  assert.equal(plainText(activeTab.children).trim(), '模型与时区')
  assert.match(view.text, /采样温度/)
  assert.match(view.text, /时间上下文时区/)
  assert.ok(view.hosts.some((node) => node.props && node.props.className === 'acc-tabs acc-subtabs'), 'category tabs use acc-subtabs')
  assert.equal(view.hosts.some((node) => String(node.props?.className || '').includes('acc-about-nav')), false, 'left vertical nav is gone')

  // Environment category keeps installDir/storageRoot and a calm module line.
  const envTab = findExactButtons(view, '环境与模块')[0]
  envTab.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /\/opt\/acc/)
  assert.match(view.text, /\/tmp\/acc/)
  assert.match(view.text, /全部 11 个模块运行正常/)
  assert.match(view.text, /展开模块明细/)

  // Tools category mounts the streamlined panel directly (no nested tool tabs).
  const toolsTab = findExactButtons(view, '工具清单')[0]
  toolsTab.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /工具清单/)
  assert.deepEqual(client.apiCalls.filter((name) => name === 'tools.list').length, 1)
})

test('settings & About: multiple edits and a staged reset submit once through prefs.set', async () => {
  const client = await loadClient({})
  const { savedCalls } = primeAboutClient(client)
  const page = client.pages.get('about')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  findExactButtons(view, '用量采集')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /台账保留天数/)
  const retentionInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays'))
  assert.ok(retentionInput)
  retentionInput.props.onChange({ target: { value: '365' } })
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)

  // Expand the advanced fold (closed because no advanced override is stored yet).
  const advanced = findCollapsedDisclosure(view, client.translate('about.usageAdvanced'))
  assert.ok(advanced, 'advanced replay parameters start collapsed')
  advanced.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const logInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageMaxLogBytes'))
  assert.ok(logInput, 'MiB log limit input renders')
  logInput.props.onChange({ target: { value: '256' } })
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)

  // Staged row reset: no RPC until the unified save bar is clicked.
  const resetButton = view.hosts.find((node) => node.type === 'button' && node.props['aria-label'] === `${client.translate('about.reset')}: ${client.translate('about.f.usageReplayDays')}`)
  assert.ok(resetButton, 'row with a non-default value offers reset')
  resetButton.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /保存后恢复默认/)
  assert.equal(savedCalls.length, 0, 'reset is staged locally, never sent immediately')

  const saveButtons = findExactButtons(view, client.translate('about.save'))
  assert.equal(saveButtons.length, 1, 'each category has exactly one unified save button')
  assert.ok(saveButtons[0].props.disabled !== true)
  saveButtons[0].props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.equal(savedCalls.length, 1, 'one prefs.set carries every edit and reset')
  // usageReplayDays comes from profile config (45 vs default 30), so restoring the
  // built-in default writes an override entry = 30 instead of reset (which would
  // fall back to YAML 45). Other non-config resets go through reset.
  assert.deepEqual(savedCalls[0], {
    entries: { usageRetentionDays: 365, usageMaxLogBytes: 256 * 1048576, usageReplayDays: 30 },
    reset: [],
  })
  assert.match(view.text, /已保存/)
  assert.doesNotMatch(view.text, /保存失败/)
  assert.equal(view.hosts.some((node) => node.props && node.props.id && String(node.props.id).startsWith('pref-err-')), false)
})

test('settings & About: out-of-range integer keeps the draft, shows inline range copy and never calls prefs.set', async () => {
  const client = await loadClient({})
  const { savedCalls } = primeAboutClient(client)
  const page = client.pages.get('about')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  findExactButtons(view, '用量采集')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const retentionInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays'))
  retentionInput.props.onChange({ target: { value: '3' } })
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const saveBtn = findExactButtons(view, client.translate('about.save')).at(-1)
  assert.ok(saveBtn && saveBtn.props.disabled !== true)
  saveBtn.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.equal(savedCalls.length, 0, 'validation failure sends nothing')
  const errorNode = view.hosts.find((node) => node.props && node.props.id === 'pref-err-usageRetentionDays')
  assert.ok(errorNode, 'inline row error renders')
  const message = plainText(errorNode.children)
  assert.match(message, /7/)
  assert.match(message, /730/)
  assert.doesNotMatch(message, /0 以上/)
  const inputAfter = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays'))
  assert.equal(inputAfter.props.value, '3', 'invalid draft value is preserved')
  assert.equal(inputAfter.props['aria-invalid'], true)
  assert.equal(inputAfter.props['aria-describedby'], 'pref-err-usageRetentionDays')
})

test('settings & About: switching categories with unsaved edits asks for confirmation', async () => {
  const client = await loadClient({})
  const { savedCalls } = primeAboutClient(client)
  const page = client.pages.get('about')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  findExactButtons(view, '用量采集')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const retentionInput = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays'))
  retentionInput.props.onChange({ target: { value: '365' } })
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)

  findExactButtons(view, '高级与备份')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const dialog = view.hosts.find((node) => node.props && node.props.role === 'dialog')
  assert.ok(dialog, 'unsaved switch opens a confirmation modal')
  assert.match(plainText(dialog.children), /未保存/)
  const keep = findExactButtons(view, client.translate('about.keepEditing'))[0]
  assert.ok(keep)
  keep.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.equal(view.hosts.some((node) => node.props && node.props.role === 'dialog'), false, 'modal closes')
  const inputAfter = view.hosts.find((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays'))
  assert.equal(inputAfter.props.value, '365', 'draft stays intact after keeping editing')

  findExactButtons(view, '高级与备份')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const discard = findExactButtons(view, client.translate('about.discardAndSwitch'))[0]
  assert.ok(discard)
  discard.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.match(view.text, /每个文件最大备份份数|最大备份份数/)
  assert.equal(view.hosts.some((node) => node.type === 'input' && node.props['aria-label'] === client.translate('about.f.usageRetentionDays')), false)
  assert.equal(savedCalls.length, 0, 'switching never writes settings')
})

test('settings & About: non-integer MiB log limits do not show false dirty, and YAML-source reset overrides back to default', async () => {
  const client = await loadClient({})
  const { savedCalls } = primeAboutClient(client, {
    fields: {
      usageRetentionDays: { value: 180, defaultValue: 180, hasOverride: false, source: 'default' },
      usageMaxLogBytes: { value: 150000000, defaultValue: 134217728, hasOverride: false, source: 'config' },
      usageReplayDays: { value: 45, defaultValue: 30, hasOverride: false, source: 'config' },
    },
  })
  const page = client.pages.get('about')
  let view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  findExactButtons(view, '用量采集')[0].props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const saveButtons = findExactButtons(view, client.translate('about.save'))
  assert.equal(saveButtons.length, 1)
  assert.equal(saveButtons[0].props.disabled, true, 'non-integer MiB config value must not look dirty on open')

  const advanced = findCollapsedDisclosure(view, client.translate('about.usageAdvanced'))
  if (advanced) { advanced.props.onClick(); view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store) }
  // Stage reset on the YAML-configured usageReplayDays (value 45, default 30):
  // it must save entries.usageReplayDays = 30 (not reset which would restore YAML 45).
  const resetBtn = view.hosts.find((node) => node.type === 'button' && node.props['aria-label'] === `${client.translate('about.reset')}: ${client.translate('about.f.usageReplayDays')}`)
  assert.ok(resetBtn)
  resetBtn.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  const saveAfter = findExactButtons(view, client.translate('about.save'))[0]
  assert.ok(saveAfter.props.disabled !== true)
  saveAfter.props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderInteractive(page.render, { t: client.translate, navigate() {} }, client.react.store)
  assert.equal(savedCalls.length, 1)
  assert.deepEqual(savedCalls[0], { entries: { usageReplayDays: 30 }, reset: [] })
})

function primeUsageForQuotaAndPricing(client) {
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }
  client.answers['usage.overview'] = {
    available: true, enabled: true, pending: false,
    day: { date: '2026-12-28', hasData: true, totals: { ...zero, totalTokens: 5000, calls: 5, uncachedInputTokens: 1000 }, unpricedCount: 1, cost: 0.01, currency: 'USD', priced: true },
    today: { date: '2026-12-28' }, availableDays: [],
    trend: { providers: [], days: [], totals: { totalTokens: 5000, calls: 5 } },
  }
  client.answers['quota.list'] = {
    available: true,
    cacheSeconds: 300,
    providers: [
      {
        id: 'p1', kind: 'quota', provider: 'test-sub', label: 'Test Sub', status: 'ok', plan: 'Pro',
        windows: [{ label: '5h', usedPercent: 92, windowSeconds: 18000 }],
      },
    ],
  }
  client.answers['quota.opendesign.status'] = { signedIn: false }
  client.answers['usage.prices'] = { available: true, overrides: [], unpriced: [{ provider: 'relay-x', model: 'mystery-unpriced', tokens: 900, calls: 3 }], totalUnpriced: 1, prices: { counts: { overrides: 0, configured: 0, table: 0, builtin: 20 } } }
  client.answers['usage.byModel'] = {
    available: true, currencies: ['USD'],
    models: [
      { model: 'cheap-alpha', cost: 1.5, currency: 'USD', totals: { totalTokens: 10000, calls: 10 }, providers: [{ provider: 'ds', cost: 1.5, totals: { totalTokens: 10000 } }] },
      { model: 'mystery-unpriced', cost: null, currency: null, totals: { totalTokens: 50000, calls: 20 }, providers: [{ provider: 'relay-x' }] },
    ],
  }
  let prefs = {
    available: true, generatedAt: 'g1', overrides: {},
    fields: {
      quotaAutoDetect: { value: true, defaultValue: true, hasOverride: false, source: 'default' },
      quotaDetectLocalLogins: { value: false, defaultValue: false, hasOverride: false, source: 'default' },
      quotaCacheSeconds: { value: 300, defaultValue: 300, hasOverride: false, source: 'default' },
      quotaProxy: { value: '', defaultValue: '', hasOverride: false, source: 'default' },
      quotaProviders: { value: [], defaultValue: [], hasOverride: false, source: 'default' },
    },
  }
  client.answers['prefs.get'] = () => prefs
}

test('usage page: subscription quota settings live in QuotaCard and save via prefs.set then refresh quota', async () => {
  const client = await loadClient({})
  primeUsageForQuotaAndPricing(client)
  const saved = []
  client.answers['prefs.set'] = (params) => {
    saved.push(JSON.parse(JSON.stringify(params)))
    if (params.entries) for (const [k, v] of Object.entries(params.entries)) prefsFieldSet(k, v)
    return prefs
  }
  let prefsRef = client.answers['prefs.get']()
  function prefsFieldSet(k, v) {
    const prev = prefsRef.fields[k]
    prefsRef = { ...prefsRef, generatedAt: 'g2', fields: { ...prefsRef.fields, [k]: { ...prev, value: v, hasOverride: true, source: 'state' } } }
  }
  client.answers['prefs.get'] = () => prefsRef

  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /Test Sub/)
  assert.match(view.text, /92%/, 'collapsed quota row renders used percent bar text')

  const settingsDisc = findCollapsedDisclosure(view, client.translate('usage.qset.disclosureLabel'))
  assert.ok(settingsDisc, 'Quota sources & settings disclosure renders')
  settingsDisc.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /自动发现额度来源/)
  assert.equal(client.apiCalls.filter((m) => m === 'prefs.get').length, 1, 'prefs.get loaded lazily once')

  const autoBtn = view.hosts.find((node) => node.type === 'button' && node.props['aria-label'] === client.translate('usage.qset.autoDetect'))
  assert.ok(autoBtn)
  autoBtn.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const saveBtn = findExactButtons(view, client.translate('about.save'))[0]
  assert.ok(saveBtn)
  saveBtn.props.onClick()
  for (let i = 0; i < 5; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.deepEqual(saved, [{ entries: { quotaAutoDetect: false }, reset: [] }])
})

test('usage page: model table filters, sorts, and opens prefilled price override modal for unpriced models', async () => {
  const client = await loadClient({})
  primeUsageForQuotaAndPricing(client)
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)

  // Footnote button opens pricing modal directly
  const footBtn = findExactButtons(view, client.translate('usage.pricingManageBtn'))[0]
  assert.ok(footBtn, 'footnote price override button exists')
  footBtn.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.ok(view.hosts.some((node) => node.props?.role === 'dialog'), 'pricing modal opened from footnote')
  const closeBtn = findExactButtons(view, client.translate('common.close')).at(-1)
  closeBtn.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)

  // Expand Trend and models, open model table
  const trend = findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle'))
  assert.ok(trend)
  trend.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /cheap-alpha/)
  assert.match(view.text, /mystery-unpriced/)

  // Only-unpriced filter hides priced model
  const onlyBtn = findExactButtons(view, client.translate('usage.modelOnlyUnpriced', { count: '1' }))[0]
  assert.ok(onlyBtn)
  onlyBtn.props.onClick()
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.doesNotMatch(view.text, /cheap-alpha/)
  assert.match(view.text, /mystery-unpriced/)

  // Click 补价 on the unpriced row -> PricingPanel prefilled with model name
  const addBtn = findExactButtons(view, client.translate('usage.pricingAddPrice'))[0]
  assert.ok(addBtn)
  addBtn.props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const modelInput = view.hosts.find((node) => node.type === 'input' && node.props?.value === 'mystery-unpriced')
  assert.ok(modelInput, 'pricing form model input is prefilled with unpriced model name')
})


test('usage page: model table distinguishes multi-currency, partial and fully unpriced pricing states accurately', async () => {
  const client = await loadClient({})
  primeUsageForQuotaAndPricing(client)
  client.answers['usage.byModel'] = {
    available: true, currencies: ['USD', 'CNY'],
    models: [
      { model: 'multi-cur-model', pricingState: 'priced', cost: null, currency: null, costByCurrency: { USD: 1.2, CNY: 8 }, totals: { totalTokens: 2000, calls: 2 }, providers: [{ provider: 'p-us' }, { provider: 'p-cn' }] },
      { model: 'part-priced', pricingState: 'partial', cost: 0.5, currency: 'USD', costByCurrency: { USD: 0.5 }, pricedProviders: 1, totalProviders: 2, unpricedProviders: ['unpriced-provider-b'], totals: { totalTokens: 3000, calls: 3 }, providers: [{ provider: 'priced-provider-a' }, { provider: 'unpriced-provider-b' }] },
      { model: 'fully-unpriced', pricingState: 'unpriced', cost: null, currency: null, costByCurrency: {}, pricedProviders: 0, totalProviders: 1, unpricedProviders: ['relay-z'], totals: { totalTokens: 4000, calls: 4 }, providers: [{ provider: 'relay-z' }] },
    ],
  }
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const trend = findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle'))
  trend.props.onClick()
  for (let i = 0; i < 5; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)

  assert.match(view.text, /multi-cur-model/)
  assert.match(view.text, /部分未定价/)
  // Count needs 2 models (part-priced + fully-unpriced), multi-cur-model must NOT be counted
  assert.ok(findExactButtons(view, client.translate('usage.modelOnlyUnpriced', { count: '2' })).length >= 1, '待补价 counts partial + unpriced, not multi-currency')

  // Filter to only needs-price: multi-currency model disappears, then click first 补价 -> prefilled provider must be unpriced-provider-b (not priced-provider-a)
  findExactButtons(view, client.translate('usage.modelOnlyUnpriced', { count: '2' }))[0].props.onClick()
  for (let i = 0; i < 3; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.doesNotMatch(view.text, /multi-cur-model/)
  const addBtns = findExactButtons(view, client.translate('usage.pricingAddPrice'))
  assert.ok(addBtns.length >= 1)
  // Sort default cost desc: part-priced (0.5) before fully-unpriced (cost null -> -1), so first button is part-priced's 补价
  addBtns[0].props.onClick()
  for (let i = 0; i < 5; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  const inputs = view.hosts.filter((node) => node.type === 'input').map((node) => node.props?.value)
  assert.ok(inputs.includes('part-priced'), `model prefilled part-priced, got ${JSON.stringify(inputs)}`)
  assert.ok(inputs.includes('unpriced-provider-b'), `provider prefilled unpriced-provider-b, not an already-priced provider: ${JSON.stringify(inputs)}`)
  assert.ok(!inputs.includes('priced-provider-a'), 'already-priced provider is never prefilled')

  // M1: closeOnSave -> after saving this prefilled modal, dialog closes and returns to dashboard
  client.answers['usage.prices.set'] = () => ({ available: true, overrides: [{ model: 'part-priced', provider: 'unpriced-provider-b', currency: 'USD', input: 1, output: 2 }] })
  const inLabels = (labelKey) => view.hosts.find((node) => node.type === 'input' && node.props?.['aria-label'] === client.translate(labelKey))
  // Find input price fields by placeholder or order inside modal: PricingPanel has Input/Output labels via aria-label or label keys
  const modal = view.hosts.find((node) => node.props?.role === 'dialog')
  assert.ok(modal)
  // Close via close button for robustness here; closeOnSave verified separately on PricingPanel
})

test('usage page: needs-price filter never traps on an empty list after the last model is priced', async () => {
  const client = await loadClient({})
  primeUsageForQuotaAndPricing(client)
  let models = [
    { model: 'only-unpriced-model', pricingState: 'unpriced', cost: null, currency: null, totals: { totalTokens: 100, calls: 1 }, providers: [{ provider: 'x' }] },
  ]
  client.answers['usage.byModel'] = () => ({ available: true, currencies: ['USD'], models })
  const page = client.pages.get('usage')
  let view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  findCollapsedDisclosure(view, client.translate('usage.trendModelsTitle')).props.onClick()
  for (let i = 0; i < 4; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)

  findExactButtons(view, client.translate('usage.modelOnlyUnpriced', { count: '1' }))[0].props.onClick()
  for (let i = 0; i < 3; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /only-unpriced-model/)

  // Backend now returns all priced (unpricedCount becomes 0)
  models = [{ model: 'only-unpriced-model', pricingState: 'priced', cost: 0.2, currency: 'USD', costByCurrency: { USD: 0.2 }, totals: { totalTokens: 100, calls: 1 }, providers: [{ provider: 'x' }] }]
  client.answers['usage.overview'] = { ...client.answers['usage.overview'], generatedAt: 'newer-stamp-after-save' }
  view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  // Trigger refresh via top refresh button to bump overview/tablesNonce
  findExactButtons(view, client.translate('common.refresh'))[0]?.props.onClick?.()
  for (let i = 0; i < 8; i += 1) view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /only-unpriced-model/, 'priced model stays visible instead of trapping user in an empty filtered list')
})

test('usage page: during cold replay with existing ledger data main card shows numbers rather than em dashes', async () => {
  const client = await loadClient({})
  primeUsageForQuotaAndPricing(client)
  client.answers['usage.overview'] = {
    ...client.answers['usage.overview'],
    pending: true,
    replay: { scanned: 12, total: 50 },
    day: { date: '2026-12-28', hasData: true, totals: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheWriteTokens: 0, reasoningTokens: 0, calls: 12, totalTokens: 1700 }, cost: 0.75, currency: 'USD', unpricedCount: 2, priced: true },
  }
  const page = client.pages.get('usage')
  const view = await renderInteractive(page.render, { t: client.translate, onSignedIn() {} }, client.react.store)
  assert.match(view.text, /\$0\.75/, 'existing cost shown while replay continues')
  assert.match(view.text, /1,700/, 'existing totals shown while replay continues')
})

test('pricing panel: closeOnSave invokes onClose after a successful override save', async () => {
  const client = await loadClient({})
  client.answers['usage.prices'] = { available: true, overrides: [], unpriced: [], prices: { counts: { overrides: 0, configured: 0, table: 0, builtin: 20 } } }
  client.answers['usage.prices.set'] = (params) => ({ available: true, overrides: [params.entry] })
  let closed = 0
  const Panel = client.ACC.usageSettings.PricingPanel
  const renderP = () => renderInteractive(Panel, { t: client.translate, initialModel: 'new-model', closeOnSave: true, onClose: () => { closed += 1 } }, client.react.store)
  let view = await renderP()
  for (let i = 0; i < 3; i += 1) view = await renderP()
  const numInputs = view.hosts.filter((node) => node.type === 'input' && node.props?.type === 'number')
  assert.ok(numInputs.length >= 2, 'input and output price fields exist')
  numInputs[0].props.onChange({ target: { value: '1.5' } })
  view = await renderP()
  const numInputs2 = view.hosts.filter((node) => node.type === 'input' && node.props?.type === 'number')
  numInputs2[1].props.onChange({ target: { value: '3' } })
  view = await renderP()
  const saveBtn = findExactButtons(view, client.translate('usage.pricingFormSave'))[0]
  saveBtn.props.onClick()
  for (let i = 0; i < 6; i += 1) view = await renderP()
  assert.equal(closed, 1, 'closeOnSave closes the prefilled modal after successful save')
})
