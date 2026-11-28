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

/**
 * @param {{
 *   id: string,
 *   titleKey: string,
 *   order?: number,
 *   descriptionKey?: string,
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
    descriptionKey: definition.descriptionKey,
    order: typeof definition.order === 'number' ? definition.order : 100,
    render: definition.render,
  })
}

/** @returns {readonly object[]} pages ordered by `order`, then id */
ACC.pagesSorted = function pagesSorted() {
  return [...ACC.pages].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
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
    throw new ACC.ApiError('network', '无法连接宿主', { hint: String((error && error.message) || error) })
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    throw new ACC.ApiError('protocol', `宿主返回了无法解析的响应（HTTP ${response.status}）`, { status: response.status })
  }
  if (payload !== null && typeof payload === 'object' && payload.ok === true) return payload.value
  const detail = (payload && payload.error) || {}
  throw new ACC.ApiError(detail.code || 'internal', detail.message || `请求失败（HTTP ${response.status}）`, {
    hint: detail.hint,
    status: response.status,
  })
}

/** @param {{ signal?: AbortSignal }} [options] @returns {Promise<object>} */
ACC.health = async function health(options) {
  const url = new URL(ACC.healthPath, document.baseURI)
  const response = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: options && options.signal })
  const payload = await response.json()
  if (!payload || payload.ok !== true) throw new ACC.ApiError('protocol', `健康检查失败（HTTP ${response.status}）`, { status: response.status })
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
    setState({ status: 'loading' })
    Promise.resolve()
      .then(() => loaderRef.current({ signal: controller.signal }))
      .then(
        (data) => {
          if (alive) setState({ status: 'ready', data })
        },
        (error) => {
          if (!alive) return
          if (error && error.name === 'AbortError') return
          setState({ status: 'error', error })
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

/** @param {{ title?: unknown, subtitle?: unknown, actions?: unknown, children?: unknown, className?: string }} props */
C.Card = function Card(props) {
  return h(
    'section',
    { className: `acc-card${props.className ? ` ${props.className}` : ''}` },
    (props.title || props.actions)
      ? h(
          'header',
          { className: 'acc-card-head' },
          h('div', { className: 'acc-card-heading' }, props.title ? h('h3', { className: 'acc-card-title' }, props.title) : null, props.subtitle ? h('p', { className: 'acc-card-subtitle' }, props.subtitle) : null),
          props.actions ? h('div', { className: 'acc-card-actions' }, props.actions) : null,
        )
      : null,
    h('div', { className: 'acc-card-body' }, props.children),
  )
}

/** @param {{ children?: unknown, className?: string, label?: unknown }} props */
C.Toolbar = function Toolbar(props) {
  return h('div', { className: `acc-toolbar${props.className ? ` ${props.className}` : ''}` }, props.children)
}

/** @param {{ children?: unknown, onClick?: Function, tone?: 'default' | 'primary' | 'danger' | 'ghost', disabled?: boolean, title?: string, type?: string }} props */
C.Btn = function Btn(props) {
  const tone = props.tone || 'default'
  return h(
    'button',
    {
      type: props.type || 'button',
      className: `acc-btn acc-btn-${tone}`,
      onClick: props.onClick,
      disabled: props.disabled === true,
      title: props.title,
    },
    props.children,
  )
}

/** @param {{ tone?: string, children?: unknown, title?: string }} props */
C.Badge = function Badge(props) {
  return h('span', { className: `acc-badge acc-badge-${props.tone || 'neutral'}`, title: props.title }, props.children)
}

/** @param {{ title?: unknown, hint?: unknown, action?: unknown }} props */
C.Empty = function Empty(props) {
  return h(
    'div',
    { className: 'acc-state' },
    h('div', { className: 'acc-state-title' }, props.title),
    props.hint ? h('div', { className: 'acc-state-hint' }, props.hint) : null,
    props.action ? h('div', { className: 'acc-state-action' }, props.action) : null,
  )
}

/** @param {{ label?: unknown }} props */
C.Loading = function Loading(props) {
  return h('div', { className: 'acc-state acc-state-loading' }, h('span', { className: 'acc-spinner', 'aria-hidden': 'true' }), h('span', null, props.label))
}

/**
 * Error state. Shows the machine code, the message and the optional hint so a
 * user can tell "host lacks this capability" (501/503) from a real failure.
 * @param {{ error: Error, onRetry?: Function, label?: unknown }} props
 */
C.ErrorBox = function ErrorBox(props) {
  const error = props.error || {}
  return h(
    'div',
    { className: 'acc-state acc-state-error', role: 'alert' },
    h('div', { className: 'acc-state-title' }, props.label || '加载失败'),
    h('div', { className: 'acc-state-code' }, String(error.code || error.name || 'error')),
    h('div', { className: 'acc-state-message' }, String(error.message || error)),
    error.hint ? h('div', { className: 'acc-state-hint' }, String(error.hint)) : null,
    props.onRetry ? h('div', { className: 'acc-state-action' }, h(C.Btn, { onClick: props.onRetry }, '重试')) : null,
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
 * @param {{ children?: unknown, onClose?: Function, title?: unknown, footer?: unknown, tone?: 'warning', closeLabel?: string, open?: boolean }} props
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
        closeLabel: props.closeLabel,
        tone: props.tone,
        footer: props.footer,
      },
      props.children,
    )
  }
  return h(InlineModal, props)
}

/** Fallback dialog used only when the host primitive is unavailable. */
function InlineModal(props) {
  const ref = useRef(null)
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (props.onClose) props.onClose()
      }
    }
    document.addEventListener('keydown', onKey)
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
      { className: 'acc-modal', role: 'dialog', 'aria-modal': 'true', ref },
      h(
        'header',
        { className: 'acc-modal-head' },
        h('h3', { className: 'acc-modal-title' }, props.title),
        h(C.Btn, { tone: 'ghost', onClick: props.onClose, title: 'Esc' }, props.closeLabel || '关闭'),
      ),
      h('div', { className: 'acc-modal-body' }, props.children),
      props.footer === undefined ? null : h('div', { className: 'acc-modal-body' }, props.footer),
    ),
  )
}

/**
 * Minimal table. `columns` is `[{ key, label, align?, render? }]`; `rows` are
 * plain objects addressed by column key.
 * @param {{ columns: Array<{ key: string, label: unknown, align?: string, render?: Function }>, rows: readonly any[], empty?: unknown, rowKey?: string }} props
 */
C.Table = function Table(props) {
  if (props.rows.length === 0 && props.empty !== undefined) {
    return props.empty
  }
  const rowKey = props.rowKey || 'id'
  return h(
    'div',
    { className: 'acc-table-wrap' },
    h(
      'table',
      { className: 'acc-table' },
      h('thead', null, h('tr', null, props.columns.map((column) => h('th', { key: column.key, className: column.align ? `acc-align-${column.align}` : undefined }, column.label)))),
      h(
        'tbody',
        null,
        props.rows.map((row, index) =>
          h(
            'tr',
            { key: row[rowKey] === undefined ? String(index) : String(row[rowKey]) },
            props.columns.map((column) =>
              h('td', { key: column.key, className: column.align ? `acc-align-${column.align}` : undefined }, column.render ? column.render(row, index) : renderCell(row[column.key])),
            ),
          ),
        ),
      ),
    ),
  )
}

/** @param {unknown} value @returns {unknown} */
function renderCell(value) {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(', ')
  return JSON.stringify(value)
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
  /** @param {number} bytes @returns {string} */
  bytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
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

ACC.components = C
ACC.useState = useState
ACC.useEffect = useEffect
ACC.useMemo = useMemo
ACC.useRef = useRef
ACC.useCallback = useCallback
