/* ---------------------------------------------------------------------------
 * ACC kernel — shared runtime attached to every page script.
 *
 * This file is a plain script (no imports/exports): it is concatenated inside
 * the client bundle factory by scripts/build-client.mjs, so it shares one
 * closure with i18n fragments, pages and app.js. `React`, `h`, `ACC_VERSION`
 * come from the generated factory preamble.
 * ------------------------------------------------------------------------- */

const ACC = {
  /** locale namespace registered with the host */
  NS: 'acc',
  version: typeof ACC_VERSION === 'string' ? ACC_VERSION : '0.0.0',
  /** transport prefixes (document-relative, subpath-safe) */
  apiPath: '__agent-control-center/api',
  healthPath: '__agent-control-center/health',
  packPath: '__agent-control-center/pack',
  pages: [],
  i18n: { zh: Object.create(null), en: Object.create(null) },
}

/**
 * One browser-side failure with a stable code. `code === 'network'` means the
 * host was unreachable; `protocol` means the response was not our envelope.
 */
ACC.ApiError = class ApiError extends Error {
  /** @param {string} code @param {string} message @param {{ hint?: string, status?: number }} [options] */
  constructor(code, message, options) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.hint = options && options.hint
    this.status = options && options.status
  }
}

/** @param {{ zh?: Record<string, string>, en?: Record<string, string> }} dictionary */
ACC.addI18n = function addI18n(dictionary) {
  for (const language of ['zh', 'en']) {
    const fragment = dictionary[language]
    if (fragment === undefined) continue
    for (const [key, value] of Object.entries(fragment)) {
      if (typeof value !== 'string') throw new Error(`ACC i18n: ${language}.${key} must be a string`)
      if (Object.prototype.hasOwnProperty.call(ACC.i18n[language], key)) {
        throw new Error(`ACC i18n: duplicate key ${language}.${key}`)
      }
      ACC.i18n[language][key] = value
    }
  }
}

/** @returns {'zh' | 'en'} the dictionary matching the document language */
ACC.lang = function lang() {
  let tag = ''
  try {
    tag = String(document.documentElement.lang || '').toLowerCase()
  } catch {
    // no document (build-time probe): assume English so the fallback keys stay ASCII
  }
  if (tag.startsWith('zh')) return 'zh'
  return 'en'
}

/**
 * Translate a shared key without the host `t` binder. Only for text an
 * ingredient component must render on its own (button labels, default state
 * titles); page copy still goes through the host-bound `t`.
 * @param {string} key
 * @param {string} [fallback] used when neither dictionary has the key
 * @returns {string}
 */
ACC.t = function translate(key, fallback) {
  const language = ACC.lang()
  const value = ACC.i18n[language][key]
  if (typeof value === 'string') return value
  const other = language === 'en' ? ACC.i18n.zh[key] : ACC.i18n.en[key]
  if (typeof other === 'string') return other
  return fallback === undefined ? key : fallback
}

/**
 * @param {{
 *   id: string,
 *   titleKey: string,
 *   group?: 'edit' | 'insight' | 'maintain',
 *   order?: number,
 *   descriptionKey?: string,
 *   icon?: string,
 *   render: (props: { t: (key: string, values?: Record<string, string | number>) => string }) => unknown,
 * }} definition
 */
ACC.registerPage = function registerPage(definition) {
  if (definition === null || typeof definition !== 'object') throw new Error('ACC page: definition required')
  if (typeof definition.id !== 'string' || definition.id.length === 0) throw new Error('ACC page: id required')
  if (typeof definition.titleKey !== 'string') throw new Error(`ACC page ${definition.id}: titleKey required`)
  if (typeof definition.render !== 'function') throw new Error(`ACC page ${definition.id}: render required`)
  if (ACC.pages.some((page) => page.id === definition.id)) throw new Error(`ACC page: duplicate id ${definition.id}`)
  ACC.pages.push({
    id: definition.id,
    titleKey: definition.titleKey,
    group: typeof definition.group === 'string' ? definition.group : undefined,
    descriptionKey: definition.descriptionKey,
    icon: typeof definition.icon === 'string' ? definition.icon : undefined,
    order: typeof definition.order === 'number' ? definition.order : 100,
    inConsole: definition.inConsole !== false,
    render: definition.render,
  })
}

/** @returns {readonly object[]} pages ordered by `order`, then id */
ACC.pagesSorted = function pagesSorted() {
  return [...ACC.pages].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
}

/**
 * Pages the console lists in its own navigation. A page whose home is a
 * first-level settings section (使用统计) still registers itself so the section
 * can render it and deep links keep resolving, but it must not appear twice.
 * @returns {ReturnType<typeof ACC.pagesSorted>}
 */
ACC.consolePages = function consolePages() {
  return ACC.pagesSorted().filter((page) => page.inConsole !== false)
}

/**
 * Call one host method through the plugin transport.
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<unknown>}
 */
ACC.api = async function api(method, params, options) {
  const url = new URL(ACC.apiPath, document.baseURI)
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ method, params: params === undefined ? {} : params }),
      signal: options && options.signal,
    })
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new ACC.ApiError('network', ACC.t('common.networkError'), { hint: String((error && error.message) || error) })
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    throw new ACC.ApiError('protocol', ACC.t('common.protocolError').replace('{status}', String(response.status)), { status: response.status })
  }
  if (payload !== null && typeof payload === 'object' && payload.ok === true) return payload.value
  const detail = (payload && payload.error) || {}
  throw new ACC.ApiError(detail.code || 'internal', detail.message || ACC.t('common.httpFailed').replace('{status}', String(response.status)), {
    hint: detail.hint,
    status: response.status,
  })
}

/** @param {{ signal?: AbortSignal }} [options] @returns {Promise<object>} */
ACC.health = async function health(options) {
  const url = new URL(ACC.healthPath, document.baseURI)
  const response = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: options && options.signal })
  const payload = await response.json()
  if (!payload || payload.ok !== true) throw new ACC.ApiError('protocol', ACC.t('common.protocolError').replace('{status}', String(response.status)), { status: response.status })
  return payload.value
}

/* -------------------------------------------------------------------------- */
/* React helpers                                                              */
/* -------------------------------------------------------------------------- */

const { useState, useEffect, useMemo, useRef, useCallback } = React

/**
 * Run one async loader on mount / whenever `deps` change; exposes
 * loading / ready / error plus `reload`. Aborts on unmount.
 * @template T
 * @param {(context: { signal: AbortSignal }) => Promise<T>} loader
 * @param {readonly unknown[]} deps
 * @returns {{ status: 'loading' | 'ready' | 'error', data?: T, error?: Error, reload: () => void }}
 */
ACC.useAsync = function useAsync(loader, deps) {
  const [state, setState] = useState({ status: 'loading' })
  const [nonce, setNonce] = useState(0)
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    // A reload keeps the previous answer on screen: blanking a populated page
    // to show "loading" loses the data the reader was using, and a failed
    // refresh then replaced everything with an error block. Callers decide what
    // to show for `loading` / `error` and can still read `data`.
    setState((previous) => (previous.data === undefined ? { status: 'loading' } : { status: 'loading', data: previous.data }))
    Promise.resolve()
      .then(() => loaderRef.current({ signal: controller.signal }))
      .then(
        (data) => {
          if (alive) setState({ status: 'ready', data })
        },
        (error) => {
          if (!alive) return
          if (error && error.name === 'AbortError') return
          setState((previous) => ({ status: 'error', error, ...(previous.data === undefined ? {} : { data: previous.data }) }))
        },
      )
    return () => {
      alive = false
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce])
  return { ...state, reload: useCallback(() => setNonce((value) => value + 1), []) }
}

/* -------------------------------------------------------------------------- */
/* Icons                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 16px stroke icons (`stroke=currentColor`), the same weight as the host
 * settings sidebar. Each entry is a list of `[tag, attributes]` pairs.
 * @type {Record<string, Array<[string, Record<string, unknown>]>>}
 */
const ACC_ICONS = {
  overview: [
    ['rect', { x: 2.25, y: 2.25, width: 4.6, height: 4.6, rx: 1 }],
    ['rect', { x: 9.15, y: 2.25, width: 4.6, height: 4.6, rx: 1 }],
    ['rect', { x: 2.25, y: 9.15, width: 4.6, height: 4.6, rx: 1 }],
    ['rect', { x: 9.15, y: 9.15, width: 4.6, height: 4.6, rx: 1 }],
  ],
  agents: [
    ['path', { d: 'M3.9 1.9h4.85L12.1 5.25v8.85H3.9z' }],
    ['path', { d: 'M8.6 2.1v3.4h3.4' }],
    ['path', { d: 'M5.9 8.4h4.2M5.9 10.9h4.2' }],
  ],
  tools: [
    ['path', { d: 'M9.85 4.35a3.9 3.9 0 0 0-4.7 4.86L1.9 12.46a1.35 1.35 0 0 0 1.91 1.91l3.25-3.25a3.9 3.9 0 0 0 4.86-4.7l-2.2 2.2-1.7-.4-.4-1.7z' }],
  ],
  sessions: [
    ['path', { d: 'M3.9 2.9h8.2a1.25 1.25 0 0 1 1.25 1.25v5.4a1.25 1.25 0 0 1-1.25 1.25H8.55l-2.8 2.45V10.8H3.9a1.25 1.25 0 0 1-1.25-1.25v-5.4A1.25 1.25 0 0 1 3.9 2.9Z' }],
    ['path', { d: 'M5.9 6.15h4.2M5.9 8.35h2.8' }],
  ],
  meta: [
    ['circle', { cx: 8, cy: 8, r: 6.15 }],
    ['path', { d: 'M8 7.2v4.1' }],
    ['circle', { cx: 8, cy: 4.85, r: 0.72, fill: 'currentColor', stroke: 'none' }],
  ],
  // A rising three-bar chart: the settings nav and the usage page share this
  // one glyph so the section and its page read as the same thing.
  usage: [
    ['path', { d: 'M2.6 13.2h10.8' }],
    ['path', { d: 'M4.6 13.2V9.6' }],
    ['path', { d: 'M8 13.2V6.1' }],
    ['path', { d: 'M11.4 13.2V3.7' }],
  ],
  // The plugin's own four-tile mark (three tiles and a plus), matching icon.svg.
  console: [
    ['rect', { x: 2, y: 2, width: 4.9, height: 4.9, rx: 1.2 }],
    ['rect', { x: 9.1, y: 2, width: 4.9, height: 4.9, rx: 1.2 }],
    ['rect', { x: 2, y: 9.1, width: 4.9, height: 4.9, rx: 1.2 }],
    ['path', { d: 'M9.35 11.55h4.4M11.55 9.35v4.4' }],
  ],
  diagnostics: [['path', { d: 'M1.8 8h3.05l1.5-3.5L8.6 11.5l1.45-3.5h3.15' }]],
  templates: [
    ['rect', { x: 5.3, y: 5.3, width: 8, height: 8, rx: 1.5 }],
    ['path', { d: 'M3.4 10.6V4.15A1.35 1.35 0 0 1 4.75 2.8h6.2' }],
  ],
  // Remote access: a tunnel mouth opening onto a link.
  remote: [
    ['path', { d: 'M2.2 6.2a5.8 5.8 0 0 1 11.6 0' }],
    ['path', { d: 'M2.2 6.2v3.6a1 1 0 0 0 1 1h9.6a1 1 0 0 0 1-1V6.2' }],
    ['path', { d: 'M6.1 11.3v-2.1a1.9 1.9 0 0 1 3.8 0v2.1' }],
  ],
  inbox: [
    ['path', { d: 'M2.05 9.4h3.1l.95 1.65h3.8l.95-1.65h3.1' }],
    ['path', { d: 'M2.05 9.4 3.75 3.5a1.2 1.2 0 0 1 1.15-.85h6.2a1.2 1.2 0 0 1 1.15.85l1.7 5.9v3.15H2.05z' }],
  ],
  alert: [
    ['path', { d: 'M8 2.55 14.3 13.45H1.7z' }],
    ['path', { d: 'M8 6.35v3.15' }],
    ['circle', { cx: 8, cy: 11.45, r: 0.68, fill: 'currentColor', stroke: 'none' }],
  ],
  retry: [
    ['path', { d: 'M13.3 8a5.3 5.3 0 1 1-1.55-3.75' }],
    ['path', { d: 'M13.35 2.85v3.95h-3.95' }],
  ],
  close: [['path', { d: 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6' }]],
  // Pages added in 0.3.0 (instruction preview, session export).
  'file-text': [
    ['path', { d: 'M3.9 1.9h4.85L12.1 5.25v8.85H3.9z' }],
    ['path', { d: 'M8.6 2.1v3.4h3.4' }],
    ['path', { d: 'M5.9 7.5h4.2M5.9 10h4.2' }],
  ],
  // A box with a lid: the workspace package page.
  package: [
    ['path', { d: 'M2.6 5.4 8 2.6l5.4 2.8v5.2L8 13.4 2.6 10.6z' }],
    ['path', { d: 'M2.6 5.4 8 8.2l5.4-2.8' }],
    ['path', { d: 'M8 8.2v5.2' }],
  ],
  download: [
    ['path', { d: 'M8 2.2v7.1' }],
    ['path', { d: 'M5.1 6.6 8 9.5l2.9-2.9' }],
    ['path', { d: 'M2.9 11.2v1.35a1.2 1.2 0 0 0 1.2 1.2h7.8a1.2 1.2 0 0 0 1.2-1.2v-1.35' }],
  ],
  check: [['path', { d: 'M3.3 8.4 6.3 11.4 12.7 5.1' }]],
  dot: [['circle', { cx: 8, cy: 8, r: 2.4 }]],
}

/* -------------------------------------------------------------------------- */
/* Shared components                                                          */
/* -------------------------------------------------------------------------- */

const C = {}

/**
 * Host UI primitives are seed modules of the client loader (the only external
 * specifiers a plugin may require). They are probed once: a host build that
 * does not expose them falls back to the inline dialog below.
 */
const PRIMITIVES = (() => {
  try {
    return require('@deepseek-ai/dsh-client-ui-primitives')
  } catch {
    return undefined
  }
})()

/**
 * Information the pointer must rest on to read: a label attached to the element
 * that owns the meaning. The host's Tooltip primitive renders a real bubble that
 * survives clipping ancestors and flips at window edges; a host without it (or a
 * plain string) falls back to the native `title`, which is what every call site
 * used before, so nothing regresses.
 * @param {{ label?: unknown, side?: 'top' | 'right' | 'bottom' | 'left', children?: unknown }} props
 */
C.Tip = function Tip(props) {
  const HostTooltip = PRIMITIVES === undefined ? undefined : PRIMITIVES.Tooltip
  const label = props.label
  const child = props.children
  if (label === undefined || label === null || label === '') return child
  if (typeof HostTooltip === 'function' && typeof child === 'object' && child !== null) {
    return h(HostTooltip, { label: String(label), side: props.side === undefined ? 'top' : props.side }, child)
  }
  if (typeof child === 'object' && child !== null && child.props !== null && typeof child.props === 'object') {
    return h(child.type, { ...child.props, title: String(label) }, child.children)
  }
  return child
}

/**
 * Inline SVG icon. Names cover the built-in page navigation plus the state
 * glyphs the shared components draw; unknown names fall back to a dot.
 * @param {{ name?: string, size?: number, className?: string }} props
 */
C.Icon = function Icon(props) {
  const glyph = ACC_ICONS[props.name] || ACC_ICONS.dot
  const size = typeof props.size === 'number' ? props.size : 16
  return h(
    'svg',
    {
      className: `acc-icon${props.className ? ` ${props.className}` : ''}`,
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      // Host nav glyphs draw at 1.3px; callers may step it up for a selected row.
      strokeWidth: typeof props.strokeWidth === 'number' ? props.strokeWidth : 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    glyph.map(([tag, attributes], index) => h(tag, { key: String(index), ...attributes })),
  )
}

/** @param {{ title?: unknown, subtitle?: unknown, actions?: unknown, children?: unknown, className?: string }} props */
C.Card = function Card(props) {
  return h(
    'section',
    { className: `acc-card${props.className ? ` ${props.className}` : ''}` },
    (props.title || props.actions || props.subtitle)
      ? h(
          'header',
          { className: 'acc-card-head' },
          h(
            'div',
            { className: 'acc-card-heading' },
            props.title ? h('h3', { className: 'acc-card-title' }, props.title) : null,
            props.subtitle ? h('p', { className: 'acc-card-subtitle' }, props.subtitle) : null,
          ),
          props.actions ? h('div', { className: 'acc-card-actions' }, props.actions) : null,
        )
      : null,
    h('div', { className: 'acc-card-body' }, props.children),
  )
}

/**
 * A collapsible block whose header is a real button (`aria-expanded` carries the
 * state). Used where a second layer of detail exists but the first answer is
 * what a visitor came for; the caller owns the open state.
 * @param {{ open: boolean, label: unknown, hint?: unknown, onToggle: Function, children?: unknown }} props
 */
C.Disclosure = function Disclosure(props) {
  return h(
    'div',
    { className: 'acc-disclosure' },
    h(
      'button',
      {
        type: 'button',
        className: 'acc-disclosure-head',
        onClick: props.onToggle,
        'aria-expanded': props.open,
      },
      h('span', { 'aria-hidden': 'true', className: 'acc-disclosure-caret' }, props.open ? '▾' : '▸'),
      h('strong', null, props.label),
      props.hint === undefined || props.hint === null ? null : h('span', { className: 'acc-muted' }, props.hint),
    ),
    props.open ? h('div', { className: 'acc-disclosure-body' }, props.children) : null,
  )
}

/** @param {{ children?: unknown, className?: string, label?: unknown }} props */
C.Toolbar = function Toolbar(props) {
  return h('div', { className: `acc-toolbar${props.className ? ` ${props.className}` : ''}`, role: 'group' }, props.children)
}

/**
 * A labelled button. `ariaLabel` gives icon-only or repeated controls a unique
 * accessible name; when no `title` is given the label doubles as the tooltip so
 * sighted hover and assistive tech agree.
 * @param {{ children?: unknown, onClick?: Function, tone?: 'default' | 'primary' | 'danger' | 'ghost', disabled?: boolean, title?: string, type?: string, icon?: string, ariaLabel?: string }} props
 */
C.Btn = function Btn(props) {
  const tone = props.tone || 'default'
  const button = h(
    'button',
    {
      type: props.type || 'button',
      className: `acc-btn acc-btn-${tone}`,
      onClick: props.onClick,
      disabled: props.disabled === true,
      'aria-label': props.ariaLabel,
    },
    props.icon ? h(C.Icon, { name: props.icon, className: 'acc-btn-icon' }) : null,
    props.children,
  )
  // A disabled button does not raise native tooltips, and an icon-only action
  // explains itself nowhere else, so the label rides on the wrapper.
  return h(C.Tip, { label: props.title === undefined ? props.ariaLabel : props.title }, button)
}

/** @param {{ tone?: string, children?: unknown, title?: string }} props */
C.Badge = function Badge(props) {
  const badge = h('span', { className: `acc-badge acc-badge-${props.tone || 'neutral'}` }, props.children)
  // A badge's `title` carries a reason the label cannot fit; `C.Tip` decides
  // whether that becomes a host bubble or a native tooltip.
  return h(C.Tip, { label: props.title }, badge)
}

/** @param {{ title?: unknown, hint?: unknown, action?: unknown, icon?: string }} props */
C.Empty = function Empty(props) {
  return h(
    'div',
    { className: 'acc-state acc-state-empty' },
    h('div', { className: 'acc-state-icon' }, h(C.Icon, { name: props.icon || 'inbox', size: 22 })),
    props.title ? h('div', { className: 'acc-state-title' }, props.title) : null,
    props.hint ? h('div', { className: 'acc-state-hint' }, props.hint) : null,
    props.action ? h('div', { className: 'acc-state-action' }, props.action) : null,
  )
}

/**
 * Loading state. A page-level load centers a bare spinner; a list keeps its
 * skeleton, because there the placeholder rows are what is actually being drawn.
 * @param {{ label?: unknown, list?: boolean }} props
 */
C.Loading = function Loading(props) {
  const label = h('span', { className: 'acc-loading-label' }, props.label || ACC.t('common.loading'))
  if (props.list !== true) {
    return h(
      'div',
      { className: 'acc-state acc-state-loading acc-state-center', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
      h('span', { className: 'acc-spinner', 'aria-hidden': 'true' }),
      label,
    )
  }
  return h(
    'div',
    { className: 'acc-state acc-state-loading', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
    h(
      'div',
      { className: 'acc-loading-head' },
      h('span', { className: 'acc-spinner', 'aria-hidden': 'true' }),
      label,
    ),
    h(
      'div',
      { className: 'acc-skeleton-stack', 'aria-hidden': 'true' },
      h('span', { className: 'acc-skeleton' }),
      h('span', { className: 'acc-skeleton', style: { width: '78%' } }),
      h('span', { className: 'acc-skeleton', style: { width: '58%' } }),
    ),
  )
}

/**
 * Error state. Shows the machine code, the message and the optional hint so a
 * user can tell "host lacks this capability" (501/503) from a real failure.
 * @param {{ error: Error, onRetry?: Function, label?: unknown, retryLabel?: unknown }} props
 */
C.ErrorBox = function ErrorBox(props) {
  const error = props.error || {}
  const code = String(error.code || error.name || 'error')
  const message = String(error.message || error)
  return h(
    'div',
    { className: 'acc-state acc-state-error', role: 'alert' },
    h('div', { className: 'acc-state-icon' }, h(C.Icon, { name: 'alert', size: 20 })),
    h('div', { className: 'acc-state-title' }, props.label || ACC.t('common.loadFailed')),
    h('div', { className: 'acc-state-code', title: code }, code),
    h('div', { className: 'acc-state-message' }, message),
    error.hint ? h('div', { className: 'acc-state-hint' }, String(error.hint)) : null,
    props.onRetry
      ? h(
          'div',
          { className: 'acc-state-action' },
          h(C.Btn, { tone: 'default', icon: 'retry', onClick: props.onRetry }, props.retryLabel || ACC.t('common.retry')),
        )
      : null,
  )
}

/** @param {{ tone?: 'info' | 'warn' | 'danger' | 'success', children?: unknown }} props */
C.Notice = function Notice(props) {
  return h('div', { className: `acc-notice acc-notice-${props.tone || 'info'}` }, props.children)
}

/**
 * Blocking confirmation dialog. Uses the host `Modal` primitive (portal to
 * document.body, Esc closes only the top layer, Tab is trapped, focus is
 * restored) and falls back to an inline fixed-position dialog on hosts that do
 * not ship the primitive.
 * @param {{ children?: unknown, onClose?: Function, title?: unknown, description?: unknown, footer?: unknown, tone?: 'warning', closeLabel?: string, open?: boolean }} props
 */
C.Modal = function Modal(props) {
  const HostModal = PRIMITIVES === undefined ? undefined : PRIMITIVES.Modal
  if (typeof HostModal === 'function') {
    return h(
      HostModal,
      {
        open: props.open !== false,
        onClose: props.onClose,
        title: props.title,
        description: props.description,
        closeLabel: props.closeLabel || ACC.t('common.close'),
        tone: props.tone,
        footer: props.footer,
        // Host Modal defaults to 380px and a non-scrolling body. Our forms
        // (template editor, import/export) are taller and wider, so the card
        // caps against the overlay padding and the content region scrolls
        // while the footer stays put (same pattern as the host's import dialog).
        className: 'acc-host-modal',
        contentClassName: 'acc-host-modal-content',
      },
      props.children,
    )
  }
  return h(InlineModal, props)
}

/** Fallback dialog used only when the host primitive is unavailable. */
function InlineModal(props) {
  const ref = useRef(null)
  const titleIdRef = useRef(null)
  if (titleIdRef.current === null) titleIdRef.current = `acc-modal-title-${String(Math.floor(Math.random() * 1e6))}`
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (props.onClose) props.onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    const first = ref.current && ref.current.firstElementChild
    if (first && typeof first.focus === 'function') first.focus()
    return () => document.removeEventListener('keydown', onKey)
  }, [props.onClose])
  if (props.open === false) return null
  return h(
    'div',
    {
      className: 'acc-modal-backdrop',
      role: 'presentation',
      onClick: (event) => {
        if (event.target === event.currentTarget && props.onClose) props.onClose()
      },
    },
    h(
      'div',
      { className: 'acc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleIdRef.current, ref },
      h(
        'header',
        { className: 'acc-modal-head' },
        h('h3', { className: 'acc-modal-title', id: titleIdRef.current }, props.title),
        h(C.Btn, { tone: 'ghost', icon: 'close', onClick: props.onClose, ariaLabel: props.closeLabel || ACC.t('common.close'), title: 'Esc' }),
      ),
      h('div', { className: 'acc-modal-body' }, props.children),
      props.footer === undefined ? null : h('div', { className: 'acc-modal-footer' }, props.footer),
    ),
  )
}

/**
 * Minimal table. `columns` is `[{ key, label, align?, render? }]`; `rows` are
 * plain objects addressed by column key. Optional `rowProps(row, index)` and
 * `rowClassName(row, index)` let a page make rows focusable/selectable without
 * forking the grid.
 * `truncate` (table-wide) or a column's own `truncate` clips the cell to one
 * line with an ellipsis and exposes the full value as the `title`; string
 * returns from a custom `render` are clipped the same way.
 * @param {{
 *   columns: Array<{ key: string, label: unknown, align?: string, render?: Function, truncate?: boolean }>,
 *   rows: readonly any[],
 *   empty?: unknown,
 *   rowKey?: string,
 *   truncate?: boolean,
 *   rowProps?: (row: any, index: number) => Record<string, unknown>,
 *   rowClassName?: (row: any, index: number) => string,
 * }} props
 */
C.Table = function Table(props) {
  if (props.rows.length === 0 && props.empty !== undefined) {
    return props.empty
  }
  const rowKey = props.rowKey || 'id'
  // A long table scrolls inside its own frame so the sticky header stays
  // useful; short tables keep growing with the page.
  const tall = props.rows.length >= 14
  return h(
    'div',
    { className: tall ? 'acc-table-wrap is-tall' : 'acc-table-wrap' },
    h(
      'table',
      { className: 'acc-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          props.columns.map((column) =>
            h('th', { key: column.key, scope: 'col', className: column.align ? `acc-align-${column.align}` : undefined }, column.label),
          ),
        ),
      ),
      h(
        'tbody',
        null,
        props.rows.map((row, index) => {
          const extra = props.rowProps ? props.rowProps(row, index) : undefined
          const rowClass = props.rowClassName ? props.rowClassName(row, index) : undefined
          const attributes = { ...(extra || {}), key: row[rowKey] === undefined ? String(index) : String(row[rowKey]) }
          if (rowClass) attributes.className = rowClass
          return h(
            'tr',
            attributes,
            props.columns.map((column) =>
              h('td', { key: column.key, className: column.align ? `acc-align-${column.align}` : undefined }, renderCellContent(column, row, index, props.truncate === true)),
            ),
          )
        }),
      ),
    ),
  )
}

/** Long default cells keep one line and expose the full text through `title`. */
const ACC_CELL_ELLIPSIS_AT = 44

/** @param {unknown} value @returns {string} */
function cellText(value) {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : Array.isArray(value) ? value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(', ') : JSON.stringify(value)
}

/**
 * Resolve one cell. Clipping is opt-in per table or per column, so pages that
 * already render structured cells keep full control.
 * @param {{ render?: Function, truncate?: boolean, key: string }} column
 * @param {Record<string, unknown>} row
 * @param {number} index
 * @param {boolean} truncateAll
 * @returns {unknown}
 */
function renderCellContent(column, row, index, truncateAll) {
  const clip = truncateAll || column.truncate === true
  if (column.render) {
    const rendered = column.render(row, index)
    if (clip && (typeof rendered === 'string' || typeof rendered === 'number')) {
      const text = String(rendered)
      return h('span', { className: 'acc-cell-text is-clip', title: text }, text)
    }
    return rendered
  }
  return renderCell(row[column.key], clip)
}

/** @param {unknown} value @param {boolean} clip @returns {unknown} */
function renderCell(value, clip) {
  if (value === null || value === undefined) return h('span', { className: 'acc-cell-empty' }, '—')
  const text = cellText(value)
  if (clip) return h('span', { className: 'acc-cell-text is-clip', title: text }, text)
  const long = text.length > ACC_CELL_ELLIPSIS_AT
  return h('span', { className: long ? 'acc-cell-text is-long' : 'acc-cell-text', title: long ? text : undefined }, text)
}

/** @param {{ items: Array<{ label: unknown, value: unknown }> }} props */
C.KeyValues = function KeyValues(props) {
  return h(
    'dl',
    { className: 'acc-kv' },
    props.items.map((item, index) =>
      h('div', { className: 'acc-kv-row', key: String(index) }, h('dt', { className: 'acc-kv-key' }, item.label), h('dd', { className: 'acc-kv-value' }, item.value === null || item.value === undefined || item.value === '' ? '—' : item.value)),
    ),
  )
}

/**
 * One-line monospace value (id, path, hash). Long values elide and expose the
 * full string through `title`, so a table or card never grows sideways.
 * @param {{ text?: unknown, children?: unknown, title?: string, className?: string }} props
 */
C.Mono = function Mono(props) {
  const content = props.text === undefined ? props.children : props.text
  const own = typeof content === 'string' || typeof content === 'number' ? String(content) : null
  const title = props.title === undefined ? (own !== null && own.length > 12 ? own : undefined) : props.title
  return h('span', { className: `acc-mono${props.className ? ` ${props.className}` : ''}`, title }, content)
}

/** @param {{ text: string }} props — monospace block used for diffs / previews */
C.Code = function Code(props) {
  return h('pre', { className: 'acc-code' }, props.text)
}

/**
 * Shown when a list response was truncated by the host.
 * @param {{ truncated?: boolean, total?: number, shown?: number, label?: unknown }} props
 */
C.Truncated = function Truncated(props) {
  if (props.truncated !== true) return null
  return h('div', { className: 'acc-notice acc-notice-info' }, props.label)
}

/* -------------------------------------------------------------------------- */
/* Formatting                                                                 */
/* -------------------------------------------------------------------------- */

ACC.fmt = {
  /**
   * @param {number} bytes
   * @param {string} [unknownText] localized fallback for invalid input
   * @returns {string}
   */
  bytes(bytes, unknownText) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
      return unknownText !== undefined ? unknownText : ACC.t('common.unknown')
    }
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  },
  /**
   * Compact token counts for the ambient chip: 1.35M / 12.3K / 987.
   * @param {number} value
   * @returns {string}
   */
  tokens(value) {
    const amount = Number(value)
    if (!Number.isFinite(amount) || amount < 0) return '—'
    if (amount >= 1_000_000_000) return `${(amount / 1_000_000_000).toFixed(2)}B`
    if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(2)}M`
    if (amount >= 1_000) return `${(amount / 1_000).toFixed(1)}K`
    return String(Math.round(amount))
  },
  /**
   * Money with its currency symbol: `$1.60`, `¥15.00`, `EUR 3.20` for a code
   * with no common symbol. Costs read as amounts, not as ISO codes.
   * @param {number} value
   * @param {string} [currency]
   * @returns {string}
   */
  /**
   * Money with enough precision to stay readable: a per-call cost in the
   * thousandths rounds to `$0.00` at two decimals, which looks like free.
   * @param {unknown} value @param {unknown} [currency] @param {number} [minDigits]
   */
  money(value, currency, minDigits = 2) {
    const amount = Number(value)
    if (!Number.isFinite(amount)) return '—'
    const code = String(currency || 'USD').toUpperCase()
    const sign = amount < 0 ? '-' : ''
    const magnitude = Math.abs(amount)
    // Keep two decimals for ordinary amounts and show enough precision for small
    // amounts, so a fraction of a cent never renders as zero.
    const digits = magnitude > 0 && magnitude < 0.01 ? 6 : magnitude > 0 && magnitude < 0.1 ? 3 : Math.max(2, minDigits)
    const text = magnitude.toFixed(Math.min(6, digits))
    if (code === 'USD') return `${sign}$${text}`
    if (code === 'CNY') return `${sign}\u00a5${text}`
    if (code === 'EUR') return `${sign}\u20ac${text}`
    return `${sign}${code} ${text}`
  },
  /** @param {number} value @returns {string} */
  num(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    try {
      return new Intl.NumberFormat(document.documentElement.lang || 'zh-CN').format(value)
    } catch {
      return String(value)
    }
  },
  /** @param {number | string} value @returns {string} relative time, falls back to a date */
  relTime(value) {
    const time = typeof value === 'number' ? value : Date.parse(String(value))
    if (!Number.isFinite(time)) return '未知'
    const delta = Date.now() - time
    if (delta < 0) return ACC.fmt.dateTime(time)
    const minute = 60_000
    const hour = 60 * minute
    const day = 24 * hour
    if (delta < minute) return '刚刚'
    if (delta < hour) return `${Math.floor(delta / minute)} 分钟前`
    if (delta < day) return `${Math.floor(delta / hour)} 小时前`
    if (delta < 30 * day) return `${Math.floor(delta / day)} 天前`
    if (delta < 365 * day) return `${Math.floor(delta / (30 * day))} 个月前`
    return `${Math.floor(delta / (365 * day))} 年前`
  },
  /** @param {number | string} value @returns {string} */
  dateTime(value) {
    const time = typeof value === 'number' ? value : Date.parse(String(value))
    if (!Number.isFinite(time)) return '未知'
    const date = new Date(time)
    const pad = (input) => String(input).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  },
}

/**
 * Give every clipped one-line value a native tooltip. Pages render ids and
 * paths as plain `.acc-mono` spans, so the shell annotates whatever the current
 * page produced (and re-annotates after data-driven DOM updates) instead of
 * asking nine pages to repeat the same `title` logic. Returns a disposer.
 * @param {Element | null} container
 * @returns {() => void}
 */
ACC.annotateTruncation = function annotateTruncation(container) {
  if (container === null || container === undefined || typeof MutationObserver !== 'function') return () => {}
  let frame = 0
  const annotate = () => {
    frame = 0
    for (const element of container.querySelectorAll('.acc-mono, .acc-cell-text')) {
      if (element.hasAttribute('title')) continue
      const text = element.textContent === null ? '' : String(element.textContent)
      if (text.length < 8) continue
      if (element.scrollWidth > element.clientWidth + 1) element.setAttribute('title', text)
    }
  }
  const schedule = () => {
    if (frame !== 0) return
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(annotate) : setTimeout(annotate, 60)
  }
  const observer = new MutationObserver(schedule)
  observer.observe(container, { childList: true, subtree: true })
  schedule()
  return () => {
    observer.disconnect()
    if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
  }
}

ACC.components = C
ACC.icons = ACC_ICONS
/* --------------------------------------------------------------------------
 * Shared page-side formatting attached to the kernel object.
 *
 * Shared by every page; lives in the kernel so no page depends on another
 * page loading first. Cross-file symbols belong on `ACC` per the client contract
 * (docs/01-CONTRACT.md §4.1); nothing here touches the host or the document
 * tree beyond reading the declared UI language.
 * ------------------------------------------------------------------------ */
ACC.l10n = (function createL10n() {
  /* CJK ideographs plus CJK/full-width punctuation: what the English UI must
   * never render as its own copy. Data the user authored (file bodies, session
   * titles, tool output) is exempt and stays visible. */
  const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

  function lang() {
    try {
      if (typeof ACC.lang === 'function') {
        const value = ACC.lang()
        if (value === 'en' || value === 'zh') return value
      }
    } catch {
      // fall through to the document language
    }
    let declared = 'zh'
    try {
      declared = String(document.documentElement.lang || 'zh')
    } catch {
      declared = 'zh'
    }
    return declared.toLowerCase().indexOf('en') === 0 ? 'en' : 'zh'
  }

  function locale() {
    return lang() === 'en' ? 'en-US' : 'zh-CN'
  }

  function hasCjk(text) {
    return CJK.test(String(text === null || text === undefined ? '' : text))
  }

  function lookup(key) {
    const dictionary = ACC.i18n && ACC.i18n[lang()]
    return dictionary && typeof dictionary[key] === 'string' ? dictionary[key] : undefined
  }

  /** Dictionary value for the current language, or `fallback`. */
  function map(key, fallback) {
    const value = lookup(key)
    if (value !== undefined) return value
    return fallback === undefined || fallback === null ? '' : String(fallback)
  }

  /**
   * Host-provided free text. In Chinese it is shown as-is; in English a mapped
   * translation wins, then ASCII-only host text is shown verbatim, and text
   * that would leak CJK into the English UI is replaced by '' (the caller
   * offers the original through `raw()`).
   */
  function host(key, hostText) {
    const original = hostText === null || hostText === undefined ? '' : String(hostText)
    if (original.length === 0) return ''
    if (lang() !== 'en') return original
    const mapped = lookup(key)
    if (mapped !== undefined) return mapped
    /* ASCII-only host text (evidence, codes, paths) is safe to show verbatim. */
    if (hasCjk(original)) return ''
    return original
  }

  /** Same as `host()` but never returns an empty string. */
  function hostOr(key, hostText, fallback) {
    const value = host(key, hostText)
    return value.length > 0 ? value : String(fallback === undefined ? '' : fallback)
  }

  function toTime(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
    const parsed = Date.parse(String(value))
    return Number.isFinite(parsed) ? parsed : NaN
  }

  /** Locale-aware relative time ("4 minutes ago" / "4 分钟前"); '' when unknown. */
  function relTime(value, t) {
    const time = toTime(value)
    if (!Number.isFinite(time)) return t ? t('common.unknown') : ''
    const delta = time - Date.now()
    const abs = Math.abs(delta)
    const minute = 60_000
    const hour = 60 * minute
    const day = 24 * hour
    const month = 30 * day
    const year = 365 * day
    let unit = 'second'
    let amount = Math.round(delta / 1000)
    if (abs >= year) {
      unit = 'year'
      amount = Math.round(delta / year)
    } else if (abs >= month) {
      unit = 'month'
      amount = Math.round(delta / month)
    } else if (abs >= day) {
      unit = 'day'
      amount = Math.round(delta / day)
    } else if (abs >= hour) {
      unit = 'hour'
      amount = Math.round(delta / hour)
    } else if (abs >= minute) {
      unit = 'minute'
      amount = Math.round(delta / minute)
    }
    try {
      return new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(amount, unit)
    } catch {
      return t ? t('common.unknown') : ''
    }
  }

  /** Absolute local date-time; `t('common.unknown')` when the value is invalid. */
  function dateTime(value, t) {
    const text = ACC.fmt.dateTime(value)
    if (text !== '未知') return text
    return t ? t('common.unknown') : ''
  }

  /** Byte size; `unknownText` (or the localized unknown label) when invalid, never a fake 0. */
  function bytes(value, t) {
    const fallback = t ? t('common.unknown') : ACC.t('common.unknown')
    return ACC.fmt.bytes(value, fallback)
  }

  function rawBlock(label, text) {
    const value = text === null || text === undefined ? '' : String(text)
    if (value.length === 0) return null
    if (!(lang() === 'en' && hasCjk(value))) return null
    return h(
      'details',
      { style: { marginTop: '2px' } },
      h('summary', { style: { cursor: 'pointer', fontSize: '11px', color: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))' } }, label),
      h(
        'pre',
        {
          style: {
            margin: '4px 0 0',
            padding: '6px 8px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
            fontSize: '11px',
            lineHeight: '16px',
            border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
            borderRadius: '6px',
            color: 'var(--dsw-alias-label-secondary, #61666b)',
          },
          lang: 'zh',
        },
        value,
      ),
    )
  }

  return { lang, locale, hasCjk, map, host, hostOr, relTime, dateTime, bytes, raw: rawBlock }
})();

ACC.useState = useState
ACC.useEffect = useEffect
ACC.useMemo = useMemo
ACC.useRef = useRef
ACC.useCallback = useCallback
