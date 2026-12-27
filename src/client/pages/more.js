/* "更多" page — compact access to six previously hidden capability areas.
 *
 * One segmented tab bar mounts exactly one panel at a time; every panel loads
 * its own data on first open and never polls (except while a workspace package
 * build is running). Write operations are always confirmed first.
 *
 * Areas: tools inventory, runtime agents/presets + config export/import,
 * instruction preview, sessions browser/archive, workspace packaging and
 * Cloudflare remote access.
 */
(function morePage() {
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: '0' }
  const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0', flex: '1 1 180px' }
  const CLIP_STYLE = { display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
  const SMALL_MUTED_STYLE = { color: 'var(--acc-fg-weak)', fontSize: '11px', lineHeight: '16px' }
  const BODY_MUTED_STYLE = { color: 'var(--acc-fg-weak)', fontSize: '12px', lineHeight: '18px' }
  const SESSION_PAGE_SIZE = 30
  const TABS = [
    { id: 'tools', icon: 'tools', labelKey: 'more.tab.tools' },
    { id: 'runtime', icon: 'meta', labelKey: 'more.tab.runtime' },
    { id: 'instruction', icon: 'file-text', labelKey: 'more.tab.instruction' },
    { id: 'sessions', icon: 'sessions', labelKey: 'more.tab.sessions' },
    { id: 'workspace', icon: 'package', labelKey: 'more.tab.workspace' },
    { id: 'remote', icon: 'remote', labelKey: 'more.tab.remote' },
  ]

  /* ------------------------------------------------------------------------ */
  /* Small helpers                                                             */
  /* ------------------------------------------------------------------------ */

  /** @param {unknown} value @returns {boolean} */
  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** @param {unknown} value @param {number} max @returns {string} */
  function clipText(value, max) {
    const text = value === null || value === undefined ? '' : String(value)
    return text.length > max ? `${text.slice(0, max)}…` : text
  }

  /**
   * Backend prose (notes, warnings, hints) is Chinese; the English UI hides CJK
   * host prose rather than leaking it. Data the user authored stays untouched.
   * @param {unknown} value @returns {string}
   */
  function hostText(value) {
    const text = value === null || value === undefined ? '' : String(value)
    if (text.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text)) return ''
    return text
  }

  /** @param {string} text @returns {number} */
  function utf8Bytes(text) {
    try {
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length
    } catch (error) {
      // Older environments without TextEncoder fall back to code-unit length.
      void error
    }
    return String(text).length
  }

  /** @param {unknown} value @param {Function} t @returns {string} */
  function bytesOrDash(value, t) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.l10n.bytes(value, t) : '—'
  }

  /** @param {unknown} value @returns {string} */
  function formatMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (value < 1000) return `${Math.round(value)} ms`
    return `${(value / 1000).toFixed(2)} s`
  }

  /** @param {unknown} rate @returns {string} */
  function formatPercent(rate) {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
    return `${(rate * 100).toFixed(1)}%`
  }

  /** @param {unknown} value @returns {string} */
  function diffValue(value) {
    return value === null || value === undefined || value === '' ? '∅' : String(value)
  }

  /** @param {unknown} value @param {Function} t @returns {string} */
  function signedBytes(value, t) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    const sign = value > 0 ? '+' : value < 0 ? '-' : ''
    return `${sign}${ACC.l10n.bytes(Math.abs(value), t)}`
  }

  /** @param {unknown} list @returns {string} */
  function listJoin(list) {
    if (!Array.isArray(list) || list.length === 0) return '—'
    return list.map((item) => String(item)).join(', ')
  }

  /** @param {unknown} error @returns {string} */
  function errorText(error) {
    if (isRecord(error) || error instanceof Error) {
      const message = hostText(error.message !== undefined && error.message !== null && String(error.message).length > 0 ? error.message : error.code)
      const hint = typeof error.hint === 'string' ? hostText(error.hint) : ''
      if (message.length > 0) return hint.length > 0 ? `${message} — ${hint}` : message
      return hint
    }
    return hostText(error)
  }

  /**
   * Localized failure prefix plus whatever host detail survives `hostText`.
   * @param {string} prefix
   * @param {unknown} error
   * @returns {string}
   */
  function errorNoticeText(prefix, error) {
    const detail = errorText(error)
    return detail.length > 0 ? `${prefix}: ${detail}` : prefix
  }

  /**
   * Error shape for C.ErrorBox with host prose filtered for the current locale.
   * @param {unknown} error
   * @param {string} fallbackLabel
   * @returns {Error}
   */
  function displayError(error, fallbackLabel) {
    const record = isRecord(error) || error instanceof Error ? error : null
    const rawMessage = record !== null
      ? (record.message !== undefined && record.message !== null ? record.message : '')
      : error
    const message = hostText(rawMessage)
    const code = record !== null && record.code !== undefined && record.code !== null ? String(record.code) : ''
    const hint = record !== null && typeof record.hint === 'string' ? hostText(record.hint) : ''
    const next = new Error(message.length > 0 ? message : (code.length > 0 ? code : String(fallbackLabel || 'error')))
    if (code.length > 0) next.code = code
    if (hint.length > 0) next.hint = hint
    return next
  }

  /**
   * Translate a backend enum when a dictionary entry exists; otherwise show the
   * value itself unless the English UI must hide CJK prose.
   * @param {Function} t
   * @param {string} prefix
   * @param {unknown} value
   * @returns {string}
   */
  function enumText(t, prefix, value) {
    if (value === null || value === undefined) return '—'
    const raw = String(value)
    if (raw.length === 0) return '—'
    const key = `${prefix}.${raw}`
    const mapped = t(key)
    if (typeof mapped === 'string' && mapped.length > 0 && mapped !== key) return mapped
    return hostText(raw) || '—'
  }

  /**
   * Turn an `available:false` payload into the Error shape C.ErrorBox expects.
   * @param {Function} t
   * @param {unknown} payload
   * @param {string} fallbackKey
   * @returns {Error}
   */
  function toError(t, payload, fallbackKey) {
    const record = isRecord(payload) ? payload : {}
    const reason = hostText(record.reason) || t(fallbackKey)
    const error = new Error(reason)
    error.code = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'unavailable'
    const hint = hostText(record.hint)
    if (hint.length > 0) error.hint = hint
    return error
  }

  /** @param {unknown} block @param {Function} t @returns {string} */
  function blockCount(block, t) {
    if (!isRecord(block) || block.available !== true) return '—'
    const value = block.value
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.num(value) : '—'
  }

  /** @param {unknown} block @param {Function} t @returns {string} */
  function modelText(block, t) {
    if (!isRecord(block) || block.available !== true || !isRecord(block.value)) return t('common.unavailable')
    const value = block.value
    const base = `${String(value.provider ?? '?')}/${String(value.model ?? '?')}`
    return typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0 ? `${base} · ${value.reasoningEffort}` : base
  }

  /** @param {unknown} block @param {Function} t @returns {string} */
  function presetToolsText(block, t) {
    if (!isRecord(block) || block.available !== true) return '—'
    if (typeof block.value === 'number' && Number.isFinite(block.value)) return ACC.fmt.num(block.value)
    if (typeof block.visible === 'number' && Number.isFinite(block.visible)) {
      const conditional = typeof block.conditional === 'number' && Number.isFinite(block.conditional) ? block.conditional : 0
      return conditional > 0
        ? t('more.runtime.toolsConditional', { visible: ACC.fmt.num(block.visible), conditional: ACC.fmt.num(conditional) })
        : ACC.fmt.num(block.visible)
    }
    return '—'
  }

  /** Inline copy feedback with a polite live region. */
  function CopyButton(props) {
    const t = props.t
    const [state, setState] = useState('idle')
    const keys = props.keys || { idle: 'more.copy', done: 'more.copied', failed: 'more.copyFailed' }
    const copy = useCallback(() => {
      const text = String(props.text === null || props.text === undefined ? '' : props.text)
      if (text.length === 0) {
        setState('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        let result
        try {
          result = navigator.clipboard.writeText(text)
        } catch (error) {
          void error
          setState('failed')
          return
        }
        if (result && typeof result.then === 'function') {
          result.then(() => setState('done'), () => setState('failed'))
          return
        }
        setState('done')
        return
      }
      setState('failed')
    }, [props.text])
    useEffect(() => {
      if (state === 'idle') return undefined
      const timer = setTimeout(() => setState('idle'), 1800)
      return () => clearTimeout(timer)
    }, [state])
    const idleLabel = props.label || t(keys.idle)
    const label = state === 'done' ? t(keys.done) : state === 'failed' ? t(keys.failed) : idleLabel
    return h(
      C.Btn,
      { tone: 'ghost', onClick: copy, title: props.title || label, ariaLabel: props.ariaLabel || props.title || label },
      h('span', { 'aria-live': 'polite' }, label),
    )
  }

  /** Download helper with URL cleanup on unmount; returns false when unsupported. */
  function useDownload() {
    const timers = useRef([])
    const urls = useRef(new Set())
    useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
      for (const url of urls.current) {
        try {
          URL.revokeObjectURL(url)
        } catch (error) {
          // the URL service may already be gone during teardown
          void error
        }
      }
      urls.current.clear()
    }, [])
    return useCallback((input) => {
      if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob !== 'function') return false
      try {
        const blob = new Blob([input.text], { type: input.mime || 'application/json' })
        const url = URL.createObjectURL(blob)
        urls.current.add(url)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = input.filename
        anchor.click()
        const timer = setTimeout(() => {
          try {
            URL.revokeObjectURL(url)
          } catch (error) {
            // URL may be revoked during teardown
            void error
          }
          urls.current.delete(url)
        }, 1000)
        timers.current.push(timer)
        return true
      } catch (error) {
        void error
        return false
      }
    }, [])
  }

  /** Shared confirmation dialog for every write action on this page. */
  function ConfirmModal(props) {
    const t = props.t
    const busy = props.busy === true
    const close = () => {
      if (!busy && props.onClose) props.onClose()
    }
    return h(
      C.Modal,
      {
        title: props.title,
        tone: 'warning',
        onClose: close,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', disabled: busy, onClick: props.onClose }, t('common.cancel')),
          h(
            C.Btn,
            { tone: props.danger === true ? 'danger' : 'primary', disabled: busy || props.confirmDisabled === true, onClick: props.onConfirm },
            busy ? (props.busyLabel || t('more.working')) : props.confirmLabel,
          ),
        ),
      },
      props.children,
    )
  }

  /** Label + control + hint used by compact forms. */
  function Field(props) {
    return h(
      'div',
      { className: 'acc-field', style: FIELD_STYLE },
      h('label', { className: 'acc-label', htmlFor: props.id }, props.label),
      props.children,
      props.hint ? h('span', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '16px' } }, props.hint) : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Shared badges for tools / runtime                                         */
  /* ------------------------------------------------------------------------ */

  /** @param {unknown} source @param {Function} t */
  function sourceBadge(source, t) {
    const value = isRecord(source) ? source : {}
    const title = hostText(value.basis) || undefined
    if (value.kind === 'mcp') {
      return h(C.Badge, { tone: 'info', title }, `MCP${value.server ? ` · ${value.server}` : ''}`)
    }
    if (value.kind === 'global') return h(C.Badge, { tone: 'neutral', title }, t('more.tools.sourceGlobal'))
    if (value.kind === 'scoped') return h(C.Badge, { tone: 'warn', title }, t('more.tools.sourceScoped'))
    return h(C.Badge, { tone: 'neutral', title }, t('more.tools.sourceUnknown'))
  }

  /** @param {unknown} status @param {Function} t */
  function visibilityBadge(status, t) {
    const value = isRecord(status) ? status : {}
    if (value.visibleToCurrentAgent === 'yes') return h(C.Badge, { tone: 'success' }, t('more.tools.visibleYes'))
    if (value.visibleToCurrentAgent === 'no') return h(C.Badge, { tone: 'neutral' }, t('more.tools.visibleNo'))
    return h(C.Badge, { tone: 'neutral' }, t('more.tools.visibleUnknown'))
  }

  /** @param {unknown} status @param {Function} t */
  function yesNoBadge(value, t) {
    if (value === true) return h(C.Badge, { tone: 'success' }, t('more.yes'))
    if (value === false) return h(C.Badge, { tone: 'neutral' }, t('more.no'))
    return h(C.Badge, { tone: 'neutral' }, t('more.unknown'))
  }

  /** @param {unknown} block @param {Function} t */
  function toolHistorySuccessText(history, t) {
    if (!isRecord(history) || history.available !== true) return '—'
    const rate = history.successRate
    if (!isRecord(rate) || rate.available !== true) return '—'
    return formatPercent(rate.value)
  }

  /** @param {unknown} row @param {Function} t @returns {string} */
  function toolCallsText(row, t) {
    const history = isRecord(row) && isRecord(row.history) ? row.history : {}
    if (history.available === false) return '—'
    if (typeof history.calls === 'number' && Number.isFinite(history.calls)) return ACC.fmt.num(history.calls)
    const status = isRecord(row) && isRecord(row.status) ? row.status : {}
    return status.called === 'no' ? '0' : '—'
  }

  /** @param {unknown} row @param {Function} t */
  function toolLastCall(row, t) {
    const history = isRecord(row) && isRecord(row.history) ? row.history : {}
    const at = history.lastCallAt
    if (at === null || at === undefined) return '—'
    const absolute = ACC.l10n.dateTime(at, t)
    return h('span', { title: absolute }, ACC.l10n.relTime(at, t))
  }

  /** @param {unknown} md @param {Function} t */
  function agentsMdBadge(md, t) {
    const value = isRecord(md) ? md : {}
    if (value.available === false) {
      return h(C.Badge, { tone: 'warn', title: hostText(value.reason) || undefined }, t('common.unavailable'))
    }
    const badges = [
      h(C.Badge, { key: 'present', tone: value.present === true ? 'success' : 'neutral' }, value.present === true ? t('more.runtime.mdPresent') : t('more.runtime.mdMissing')),
    ]
    if (typeof value.inChain === 'boolean') {
      badges.push(h(C.Badge, { key: 'chain', tone: value.inChain ? 'success' : 'warn' }, value.inChain ? t('more.runtime.mdInChain') : t('more.runtime.mdNotInChain')))
    }
    return h('div', { className: 'acc-row', style: { gap: '4px' } }, badges)
  }

  /* ------------------------------------------------------------------------ */
  /* Page shell + tab bar                                                      */
  /* ------------------------------------------------------------------------ */

  function MorePage(props) {
    const t = props.t
    const [nav, setNav] = useState({ tab: 'tools', visited: ['tools'] })
    const tabRefs = useRef({})
    const navRecord = isRecord(nav) && typeof nav.tab === 'string' && Array.isArray(nav.visited)
      ? nav
      : { tab: 'tools', visited: ['tools'] }
    const tab = navRecord.tab
    const visited = navRecord.visited
    const selectTab = (id, focus) => {
      setNav((current) => {
        const base = isRecord(current) && typeof current.tab === 'string' && Array.isArray(current.visited)
          ? current
          : navRecord
        if (base.tab === id && base.visited.includes(id)) return base
        return { tab: id, visited: base.visited.includes(id) ? base.visited : [...base.visited, id] }
      })
      if (focus) {
        const node = tabRefs.current[id]
        if (node && typeof node.focus === 'function') node.focus()
      }
    }
    const move = (delta) => {
      const index = TABS.findIndex((entry) => entry.id === tab)
      const next = TABS[(index + delta + TABS.length) % TABS.length]
      selectTab(next.id, true)
    }
    const jump = (index) => {
      const next = TABS[index]
      selectTab(next.id, true)
    }
    const renderPanel = (id) => (
      id === 'tools'
        ? h(ToolsPanel, { t })
        : id === 'runtime'
          ? h(RuntimePanel, { t })
          : id === 'instruction'
            ? h(InstructionPanel, { t })
            : id === 'sessions'
              ? h(SessionsPanel, { t })
              : id === 'workspace'
                ? h(WorkspacePanel, { t })
                : h(RemotePanel, { t })
    )
    return h(
      'div',
      { style: PAGE_STYLE, 'data-acc-page': 'more' },
      h(
        'div',
        { className: 'acc-tabs acc-subtabs', role: 'tablist', 'aria-label': t('more.tabsLabel'), style: { alignSelf: 'stretch', maxWidth: '100%' } },
        TABS.map((entry) =>
          h(
            'button',
            {
              key: entry.id,
              ref: (node) => { tabRefs.current[entry.id] = node },
              type: 'button',
              role: 'tab',
              id: `acc-more-tab-${entry.id}`,
              'aria-selected': tab === entry.id,
              'aria-controls': `acc-more-panel-${entry.id}`,
              tabIndex: tab === entry.id ? 0 : -1,
              className: `acc-tab${tab === entry.id ? ' is-active' : ''}`,
              title: t(entry.labelKey),
              onClick: () => selectTab(entry.id, false),
              onKeyDown: (event) => {
                if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
                else if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
                else if (event.key === 'Home') { event.preventDefault(); jump(0) }
                else if (event.key === 'End') { event.preventDefault(); jump(TABS.length - 1) }
              },
            },
            h(C.Icon, { name: entry.icon, size: 14 }),
            h('span', null, t(entry.labelKey)),
          ),
        ),
      ),
      TABS.filter((entry) => visited.includes(entry.id)).map((entry) =>
        h(
          'div',
          {
            key: entry.id,
            role: 'tabpanel',
            id: `acc-more-panel-${entry.id}`,
            'aria-labelledby': `acc-more-tab-${entry.id}`,
            hidden: entry.id !== tab,
            style: { display: entry.id === tab ? 'flex' : 'none', flexDirection: 'column', gap: '12px', minWidth: 0 },
          },
          renderPanel(entry.id),
        ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 1 · Tools                                                                 */
  /* ------------------------------------------------------------------------ */

  function ToolsPanel(props) {
    const t = props.t
    const [query, setQuery] = useState('')
    const [notesOpen, setNotesOpen] = useState(false)
    const [detailName, setDetailName] = useState('')
    const refreshRef = useRef(false)
    const state = ACC.useAsync((context) => {
      const refresh = refreshRef.current
      refreshRef.current = false
      return ACC.api('tools.list', { includeHistory: true, limit: 300, days: 7, ...(refresh ? { refresh: true } : {}) }, context)
    }, [])
    const reload = useCallback(() => {
      refreshRef.current = true
      state.reload()
    }, [state.reload])
    const data = isRecord(state.data) ? state.data : null
    const loading = state.status === 'loading'
    const error = state.status === 'error' ? state.error : null
    const title = t('more.tools.title')
    const subtitle = t('more.tools.subtitle')
    if (data === null) {
      return h(
        C.Card,
        { title, subtitle, actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')) },
        error !== null
          ? h(C.ErrorBox, { error: displayError(error, t('more.tools.unavailable')), onRetry: reload, label: t('more.tools.unavailable') })
          : h(C.Loading, { label: t('common.loading') }),
      )
    }
    if (data.available === false) {
      return h(
        C.Card,
        { title, subtitle, actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')) },
        h(C.ErrorBox, { error: toError(t, data, 'more.tools.unavailable'), onRetry: reload, label: t('more.tools.unavailable') }),
      )
    }
    const registry = isRecord(data.registry) ? data.registry : {}
    const currentAgent = isRecord(data.currentAgent) ? data.currentAgent : {}
    const items = Array.isArray(data.items) ? data.items : []
    const activeAgents = Array.isArray(registry.liveAgents) ? registry.liveAgents.length : 0
    const globalCount = typeof registry.globalCount === 'number' && Number.isFinite(registry.globalCount) ? registry.globalCount : items.length
    const currentAgentText = currentAgent.available === true && typeof currentAgent.id === 'string' ? currentAgent.id : t('more.tools.noAgent')
    const needle = query.trim().toLowerCase()
    const filtered = needle.length === 0
      ? items
      : items.filter((item) => {
        const value = isRecord(item) ? item : {}
        const name = String(value.name ?? '').toLowerCase()
        const description = String(value.description ?? '').toLowerCase()
        const source = isRecord(value.source) ? `${String(value.source.kind ?? '')} ${String(value.source.server ?? '')}`.toLowerCase() : ''
        return name.includes(needle) || description.includes(needle) || source.includes(needle)
      })
    const notes = Array.isArray(data.notes) ? data.notes : []
    const openDetail = (name) => setDetailName(String(name))
    return h(
      'div',
      { style: STACK_STYLE },
      error !== null
        ? h(C.ErrorBox, { error: displayError(error, t('more.tools.unavailable')), onRetry: reload, label: t('more.tools.unavailable') })
        : null,
      h(
        C.Card,
        {
          title,
          subtitle,
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, loading ? t('common.loading') : t('common.refresh')),
        },
        h(
          'div',
          { style: STACK_STYLE },
          h(
            'div',
            { className: 'acc-row', style: { gap: '6px 16px' } },
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.tools.summaryGlobal', { count: ACC.fmt.num(globalCount) })),
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.tools.summaryAgent', { agent: currentAgentText })),
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.tools.summaryActive', { count: ACC.fmt.num(activeAgents) })),
            data.truncated === true
              ? h(C.Badge, { tone: 'warn', title: t('common.truncated', { shown: String(items.length), total: String(data.total ?? items.length) }) }, t('more.tools.truncatedBadge'))
              : null,
          ),
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px' } },
            h('input', {
              type: 'search',
              className: 'acc-input',
              value: query,
              placeholder: t('more.tools.searchPlaceholder'),
              'aria-label': t('more.tools.searchLabel'),
              onChange: (event) => setQuery(event.target.value),
              style: { flex: '1 1 220px', maxWidth: '380px' },
            }),
            needle.length > 0
              ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('more.tools.filterCount', { shown: ACC.fmt.num(filtered.length), total: ACC.fmt.num(items.length) }))
              : null,
          ),
          h(C.Table, {
            columns: [
              {
                key: 'name',
                label: t('more.tools.colName'),
                render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.name ?? '' : '') }),
              },
              {
                key: 'source',
                label: t('more.tools.colSource'),
                render: (row) => sourceBadge(isRecord(row) ? row.source : null, t),
              },
              {
                key: 'visible',
                label: t('more.tools.colVisible'),
                render: (row) => visibilityBadge(isRecord(row) ? row.status : null, t),
              },
              {
                key: 'calls',
                label: t('more.tools.colCalls'),
                align: 'right',
                render: (row) => toolCallsText(row, t),
              },
              {
                key: 'success',
                label: t('more.tools.colSuccess'),
                align: 'right',
                render: (row) => toolHistorySuccessText(isRecord(row) ? row.history : null, t),
              },
              {
                key: 'last',
                label: t('more.tools.colLastCall'),
                render: (row) => toolLastCall(row, t),
              },
              {
                key: 'action',
                label: '',
                align: 'right',
                render: (row) => {
                  const name = String(isRecord(row) ? row.name ?? '' : '')
                  return h(
                    C.Btn,
                    {
                      tone: 'ghost',
                      title: t('more.tools.openAria', { name }),
                      ariaLabel: t('more.tools.openAria', { name }),
                      onClick: (event) => {
                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                        openDetail(name)
                      },
                    },
                    t('common.detail'),
                  )
                },
              },
            ],
            rows: filtered,
            rowKey: 'name',
            rowProps: (row) => {
              const name = String(isRecord(row) ? row.name ?? '' : '')
              return {
                style: { cursor: 'pointer' },
                onClick: () => openDetail(name),
              }
            },
            empty: h(C.Empty, {
              icon: 'tools',
              title: items.length === 0 ? t('more.tools.empty') : t('more.tools.noMatch'),
              hint: items.length === 0 ? t('more.tools.emptyHint') : t('more.tools.noMatchHint'),
            }),
          }),
          notes.length > 0
            ? h(
                C.Disclosure,
                { open: notesOpen, label: t('more.tools.notesToggle'), hint: t('more.tools.notesCount', { count: ACC.fmt.num(notes.length) }), onToggle: () => setNotesOpen(!notesOpen) },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                  (() => {
                    const visible = notes.map((note) => hostText(note)).filter((note) => note.length > 0)
                    if (visible.length === 0) return h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.notesEmpty'))
                    return visible.map((note, index) => h('span', { key: `note-${index}`, className: 'acc-muted', style: SMALL_MUTED_STYLE }, note))
                  })(),
                ),
              )
            : null,
        ),
      ),
      detailName !== ''
        ? h(ToolDetailModal, { key: detailName, name: detailName, t, onClose: () => setDetailName('') })
        : null,
    )
  }

  function ToolDetailModal(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('tools.detail', { name: props.name, includePresets: true }, context), [props.name])
    const data = isRecord(state.data) ? state.data : null
    const title = t('more.tools.detailTitle', { name: props.name })
    const body = state.status === 'loading' && data === null
      ? h(C.Loading, { label: t('common.loading') })
      : state.status === 'error' && data === null
        ? h(C.ErrorBox, { error: displayError(state.error, t('more.tools.detailFailed')), onRetry: state.reload, label: t('more.tools.detailFailed') })
        : data !== null && data.available === false
          ? h(C.ErrorBox, { error: toError(t, data, 'more.tools.detailFailed'), onRetry: state.reload, label: t('more.tools.detailFailed') })
          : data === null
            ? h(C.Empty, { icon: 'tools', title: t('common.none') })
            : h(
                'div',
                { style: STACK_STYLE },
                state.status === 'error'
                  ? h(C.ErrorBox, { error: displayError(state.error, t('more.tools.detailFailed')), onRetry: state.reload, label: t('more.tools.detailFailed') })
                  : null,
                h(ToolDetailBody, { detail: data, t }),
              )
    return h(
      C.Modal,
      {
        title,
        onClose: props.onClose,
        footer: h('div', { className: 'acc-row', style: { justifyContent: 'flex-end' } }, h(C.Btn, { onClick: props.onClose }, t('common.close'))),
      },
      body,
    )
  }

  function ToolDetailBody(props) {
    const t = props.t
    const detail = isRecord(props.detail) ? props.detail : {}
    const visibility = isRecord(detail.visibility) ? detail.visibility : {}
    const agents = Array.isArray(visibility.agents) ? visibility.agents : []
    const presets = Array.isArray(visibility.presets) ? visibility.presets : []
    const definition = isRecord(detail.definition) ? detail.definition : {}
    const schema = isRecord(detail.schema) ? detail.schema : {}
    const checks = isRecord(detail.checks) ? detail.checks : {}
    const status = isRecord(detail.status) ? detail.status : {}
    const history = isRecord(detail.history) ? detail.history : {}
    const issues = Array.isArray(checks.issues) ? checks.issues : Array.isArray(definition.issues) ? definition.issues : []
    const shadowedIn = Array.isArray(checks.shadowedIn) ? checks.shadowedIn : []
    const parameters = isRecord(schema.parameters) ? schema.parameters : null
    const outputSchema = isRecord(schema.outputSchema) ? schema.outputSchema : null
    const clusters = Array.isArray(history.errorClusters) ? history.errorClusters : []
    const samples = Array.isArray(history.failureSamples) ? history.failureSamples : []
    const description = typeof detail.description === 'string' ? detail.description : ''
    const definitionAvailable = definition.available !== false && (detail.definitionAvailable === true || Object.keys(definition).length > 0)
    const successRate = isRecord(history.successRate) ? history.successRate : {}
    const duration = isRecord(history.duration) ? history.duration : {}
    const historyKeyItems = [
      { label: t('more.tools.calls'), value: typeof history.calls === 'number' ? ACC.fmt.num(history.calls) : '—' },
      { label: t('more.tools.successes'), value: typeof history.successes === 'number' ? ACC.fmt.num(history.successes) : '—' },
      { label: t('more.tools.failures'), value: typeof history.failures === 'number' ? ACC.fmt.num(history.failures) : '—' },
      { label: t('more.tools.unpaired'), value: typeof history.unpaired === 'number' ? ACC.fmt.num(history.unpaired) : '—' },
      { label: t('more.tools.successRate'), value: successRate.available === true ? formatPercent(successRate.value) : '—' },
      { label: t('more.tools.lastCall'), value: history.lastCallAt ? ACC.l10n.dateTime(history.lastCallAt, t) : '—' },
      { label: t('more.tools.lastFailure'), value: history.lastFailureAt ? ACC.l10n.dateTime(history.lastFailureAt, t) : '—' },
      { label: t('more.tools.duration'), value: duration.available === true ? formatMs(duration.medianMs) : '—' },
    ]
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        sourceBadge(detail.source, t),
        yesNoBadge(status.registered === 'yes' ? true : status.registered === 'no' ? false : null, t),
        visibilityBadge(status, t),
        status.called === 'yes' ? h(C.Badge, { tone: 'success' }, t('more.tools.calledYes')) : status.called === 'no' ? h(C.Badge, { tone: 'neutral' }, t('more.tools.calledNo')) : h(C.Badge, { tone: 'neutral' }, t('more.tools.calledUnknown')),
      ),
      h('p', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, description.length > 0 ? description : h('span', { className: 'acc-muted' }, t('more.tools.descriptionEmpty'))),
      h(
        'div',
        { style: STACK_STYLE },
        h('span', { className: 'acc-section-title' }, t('more.tools.sectionOverview')),
        h(C.KeyValues, {
          items: [
            { label: t('more.tools.registeredWhere'), value: listJoin(detail.registeredWhere) },
            { label: t('more.tools.schemaSource'), value: detail.schemaSource ? String(detail.schemaSource) : '—' },
            { label: t('more.tools.paramCount'), value: typeof definition.parameterCount === 'number' ? ACC.fmt.num(definition.parameterCount) : '—' },
            { label: t('more.tools.timeout'), value: typeof definition.timeoutMs === 'number' ? formatMs(definition.timeoutMs) : '—' },
            { label: t('more.tools.shadowedIn'), value: listJoin(shadowedIn) },
          ],
        }),
      ),
      h(
        'div',
        { style: STACK_STYLE },
        h('span', { className: 'acc-section-title' }, t('more.tools.sectionChecks')),
        definitionAvailable
          ? h(C.KeyValues, {
              items: [
                { label: t('more.tools.definitionComplete'), value: yesNoBadge(definition.definitionComplete, t) },
                { label: t('more.tools.schemaParsable'), value: yesNoBadge(definition.schemaParsable, t) },
                { label: t('more.tools.hasExecute'), value: yesNoBadge(definition.hasExecute, t) },
                { label: t('more.tools.hasOutput'), value: yesNoBadge(definition.hasOutput, t) },
              ],
            })
          : h(C.Notice, { tone: 'warn' }, hostText(definition.reason) || t('more.tools.definitionUnavailable')),
        issues.length === 0
          ? h(C.Notice, { tone: 'success' }, t('more.tools.issuesNone'))
          : h(
              C.Notice,
              { tone: 'warn' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', null, t('more.tools.issuesCount', { count: ACC.fmt.num(issues.length) })),
                issues.map((issue, index) => {
                  const value = isRecord(issue) ? issue : {}
                  const message = hostText(value.message)
                  return h('span', { key: `issue-${index}`, className: 'acc-mono', style: { fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, message.length > 0 ? `${String(value.code ?? 'issue')}: ${message}` : String(value.code ?? 'issue'))
                }),
              ),
            ),
      ),
      h(
        'div',
        { style: STACK_STYLE },
        h('span', { className: 'acc-section-title' }, t('more.tools.sectionSchema')),
        schema.available === true && parameters !== null
          ? h(
              'div',
              { style: STACK_STYLE },
              h(C.Code, { text: String(parameters.text || '') }),
              parameters.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.tools.schemaTruncated')) : null,
              hostText(parameters.error) ? h(C.Notice, { tone: 'warn' }, hostText(parameters.error)) : null,
            )
          : h(C.Notice, { tone: 'warn' }, hostText(schema.reason) || t('more.tools.schemaNone')),
        outputSchema !== null && String(outputSchema.text || '').length > 0
          ? h(
              'div',
              { style: STACK_STYLE },
              h('span', { className: 'acc-section-title' }, t('more.tools.schemaOutput')),
              h(C.Code, { text: String(outputSchema.text || '') }),
              outputSchema.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.tools.schemaTruncated')) : null,
            )
          : null,
      ),
      h(
        'div',
        { style: STACK_STYLE },
        h('span', { className: 'acc-section-title' }, t('more.tools.sectionVisibility')),
        agents.length === 0 && presets.length === 0
          ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.tools.visibilityEmpty'))
          : null,
        agents.length > 0
          ? h(C.Table, {
              columns: [
                { key: 'id', label: t('more.tools.agent'), render: (row) => h('span', { className: 'acc-mono' }, String(isRecord(row) ? row.id ?? '' : '')) },
                {
                  key: 'visible',
                  label: t('more.tools.visible'),
                  render: (row) => {
                    const value = isRecord(row) ? row : {}
                    if (value.available === false) return h(C.Badge, { tone: 'warn', title: hostText(value.reason) || undefined }, t('common.unavailable'))
                    return h(C.Badge, { tone: value.visible === true ? 'success' : 'neutral' }, value.visible === true ? t('more.yes') : t('more.no'))
                  },
                },
                {
                  key: 'executable',
                  label: t('more.tools.executable'),
                  render: (row) => {
                    const value = isRecord(row) ? row : {}
                    if (value.available === false || value.visible !== true) return '—'
                    if (value.conditional === false) return h(C.Badge, { tone: 'success' }, t('more.tools.condYes'))
                    if (value.conditional === true) return h(C.Badge, { tone: 'warn' }, t('more.tools.condNo'))
                    return h(C.Badge, { tone: 'neutral' }, t('more.tools.condUnknown'))
                  },
                },
              ],
              rows: agents,
              rowKey: 'id',
              empty: null,
            })
          : null,
        presets.length > 0
          ? h(C.Table, {
              columns: [
                { key: 'id', label: t('more.tools.preset'), render: (row) => h('span', { className: 'acc-mono' }, String(isRecord(row) ? row.id ?? '' : '')) },
                {
                  key: 'visible',
                  label: t('more.tools.visible'),
                  render: (row) => {
                    const value = isRecord(row) ? row : {}
                    if (value.available === false) return h(C.Badge, { tone: 'warn', title: hostText(value.reason) || undefined }, t('common.unavailable'))
                    return h(C.Badge, { tone: value.visible === true ? 'success' : 'neutral' }, value.visible === true ? t('more.yes') : t('more.no'))
                  },
                },
              ],
              rows: presets,
              rowKey: 'id',
              empty: null,
            })
          : null,
      ),
      h(
        'div',
        { style: STACK_STYLE },
        h('span', { className: 'acc-section-title' }, t('more.tools.sectionHistory')),
        history.available === false
          ? h(
              C.Notice,
              { tone: 'warn' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', null, t('more.tools.historyUnavailable')),
                hostText(history.reason).length > 0 ? h('span', null, hostText(history.reason)) : null,
                hostText(history.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(history.hint)) : null,
              ),
            )
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, { items: historyKeyItems }),
              duration.available === true
                ? h(
                    'span',
                    { className: 'acc-muted', style: SMALL_MUTED_STYLE },
                    t('more.tools.durationDetail', {
                      samples: ACC.fmt.num(Number(duration.samples ?? 0)),
                      avg: formatMs(duration.avgMs),
                      min: formatMs(duration.minMs),
                      max: formatMs(duration.maxMs),
                    }),
                  )
                : null,
              history.failures === 0 && clusters.length === 0
                ? h(C.Notice, { tone: 'success' }, t('more.tools.noErrors'))
                : null,
              clusters.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('span', { className: 'acc-section-title' }, t('more.tools.errorClusters', { count: ACC.fmt.num(clusters.length) })),
                    h(C.Table, {
                      columns: [
                        {
                          key: 'key',
                          label: t('more.tools.clusterKey'),
                          truncate: true,
                          render: (row) => {
                            const value = isRecord(row) ? row : {}
                            return hostText(value.key)
                          },
                        },
                        { key: 'count', label: t('more.tools.clusterCount'), align: 'right', render: (row) => ACC.fmt.num(Number(isRecord(row) ? row.count ?? 0 : 0)) },
                        { key: 'lastAt', label: t('more.tools.clusterLast'), render: (row) => (isRecord(row) && row.lastAt ? ACC.l10n.dateTime(row.lastAt, t) : '—') },
                      ],
                      rows: clusters,
                      rowKey: 'key',
                      empty: null,
                    }),
                  )
                : null,
              samples.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('span', { className: 'acc-section-title' }, t('more.tools.failureSamples', { count: ACC.fmt.num(samples.length) })),
                    h(C.Table, {
                      columns: [
                        { key: 'at', label: t('more.tools.sampleTime'), render: (row) => (isRecord(row) && row.at ? ACC.l10n.dateTime(row.at, t) : '—') },
                        { key: 'summary', label: t('more.tools.sampleSummary'), truncate: true, render: (row) => (isRecord(row) ? hostText(row.summary) : '') },
                      ],
                      rows: samples.map((row, index) => ({
                        ...(isRecord(row) ? row : {}),
                        __rowKey: `${String(isRecord(row) ? row.at ?? '' : '')}-${index}`,
                      })),
                      rowKey: '__rowKey',
                      empty: null,
                    }),
                  )
                : null,
            ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 2 · Runtime                                                               */
  /* ------------------------------------------------------------------------ */

  function RuntimePanel(props) {
    const t = props.t
    const [presetId, setPresetId] = useState('')
    const state = ACC.useAsync(
      (context) => Promise.all([ACC.api('meta.agents', {}, context), ACC.api('meta.presets', {}, context)]),
      [],
    )
    return h(
      'div',
      { style: STACK_STYLE },
      h(RuntimeRosterCard, { t, state, onOpenPreset: setPresetId }),
      h(RuntimeExportCard, { t }),
      h(RuntimeImportCard, { t }),
      presetId !== ''
        ? h(PresetModal, { key: presetId, presetId, t, onClose: () => setPresetId('') })
        : null,
    )
  }

  function RuntimeRosterCard(props) {
    const t = props.t
    const state = props.state
    const data = Array.isArray(state.data) ? state.data : null
    const agentsData = data !== null && isRecord(data[0]) ? data[0] : null
    const presetsData = data !== null && isRecord(data[1]) ? data[1] : null
    const loading = state.status === 'loading'
    const error = state.status === 'error' ? state.error : null
    const refresh = h(
      C.Btn,
      { tone: 'ghost', icon: 'retry', onClick: state.reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') },
      loading ? t('common.loading') : t('common.refresh'),
    )
    let content
    if (agentsData === null && presetsData === null) {
      content = error !== null
        ? h(C.ErrorBox, { error: displayError(error, t('more.runtime.loadFailed')), onRetry: state.reload, label: t('more.runtime.loadFailed') })
        : h(C.Loading, { label: t('common.loading') })
    } else {
      const agentsBlock = agentsData !== null && isRecord(agentsData.agents) ? agentsData.agents : {}
      const models = agentsData !== null && isRecord(agentsData.models) ? agentsData.models : {}
      const defaultModel = isRecord(models.default) ? models.default : {}
      const sessionsBlock = agentsData !== null && isRecord(agentsData.sessions) ? agentsData.sessions : {}
      const agentItems = agentsBlock.available === true && Array.isArray(agentsBlock.items) ? agentsBlock.items : []
      const presetItems = presetsData !== null && presetsData.available === true && Array.isArray(presetsData.items) ? presetsData.items : []
      const activeAgents = agentsBlock.available === true ? ACC.fmt.num(agentItems.length) : '—'
      const presetCount = presetsData !== null && presetsData.available === true
        ? ACC.fmt.num(typeof presetsData.total === 'number' ? presetsData.total : presetItems.length)
        : '—'
      const sessionsTotal = sessionsBlock.available === true && typeof sessionsBlock.total === 'number' ? ACC.fmt.num(sessionsBlock.total) : '—'
      const agentColumns = [
        {
          key: 'agent',
          label: t('more.runtime.colAgent'),
          render: (row) => {
            const value = isRecord(row) ? row : {}
            const nameBlock = isRecord(value.name) ? value.name : {}
            const nameValue = typeof nameBlock.value === 'string' && nameBlock.value.length > 0 ? nameBlock.value : t('more.runtime.untitledAgent')
            const badges = []
            if (value.status === 'running') badges.push(h(C.Badge, { key: 'status', tone: 'info' }, t('more.runtime.statusRunning')))
            else if (value.status === 'idle') badges.push(h(C.Badge, { key: 'status', tone: 'neutral' }, t('more.runtime.statusIdle')))
            return h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' } },
              h(
                'div',
                { className: 'acc-row', style: { gap: '4px' } },
                h('span', { style: { ...CLIP_STYLE, maxWidth: 'min(260px, 100%)' }, title: nameValue }, nameValue),
                nameBlock.available === false ? h(C.Badge, { tone: 'neutral', title: hostText(nameBlock.reason) || undefined }, t('more.runtime.nameUnavailable')) : null,
                badges,
              ),
              h('span', { className: 'acc-mono', style: { ...SMALL_MUTED_STYLE, maxWidth: 'min(260px, 100%)' }, title: String(value.id ?? '') }, String(value.id ?? '')),
            )
          },
        },
        {
          key: 'preset',
          label: t('more.runtime.colPreset'),
          render: (row) => {
            const value = isRecord(row) && isRecord(row.preset) ? row.preset : {}
            if (value.available === true && typeof value.value === 'string') return h('span', { className: 'acc-mono', title: value.value }, value.value)
            return h('span', { className: 'acc-muted', title: hostText(value.reason) || undefined }, t('common.unavailable'))
          },
        },
        {
          key: 'model',
          label: t('more.runtime.colModel'),
          truncate: true,
          render: (row) => modelText(isRecord(row) ? row.model : null, t),
        },
        {
          key: 'sessions',
          label: t('more.runtime.colSessions'),
          align: 'right',
          render: (row) => blockCount(isRecord(row) ? row.sessions : null, t),
        },
        {
          key: 'tools',
          label: t('more.runtime.colTools'),
          align: 'right',
          render: (row) => blockCount(isRecord(row) ? row.toolCount : null, t),
        },
        {
          key: 'agentsMd',
          label: t('more.runtime.colAgentsMd'),
          render: (row) => agentsMdBadge(isRecord(row) ? row.agentsMd : null, t),
        },
      ]
      const presetColumns = [
        {
          key: 'name',
          label: t('more.runtime.colName'),
          render: (row) => {
            const value = isRecord(row) ? row : {}
            const label = typeof value.name === 'string' && value.name.length > 0 ? value.name : String(value.id ?? '')
            return h(
              'div',
              { className: 'acc-row', style: { gap: '4px' } },
              h('span', { style: { ...CLIP_STYLE, maxWidth: 'min(240px, 100%)' }, title: label }, label),
              value.isDefault === true ? h(C.Badge, { tone: 'info' }, t('more.runtime.defaultBadge')) : null,
              value.broken ? h(C.Badge, { tone: 'danger', title: hostText(value.broken) || undefined }, t('more.runtime.brokenBadge')) : null,
            )
          },
        },
        { key: 'id', label: t('more.runtime.colId'), render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.id ?? '' : '') }) },
        {
          key: 'model',
          label: t('more.runtime.colModel'),
          truncate: true,
          render: (row) => modelText(isRecord(row) ? row.model : null, t),
        },
        {
          key: 'tools',
          label: t('more.runtime.colTools'),
          align: 'right',
          render: (row) => presetToolsText(isRecord(row) ? row.tools : null, t),
        },
        {
          key: 'sessions',
          label: t('more.runtime.colSessions'),
          align: 'right',
          render: (row) => blockCount(isRecord(row) ? row.sessions : null, t),
        },
        {
          key: 'source',
          label: t('more.runtime.colSource'),
          render: (row) => {
            const composition = isRecord(row) && isRecord(row.composition) ? row.composition : {}
            if (composition.available === true) return t('more.runtime.rowsUnit', { count: ACC.fmt.num(typeof composition.rowCount === 'number' ? composition.rowCount : 0) })
            return h('span', { className: 'acc-muted', title: hostText(composition.reason) || undefined }, t('common.unavailable'))
          },
        },
        {
          key: 'action',
          label: '',
          align: 'right',
          render: (row) => {
            const id = String(isRecord(row) ? row.id ?? '' : '')
            return h(
              C.Btn,
              {
                tone: 'ghost',
                title: t('more.runtime.openPresetAria', { name: id }),
                ariaLabel: t('more.runtime.openPresetAria', { name: id }),
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  props.onOpenPreset(id)
                },
              },
              t('common.detail'),
            )
          },
        },
      ]
      content = h(
        'div',
        { style: STACK_STYLE },
        error !== null ? h(C.ErrorBox, { error: displayError(error, t('more.runtime.loadFailed')), onRetry: state.reload, label: t('more.runtime.loadFailed') }) : null,
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px 16px' } },
          h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.runtime.defaultModel')}: ${modelText(defaultModel, t)}`),
          h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.runtime.activeAgentsValue', { count: activeAgents })),
          h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.runtime.presetsValue', { count: presetCount })),
          h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('more.runtime.sessionsValue', { count: sessionsTotal })),
        ),
        h(
          'div',
          { style: STACK_STYLE },
          h('span', { className: 'acc-section-title' }, t('more.runtime.agentsTitle')),
          agentsData === null || agentsBlock.available === false
            ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.runtime.agentsUnavailable')), hostText(agentsBlock.reason).length > 0 ? h('span', null, hostText(agentsBlock.reason)) : null, hostText(agentsBlock.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(agentsBlock.hint)) : null))
            : agentItems.length === 0
              ? h(C.Empty, { icon: 'agents', title: t('more.runtime.noAgents') })
              : h(C.Table, { columns: agentColumns, rows: agentItems, rowKey: 'id', empty: null }),
        ),
        h(
          'div',
          { style: STACK_STYLE },
          h('span', { className: 'acc-section-title' }, t('more.runtime.presetsTitle')),
          presetsData === null || presetsData.available === false
            ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.runtime.presetsUnavailable')), hostText(presetsData.reason).length > 0 ? h('span', null, hostText(presetsData.reason)) : null, hostText(presetsData.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(presetsData.hint)) : null))
            : presetItems.length === 0
              ? h(C.Empty, { icon: 'meta', title: t('more.runtime.noPresets') })
              : h(C.Table, {
                  columns: presetColumns,
                  rows: presetItems,
                  rowKey: 'id',
                  rowProps: (row) => {
                    const id = String(isRecord(row) ? row.id ?? '' : '')
                    return {
                      style: { cursor: 'pointer' },
                      onClick: () => props.onOpenPreset(id),
                    }
                  },
                  empty: null,
                }),
          presetsData !== null && presetsData.truncated === true
            ? h(C.Notice, { tone: 'warn' }, t('common.truncated', { shown: String(presetItems.length), total: String(presetsData.total ?? presetItems.length) }))
            : null,
        ),
      )
    }
    return h(C.Card, { title: t('more.runtime.title'), subtitle: t('more.runtime.subtitle'), actions: refresh }, content)
  }

  function PresetModal(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('meta.preset', { presetId: props.presetId }, context), [props.presetId])
    const data = isRecord(state.data) ? state.data : null
    let body
    if (state.status === 'loading' && data === null) body = h(C.Loading, { label: t('common.loading') })
    else if (state.status === 'error' && data === null) body = h(C.ErrorBox, { error: displayError(state.error, t('more.runtime.presetFailed')), onRetry: state.reload, label: t('more.runtime.presetFailed') })
    else if (data !== null && data.available === false) body = h(C.ErrorBox, { error: toError(t, data, 'more.runtime.presetFailed'), onRetry: state.reload, label: t('more.runtime.presetFailed') })
    else if (data === null) body = h(C.Empty, { icon: 'meta', title: t('common.none') })
    else {
      const preset = isRecord(data.preset) ? data.preset : {}
      const composition = isRecord(preset.composition) ? preset.composition : {}
      const rows = Array.isArray(composition.rows) ? composition.rows : []
      const document = isRecord(data.document) ? data.document : {}
      body = h(
        'div',
        { style: STACK_STYLE },
        state.status === 'error' ? h(C.ErrorBox, { error: displayError(state.error, t('more.runtime.presetFailed')), onRetry: state.reload, label: t('more.runtime.presetFailed') }) : null,
        h(C.KeyValues, {
          items: [
            { label: t('more.runtime.presetName'), value: String(preset.name || preset.id || props.presetId) },
            { label: t('more.runtime.colId'), value: String(preset.id || props.presetId) },
            { label: t('more.runtime.presetDescription'), value: preset.description ? String(preset.description) : '—' },
            { label: t('more.runtime.colModel'), value: modelText(preset.model, t) },
            { label: t('more.runtime.colTools'), value: presetToolsText(preset.tools, t) },
            { label: t('more.runtime.colSessions'), value: blockCount(preset.sessions, t) },
            { label: t('more.runtime.colSource'), value: composition.available === true ? t('more.runtime.rowsUnit', { count: ACC.fmt.num(typeof composition.rowCount === 'number' ? composition.rowCount : 0) }) : t('common.unavailable') },
          ],
        }),
        h('span', { className: 'acc-section-title' }, t('more.runtime.presetComposition', { count: ACC.fmt.num(rows.length) })),
        rows.length === 0
          ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.runtime.compositionEmpty'))
          : h(C.Table, {
              columns: [
                { key: 'moduleName', label: t('more.runtime.compositionModule'), render: (row) => h('span', { className: 'acc-mono' }, String(isRecord(row) ? row.moduleName ?? '' : '')) },
                { key: 'entryId', label: t('more.runtime.compositionEntry'), truncate: true, render: (row) => String(isRecord(row) && row.entryId ? row.entryId : '—') },
                {
                  key: 'enabled',
                  label: t('more.runtime.compositionEnabled'),
                  render: (row) => {
                    const value = isRecord(row) ? row : {}
                    if (value.enabled === true) return t('more.yes')
                    if (value.enabled === 'conditional') return t('more.runtime.conditional')
                    return t('more.no')
                  },
                },
                { key: 'condition', label: t('more.runtime.compositionCondition'), truncate: true, render: (row) => (isRecord(row) && row.condition ? String(row.condition) : '—') },
              ],
              rows,
              rowKey: 'moduleName',
              empty: null,
            }),
        composition.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.runtime.compositionTruncated')) : null,
        h('span', { className: 'acc-section-title' }, t('more.runtime.presetDocument')),
        document.available === true
          ? h(
              'div',
              { style: STACK_STYLE },
              h(C.Code, { text: String(document.content || '') }),
              h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'space-between' } },
                h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, `${t('more.runtime.docBytes')}: ${bytesOrDash(document.bytes, t)}`),
                h(CopyButton, { t, text: String(document.content || ''), label: t('more.copyYaml') }),
              ),
              document.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.runtime.presetDocTruncated')) : null,
            )
          : h(C.Notice, { tone: 'warn' }, `${t('more.runtime.presetNoDocument')}${hostText(document.reason).length > 0 ? `: ${hostText(document.reason)}` : ''}${hostText(document.hint).length > 0 ? ` — ${hostText(document.hint)}` : ''}`),
      )
    }
    return h(
      C.Modal,
      {
        title: t('more.runtime.presetTitle', { name: props.presetId }),
        onClose: props.onClose,
        footer: h('div', { className: 'acc-row', style: { justifyContent: 'flex-end' } }, h(C.Btn, { onClick: props.onClose }, t('common.close'))),
      },
      body,
    )
  }

  function RuntimeExportCard(props) {
    const t = props.t
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    const [exported, setExported] = useState(null)
    const bulkRef = useRef(false)
    const download = useDownload()
    const generate = useCallback(() => {
      if (bulkRef.current) return
      bulkRef.current = true
      setBusy(true)
      setError(null)
      setExported(null)
      ACC.api('meta.export', {})
        .then((value) => {
          const document = isRecord(value) ? value : {}
          const text = JSON.stringify(value, null, 2)
          const bytes = utf8Bytes(text)
          const filename = `acc-config-export-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
          const delivered = download({ filename, text, mime: 'application/json' })
          setExported({ document, text, bytes, filename, delivered })
        })
        .catch((failure) => setError(failure))
        .finally(() => {
          bulkRef.current = false
          setBusy(false)
        })
    }, [download])
    const exportedDocument = exported !== null && isRecord(exported.document) ? exported.document : {}
    const presets = Array.isArray(exportedDocument.presets) ? exportedDocument.presets : []
    const agents = Array.isArray(exportedDocument.agents) ? exportedDocument.agents : []
    const warnings = Array.isArray(exportedDocument.warnings) ? exportedDocument.warnings.map((warning) => hostText(warning)).filter((warning) => warning.length > 0) : []
    return h(
      C.Card,
      { title: t('more.runtime.exportTitle'), subtitle: t('more.runtime.exportSubtitle') },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: generate, disabled: busy, icon: 'download' }, busy ? t('more.runtime.exporting') : t('more.runtime.exportAction')),
          exported !== null
            ? h(
                C.Btn,
                {
                  onClick: () => {
                    const delivered = download({ filename: exported.filename, text: exported.text, mime: 'application/json' })
                    setExported({ ...exported, delivered })
                  },
                  disabled: busy,
                },
                t('more.runtime.exportAgain'),
              )
            : null,
          exported !== null ? h(CopyButton, { t, text: exported.text, label: t('more.copyJson') }) : null,
        ),
        error !== null ? h(C.ErrorBox, { error: displayError(error, t('more.runtime.exportFailed')), onRetry: generate, label: t('more.runtime.exportFailed') }) : null,
        exported !== null
          ? h(
              'div',
              { style: STACK_STYLE },
              h(C.Notice, { tone: 'success' }, t('more.runtime.exportDone', { presets: ACC.fmt.num(presets.length), agents: ACC.fmt.num(agents.length), bytes: ACC.l10n.bytes(exported.bytes, t) })),
              exported.delivered !== true ? h(C.Notice, { tone: 'info' }, t('more.runtime.exportDownloadUnavailable')) : null,
              exportedDocument.truncated === true ? h(C.Notice, { tone: 'warn' }, hostText(exportedDocument.truncationReason) || t('more.runtime.exportTruncated')) : null,
              warnings.length > 0
                ? h(
                    C.Notice,
                    { tone: 'warn' },
                    h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      h('span', null, t('more.runtime.exportWarnings')),
                      warnings.map((warning, index) => h('span', { key: `warn-${index}` }, warning)),
                    ),
                  )
                : null,
              h(C.KeyValues, {
                items: [
                  { label: t('more.runtime.exportSchema'), value: String(exportedDocument.schemaVersion ?? '—') },
                  { label: t('more.runtime.exportedAt'), value: exportedDocument.exportedAt ? ACC.l10n.dateTime(exportedDocument.exportedAt, t) : '—' },
                  { label: t('more.runtime.docBytes'), value: ACC.l10n.bytes(exported.bytes, t) },
                  { label: t('more.runtime.docPresets'), value: ACC.fmt.num(presets.length) },
                  { label: t('more.runtime.docAgents'), value: ACC.fmt.num(agents.length) },
                ],
              }),
            )
          : null,
      ),
    )
  }

  function PresetDiffView(props) {
    const t = props.t
    const entry = isRecord(props.entry) ? props.entry : {}
    const fields = Array.isArray(entry.fields) ? entry.fields : []
    const composition = isRecord(entry.composition) && entry.composition.changed === true ? entry.composition : null
    const removed = composition && Array.isArray(composition.removed) ? composition.removed : []
    const added = composition && Array.isArray(composition.added) ? composition.added : []
    const lines = []
    for (const line of removed) if (isRecord(line)) lines.push(`- ${String(line.text ?? '')}`)
    for (const line of added) if (isRecord(line)) lines.push(`+ ${String(line.text ?? '')}`)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 0', borderBottom: '0.5px solid var(--acc-border)' } },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h('strong', { className: 'acc-mono', style: { fontSize: '12px' } }, String(entry.id ?? '')),
        entry.name ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, String(entry.name)) : null,
      ),
      fields.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            fields.map((field, index) => {
              const value = isRecord(field) ? field : {}
              return h('span', { key: `field-${index}`, className: 'acc-mono', style: { fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, t('more.runtime.diffField', { field: String(value.field ?? ''), current: diffValue(value.current), target: diffValue(value.target) }))
            }),
          )
        : null,
      composition !== null
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            removed.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.runtime.diffCompositionRemoved', { count: ACC.fmt.num(removed.length) })) : null,
            added.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.runtime.diffCompositionAdded', { count: ACC.fmt.num(added.length) })) : null,
            lines.length > 0 ? h(C.Code, { text: lines.slice(0, 80).join('\n') }) : null,
            composition.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.runtime.diffCompositionTruncated')) : null,
          )
        : null,
    )
  }

  function WriteabilityRow(props) {
    const t = props.t
    const block = isRecord(props.block) ? props.block : {}
    const writable = block.available === true
    return h(
      'div',
      { className: 'acc-row', style: { gap: '6px', alignItems: 'flex-start' } },
      h('span', { className: 'acc-muted', style: { fontSize: '12px', minWidth: '104px', flex: '0 0 auto' } }, props.label),
      h(C.Badge, { tone: writable ? 'success' : 'neutral' }, writable ? t('more.runtime.writeAllowed') : t('more.runtime.writeBlocked')),
      writable
        ? block.target ? h('span', { style: { fontSize: '11px', wordBreak: 'break-word' } }, String(block.target)) : null
        : h('span', { className: 'acc-muted', style: { fontSize: '11px', wordBreak: 'break-word', flex: '1 1 200px' } }, hostText(block.reason) || t('more.runtime.writeBlocked')),
    )
  }

  function RuntimeImportCard(props) {
    const t = props.t
    const [text, setText] = useState('')
    const [preview, setPreview] = useState(null)
    const [previewError, setPreviewError] = useState(null)
    const [busy, setBusy] = useState(false)
    const [parsedDocument, setParsedDocument] = useState(null)
    const [confirmOpen, setConfirmOpen] = useState(false)
    const [applyBusy, setApplyBusy] = useState(false)
    const [applyError, setApplyError] = useState(null)
    const [applied, setApplied] = useState(null)
    const previewGuard = useRef(false)
    const applyGuard = useRef(false)
    const clearFeedback = () => {
      setConfirmOpen(false)
      setPreview(null)
      setPreviewError(null)
      setParsedDocument(null)
      setApplied(null)
      setApplyError(null)
    }
    const runPreview = () => {
      if (previewGuard.current) return
      setPreviewError(null)
      setApplied(null)
      setApplyError(null)
      let document
      try {
        document = JSON.parse(text)
      } catch (parseError) {
        setPreview(null)
        setParsedDocument(null)
        setPreviewError(new ACC.ApiError('invalid_json', t('more.runtime.invalidJson'), { hint: String(parseError && parseError.message ? parseError.message : parseError) }))
        return
      }
      previewGuard.current = true
      setBusy(true)
      ACC.api('meta.importPreview', { document })
        .then((value) => {
          if (isRecord(value) && value.available === false) {
            setPreview(null)
            setParsedDocument(null)
            setPreviewError(toError(t, value, 'more.runtime.previewFailed'))
            return
          }
          setPreview(isRecord(value) ? value : {})
          setParsedDocument(document)
        })
        .catch((failure) => {
          setPreview(null)
          setParsedDocument(null)
          setPreviewError(failure)
        })
        .finally(() => {
          previewGuard.current = false
          setBusy(false)
        })
    }
    const runApply = () => {
      if (applyGuard.current || parsedDocument === null) return
      applyGuard.current = true
      setApplyBusy(true)
      setApplyError(null)
      ACC.api('meta.importApply', { document: parsedDocument, confirm: true })
        .then((value) => {
          setConfirmOpen(false)
          setApplied(isRecord(value) ? value : {})
          setPreview(null)
          setParsedDocument(null)
        })
        .catch((failure) => setApplyError(failure))
        .finally(() => {
          applyGuard.current = false
          setApplyBusy(false)
        })
    }
    const canApply = preview !== null
      && parsedDocument !== null
      && !(isRecord(preview.applySupported) && preview.applySupported.pluginState === false)
    const summary = preview !== null && isRecord(preview.documentSummary) ? preview.documentSummary : {}
    const diff = preview !== null && isRecord(preview.diff) ? preview.diff : {}
    const presetDiff = isRecord(diff.presets) ? diff.presets : {}
    const addedPresets = Array.isArray(presetDiff.added) ? presetDiff.added : []
    const removedPresets = Array.isArray(presetDiff.removed) ? presetDiff.removed : []
    const modifiedPresets = Array.isArray(presetDiff.modified) ? presetDiff.modified : []
    const modelDiff = isRecord(diff.models) ? diff.models : {}
    const changedModelFields = Array.isArray(modelDiff.fields) ? modelDiff.fields.filter((field) => isRecord(field) && field.changed === true) : []
    const agentDiff = isRecord(diff.agents) ? diff.agents : {}
    const agentDiffAdded = Array.isArray(agentDiff.added) ? agentDiff.added : []
    const agentDiffRemoved = Array.isArray(agentDiff.removed) ? agentDiff.removed : []
    const hasAgentDiff = agentDiffAdded.length > 0 || agentDiffRemoved.length > 0
    const writeability = preview !== null && isRecord(preview.writeability) ? preview.writeability : {}
    const modelChanged = modelDiff.changed === true || changedModelFields.length > 0
    const changedCount = addedPresets.length + removedPresets.length + modifiedPresets.length + (modelChanged ? 1 : 0)
    const appliedState = applied !== null && isRecord(applied.pluginState) ? applied.pluginState : {}
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('more.runtime.importTitle'), subtitle: t('more.runtime.importSubtitle') },
        h(
          'div',
          { style: STACK_STYLE },
          h(C.Notice, { tone: 'info' }, t('more.runtime.hostUntouched')),
          h(
            'div',
            { className: 'acc-field' },
            h('label', { className: 'acc-label', htmlFor: 'acc-more-import-text' }, t('more.runtime.importLabel')),
            h('textarea', {
              id: 'acc-more-import-text',
              className: 'acc-textarea',
              value: text,
              placeholder: t('more.runtime.importPlaceholder'),
              spellCheck: false,
              onChange: (event) => {
                setText(event.target.value)
                clearFeedback()
              },
            }),
          ),
          h(
            C.Toolbar,
            null,
            h(C.Btn, { tone: 'primary', onClick: runPreview, disabled: busy || text.trim().length === 0, icon: 'check' }, busy ? t('more.runtime.previewing') : t('more.runtime.importPreview')),
            text.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => { setText(''); clearFeedback() } }, t('more.runtime.importClear')) : null,
            preview !== null && canApply ? h(C.Btn, { tone: 'primary', onClick: () => { setApplyError(null); setConfirmOpen(true) }, icon: 'check' }, t('more.runtime.importApply')) : null,
          ),
          previewError !== null
            ? h(C.ErrorBox, { error: displayError(previewError, previewError.code === 'invalid_json' ? t('more.runtime.invalidJson') : t('more.runtime.previewFailed')), onRetry: previewError.code === 'invalid_json' ? undefined : runPreview, label: previewError.code === 'invalid_json' ? t('more.runtime.invalidJson') : t('more.runtime.previewFailed') })
            : null,
          preview !== null
            ? h(
                'div',
                { style: STACK_STYLE },
                h(
                  'div',
                  { className: 'acc-row', style: { gap: '6px 16px' } },
                  h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.runtime.docPresets')}: ${ACC.fmt.num(typeof summary.presetCount === 'number' ? summary.presetCount : 0)}`),
                  h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.runtime.docAgents')}: ${ACC.fmt.num(typeof summary.agentCount === 'number' ? summary.agentCount : 0)}`),
                  h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.runtime.exportSchema')}: ${String(summary.schemaVersion ?? '—')}`),
                  h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.runtime.docBytes')}: ${bytesOrDash(summary.bytes, t)}`),
                ),
                h('span', { className: 'acc-section-title' }, t('more.runtime.diffTitle')),
                addedPresets.length > 0
                  ? h(
                      'div',
                      { className: 'acc-row', style: { gap: '4px' } },
                      h(C.Badge, { tone: 'success' }, t('more.runtime.diffAdded')),
                      addedPresets.map((entry) => h(C.Badge, { key: String(entry.id), tone: 'success', title: String(entry.id) }, String(entry.name || entry.id))),
                    )
                  : null,
                removedPresets.length > 0
                  ? h(
                      'div',
                      { className: 'acc-row', style: { gap: '4px' } },
                      h(C.Badge, { tone: 'danger' }, t('more.runtime.diffRemoved')),
                      removedPresets.map((entry) => h(C.Badge, { key: String(entry.id), tone: 'danger', title: String(entry.id) }, String(entry.name || entry.id))),
                    )
                  : null,
                modifiedPresets.length > 0
                  ? h(
                      'div',
                      { style: STACK_STYLE },
                      h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.runtime.diffModifiedCount', { count: ACC.fmt.num(modifiedPresets.length) })),
                      modifiedPresets.map((entry) => h(PresetDiffView, { key: String(entry.id), entry, t })),
                    )
                  : null,
                changedModelFields.length > 0
                  ? h(
                      'div',
                      { style: STACK_STYLE },
                      h('span', { className: 'acc-section-title' }, t('more.runtime.diffModels')),
                      changedModelFields.map((field, index) => h('span', { key: `model-${index}`, className: 'acc-mono', style: { fontSize: '11px' } }, t('more.runtime.diffField', { field: `models.${String(field.field ?? '')}`, current: diffValue(field.current), target: diffValue(field.target) }))),
                    )
                  : h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.runtime.diffModelsUnchanged')),
                changedCount === 0
                  ? (hasAgentDiff
                    ? h(C.Notice, { tone: 'info' }, t('more.runtime.diffAgentsNote'))
                    : h(C.Notice, { tone: 'success' }, t('more.runtime.diffNone')))
                  : h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, `${t('more.runtime.diffUnchanged')}: ${ACC.fmt.num(typeof presetDiff.unchanged === 'number' ? presetDiff.unchanged : 0)}`),
                hasAgentDiff
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.runtime.diffAgents')),
                      agentDiffAdded.length > 0 ? h('span', { className: 'acc-mono', style: { fontSize: '11px' } }, `+ ${agentDiffAdded.join(', ')}`) : null,
                      agentDiffRemoved.length > 0 ? h('span', { className: 'acc-mono', style: { fontSize: '11px' } }, `- ${agentDiffRemoved.join(', ')}`) : null,
                    )
                  : null,
                h(
                  'div',
                  { style: STACK_STYLE },
                  h('span', { className: 'acc-section-title' }, t('more.runtime.writeability')),
                  h(WriteabilityRow, { t, label: t('more.runtime.writePluginState'), block: writeability.pluginState }),
                  h(WriteabilityRow, { t, label: t('more.runtime.writeHostPresets'), block: writeability.hostPresets }),
                  h(WriteabilityRow, { t, label: t('more.runtime.writeHostModels'), block: writeability.hostModels }),
                  h(WriteabilityRow, { t, label: t('more.runtime.writeHostAgents'), block: writeability.hostAgents }),
                ),
              )
            : null,
          applied !== null
            ? h(
                'div',
                { style: STACK_STYLE, 'aria-live': 'polite' },
                h(C.Notice, { tone: 'success' }, t('more.runtime.importApplied', { snapshotId: String(appliedState.snapshotId || '—') })),
                h(C.KeyValues, {
                  items: [
                    { label: t('more.runtime.snapshotId'), value: String(appliedState.snapshotId || '—') },
                    { label: t('more.runtime.snapshotPath'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(appliedState.path || '—')) },
                    { label: t('more.runtime.snapshotBytes'), value: bytesOrDash(appliedState.documentBytes, t) },
                  ],
                }),
                appliedState.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.runtime.snapshotTruncated')) : null,
                h(WriteabilityRow, { t, label: t('more.runtime.writeHostPresets'), block: applied.hostConfig }),
                h(WriteabilityRow, { t, label: t('more.runtime.writeHostModels'), block: applied.models }),
                h(WriteabilityRow, { t, label: t('more.runtime.writeHostAgents'), block: applied.agents }),
              )
            : null,
        ),
      ),
      confirmOpen
        ? h(
            ConfirmModal,
            {
              t,
              title: t('more.runtime.importConfirmTitle'),
              confirmLabel: t('more.runtime.importConfirmCta'),
              busyLabel: t('more.runtime.importApplying'),
              busy: applyBusy,
              onClose: () => { if (!applyBusy) { setConfirmOpen(false); setApplyError(null) } },
              onConfirm: runApply,
              danger: false,
            },
            h(C.Notice, { tone: 'warn' }, t('more.runtime.importConfirmBody')),
            applyError !== null ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.runtime.importApplyFailed'), applyError)) : null,
          )
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 3 · Instruction preview                                                   */
  /* ------------------------------------------------------------------------ */

  function InstructionPanel(props) {
    const t = props.t
    const [trendOpen, setTrendOpen] = useState(false)
    const state = ACC.useAsync(
      (context) => Promise.all([ACC.api('instruction.summary', {}, context), ACC.api('instruction.chain', {}, context)]),
      [],
    )
    const data = Array.isArray(state.data) ? state.data : null
    const summary = data !== null && isRecord(data[0]) ? data[0] : null
    const chain = data !== null && isRecord(data[1]) ? data[1] : null
    const loading = state.status === 'loading'
    const error = state.status === 'error' ? state.error : null
    let chainContent
    if (chain === null) {
      chainContent = error !== null
        ? h(C.ErrorBox, { error: displayError(error, t('more.instruction.chainUnavailable')), onRetry: state.reload, label: t('more.instruction.chainUnavailable') })
        : h(C.Loading, { label: t('common.loading') })
    } else {
      chainContent = h(
        'div',
        { style: STACK_STYLE },
        error !== null ? h(C.ErrorBox, { error: displayError(error, t('more.instruction.chainUnavailable')), onRetry: state.reload, label: t('more.instruction.chainUnavailable') }) : null,
        h(InstructionChainBody, { t, summary: summary || {}, chain }),
      )
    }
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: t('more.instruction.title'),
          subtitle: t('more.instruction.subtitle'),
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: state.reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, loading ? t('common.loading') : t('common.refresh')),
        },
        chainContent,
      ),
      h(InstructionPreviewCard, { t }),
      h(InstructionSessionCard, { t }),
      h(
        C.Disclosure,
        { open: trendOpen, label: t('more.instruction.trendTitle'), hint: t('more.instruction.trendHint'), onToggle: () => setTrendOpen(!trendOpen) },
        trendOpen ? h(TrendBody, { t }) : null,
      ),
    )
  }

  function InstructionChainBody(props) {
    const t = props.t
    const summary = isRecord(props.summary) ? props.summary : {}
    const chain = isRecord(props.chain) ? props.chain : {}
    const moduleA = summary.moduleA === true
    const summaryBadges = h(
      'div',
      { className: 'acc-row', style: { gap: '6px' } },
      h(C.Badge, { tone: moduleA ? 'success' : 'warn' }, `${t('more.instruction.moduleA')}: ${moduleA ? t('more.instruction.moduleAOk') : t('more.instruction.moduleANo')}`),
      summary.budgetMissing === true ? h(C.Badge, { tone: 'warn' }, t('more.instruction.budgetMissing')) : null,
      summary.exactView ? h(C.Badge, { tone: 'neutral' }, `${t('more.instruction.exactView')}: ${String(summary.exactView)}`) : null,
      summary.approximationView ? h(C.Badge, { tone: 'neutral' }, `${t('more.instruction.approxView')}: ${String(summary.approximationView)}`) : null,
    )
    if (chain.available === false) {
      return h(
        'div',
        { style: STACK_STYLE },
        summaryBadges,
        h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.chainUnavailable')), hostText(chain.reason).length > 0 ? h('span', null, hostText(chain.reason)) : null, hostText(chain.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(chain.hint)) : null)),
      )
    }
    const budget = isRecord(chain.budget) ? chain.budget : {}
    const chains = isRecord(chain.chains) ? chain.chains : {}
    const userGlobal = isRecord(chains.userGlobal) ? chains.userGlobal : null
    const project = isRecord(chains.project) ? chains.project : null
    const files = Array.isArray(chain.files) ? chain.files : []
    const warnings = Array.isArray(chain.warnings) ? chain.warnings.map((warning) => hostText(warning)).filter((warning) => warning.length > 0) : []
    const maxBytes = typeof budget.maxBytes === 'number' && Number.isFinite(budget.maxBytes) ? ACC.l10n.bytes(budget.maxBytes, t) : t('more.instruction.chainBudgetNone')
    const cwdSource = chain.cwdSource ? enumText(t, 'more.instruction.cwdSource', chain.cwdSource) : '—'
    const budgetSource = budget.source ? enumText(t, 'more.instruction.budgetSource', budget.source) : ''
    const summaryText = (chainBlock) => {
      if (chainBlock === null) return '—'
      const status = chainBlock.fits === true ? t('more.instruction.budgetFits') : t('more.instruction.budgetOver')
      return t('more.instruction.chainSummaryValue', {
        bytes: bytesOrDash(chainBlock.bytes, t),
        rendered: bytesOrDash(chainBlock.renderedBytes, t),
        files: typeof chainBlock.files === 'number' ? ACC.fmt.num(chainBlock.files) : '—',
        status,
      })
    }
    return h(
      'div',
      { style: STACK_STYLE },
      summaryBadges,
      h(C.KeyValues, {
        items: [
          { label: t('more.instruction.chainCwd'), value: chain.cwd ? h(C.Mono, { text: chain.cwd }) : '—' },
          { label: t('more.instruction.chainProjectRoot'), value: chain.projectRoot ? h(C.Mono, { text: chain.projectRoot }) : '—' },
          { label: t('more.instruction.chainCwdSource'), value: cwdSource },
          { label: t('more.instruction.chainBudget'), value: budgetSource.length > 0 ? `${maxBytes} · ${budgetSource}` : maxBytes },
          { label: t('more.instruction.userGlobal'), value: summaryText(userGlobal) },
          { label: t('more.instruction.project'), value: summaryText(project) },
        ],
      }),
      chain.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.instruction.chainTruncated')) : null,
      warnings.length > 0
        ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.warnings')), warnings.map((warning, index) => h('span', { key: `warning-${index}` }, warning))))
        : null,
      files.length === 0
        ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.noFiles'))
        : h(C.Table, {
            columns: [
              { key: 'path', label: t('more.instruction.colPath'), render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.displayPath || row.path || '' : '') }) },
              { key: 'source', label: t('more.instruction.colSource'), truncate: true, render: (row) => (isRecord(row) && row.source ? String(row.source) : '—') },
              { key: 'bytes', label: t('more.instruction.colBytes'), align: 'right', render: (row) => bytesOrDash(isRecord(row) ? row.bytes : null, t) },
              {
                key: 'state',
                label: t('more.instruction.colState'),
                render: (row) => {
                  const value = isRecord(row) ? row : {}
                  const badges = []
                  if (value.inEffectiveChain === true) badges.push(h(C.Badge, { key: 'effective', tone: 'success' }, t('more.instruction.badgeEffective')))
                  else badges.push(h(C.Badge, { key: 'inactive', tone: 'neutral' }, t('more.instruction.badgeInactive')))
                  if (value.deduped === true) badges.push(h(C.Badge, { key: 'dedup', tone: 'info', title: value.dedupedBy ? String(value.dedupedBy) : undefined }, t('more.instruction.badgeDedup')))
                  if (value.budgetOmitted === true) badges.push(h(C.Badge, { key: 'omitted', tone: 'warn' }, t('more.instruction.badgeOmitted')))
                  if (value.budgetTruncated === true) badges.push(h(C.Badge, { key: 'truncated', tone: 'danger' }, t('more.instruction.badgeTruncated')))
                  return h('div', { className: 'acc-row', style: { gap: '4px' } }, badges)
                },
              },
            ],
            rows: files,
            rowKey: 'path',
            empty: null,
          }),
    )
  }

  function InstructionPreviewCard(props) {
    const t = props.t
    const [busy, setBusy] = useState(false)
    const [preview, setPreview] = useState(null)
    const [error, setError] = useState(null)
    const guard = useRef(false)
    const run = () => {
      if (guard.current) return
      guard.current = true
      setBusy(true)
      setError(null)
      ACC.api('instruction.preview', {})
        .then((value) => setPreview(isRecord(value) ? value : {}))
        .catch((failure) => {
          setPreview(null)
          setError(failure)
        })
        .finally(() => {
          guard.current = false
          setBusy(false)
        })
    }
    let result = null
    if (error !== null) result = h(C.ErrorBox, { error: displayError(error, t('more.instruction.previewFailed')), onRetry: run, label: t('more.instruction.previewFailed') })
    else if (preview !== null) {
      if (preview.available !== true) {
        result = h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.previewUnavailable')), hostText(preview.reason).length > 0 ? h('span', null, hostText(preview.reason)) : null, hostText(preview.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(preview.hint)) : null))
      } else {
        const text = typeof preview.text === 'string' ? preview.text : ''
        const sections = Array.isArray(preview.sections) ? preview.sections : []
        const omitted = Array.isArray(preview.omitted) ? preview.omitted : []
        const truncated = Array.isArray(preview.truncated) ? preview.truncated : []
        const note = hostText(preview.note)
        result = h(
          'div',
          { style: STACK_STYLE },
          h(
            'div',
            { className: 'acc-row', style: { gap: '6px' } },
            h(C.Badge, { tone: preview.exact === true ? 'success' : 'warn' }, preview.exact === true ? t('more.instruction.previewExact') : t('more.instruction.previewApprox')),
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.instruction.previewBytes')}: ${bytesOrDash(preview.bytes, t)}`),
            sections.length > 0 ? h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.instruction.previewSections')}: ${ACC.fmt.num(sections.length)}`) : null,
            text.length > 0 ? h(CopyButton, { t, text, label: t('more.copyText') }) : null,
          ),
          omitted.length > 0 ? h(C.Notice, { tone: 'warn' }, t('more.instruction.previewOmitted', { count: ACC.fmt.num(omitted.length) })) : null,
          truncated.length > 0 ? h(C.Notice, { tone: 'warn' }, t('more.instruction.previewTruncated', { count: ACC.fmt.num(truncated.length) })) : null,
          preview.responseTruncated === true ? h(C.Notice, { tone: 'warn' }, t('more.instruction.previewResponseTruncated')) : null,
          note.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, note) : null,
          text.length === 0
            ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.previewEmpty'))
            : h(C.Code, { text }),
        )
      }
    }
    return h(
      C.Card,
      {
        title: t('more.instruction.previewTitle'),
        subtitle: t('more.instruction.previewSubtitle'),
        actions: h(C.Btn, { tone: 'primary', onClick: run, disabled: busy, icon: 'file-text' }, busy ? t('more.instruction.previewing') : t('more.instruction.previewAction')),
      },
      result,
    )
  }

  function InstructionBlock(props) {
    const t = props.t
    const item = isRecord(props.item) ? props.item : {}
    const [open, setOpen] = useState(props.defaultOpen === true)
    const seq = typeof item.seq === 'number' ? String(item.seq) : '—'
    const label = t('more.instruction.blockLabel', { seq })
    const hint = `${bytesOrDash(item.bytes, t)}${item.at ? ` · ${ACC.l10n.dateTime(item.at, t)}` : ''}`
    return h(
      C.Disclosure,
      {
        open,
        label,
        hint,
        onToggle: () => setOpen(!open),
      },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px' } },
          item.baseline === true ? h(C.Badge, { tone: 'info' }, t('more.instruction.blockBaseline')) : null,
          item.truncated === true ? h(C.Badge, { tone: 'warn' }, t('more.instruction.blockTruncated')) : null,
        ),
        item.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.instruction.blockTruncatedHint')) : null,
        typeof item.text === 'string' && item.text.length > 0
          ? h(C.Code, { text: item.text })
          : h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.blockEmpty')),
      ),
    )
  }

  function InstructionSessionCard(props) {
    const t = props.t
    const [sessionsState, setSessionsState] = useState({ status: 'idle' })
    const [sessionId, setSessionId] = useState('')
    const [exactState, setExactState] = useState({ status: 'idle' })
    const [compareState, setCompareState] = useState({ status: 'idle' })
    const sessionsGuard = useRef(false)
    const exactGuard = useRef(false)
    const compareGuard = useRef(false)
    const exactSeq = useRef(0)
    const compareSeq = useRef(0)
    const sessionIdRef = useRef('')
    sessionIdRef.current = sessionId
    const invalidateSessionRequests = () => {
      exactSeq.current += 1
      compareSeq.current += 1
      exactGuard.current = false
      compareGuard.current = false
    }
    const switchSession = (nextId) => {
      sessionIdRef.current = nextId
      invalidateSessionRequests()
      setSessionId(nextId)
      setExactState({ status: 'idle' })
      setCompareState({ status: 'idle' })
    }
    const loadSessions = () => {
      if (sessionsGuard.current) return
      sessionsGuard.current = true
      setSessionsState({ status: 'loading' })
      ACC.api('sessions.list', { limit: 30, page: 1 })
        .then((value) => {
          const data = isRecord(value) ? value : {}
          const items = Array.isArray(data.items) ? data.items : []
          setSessionsState({ status: 'ready', data })
          const current = sessionIdRef.current
          const stillPresent = current !== '' && items.some((row) => isRecord(row) && String(row.id) === current)
          const nextId = stillPresent ? current : (items.length > 0 && isRecord(items[0]) ? String(items[0].id ?? '') : '')
          if (nextId !== current) switchSession(nextId)
        })
        .catch((failure) => setSessionsState({ status: 'error', error: failure }))
        .finally(() => { sessionsGuard.current = false })
    }
    const runExact = () => {
      if (sessionId === '' || exactGuard.current) return
      const requestedId = sessionId
      const seq = exactSeq.current + 1
      exactSeq.current = seq
      exactGuard.current = true
      setExactState({ status: 'loading' })
      ACC.api('instruction.session', { sessionId: requestedId })
        .then((value) => {
          if (exactSeq.current !== seq || sessionIdRef.current !== requestedId) return
          setExactState({ status: 'ready', data: isRecord(value) ? value : {} })
        })
        .catch((failure) => {
          if (exactSeq.current !== seq || sessionIdRef.current !== requestedId) return
          setExactState({ status: 'error', error: failure })
        })
        .finally(() => {
          if (exactSeq.current === seq) exactGuard.current = false
        })
    }
    const runCompare = () => {
      if (sessionId === '' || compareGuard.current) return
      const requestedId = sessionId
      const seq = compareSeq.current + 1
      compareSeq.current = seq
      compareGuard.current = true
      setCompareState({ status: 'loading' })
      ACC.api('instruction.compare', { sessionId: requestedId })
        .then((value) => {
          if (compareSeq.current !== seq || sessionIdRef.current !== requestedId) return
          setCompareState({ status: 'ready', data: isRecord(value) ? value : {} })
        })
        .catch((failure) => {
          if (compareSeq.current !== seq || sessionIdRef.current !== requestedId) return
          setCompareState({ status: 'error', error: failure })
        })
        .finally(() => {
          if (compareSeq.current === seq) compareGuard.current = false
        })
    }
    const sessionsData = sessionsState.status === 'ready' && isRecord(sessionsState.data) ? sessionsState.data : {}
    const sessions = Array.isArray(sessionsData.items) ? sessionsData.items : []
    let selector
    if (sessionsState.status === 'idle') {
      selector = h(C.Btn, { onClick: loadSessions, icon: 'sessions' }, t('more.instruction.loadSessions'))
    } else if (sessionsState.status === 'loading') {
      selector = h(C.Btn, { disabled: true }, t('more.instruction.loadingSessions'))
    } else if (sessionsState.status === 'error') {
      selector = h(C.ErrorBox, { error: displayError(sessionsState.error, t('more.instruction.sessionsFailed')), onRetry: loadSessions, label: t('more.instruction.sessionsFailed') })
    } else if (sessionsData.available === false) {
      selector = h(C.Notice, { tone: 'warn' }, hostText(sessionsData.reason) || t('more.instruction.sessionsFailed'))
    } else if (sessions.length === 0) {
      selector = h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.sessionsEmpty'))
    } else {
      selector = h(
        'div',
        { className: 'acc-row', style: { gap: '8px' } },
        h(
          'select',
          {
            className: 'acc-select',
            'aria-label': t('more.instruction.sessionLabel'),
            value: sessionId,
            onChange: (event) => switchSession(event.target.value),
            style: { flex: '1 1 260px', maxWidth: '460px' },
          },
          sessions.map((row) => {
            const value = isRecord(row) ? row : {}
            const id = String(value.id ?? '')
            const label = typeof value.title === 'string' && value.title.length > 0 ? value.title : t('more.instruction.untitledSession')
            return h('option', { key: id, value: id }, `${label} · ${id.slice(0, 10)}`)
          }),
        ),
        h(C.Btn, { tone: 'ghost', onClick: loadSessions, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')),
      )
    }
    let exactResult = null
    if (exactState.status === 'loading') exactResult = h(C.Loading, { label: t('more.instruction.sessionLoading') })
    else if (exactState.status === 'error') exactResult = h(C.ErrorBox, { error: displayError(exactState.error, t('more.instruction.sessionFailed')), onRetry: runExact, label: t('more.instruction.sessionFailed') })
    else if (exactState.status === 'ready') {
      const data = isRecord(exactState.data) ? exactState.data : {}
      if (data.available === false) {
        exactResult = h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.sessionUnavailable')), hostText(data.reason).length > 0 ? h('span', null, hostText(data.reason)) : null, hostText(data.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(data.hint)) : null))
      } else {
        const items = Array.isArray(data.items) ? data.items : []
        exactResult = h(
          'div',
          { style: STACK_STYLE },
          h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.instruction.blocksCount', { count: ACC.fmt.num(items.length) })),
          items.length === 0
            ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.noBlocks'))
            : items.map((item, index) => h(InstructionBlock, { key: `${isRecord(item) ? String(item.seq ?? index) : index}-${index}`, item, t, defaultOpen: index === items.length - 1 })),
        )
      }
    }
    let compareResult = null
    if (compareState.status === 'loading') compareResult = h(C.Loading, { label: t('more.instruction.compareLoading') })
    else if (compareState.status === 'error') compareResult = h(C.ErrorBox, { error: displayError(compareState.error, t('more.instruction.compareFailed')), onRetry: runCompare, label: t('more.instruction.compareFailed') })
    else if (compareState.status === 'ready') {
      const data = isRecord(compareState.data) ? compareState.data : {}
      if (data.available === false) {
        compareResult = h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.compareUnavailable')), hostText(data.reason).length > 0 ? h('span', null, hostText(data.reason)) : null, hostText(data.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(data.hint)) : null))
      } else {
        const explanations = Array.isArray(data.explanations) ? data.explanations.map((line) => hostText(line)).filter((line) => line.length > 0) : []
        const note = hostText(data.note)
        compareResult = h(
          'div',
          { style: STACK_STYLE },
          h(C.KeyValues, {
            items: [
              { label: t('more.instruction.compareFilesBytes'), value: bytesOrDash(data.filesBytes, t) },
              { label: t('more.instruction.compareSessionBytes'), value: bytesOrDash(data.sessionBytes, t) },
              { label: t('more.instruction.compareDelta'), value: signedBytes(data.deltaBytes, t) },
              {
                label: t('more.instruction.colState'),
                value: h('div', { className: 'acc-row', style: { gap: '4px' } }, h(C.Badge, { tone: data.sameText === true ? 'success' : 'warn' }, data.sameText === true ? t('more.instruction.sameText') : t('more.instruction.differentText')), h(C.Badge, { tone: data.exactFiles === true ? 'success' : 'warn' }, data.exactFiles === true ? t('more.instruction.exactFilesYes') : t('more.instruction.exactFilesNo'))),
              },
              { label: t('more.instruction.compareItems'), value: typeof data.sessionItems === 'number' ? ACC.fmt.num(data.sessionItems) : '—' },
              { label: t('more.instruction.compareSeq'), value: data.sessionSeq === null || data.sessionSeq === undefined ? '—' : String(data.sessionSeq) },
              { label: t('more.instruction.compareAt'), value: data.sessionAt ? ACC.l10n.dateTime(data.sessionAt, t) : '—' },
            ],
          }),
          explanations.length > 0
            ? h(C.Notice, { tone: data.sameText === true ? 'success' : 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.explanations')), explanations.map((line, index) => h('span', { key: `explain-${index}` }, line))))
            : null,
          note.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, note) : null,
        )
      }
    }
    return h(
      C.Card,
      { title: t('more.instruction.sessionTitle'), subtitle: t('more.instruction.sessionSubtitle') },
      h(
        'div',
        { style: STACK_STYLE },
        selector,
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: runExact, disabled: sessionId === '' || exactState.status === 'loading' }, exactState.status === 'loading' ? t('more.instruction.sessionLoading') : t('more.instruction.sessionLoad')),
          h(C.Btn, { onClick: runCompare, disabled: sessionId === '' || compareState.status === 'loading' }, compareState.status === 'loading' ? t('more.instruction.compareLoading') : t('more.instruction.compareAction')),
        ),
        exactResult,
        compareResult,
      ),
    )
  }

  function TrendBody(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('instruction.trend', { days: 30 }, context), [])
    if (state.status === 'loading' && state.data === undefined) return h(C.Loading, { label: t('more.instruction.trendLoading') })
    if (state.status === 'error' && state.data === undefined) return h(C.ErrorBox, { error: displayError(state.error, t('more.instruction.trendFailed')), onRetry: state.reload, label: t('more.instruction.trendFailed') })
    const data = isRecord(state.data) ? state.data : {}
    if (data.available === false) {
      return h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.instruction.trendUnavailable')), hostText(data.reason).length > 0 ? h('span', null, hostText(data.reason)) : null, hostText(data.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(data.hint)) : null))
    }
    const series = Array.isArray(data.series) ? data.series.filter((entry) => isRecord(entry) && Number(entry.samples) > 0) : []
    const note = hostText(data.note)
    return h(
      'div',
      { style: STACK_STYLE },
      state.status === 'error' ? h(C.ErrorBox, { error: displayError(state.error, t('more.instruction.trendFailed')), onRetry: state.reload, label: t('more.instruction.trendFailed') }) : null,
      h(C.KeyValues, {
        items: [
          { label: t('more.instruction.trendRecordedDays'), value: typeof data.recordedDays === 'number' ? ACC.fmt.num(data.recordedDays) : '—' },
          { label: t('more.instruction.trendTotalSamples'), value: typeof data.totalSamples === 'number' ? ACC.fmt.num(data.totalSamples) : '—' },
          { label: t('more.instruction.trendDelta'), value: signedBytes(data.deltaBytes, t) },
          { label: t('more.instruction.trendOverBudget'), value: typeof data.overBudgetDays === 'number' ? ACC.fmt.num(data.overBudgetDays) : '—' },
          { label: t('more.instruction.trendBudget'), value: data.budget ? bytesOrDash(data.budget, t) : '—' },
        ],
      }),
      series.length === 0
        ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.instruction.trendEmpty'))
        : h(C.Table, {
            columns: [
              { key: 'day', label: t('more.instruction.trendColDay'), render: (row) => String(isRecord(row) ? row.day ?? '' : '') },
              { key: 'samples', label: t('more.instruction.trendColSamples'), align: 'right', render: (row) => ACC.fmt.num(Number(isRecord(row) ? row.samples ?? 0 : 0)) },
              { key: 'avgBytes', label: t('more.instruction.trendColAvg'), align: 'right', render: (row) => bytesOrDash(isRecord(row) ? row.avgBytes : null, t) },
              { key: 'maxBytes', label: t('more.instruction.trendColMax'), align: 'right', render: (row) => bytesOrDash(isRecord(row) ? row.maxBytes : null, t) },
              { key: 'lastBytes', label: t('more.instruction.trendColLast'), align: 'right', render: (row) => bytesOrDash(isRecord(row) ? row.lastBytes : null, t) },
              { key: 'budget', label: t('more.instruction.trendColBudget'), align: 'right', render: (row) => bytesOrDash(isRecord(row) ? row.budget : null, t) },
            ],
            rows: series,
            rowKey: 'day',
            empty: null,
          }),
      note.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, note) : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 4 · Sessions                                                              */
  /* ------------------------------------------------------------------------ */

  /** @param {unknown} row @param {Function} t */
  function sessionBadges(row, t) {
    const value = isRecord(row) ? row : {}
    const badges = []
    if (value.running === 'running') badges.push(h(C.Badge, { key: 'running', tone: 'info' }, t('more.sessions.badgeRunning')))
    else if (value.running === 'idle') badges.push(h(C.Badge, { key: 'idle', tone: 'neutral' }, t('more.sessions.badgeIdle')))
    if (value.archived === true) badges.push(h(C.Badge, { key: 'archived', tone: 'neutral' }, t('more.sessions.badgeArchived')))
    if (value.live === true) badges.push(h(C.Badge, { key: 'live', tone: 'success' }, t('more.sessions.badgeLive')))
    if (value.pinned === true) badges.push(h(C.Badge, { key: 'pinned', tone: 'info' }, t('more.sessions.badgePinned')))
    if (value.parentSessionId) badges.push(h(C.Badge, { key: 'parent', tone: 'neutral' }, t('more.sessions.badgeParent')))
    if (value.origin === 'subagent') badges.push(h(C.Badge, { key: 'subagent', tone: 'info' }, t('more.sessions.badgeSubagent')))
    if (value.isSeeded === true) badges.push(h(C.Badge, { key: 'fork', tone: 'neutral' }, t('more.sessions.badgeFork')))
    return h('div', { className: 'acc-row', style: { gap: '4px' } }, badges)
  }

  function SessionsPanel(props) {
    const t = props.t
    const [query, setQuery] = useState('')
    const [appliedQuery, setAppliedQuery] = useState('')
    const [archived, setArchived] = useState(false)
    const [page, setPage] = useState(1)
    const refreshRef = useRef(false)
    const list = ACC.useAsync((context) => {
      const refresh = refreshRef.current
      refreshRef.current = false
      return ACC.api('sessions.list', { query: appliedQuery, archived, page, limit: SESSION_PAGE_SIZE, ...(refresh ? { refresh: true } : {}) }, context)
    }, [appliedQuery, archived, page])
    const [detailId, setDetailId] = useState('')
    const [detailVersion, setDetailVersion] = useState(0)
    const [action, setAction] = useState(null)
    const [stopActivity, setStopActivity] = useState(false)
    const [actionBusy, setActionBusy] = useState(false)
    const [actionError, setActionError] = useState(null)
    const [notice, setNotice] = useState(null)
    const actionGuard = useRef(false)
    const reload = useCallback(() => {
      refreshRef.current = true
      if (page === 1) list.reload()
      else setPage(1)
    }, [list.reload, page])
    const submitSearch = () => {
      const next = query.trim()
      refreshRef.current = true
      if (next === appliedQuery) {
        if (page === 1) list.reload()
        else setPage(1)
      } else {
        setAppliedQuery(next)
        setPage(1)
      }
    }
    const clearSearch = () => {
      setQuery('')
      refreshRef.current = true
      if (appliedQuery === '') {
        if (page === 1) list.reload()
        else setPage(1)
      } else {
        setAppliedQuery('')
        setPage(1)
      }
    }
    const toggleArchived = () => {
      setArchived(!archived)
      setPage(1)
    }
    const openAction = (type, row) => {
      const value = isRecord(row) ? row : {}
      setAction({ type, row: value })
      setStopActivity(false)
      setActionError(null)
      setNotice(null)
    }
    const runAction = () => {
      if (action === null || actionGuard.current) return
      const id = String(isRecord(action.row) ? action.row.id ?? '' : '')
      if (id === '') return
      const type = action.type
      actionGuard.current = true
      setActionBusy(true)
      setActionError(null)
      const request = type === 'archive'
        ? ACC.api('sessions.archive', { ids: [id], stopActivity: stopActivity === true })
        : ACC.api('sessions.unarchive', { ids: [id] })
      request
        .then((value) => {
          const result = isRecord(value) ? value : {}
          const failures = Array.isArray(result.results) ? result.results.filter((entry) => isRecord(entry) && entry.ok !== true) : []
          const failed = typeof result.failed === 'number' ? result.failed : failures.length
          if (failed > 0 || (result.available === false)) {
            const first = failures.length > 0 && isRecord(failures[0]) ? failures[0] : {}
            const message = hostText(first.message) || hostText(result.reason) || t('more.sessions.conflict')
            const activityKinds = Array.isArray(first.activity)
              ? first.activity.map((entry) => hostText(entry)).filter((entry) => entry.length > 0)
              : []
            const activity = activityKinds.length > 0 ? `${t('more.sessions.activity')}: ${activityKinds.join(', ')}` : undefined
            setActionError(new ACC.ApiError(String(first.code || 'conflict'), message, { hint: activity }))
            return
          }
          setAction(null)
          setActionError(null)
          setNotice({ tone: 'success', text: type === 'archive' ? t('more.sessions.archiveDone') : t('more.sessions.unarchiveDone') })
          setDetailVersion((value) => value + 1)
          if (page === 1) list.reload()
          else setPage(1)
        })
        .catch((failure) => setActionError(failure))
        .finally(() => {
          actionGuard.current = false
          setActionBusy(false)
        })
    }
    const data = isRecord(list.data) ? list.data : null
    const loading = list.status === 'loading'
    const error = list.status === 'error' ? list.error : null
    const title = t('more.sessions.title')
    const subtitle = t('more.sessions.subtitle')
    const headerActions = h(
      C.Toolbar,
      null,
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': archived,
          className: archived ? 'acc-btn acc-btn-primary' : 'acc-btn',
          onClick: toggleArchived,
        },
        `${t('more.sessions.archivedOnly')}: ${archived ? t('more.sessions.archivedOn') : t('more.sessions.archivedOff')}`,
      ),
      h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, loading ? t('common.loading') : t('common.refresh')),
    )
    if (data === null) {
      return h(
        C.Card,
        { title, subtitle, actions: headerActions },
        error !== null ? h(C.ErrorBox, { error: displayError(error, t('common.loadFailed')), onRetry: reload, label: t('common.loadFailed') }) : h(C.Loading, { label: t('common.loading') }),
      )
    }
    const items = Array.isArray(data.items) ? data.items : []
    const total = typeof data.total === 'number' ? data.total : items.length
    const columns = [
      {
        key: 'title',
        label: t('more.sessions.colTitle'),
        render: (row) => {
          const value = isRecord(row) ? row : {}
          const label = typeof value.title === 'string' && value.title.length > 0 ? value.title : t('more.sessions.untitled')
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' } },
            h('span', { style: { ...CLIP_STYLE, maxWidth: 'min(320px, 100%)' }, title: label }, label),
            h('span', { className: 'acc-mono', style: { ...SMALL_MUTED_STYLE, maxWidth: 'min(320px, 100%)' }, title: String(value.id ?? '') }, String(value.id ?? '')),
          )
        },
      },
      {
        key: 'workspace',
        label: t('more.sessions.colWorkspace'),
        render: (row) => {
          const value = isRecord(row) ? row : {}
          const workspace = isRecord(value.workspace) ? value.workspace : null
          if (workspace === null) return h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.noWorkspace'))
          const label = typeof workspace.title === 'string' && workspace.title.length > 0 ? workspace.title : String(workspace.id ?? '')
          return h('span', { style: { ...CLIP_STYLE, maxWidth: 'min(180px, 100%)' }, title: label }, label)
        },
      },
      {
        key: 'updatedAt',
        label: t('more.sessions.colTime'),
        render: (row) => {
          const value = isRecord(row) ? row : {}
          if (value.updatedAt === null || value.updatedAt === undefined) return '—'
          return h('span', { title: ACC.l10n.dateTime(value.updatedAt, t) }, ACC.l10n.relTime(value.updatedAt, t))
        },
      },
      {
        key: 'size',
        label: t('more.sessions.colSize'),
        render: (row) => {
          const value = isRecord(row) ? row : {}
          const events = typeof value.eventCount === 'number' ? t('more.sessions.eventCount', { count: ACC.fmt.num(value.eventCount) }) : '—'
          return h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${bytesOrDash(value.sizeBytes, t)} · ${events}`)
        },
      },
      {
        key: 'status',
        label: t('more.sessions.colStatus'),
        render: (row) => sessionBadges(row, t),
      },
      {
        key: 'actions',
        label: t('more.sessions.colActions'),
        align: 'right',
        render: (row) => {
          const value = isRecord(row) ? row : {}
          const id = String(value.id ?? '')
          const archivedRow = value.archived === true
          return h(
            'div',
            { className: 'acc-row', style: { gap: '4px', justifyContent: 'flex-end' } },
            h(
              C.Btn,
              {
                tone: 'ghost',
                title: t('more.sessions.openAria', { title: String(value.title || value.id || '') }),
                ariaLabel: t('more.sessions.openAria', { title: String(value.title || value.id || '') }),
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  setDetailId(id)
                },
              },
              t('common.detail'),
            ),
            h(
              C.Btn,
              {
                tone: archivedRow ? 'default' : 'danger',
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  openAction(archivedRow ? 'unarchive' : 'archive', value)
                },
              },
              archivedRow ? t('more.sessions.unarchive') : t('more.sessions.archive'),
            ),
          )
        },
      },
    ]
    const searchRow = h(
      'div',
      { className: 'acc-row', style: { gap: '8px' } },
      h('input', {
        type: 'search',
        className: 'acc-input',
        value: query,
        placeholder: t('more.sessions.searchPlaceholder'),
        'aria-label': t('more.sessions.searchLabel'),
        onChange: (event) => setQuery(event.target.value),
        onKeyDown: (event) => {
          if (event && event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            submitSearch()
          }
        },
        style: { flex: '1 1 220px', maxWidth: '380px' },
      }),
      h(C.Btn, { onClick: submitSearch, disabled: loading }, t('more.sessions.searchAction')),
      query.length > 0 || appliedQuery.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: clearSearch }, t('more.sessions.clearSearch')) : null,
      (() => {
        const offset = (page - 1) * SESSION_PAGE_SIZE
        const range = items.length === 0
          ? '0'
          : `${ACC.fmt.num(offset + 1)}–${ACC.fmt.num(offset + items.length)}`
        return h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('more.sessions.count', { shown: range, total: ACC.fmt.num(total) }))
      })(),
    )
    const totalPages = Math.max(1, Math.ceil(total / SESSION_PAGE_SIZE))
    const paginationRow = total > SESSION_PAGE_SIZE || page > 1 || data.hasMore === true
      ? h(
          'div',
          { className: 'acc-row', style: { gap: '8px', alignItems: 'center' } },
          h(C.Btn, { tone: 'ghost', disabled: page <= 1 || loading, onClick: () => setPage(Math.max(1, page - 1)) }, t('more.sessions.prevPage')),
          h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('more.sessions.pageOf', { page: ACC.fmt.num(page), pages: ACC.fmt.num(totalPages) })),
          h(C.Btn, { tone: 'ghost', disabled: data.hasMore !== true || loading, onClick: () => setPage(page + 1) }, t('more.sessions.nextPage')),
        )
      : null
    const actionTitle = action !== null && action.type === 'archive' ? t('more.sessions.archiveConfirmTitle') : t('more.sessions.unarchiveConfirmTitle')
    const actionRow = action !== null && isRecord(action.row) ? action.row : {}
    const isArchive = action !== null && action.type === 'archive'
    return h(
      'div',
      { style: STACK_STYLE },
      error !== null ? h(C.ErrorBox, { error: displayError(error, t('common.loadFailed')), onRetry: reload, label: t('common.loadFailed') }) : null,
      notice !== null ? h(C.Notice, { tone: notice.tone || 'info' }, notice.text) : null,
      h(
        C.Card,
        { title, subtitle, actions: headerActions },
        h(
          'div',
          { style: STACK_STYLE },
          searchRow,
          paginationRow,
          data.hasMore === true
            ? h(C.Notice, { tone: 'info' }, t('common.truncated', { shown: ACC.fmt.num(items.length), total: ACC.fmt.num(total) }))
            : null,
          h(C.Table, {
            columns,
            rows: items,
            rowKey: 'id',
            rowProps: (row) => {
              const value = isRecord(row) ? row : {}
              const id = String(value.id ?? '')
              return {
                style: { cursor: 'pointer' },
                onClick: () => setDetailId(id),
              }
            },
            empty: h(C.Empty, { icon: 'sessions', title: t('more.sessions.empty'), hint: t('more.sessions.emptyHint') }),
          }),
        ),
      ),
      action !== null
        ? h(
            ConfirmModal,
            {
              t,
              title: actionTitle,
              confirmLabel: isArchive ? t('more.sessions.archiveCta') : t('more.sessions.unarchiveCta'),
              busy: actionBusy,
              danger: isArchive,
              onClose: () => { if (!actionBusy) { setAction(null); setActionError(null) } },
              onConfirm: runAction,
            },
            h(C.KeyValues, {
              items: [
                { label: t('more.sessions.metaTitle'), value: String(actionRow.title || t('more.sessions.untitled')) },
                { label: t('more.sessions.metaId'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(actionRow.id ?? '')) },
                { label: t('more.sessions.colStatus'), value: sessionBadges(actionRow, t) },
              ],
            }),
            h(C.Notice, { tone: 'warn' }, isArchive ? t('more.sessions.archiveConfirmBody') : t('more.sessions.unarchiveConfirmBody')),
            isArchive
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': stopActivity,
                      className: stopActivity ? 'acc-btn acc-btn-primary' : 'acc-btn',
                      onClick: () => setStopActivity(!stopActivity),
                      style: { alignSelf: 'flex-start' },
                    },
                    `${t('more.sessions.stopActivity')}: ${stopActivity ? t('more.sessions.stopActivityOn') : t('more.sessions.stopActivityOff')}`,
                  ),
                  h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.stopActivityHint')),
                )
              : null,
            actionError !== null ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.sessions.actionFailed'), actionError)) : null,
          )
        : null,
      detailId !== ''
        ? h(SessionDetailModal, {
            key: detailId,
            sessionId: detailId,
            version: detailVersion,
            t,
            onClose: () => setDetailId(''),
            onRequestAction: (type, session) => {
              setDetailId('')
              openAction(type, session)
            },
          })
        : null,
    )
  }

  /** @param {string} kind @param {Function} t */
  function lineageKindLabel(kind, t) {
    if (kind === 'root') return t('more.sessions.kindRoot')
    if (kind === 'target') return t('more.sessions.kindTarget')
    if (kind === 'ancestor') return t('more.sessions.kindAncestor')
    if (kind === 'subagent') return t('more.sessions.kindSubagent')
    if (kind === 'fork') return t('more.sessions.kindFork')
    return t('more.sessions.kindChild')
  }

  function SessionDetailModal(props) {
    const t = props.t
    const state = ACC.useAsync(
      (context) => ACC.api('sessions.detail', { sessionId: props.sessionId }, context),
      [props.sessionId, props.version],
    )
    const data = isRecord(state.data) ? state.data : null
    const session = data !== null && isRecord(data.session) ? data.session : {}
    const archived = session.archived === true
    let body
    if (state.status === 'loading' && data === null) body = h(C.Loading, { label: t('common.loading') })
    else if (state.status === 'error' && data === null) body = h(C.ErrorBox, { error: displayError(state.error, t('more.sessions.detailFailed')), onRetry: state.reload, label: t('more.sessions.detailFailed') })
    else if (data !== null && data.available === false) body = h(C.ErrorBox, { error: toError(t, data, 'more.sessions.detailUnavailable'), onRetry: state.reload, label: t('more.sessions.detailFailed') })
    else if (data === null) body = h(C.Empty, { icon: 'sessions', title: t('more.sessions.detailUnavailable') })
    else body = h('div', { style: STACK_STYLE }, state.status === 'error' ? h(C.ErrorBox, { error: displayError(state.error, t('more.sessions.detailFailed')), onRetry: state.reload, label: t('more.sessions.detailFailed') }) : null, h(SessionDetailBody, { t, data }))
    const footer = h(
      'div',
      { className: 'acc-row', style: { justifyContent: 'flex-end' } },
      h(
        C.Btn,
        {
          tone: archived ? 'default' : 'danger',
          disabled: session.id === null || session.id === undefined,
          onClick: () => props.onRequestAction(archived ? 'unarchive' : 'archive', session),
        },
        archived ? t('more.sessions.unarchive') : t('more.sessions.archive'),
      ),
      h(C.Btn, { onClick: props.onClose }, t('common.close')),
    )
    return h(C.Modal, { title: t('more.sessions.detailTitle'), onClose: props.onClose, footer }, body)
  }

  function SessionDetailBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const session = isRecord(data.session) ? data.session : {}
    const stats = isRecord(data.stats) ? data.stats : {}
    const toolUsage = isRecord(data.toolUsage) ? data.toolUsage : {}
    const files = isRecord(data.files) ? data.files : {}
    const web = isRecord(data.web) ? data.web : {}
    const lineage = isRecord(data.lineage) ? data.lineage : {}
    const statsReason = hostText(stats.reason)
    const statsHint = hostText(stats.hint)
    const statsNote = hostText(stats.note)
    const toolUsageReason = hostText(toolUsage.reason)
    const filesReason = hostText(files.reason)
    const webReason = hostText(web.reason)
    const lineageReason = hostText(lineage.reason)
    const lineageHint = hostText(lineage.hint)
    const workspace = isRecord(session.workspace) ? session.workspace : null
    const yesNo = (value) => (value === true ? t('more.yes') : value === false ? t('more.no') : '—')
    const metadataItems = [
      { label: t('more.sessions.metaId'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(session.id ?? '')) },
      { label: t('more.sessions.metaTitle'), value: typeof session.title === 'string' && session.title.length > 0 ? session.title : t('more.sessions.untitled') },
      { label: t('more.sessions.metaWorkspace'), value: workspace === null ? '—' : String(workspace.title || workspace.id || '—') },
      { label: t('more.sessions.metaCwd'), value: session.cwd ? h(C.Mono, { text: session.cwd }) : '—' },
      { label: t('more.sessions.metaCreated'), value: session.createdAt ? ACC.l10n.dateTime(session.createdAt, t) : '—' },
      { label: t('more.sessions.metaUpdated'), value: session.updatedAt ? ACC.l10n.dateTime(session.updatedAt, t) : '—' },
      { label: t('more.sessions.metaSize'), value: bytesOrDash(session.sizeBytes, t) },
      { label: t('more.sessions.metaEvents'), value: typeof session.eventCount === 'number' ? ACC.fmt.num(session.eventCount) : '—' },
      { label: t('more.sessions.metaArchived'), value: yesNoBadge(session.archived, t) },
      { label: t('more.sessions.metaPinned'), value: yesNoBadge(session.pinned, t) },
      { label: t('more.sessions.metaRunning'), value: session.running === 'running' ? t('more.sessions.badgeRunning') : session.running === 'idle' ? t('more.sessions.badgeIdle') : session.running === 'not-live' ? t('more.sessions.runningNotLive') : '—' },
      { label: t('more.sessions.metaLive'), value: yesNo(session.live) },
      { label: t('more.sessions.metaPersisted'), value: yesNo(session.persisted) },
      { label: t('more.sessions.metaFormat'), value: session.formatStatus ? String(session.formatStatus) : '—' },
      { label: t('more.sessions.metaOrigin'), value: session.origin === 'subagent' ? t('more.sessions.originSubagent') : t('more.sessions.originMain') },
      { label: t('more.sessions.metaParent'), value: session.parentSessionId ? h(C.Mono, { text: String(session.parentSessionId) }) : '—' },
      { label: t('more.sessions.metaSeeded'), value: yesNo(session.isSeeded) },
      { label: t('more.sessions.metaDepth'), value: typeof session.delegationDepth === 'number' ? ACC.fmt.num(session.delegationDepth) : '—' },
    ]
    const statsItems = []
    if (stats.available === true) {
      const attachments = isRecord(stats.attachments) ? stats.attachments : {}
      const attachmentText = attachments.available === true
        ? t('more.sessions.attachmentsValue', { images: ACC.fmt.num(Number(attachments.images ?? 0)), files: ACC.fmt.num(Number(attachments.files ?? 0)), total: ACC.fmt.num(Number(attachments.total ?? 0)) })
        : '—'
      statsItems.push(
        { label: t('more.sessions.statsTurns'), value: ACC.fmt.num(Number(stats.turns ?? 0)) },
        { label: t('more.sessions.statsSteps'), value: ACC.fmt.num(Number(stats.steps ?? 0)) },
        { label: t('more.sessions.statsUserMessages'), value: ACC.fmt.num(Number(stats.userMessages ?? 0)) },
        { label: t('more.sessions.statsHumanUser'), value: ACC.fmt.num(Number(stats.humanUserMessages ?? 0)) },
        { label: t('more.sessions.statsInjected'), value: ACC.fmt.num(Number(stats.injectedUserMessages ?? 0)) },
        { label: t('more.sessions.statsReplies'), value: ACC.fmt.num(Number(stats.replies ?? 0)) },
        { label: t('more.sessions.statsInterrupted'), value: ACC.fmt.num(Number(stats.interruptedReplies ?? 0)) },
        { label: t('more.sessions.statsToolCalls'), value: ACC.fmt.num(Number(stats.toolCalls ?? 0)) },
        { label: t('more.sessions.statsToolResults'), value: ACC.fmt.num(Number(stats.toolResults ?? 0)) },
        { label: t('more.sessions.statsToolErrors'), value: ACC.fmt.num(Number(stats.toolErrors ?? 0)) },
        { label: t('more.sessions.statsAttachments'), value: attachmentText },
      )
    }
    const usageItems = Array.isArray(toolUsage.items) ? toolUsage.items : []
    const usageShown = usageItems.slice(0, 20)
    const fileItems = Array.isArray(files.items) ? files.items : []
    const filesShown = fileItems.slice(0, 20)
    const webItems = Array.isArray(web.items) ? web.items : []
    const webShown = webItems.slice(0, 10)
    const webRows = webShown.map((row, index) => {
      const value = isRecord(row) ? row : {}
      return { ...value, __rowKey: `${String(value.tool ?? '')}-${String(value.time ?? '')}-${index}` }
    })
    const lineageRows = []
    if (lineage.available === true) {
      const addNode = (node, kind, index) => {
        if (!isRecord(node)) return
        lineageRows.push({ key: `${kind}-${String(node.id ?? index)}-${index}`, kind, ...node })
      }
      if (isRecord(lineage.root)) addNode(lineage.root, 'root', 0)
      if (isRecord(lineage.target)) addNode(lineage.target, 'target', 0)
      for (const [index, node] of (Array.isArray(lineage.parents) ? lineage.parents : []).entries()) addNode(node, 'ancestor', index)
      for (const [index, node] of (Array.isArray(lineage.children) ? lineage.children : []).entries()) {
        const kind = isRecord(node) && (node.kind === 'subagent' || node.kind === 'fork') ? node.kind : 'child'
        addNode(node, kind, index)
      }
    }
    const lineageShown = lineageRows.slice(0, 30)
    const caveats = Array.isArray(data.caveats) ? data.caveats.map((line) => hostText(line)).filter((line) => line.length > 0) : []
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        sessionBadges(session, t),
        session.isCurrent === true ? h(C.Badge, { tone: 'info' }, t('more.sessions.badgeCurrent')) : null,
      ),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionMeta')),
      h(C.KeyValues, { items: metadataItems }),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionStats')),
      stats.available === true
        ? h(
            'div',
            { style: STACK_STYLE },
            h(C.KeyValues, { items: statsItems }),
            stats.source === 'projection' ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.statsSourceProjection')) : null,
            statsNote.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, statsNote) : null,
          )
        : h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.sessions.statsUnavailable')), statsReason.length > 0 ? h('span', null, statsReason) : null, statsHint.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, statsHint) : null, statsNote.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, statsNote) : null)),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionToolUsage')),
      toolUsage.available === true
        ? usageShown.length === 0
          ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.sessions.toolUsageEmpty'))
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.Table, {
                columns: [
                  { key: 'name', label: t('more.sessions.colTool'), render: (row) => h('span', { className: 'acc-mono' }, String(isRecord(row) ? row.name ?? '' : '')) },
                  { key: 'count', label: t('more.sessions.colCount'), align: 'right', render: (row) => ACC.fmt.num(Number(isRecord(row) ? row.count ?? 0 : 0)) },
                ],
                rows: usageShown,
                rowKey: 'name',
                empty: null,
              }),
              usageItems.length > usageShown.length || toolUsage.truncated === true
                ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.toolUsageMore', { shown: ACC.fmt.num(usageShown.length), total: ACC.fmt.num(typeof toolUsage.total === 'number' ? toolUsage.total : usageItems.length) }))
                : null,
            )
        : h(C.Notice, { tone: 'warn' }, toolUsageReason.length > 0 ? toolUsageReason : t('more.sessions.toolUsageEmpty')),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionFiles')),
      files.available === true
        ? filesShown.length === 0
          ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.sessions.filesEmpty'))
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.Table, {
                columns: [
                  { key: 'path', label: t('more.sessions.colFile'), render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.path ?? '' : '') }) },
                  { key: 'tool', label: t('more.sessions.colTool'), render: (row) => (isRecord(row) && row.tool ? String(row.tool) : '—') },
                  { key: 'time', label: t('more.sessions.colTime'), render: (row) => (isRecord(row) && row.time ? ACC.l10n.dateTime(row.time, t) : '—') },
                  { key: 'confirmed', label: t('more.sessions.colConfirmed'), render: (row) => yesNoBadge(isRecord(row) ? row.confirmed === true : null, t) },
                ],
                rows: filesShown,
                rowKey: 'path',
                empty: null,
              }),
              fileItems.length > filesShown.length || files.truncated === true
                ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.filesMore', { shown: ACC.fmt.num(filesShown.length), total: ACC.fmt.num(fileItems.length) }))
                : null,
            )
        : h(C.Notice, { tone: 'warn' }, filesReason.length > 0 ? filesReason : t('more.sessions.filesEmpty')),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionWeb')),
      web.available === true
        ? webShown.length === 0
          ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.sessions.webEmpty'))
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.Table, {
                columns: [
                  { key: 'tool', label: t('more.sessions.colTool'), render: (row) => (isRecord(row) && row.tool ? String(row.tool) : '—') },
                  {
                    key: 'query',
                    label: t('more.sessions.colWebQuery'),
                    truncate: true,
                    render: (row) => {
                      const value = isRecord(row) ? row : {}
                      const text = typeof value.query === 'string' && value.query.length > 0 ? value.query : typeof value.url === 'string' ? value.url : '—'
                      return text
                    },
                  },
                  { key: 'time', label: t('more.sessions.colTime'), render: (row) => (isRecord(row) && row.time ? ACC.l10n.dateTime(row.time, t) : '—') },
                ],
                rows: webRows,
                rowKey: '__rowKey',
                empty: null,
              }),
              webItems.length > webShown.length || web.truncated === true
                ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.sessions.webMore', { shown: ACC.fmt.num(webShown.length), total: ACC.fmt.num(webItems.length) }))
                : null,
            )
        : h(C.Notice, { tone: 'warn' }, webReason.length > 0 ? webReason : t('more.sessions.webEmpty')),
      h('span', { className: 'acc-section-title' }, t('more.sessions.sectionLineage')),
      lineage.available === true
        ? h(
            'div',
            { style: STACK_STYLE },
            h(C.KeyValues, {
              items: [
                { label: t('more.sessions.lineageComplete'), value: h(C.Badge, { tone: lineage.complete === true ? 'success' : 'warn' }, lineage.complete === true ? t('more.sessions.lineageComplete') : t('more.sessions.lineageIncomplete')) },
                { label: t('more.sessions.lineageTarget'), value: isRecord(lineage.target) ? h(C.Mono, { text: String(lineage.target.title || lineage.target.id || '—') }) : '—' },
                { label: t('more.sessions.lineageRoot'), value: isRecord(lineage.root) ? h(C.Mono, { text: String(lineage.root.title || lineage.root.id || '—') }) : '—' },
                { label: t('more.sessions.lineageUnresolved'), value: lineage.unresolvedParentId ? h(C.Mono, { text: String(lineage.unresolvedParentId) }) : '—' },
                {
                  label: t('more.sessions.sectionLineage'),
                  value: t('more.sessions.lineageCounts', {
                    parents: ACC.fmt.num(Number(isRecord(lineage.counts) ? lineage.counts.parents ?? 0 : 0)),
                    children: ACC.fmt.num(Number(isRecord(lineage.counts) ? lineage.counts.children ?? 0 : 0)),
                    forks: ACC.fmt.num(Number(isRecord(lineage.counts) ? lineage.counts.forks ?? 0 : 0)),
                    subagents: ACC.fmt.num(Number(isRecord(lineage.counts) ? lineage.counts.subagents ?? 0 : 0)),
                  }),
                },
              ],
            }),
            lineage.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.sessions.lineageTruncated')) : null,
            lineageShown.length === 0
              ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.sessions.lineageEmpty'))
              : h(C.Table, {
                  columns: [
                    { key: 'kind', label: t('more.sessions.colLineageKind'), render: (row) => lineageKindLabel(isRecord(row) ? row.kind : '', t) },
                    {
                      key: 'id',
                      label: t('more.sessions.colLineageTitle'),
                      render: (row) => {
                        const value = isRecord(row) ? row : {}
                        const label = typeof value.title === 'string' && value.title.length > 0 ? value.title : t('more.sessions.untitled')
                        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: '0' } }, h('span', { style: { ...CLIP_STYLE, maxWidth: 'min(240px, 100%)' }, title: label }, label), h('span', { className: 'acc-mono', style: { ...SMALL_MUTED_STYLE, maxWidth: 'min(240px, 100%)' }, title: String(value.id ?? '') }, String(value.id ?? '')))
                      },
                    },
                    { key: 'depth', label: t('more.sessions.colLineageDepth'), align: 'right', render: (row) => (isRecord(row) && typeof row.depth === 'number' ? ACC.fmt.num(row.depth) : '—') },
                    { key: 'status', label: t('more.sessions.colStatus'), render: (row) => sessionBadges(row, t) },
                  ],
                  rows: lineageShown,
                  rowKey: 'key',
                  empty: null,
                }),
          )
        : h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.sessions.lineageUnavailable')), lineageReason.length > 0 ? h('span', null, lineageReason) : null, lineageHint.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, lineageHint) : null)),
      caveats.length > 0
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', { className: 'acc-section-title' }, t('more.sessions.sectionCaveats')), caveats.map((line, index) => h('span', { key: `caveat-${index}`, className: 'acc-muted', style: SMALL_MUTED_STYLE }, line)))
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 5 · Workspace packaging                                                   */
  /* ------------------------------------------------------------------------ */

  /** @param {unknown} state @param {Function} t */
  function jobStateLabel(state, t) {
    if (state === 'scanning') return t('more.workspace.jobScanning')
    if (state === 'running') return t('more.workspace.jobRunning')
    if (state === 'ready') return t('more.workspace.jobReady')
    if (state === 'cancelled') return t('more.workspace.jobCancelled')
    if (state === 'failed') return t('more.workspace.jobFailed')
    return t('more.workspace.jobIdle')
  }

  /** @param {unknown} skipped @param {Function} t @returns {string} */
  function skippedBreakdown(skipped, t) {
    const value = isRecord(skipped) ? skipped : {}
    const parts = []
    if (Number(value.ignored) > 0) parts.push(t('more.workspace.skippedIgnored', { count: ACC.fmt.num(Number(value.ignored)) }))
    if (Number(value.other) > 0) parts.push(t('more.workspace.skippedOther', { count: ACC.fmt.num(Number(value.other)) }))
    if (Number(value.oversize) > 0) parts.push(t('more.workspace.skippedOversize', { count: ACC.fmt.num(Number(value.oversize)) }))
    if (Number(value.overLimit) > 0) parts.push(t('more.workspace.skippedOverLimit', { count: ACC.fmt.num(Number(value.overLimit)) }))
    if (Number(value.unreadable) > 0) parts.push(t('more.workspace.skippedUnreadable', { count: ACC.fmt.num(Number(value.unreadable)) }))
    return parts.length === 0 ? t('more.workspace.skippedNone') : parts.join(' · ')
  }

  function WorkspacePanel(props) {
    const t = props.t
    const info = ACC.useAsync((context) => ACC.api('workspace.pack.info', {}, context), [])
    const [root, setRoot] = useState('')
    const [ignoreText, setIgnoreText] = useState('')
    const [ignoreKept, setIgnoreKept] = useState(false)
    const ignoreDirtyRef = useRef(false)
    const ignoreTextRef = useRef('')
    ignoreTextRef.current = ignoreText
    const [job, setJob] = useState(null)
    const [pollError, setPollError] = useState(null)
    const [scan, setScan] = useState(null)
    const [scanBusy, setScanBusy] = useState(false)
    const [scanError, setScanError] = useState(null)
    const [notice, setNotice] = useState(null)
    const [confirm, setConfirm] = useState(null)
    const [actionBusy, setActionBusy] = useState(false)
    const [actionError, setActionError] = useState(null)
    const actionGuard = useRef(false)
    useEffect(() => {
      if (info.status !== 'ready' || !isRecord(info.data)) return
      const data = info.data
      const roots = Array.isArray(data.roots) ? data.roots.filter(isRecord) : []
      const paths = roots.map((entry) => String(entry.path ?? '')).filter((path) => path.length > 0)
      setRoot((current) => (paths.length === 0 ? current : (paths.includes(current) ? current : paths[0])))
      const ignore = Array.isArray(data.ignore) ? data.ignore.map((value) => String(value)) : []
      const serverIgnore = ignore.join('\n')
      if (!ignoreDirtyRef.current) {
        setIgnoreText(serverIgnore)
        setIgnoreKept(false)
      } else {
        setIgnoreKept(serverIgnore !== ignoreTextRef.current)
      }
      setJob(isRecord(data.job) ? data.job : null)
    }, [info.status, info.data])
    const jobState = isRecord(job) ? job.state : null
    const running = jobState === 'scanning' || jobState === 'running'
    useEffect(() => {
      if (jobState !== 'scanning' && jobState !== 'running') return undefined
      if (pollError !== null) return undefined
      let alive = true
      let inFlight = false
      const poll = () => {
        if (inFlight) return
        inFlight = true
        ACC.api('workspace.pack.status', {})
          .then((answer) => {
            if (!alive) return
            setPollError(null)
            const next = isRecord(answer) && isRecord(answer.job) ? answer.job : null
            setJob(next)
          })
          .catch((failure) => {
            if (alive) setPollError(failure)
          })
          .finally(() => { inFlight = false })
      }
      poll()
      const timer = setInterval(poll, 800)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [jobState, pollError])
    const refreshInfo = () => {
      setPollError(null)
      info.reload()
    }
    const patterns = ignoreText.split(/[\s,]+/u).map((value) => value.trim()).filter((value) => value.length > 0)
    const infoData = info.status === 'ready' && isRecord(info.data) ? info.data : null
    const roots = infoData !== null && Array.isArray(infoData.roots) ? infoData.roots.filter(isRecord) : []
    const limits = infoData !== null && isRecord(infoData.limits) ? infoData.limits : {}
    const scanLimit = scan !== null && isRecord(scan) && isRecord(scan.limits) ? scan.limits : limits
    const skipped = scan !== null && isRecord(scan) && isRecord(scan.skipped) ? scan.skipped : {}
    const skippedTotal = Object.values(skipped).reduce((sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0), 0)
    const runScan = () => {
      if (root === '' || scanBusy || running) return
      setScanBusy(true)
      setScanError(null)
      ACC.api('workspace.pack.scan', { root, ...(patterns.length > 0 ? { ignore: patterns } : {}) })
        .then((value) => setScan(isRecord(value) ? value : {}))
        .catch((failure) => setScanError(failure))
        .finally(() => setScanBusy(false))
    }
    const openConfirm = (kind) => {
      setConfirm({ kind })
      setActionError(null)
      setNotice(null)
    }
    const runConfirm = () => {
      if (confirm === null || actionGuard.current) return
      const kind = confirm.kind
      if (kind === 'start' && root === '') return
      actionGuard.current = true
      setActionBusy(true)
      setActionError(null)
      let request
      if (kind === 'ignore') request = ACC.api('workspace.pack.setIgnore', { ignore: patterns })
      else if (kind === 'start') request = ACC.api('workspace.pack.start', { root, ...(patterns.length > 0 ? { ignore: patterns } : {}) })
      else if (kind === 'cancel') request = ACC.api('workspace.pack.cancel', {})
      else request = ACC.api('workspace.pack.clear', {})
      request
        .then((value) => {
          const result = isRecord(value) ? value : {}
          if (kind === 'ignore') {
            const effective = Array.isArray(result.ignore) ? result.ignore.map((entry) => String(entry)) : patterns
            ignoreDirtyRef.current = false
            setIgnoreKept(false)
            setIgnoreText(effective.join('\n'))
            setNotice({ tone: 'success', text: t('more.workspace.saveIgnoreDone', { count: ACC.fmt.num(effective.length) }) })
          } else if (kind === 'start') {
            setScan(null)
            setScanError(null)
            setJob({
              state: typeof result.state === 'string' ? result.state : 'scanning',
              token: typeof result.token === 'string' ? result.token : '',
              root,
              done: 0,
              total: 0,
              bytes: 0,
              archiveBytes: 0,
              files: 0,
              error: null,
              skipped: {},
              truncated: false,
            })
            setNotice(null)
            setPollError(null)
          } else if (kind === 'cancel') {
            if (result.cancelled === true) {
              setJob((current) => (isRecord(current) ? { ...current, state: 'cancelled' } : current))
              setPollError(null)
              setScan(null)
              setScanError(null)
              setNotice({ tone: 'success', text: t('more.workspace.cancelDone') })
              ACC.api('workspace.pack.status', {})
                .then((answer) => {
                  const next = isRecord(answer) && isRecord(answer.job) ? answer.job : null
                  setJob(next)
                })
                .catch(() => undefined)
            } else {
              setNotice({ tone: 'info', text: t('more.workspace.cancelNone') })
            }
          } else {
            setJob(null)
            setScan(null)
            setScanError(null)
            setPollError(null)
            setNotice({ tone: 'success', text: t('more.workspace.clearDone') })
          }
          setConfirm(null)
        })
        .catch((failure) => setActionError(failure))
        .finally(() => {
          actionGuard.current = false
          setActionBusy(false)
        })
    }
    const infoError = info.status === 'error' ? info.error : null
    let confirmTitle = ''
    let confirmBody = ''
    let confirmCta = t('common.confirm')
    let confirmDanger = false
    if (confirm !== null) {
      if (confirm.kind === 'ignore') {
        confirmTitle = t('more.workspace.ignoreConfirmTitle')
        confirmBody = t('more.workspace.ignoreConfirmBody', { count: ACC.fmt.num(patterns.length) })
        confirmCta = t('more.workspace.saveIgnore')
      } else if (confirm.kind === 'start') {
        confirmTitle = t('more.workspace.startConfirmTitle')
        confirmBody = t('more.workspace.startConfirmBody', { root, count: ACC.fmt.num(patterns.length) })
        confirmCta = t('more.workspace.packAction')
      } else if (confirm.kind === 'cancel') {
        confirmTitle = t('more.workspace.cancelConfirmTitle')
        confirmBody = t('more.workspace.cancelConfirmBody')
        confirmCta = t('more.workspace.cancel')
        confirmDanger = true
      } else {
        confirmTitle = t('more.workspace.clearConfirmTitle')
        confirmBody = t('more.workspace.clearConfirmBody')
        confirmCta = t('more.workspace.clear')
        confirmDanger = true
      }
    }
    const finished = jobState === 'ready' || jobState === 'failed' || jobState === 'cancelled'
    const jobDone = isRecord(job) && typeof job.done === 'number' ? job.done : 0
    const jobTotal = isRecord(job) && typeof job.total === 'number' ? job.total : 0
    const jobError = hostText(isRecord(job) ? job.error : null)
    const percent = jobTotal > 0 ? Math.min(100, Math.round((jobDone / jobTotal) * 100)) : 0
    const rootField = roots.length > 0
      ? h(
          'select',
          {
            id: 'acc-more-ws-root',
            className: 'acc-select',
            value: root,
            onChange: (event) => { setRoot(event.target.value); setScan(null); setScanError(null) },
            style: { flex: '1 1 320px', minWidth: '0' },
          },
          roots.map((entry) => {
            const path = String(entry.path ?? '')
            return h('option', { key: path, value: path }, t('more.workspace.rootOption', { path, count: ACC.fmt.num(Number(entry.sessions ?? 0)) }))
          }),
        )
      : h('input', {
          id: 'acc-more-ws-root',
          type: 'text',
          className: 'acc-input acc-mono',
          value: root,
          placeholder: t('more.workspace.rootPlaceholder'),
          spellCheck: false,
          onChange: (event) => { setRoot(event.target.value); setScan(null); setScanError(null) },
          style: { flex: '1 1 320px', minWidth: '0' },
        })
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: t('more.workspace.title'),
          subtitle: t('more.workspace.subtitle'),
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: refreshInfo, disabled: info.status === 'loading', title: t('more.workspace.refreshInfo'), ariaLabel: t('more.workspace.refreshInfo') }, info.status === 'loading' ? t('common.loading') : t('common.refresh')),
        },
        h(
          'div',
          { style: STACK_STYLE },
          infoError !== null && infoData !== null ? h(C.ErrorBox, { error: displayError(infoError, t('more.workspace.infoFailed')), onRetry: refreshInfo, label: t('more.workspace.infoFailed') }) : null,
          infoData === null
            ? infoError !== null
              ? h(C.ErrorBox, { error: displayError(infoError, t('more.workspace.infoFailed')), onRetry: refreshInfo, label: t('more.workspace.infoFailed') })
              : h(C.Loading, { label: t('common.loading') })
            : h(
                'div',
                { style: STACK_STYLE },
                h(
                  'div',
                  { className: 'acc-row', style: { gap: '8px', alignItems: 'flex-end' } },
                  h(Field, { id: 'acc-more-ws-root', label: t('more.workspace.rootLabel'), hint: roots.length === 0 ? t('more.workspace.noRoots') : null }, rootField),
                ),
                h(
                  'div',
                  { className: 'acc-field' },
                  h('label', { className: 'acc-label', htmlFor: 'acc-more-ws-ignore' }, t('more.workspace.ignoreLabel')),
                  h('textarea', {
                    id: 'acc-more-ws-ignore',
                    className: 'acc-textarea',
                    value: ignoreText,
                    placeholder: t('more.workspace.ignorePlaceholder'),
                    spellCheck: false,
                    onChange: (event) => {
                      ignoreDirtyRef.current = true
                      setIgnoreKept(false)
                      setIgnoreText(event.target.value)
                    },
                    style: { minHeight: '72px' },
                  }),
                  h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.workspace.ignoreEmpty')),
                  ignoreKept ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.workspace.ignoreKept')) : null,
                ),
                h(
                  'span',
                  { className: 'acc-muted', style: SMALL_MUTED_STYLE },
                  `${t('more.workspace.limits')}: ${t('more.workspace.limitsValue', {
                    files: ACC.fmt.num(Number(limits.files ?? 0)),
                    bytes: bytesOrDash(limits.bytes, t),
                    fileBytes: bytesOrDash(limits.fileBytes, t),
                    depth: ACC.fmt.num(Number(limits.depth ?? 0)),
                  })}`,
                ),
                h(
                  C.Toolbar,
                  null,
                  h(C.Btn, { onClick: () => openConfirm('ignore'), disabled: actionBusy }, t('more.workspace.saveIgnore')),
                  h(C.Btn, { tone: 'primary', onClick: runScan, disabled: root === '' || scanBusy || running, icon: 'check' }, scanBusy ? t('more.workspace.scanning') : t('more.workspace.scanAction')),
                  h(C.Btn, { onClick: () => openConfirm('start'), disabled: root === '' || actionBusy || running }, t('more.workspace.packAction')),
                  running ? h(C.Btn, { tone: 'danger', onClick: () => openConfirm('cancel'), disabled: actionBusy }, t('more.workspace.cancel')) : null,
                  finished ? h(C.Btn, { tone: 'ghost', onClick: () => openConfirm('clear'), disabled: actionBusy }, t('more.workspace.clear')) : null,
                ),
                notice !== null ? h(C.Notice, { tone: notice.tone || 'info' }, notice.text) : null,
                pollError !== null
                  ? h(C.ErrorBox, {
                      error: displayError(pollError, t('more.workspace.jobPollFailed')),
                      label: t('more.workspace.jobPollFailed'),
                      onRetry: () => setPollError(null),
                      retryLabel: t('more.workspace.retryPoll'),
                    })
                  : null,
              ),
        ),
      ),
      scanError !== null
        ? h(C.ErrorBox, { error: displayError(scanError, t('more.workspace.scanFailed')), onRetry: runScan, label: t('more.workspace.scanFailed') })
        : scan !== null && isRecord(scan)
          ? scan.ok !== true
            ? h(C.ErrorBox, { error: toError(t, { reason: scan.detail || t('more.workspace.scanFailed'), code: scan.code }, 'more.workspace.scanFailed'), onRetry: runScan, label: t('more.workspace.scanFailed') })
            : h(
                C.Card,
                { title: t('more.workspace.scanTitle'), subtitle: t('more.workspace.scanRoot') + ': ' + String(scan.root ?? root) },
                h(
                  'div',
                  { style: STACK_STYLE },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px 16px' } },
                    h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.scanFiles')}: ${ACC.fmt.num(Number(scan.files ?? 0))}`),
                    h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.scanBytes')}: ${bytesOrDash(scan.bytes, t)}`),
                    h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.scanSkipped')}: ${ACC.fmt.num(skippedTotal)}`),
                  ),
                  h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, `${t('more.workspace.scanSkipped')}: ${skippedBreakdown(skipped, t)}`),
                  h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, `${t('more.workspace.limits')}: ${t('more.workspace.limitsValue', {
                    files: ACC.fmt.num(Number(scanLimit.files ?? 0)),
                    bytes: bytesOrDash(scanLimit.bytes, t),
                    fileBytes: bytesOrDash(scanLimit.fileBytes, t),
                    depth: ACC.fmt.num(Number(scanLimit.depth ?? 0)),
                  })}${typeof scanLimit.entries === 'number' ? t('more.workspace.limitsEntries', { entries: ACC.fmt.num(scanLimit.entries) }) : ''}`),
                  scan.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.workspace.scanTruncated')) : null,
                ),
              )
          : null,
      isRecord(job)
        ? h(
            C.Card,
            { title: t('more.workspace.jobTitle'), subtitle: jobStateLabel(job.state, t) },
            h(
              'div',
              { style: STACK_STYLE },
              h(
                'div',
                { className: 'acc-row', style: { gap: '6px 16px' } },
                h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.jobProgress')}: ${t('more.workspace.jobProgressValue', { done: ACC.fmt.num(jobDone), total: ACC.fmt.num(jobTotal) })}`),
                h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.jobBytes')}: ${bytesOrDash(job.bytes, t)}`),
                h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.jobArchiveBytes')}: ${bytesOrDash(job.archiveBytes, t)}`),
              ),
              h(
                'div',
                { className: 'acc-bar', role: 'progressbar', 'aria-label': t('more.workspace.jobProgress'), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent },
                h('div', { className: `acc-bar-fill${job.state === 'ready' ? ' is-success' : job.state === 'failed' ? ' is-danger' : ''}`, style: { width: `${percent}%` } }),
              ),
              h(
                'div',
                { className: 'acc-row', style: { gap: '6px 16px' } },
                h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.jobRoot')}: `),
                h(C.Mono, { text: String(job.root ?? root) }),
                typeof job.files === 'number' ? h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, `${t('more.workspace.jobFiles')}: ${ACC.fmt.num(job.files)}`) : null,
              ),
              jobError.length > 0
                ? h(C.Notice, { tone: 'danger' }, `${t('more.workspace.jobError')}: ${jobError}`)
                : null,
              job.truncated === true ? h(C.Notice, { tone: 'warn' }, t('more.workspace.jobTruncated')) : null,
              job.state === 'ready' && typeof job.token === 'string' && job.token.length > 0
                ? h(
                    'div',
                    { className: 'acc-row', style: { gap: '8px' } },
                    h(
                      'a',
                      {
                        className: 'acc-btn acc-btn-primary',
                        href: `${ACC.packPath}?token=${encodeURIComponent(job.token)}`,
                        download: true,
                        style: { textDecoration: 'none' },
                      },
                      h(C.Icon, { name: 'download', size: 14 }),
                      t('more.workspace.download', { size: bytesOrDash(job.archiveBytes, t) }),
                    ),
                    h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.workspace.downloadHint', { count: ACC.fmt.num(Number(job.files ?? 0)) })),
                  )
                : null,
            ),
          )
        : null,
      confirm !== null
        ? h(
            ConfirmModal,
            {
              t,
              title: confirmTitle,
              confirmLabel: confirmCta,
              busy: actionBusy,
              danger: confirmDanger,
              onClose: () => { if (!actionBusy) { setConfirm(null); setActionError(null) } },
              onConfirm: runConfirm,
            },
            h(C.Notice, { tone: 'warn' }, confirmBody),
            actionError !== null ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.actionFailed'), actionError)) : null,
          )
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* 6 · Remote access                                                         */
  /* ------------------------------------------------------------------------ */

  function RemotePanel(props) {
    const t = props.t
    const statusState = ACC.useAsync((context) => ACC.api('remote.status', {}, context), [])
    const statusData = isRecord(statusState.data) ? statusState.data : null
    const tokenConfigured = statusData !== null && isRecord(statusData.token) && statusData.token.configured === true
    const [tokenInput, setTokenInput] = useState('')
    const [tokenBusy, setTokenBusy] = useState('')
    const [notice, setNotice] = useState(null)
    const tokenGuard = useRef(false)
    const [clearOpen, setClearOpen] = useState(false)
    const [clearError, setClearError] = useState(null)
    const [hostname, setHostname] = useState('')
    const [tunnelName, setTunnelName] = useState('')
    const [tunnelId, setTunnelId] = useState('')
    const [port, setPort] = useState('')
    const portInitRef = useRef(false)
    const [zonesState, setZonesState] = useState({ status: 'idle' })
    const [tunnelsState, setTunnelsState] = useState({ status: 'idle' })
    const [zoneId, setZoneId] = useState('')
    const [accountId, setAccountId] = useState('')
    const [preview, setPreview] = useState(null)
    const [previewBusy, setPreviewBusy] = useState(false)
    const [previewError, setPreviewError] = useState(null)
    const previewGuard = useRef(false)
    const [confirmApply, setConfirmApply] = useState(false)
    const [applyBusy, setApplyBusy] = useState(false)
    const [applyError, setApplyError] = useState(null)
    const [applyResult, setApplyResult] = useState(null)
    const applyGuard = useRef(false)
    const [connectorState, setConnectorState] = useState({ status: 'idle' })
    const [verifyState, setVerifyState] = useState({ status: 'idle' })
    const zonesGuard = useRef(false)
    const tunnelsGuard = useRef(false)
    const verifyGuard = useRef(false)
    const connectorGuard = useRef(false)
    useEffect(() => {
      if (portInitRef.current) return
      if (statusData === null || statusData.available !== true) return
      portInitRef.current = true
      const listener = isRecord(statusData.listener) ? statusData.listener : {}
      let detected = ''
      if (typeof listener.port === 'number' && Number.isFinite(listener.port) && listener.port > 0) detected = String(listener.port)
      else if (typeof statusData.target === 'string') {
        const match = /:(\d+)\/?$/.exec(statusData.target)
        if (match) detected = match[1]
      }
      if (detected !== '') setPort((current) => (current === '' ? detected : current))
    }, [statusData])
    const resetCloudflare = () => {
      setZonesState({ status: 'idle' })
      setTunnelsState({ status: 'idle' })
      setZoneId('')
      setAccountId('')
      setTunnelId('')
      setPreview(null)
      setPreviewError(null)
      setApplyResult(null)
      setApplyError(null)
      setConnectorState({ status: 'idle' })
      setVerifyState({ status: 'idle' })
    }
    const clearPreview = () => {
      setPreview(null)
      setPreviewError(null)
      setApplyError(null)
    }
    const saveToken = () => {
      const value = tokenInput.trim()
      if (value === '' || tokenGuard.current) return
      tokenGuard.current = true
      setTokenBusy('save')
      setNotice(null)
      ACC.api('remote.setToken', { token: value })
        .then(() => {
          setTokenInput('')
          setNotice({ tone: 'success', text: t('more.remote.tokenSaved') })
          resetCloudflare()
          statusState.reload()
        })
        .catch((failure) => setNotice({ tone: 'danger', text: errorNoticeText(t('more.remote.tokenSaveFailed'), failure) }))
        .finally(() => {
          tokenGuard.current = false
          setTokenBusy('')
        })
    }
    const runClearToken = () => {
      if (tokenGuard.current) return
      tokenGuard.current = true
      setTokenBusy('clear')
      setClearError(null)
      ACC.api('remote.clearToken', {})
        .then((value) => {
          setClearOpen(false)
          setTokenInput('')
          resetCloudflare()
          const stillConfigured = isRecord(value) && value.configured === true
          setNotice({ tone: 'success', text: stillConfigured ? t('more.remote.tokenClearedEnv') : t('more.remote.tokenCleared') })
          statusState.reload()
        })
        .catch((failure) => setClearError(failure))
        .finally(() => {
          tokenGuard.current = false
          setTokenBusy('')
        })
    }
    const loadZones = (force) => {
      if (!tokenConfigured || zonesGuard.current) return
      zonesGuard.current = true
      setZonesState((previous) => ({ status: 'loading', ...(isRecord(previous) && previous.data !== undefined ? { data: previous.data } : {}) }))
      ACC.api('remote.zones', force === true ? { force: true } : {})
        .then((value) => setZonesState({ status: 'ready', data: isRecord(value) ? value : {} }))
        .catch((failure) => setZonesState((previous) => ({ status: 'error', error: failure, ...(isRecord(previous) && previous.data !== undefined ? { data: previous.data } : {}) })))
        .finally(() => { zonesGuard.current = false })
    }
    const loadTunnels = () => {
      if (!tokenConfigured || accountId === '' || tunnelsGuard.current) return
      tunnelsGuard.current = true
      setTunnelsState((previous) => ({ status: 'loading', ...(isRecord(previous) && previous.data !== undefined ? { data: previous.data } : {}) }))
      ACC.api('remote.tunnels', { accountId })
        .then((value) => setTunnelsState({ status: 'ready', data: isRecord(value) ? value : {} }))
        .catch((failure) => setTunnelsState((previous) => ({ status: 'error', error: failure, ...(isRecord(previous) && previous.data !== undefined ? { data: previous.data } : {}) })))
        .finally(() => { tunnelsGuard.current = false })
    }
    const selectZone = (row) => {
      const value = isRecord(row) ? row : {}
      setZoneId(String(value.id ?? ''))
      if (typeof value.accountId === 'string' && value.accountId.length > 0) setAccountId(value.accountId)
      setTunnelId('')
      setTunnelsState({ status: 'idle' })
      clearPreview()
    }
    const selectAccount = (value) => {
      setAccountId(value)
      setTunnelsState({ status: 'idle' })
      setTunnelId('')
      clearPreview()
    }
    const useTunnel = (row) => {
      const value = isRecord(row) ? row : {}
      setTunnelId(String(value.id ?? ''))
      setTunnelName(String(value.name ?? ''))
      clearPreview()
    }
    const portText = port.trim()
    const portNumber = portText === '' ? null : Number(portText)
    const portValid = portText === '' || (Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535)
    const formReady = zoneId !== '' && hostname.trim() !== '' && portValid
    const currentFormParams = () => ({
      zoneId,
      hostname: hostname.trim(),
      ...(tunnelName.trim() !== '' ? { tunnelName: tunnelName.trim() } : {}),
      ...(tunnelId !== '' ? { tunnelId } : {}),
      ...(Number.isInteger(portNumber) ? { targetPort: portNumber } : {}),
    })
    const runPreview = () => {
      if (!formReady || previewGuard.current) return
      previewGuard.current = true
      setPreviewBusy(true)
      setPreviewError(null)
      setApplyError(null)
      ACC.api('remote.preview', currentFormParams())
        .then((value) => {
          if (isRecord(value) && value.available === false) {
            setPreview(null)
            setPreviewError(toError(t, value, 'more.remote.previewUnavailable'))
            return
          }
          setPreview(isRecord(value) ? value : {})
        })
        .catch((failure) => {
          setPreview(null)
          setPreviewError(failure)
        })
        .finally(() => {
          previewGuard.current = false
          setPreviewBusy(false)
        })
    }
    const runApply = () => {
      if (applyGuard.current || !isRecord(preview) || preview.available !== true || !formReady) return
      applyGuard.current = true
      setApplyBusy(true)
      setApplyError(null)
      ACC.api('remote.apply', { ...currentFormParams(), confirm: true })
        .then((value) => {
          setConfirmApply(false)
          setApplyResult(isRecord(value) ? value : {})
          setPreview(null)
          setConnectorState({ status: 'idle' })
          setVerifyState({ status: 'idle' })
          setNotice({ tone: 'success', text: t('more.remote.applyDone') })
        })
        .catch((failure) => setApplyError(failure))
        .finally(() => {
          applyGuard.current = false
          setApplyBusy(false)
        })
    }
    const targetHost = isRecord(applyResult) && typeof applyResult.hostname === 'string' && applyResult.hostname.length > 0
      ? applyResult.hostname
      : hostname.trim()
    const runVerify = () => {
      if (targetHost === '' || verifyGuard.current) return
      verifyGuard.current = true
      setVerifyState({ status: 'loading' })
      ACC.api('remote.verify', { hostname: targetHost })
        .then((value) => setVerifyState({ status: 'ready', data: isRecord(value) ? value : {} }))
        .catch((failure) => setVerifyState({ status: 'error', error: failure }))
        .finally(() => { verifyGuard.current = false })
    }
    const reloadConnector = () => {
      if (!isRecord(applyResult) || connectorGuard.current) return
      const account = typeof applyResult.accountId === 'string' ? applyResult.accountId : ''
      const tid = typeof applyResult.tunnelId === 'string' ? applyResult.tunnelId : ''
      if (account === '' || tid === '') return
      connectorGuard.current = true
      setConnectorState({ status: 'loading' })
      ACC.api('remote.connector', { accountId: account, tunnelId: tid, hostname: targetHost })
        .then((value) => {
          if (isRecord(value) && value.available === false) {
            setConnectorState({ status: 'error', error: toError(t, value, 'more.remote.connectorFailed') })
            return
          }
          setConnectorState({ status: 'ready', data: isRecord(value) ? value : {} })
        })
        .catch((failure) => setConnectorState({ status: 'error', error: failure }))
        .finally(() => { connectorGuard.current = false })
    }
    const tokenInfo = statusData !== null && isRecord(statusData.token) ? statusData.token : {}
    const listener = statusData !== null && isRecord(statusData.listener) ? statusData.listener : null
    const sourceLabel = tokenInfo.source === 'state' ? t('more.remote.sourceState') : tokenInfo.source === 'env' ? t('more.remote.sourceEnv') : t('more.remote.sourceOther')
    const listenerText = listener !== null ? `${String(listener.host ?? '?')}:${listener.port === null || listener.port === undefined ? '?' : String(listener.port)}` : '—'
    let statusBody
    if (statusState.status === 'error' && statusData === null) statusBody = h(C.ErrorBox, { error: displayError(statusState.error, t('more.remote.statusFailed')), onRetry: statusState.reload, label: t('more.remote.statusFailed') })
    else if (statusState.status === 'loading' && statusData === null) statusBody = h(C.Loading, { label: t('common.loading') })
    else if (statusData === null) statusBody = h(C.Empty, { icon: 'remote', title: t('more.remote.statusFailed') })
    else if (statusData.available === false) statusBody = h(C.ErrorBox, { error: toError(t, statusData, 'more.remote.statusFailed'), onRetry: statusState.reload, label: t('more.remote.statusFailed') })
    else {
      statusBody = h(
        'div',
        { style: STACK_STYLE },
        statusState.status === 'error' ? h(C.ErrorBox, { error: displayError(statusState.error, t('more.remote.statusFailed')), onRetry: statusState.reload, label: t('more.remote.statusFailed') }) : null,
        h(C.KeyValues, {
          items: [
            { label: t('more.remote.listener'), value: listenerText },
            { label: t('more.remote.advertised'), value: statusData.advertisedUrl ? h(C.Mono, { text: String(statusData.advertisedUrl) }) : '—' },
            { label: t('more.remote.target'), value: statusData.target ? h(C.Mono, { text: String(statusData.target) }) : '—' },
            {
              label: t('more.remote.tokenState'),
              value: tokenInfo.configured === true
                ? h(C.Badge, { tone: 'success' }, t('more.remote.tokenConfigured', { source: sourceLabel }))
                : h(C.Badge, { tone: 'warn' }, t('more.remote.tokenMissing')),
            },
            { label: t('more.remote.proxy'), value: statusData.proxy ? h(C.Mono, { text: String(statusData.proxy) }) : h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.remote.proxyNone')) },
          ],
        }),
        statusData.loopbackListener === true ? h(C.Notice, { tone: 'warn' }, t('more.remote.loopback')) : null,
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', alignItems: 'flex-end' } },
          h(
            Field,
            { id: 'acc-more-remote-token', label: t('more.remote.tokenLabel'), hint: t('more.remote.tokenHint') },
            h('input', {
              id: 'acc-more-remote-token',
              className: 'acc-input acc-mono',
              type: 'password',
              autoComplete: 'off',
              spellCheck: false,
              value: tokenInput,
              placeholder: t('more.remote.tokenPlaceholder'),
              onChange: (event) => setTokenInput(event.target.value),
            }),
          ),
          h(C.Btn, { tone: 'primary', onClick: saveToken, disabled: tokenBusy !== '' || tokenInput.trim().length === 0 }, tokenBusy === 'save' ? t('more.remote.tokenSaving') : t('more.remote.tokenSave')),
          tokenConfigured
            ? h(C.Btn, { tone: 'danger', onClick: () => { setClearError(null); setClearOpen(true) }, disabled: tokenBusy !== '' }, tokenBusy === 'clear' ? t('more.remote.tokenClearing') : t('more.remote.tokenClear'))
            : null,
        ),
        notice !== null ? h(C.Notice, { tone: notice.tone || 'info' }, notice.text) : null,
      )
    }
    const zonesData = zonesState.status === 'ready' && isRecord(zonesState.data) ? zonesState.data : null
    const zones = zonesData !== null && Array.isArray(zonesData.zones) ? zonesData.zones.filter(isRecord) : []
    const zonesLoading = zonesState.status === 'loading'
    const zoneRows = zones
    let accountOptions = zonesData !== null && Array.isArray(zonesData.accounts) ? zonesData.accounts.filter(isRecord) : []
    if (accountOptions.length === 0 && zones.length > 0) {
      const seen = new Set()
      for (const zone of zones) {
        const id = typeof zone.accountId === 'string' ? zone.accountId : ''
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        accountOptions.push({ id, name: String(zone.accountName ?? id) })
      }
    }
    if (accountId !== '' && !accountOptions.some((entry) => String(entry.id) === accountId)) accountOptions = [...accountOptions, { id: accountId, name: accountId }]
    const tunnelsData = tunnelsState.status === 'ready' && isRecord(tunnelsState.data) ? tunnelsState.data : null
    const tunnels = tunnelsData !== null && Array.isArray(tunnelsData.tunnels) ? tunnelsData.tunnels.filter(isRecord) : []
    const tunnelsLoading = tunnelsState.status === 'loading'
    let zonesBody = null
    if (!tokenConfigured) zonesBody = h(C.Notice, { tone: 'info' }, t('more.remote.zonesNeedToken'))
    else {
      if (zonesState.status === 'error') {
        zonesBody = h(
          'div',
          { style: STACK_STYLE },
          zonesData !== null ? h(ZonesTable, { t, zones: zoneRows, zoneId, onSelect: selectZone }) : null,
          h(C.ErrorBox, { error: displayError(zonesState.error, t('more.remote.zonesFailed')), onRetry: () => loadZones(true), label: t('more.remote.zonesFailed') }),
        )
      } else if (zonesState.status === 'loading' && zonesData === null) {
        zonesBody = h(C.Loading, { label: t('more.remote.loadingZones') })
      } else if (zonesData !== null) {
        zonesBody = h(
          'div',
          { style: STACK_STYLE },
          zonesData.available === false
            ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, hostText(zonesData.reason) || t('more.remote.zonesUnavailable')), hostText(zonesData.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(zonesData.hint)) : null))
            : zones.length === 0
              ? h(C.Empty, { icon: 'remote', title: t('more.remote.zonesEmpty'), hint: t('more.remote.zonesEmptyHint') })
              : h(ZonesTable, { t, zones: zoneRows, zoneId, onSelect: selectZone }),
          zonesData.available === true
            ? h(
                'div',
                { className: 'acc-row', style: { gap: '8px', alignItems: 'flex-end' } },
                h(
                  Field,
                  { id: 'acc-more-remote-account', label: t('more.remote.accountLabel') },
                  h(
                    'select',
                    {
                      id: 'acc-more-remote-account',
                      className: 'acc-select',
                      value: accountId,
                      onChange: (event) => selectAccount(event.target.value),
                    },
                    h('option', { value: '' }, t('more.remote.accountPlaceholder')),
                    accountOptions.map((entry) => h('option', { key: String(entry.id), value: String(entry.id) }, String(entry.name || entry.id))),
                  ),
                ),
                h(C.Btn, { onClick: loadTunnels, disabled: accountId === '' || tunnelsLoading || zonesLoading }, tunnelsLoading ? t('more.remote.tunnelsLoading') : t('more.remote.loadTunnels')),
              )
            : null,
          tunnelsState.status === 'error' && tunnelsData === null ? h(C.ErrorBox, { error: displayError(tunnelsState.error, t('more.remote.tunnelsFailed')), onRetry: loadTunnels, label: t('more.remote.tunnelsFailed') }) : null,
          tunnelsState.status === 'error' && tunnelsData !== null
            ? h(
                'div',
                { style: STACK_STYLE },
                tunnelsData.available === true && tunnels.length > 0 ? h(TunnelsTable, { t, tunnels, tunnelId, onUse: useTunnel }) : null,
                h(C.ErrorBox, { error: displayError(tunnelsState.error, t('more.remote.tunnelsFailed')), onRetry: loadTunnels, label: t('more.remote.tunnelsFailed') }),
              )
            : tunnelsState.status === 'loading' && tunnelsData === null
              ? h(C.Loading, { label: t('more.remote.tunnelsLoading') })
              : tunnelsData !== null
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    tunnelsData.available === false
                      ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, hostText(tunnelsData.reason) || t('more.remote.tunnelsUnavailable')), hostText(tunnelsData.hint).length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, hostText(tunnelsData.hint)) : null))
                      : tunnels.length === 0
                        ? h('span', { className: 'acc-muted', style: BODY_MUTED_STYLE }, t('more.remote.tunnelsEmpty'))
                        : h(TunnelsTable, { t, tunnels, tunnelId, onUse: useTunnel }),
                  )
                : null,
        )
      }
    }
    const previewData = isRecord(preview) && preview.available === true ? preview : null
    const previewSteps = previewData !== null && Array.isArray(previewData.steps) ? previewData.steps : []
    const previewWarnings = previewData !== null && Array.isArray(previewData.warnings) ? previewData.warnings.map((warning) => hostText(warning)).filter((warning) => warning.length > 0) : []
    const previewTunnel = previewData !== null && isRecord(previewData.tunnel) ? previewData.tunnel : {}
    const previewIngress = previewData !== null && Array.isArray(previewData.ingress) ? previewData.ingress : []
    const previewDns = previewData !== null && isRecord(previewData.dns) ? previewData.dns : null
    const previewPublicUrl = previewData !== null && typeof previewData.publicUrl === 'string' ? previewData.publicUrl : ''
    const previewPort = previewData !== null && typeof previewData.targetPort === 'number' ? String(previewData.targetPort) : '—'
    const applyData = isRecord(applyResult) ? applyResult : null
    const connectorBase = applyData !== null && isRecord(applyData.connector) ? applyData.connector : {}
    const connectorLive = connectorState.status === 'ready' && isRecord(connectorState.data) && isRecord(connectorState.data.connector) ? connectorState.data.connector : null
    const connector = connectorLive !== null ? connectorLive : connectorBase
    const connectorToken = typeof connector.token === 'string' ? connector.token : ''
    const connectorCommand = typeof connector.command === 'string' ? connector.command : ''
    const connectorDocker = typeof connector.dockerCommand === 'string' ? connector.dockerCommand : ''
    const connectorUnit = typeof connector.systemdUnit === 'string' ? connector.systemdUnit : ''
    const nextSteps = applyData !== null && Array.isArray(applyData.nextSteps) ? applyData.nextSteps.map((step) => hostText(step)).filter((step) => step.length > 0) : []
    const appliedSteps = applyData !== null && Array.isArray(applyData.steps) ? applyData.steps.map((step) => hostText(step)).filter((step) => step.length > 0) : []
    const verifyData = verifyState.status === 'ready' && isRecord(verifyState.data) ? verifyState.data : null
    const verifyReason = verifyData !== null ? hostText(verifyData.reason) : ''
    const verifyHint = verifyData !== null ? hostText(verifyData.hint) : ''
    const previewCodes = previewData !== null ? JSON.stringify({ ingress: previewIngress, dns: previewDns }, null, 2) : ''
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: t('more.remote.title'),
          subtitle: t('more.remote.subtitle'),
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: statusState.reload, disabled: statusState.status === 'loading', title: t('common.refresh'), ariaLabel: t('common.refresh') }, statusState.status === 'loading' ? t('common.loading') : t('common.refresh')),
        },
        h('div', { style: STACK_STYLE }, h(C.Notice, { tone: 'info' }, t('more.remote.policy')), statusBody),
      ),
      h(
        C.Card,
        {
          title: t('more.remote.zonesTitle'),
          subtitle: t('more.remote.zonesSubtitle'),
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: () => loadZones(zonesData !== null), disabled: !tokenConfigured || zonesLoading, title: zonesData !== null ? t('more.remote.reloadZones') : t('more.remote.loadZones'), ariaLabel: zonesData !== null ? t('more.remote.reloadZones') : t('more.remote.loadZones') }, zonesLoading ? t('more.remote.loadingZones') : zonesData !== null ? t('more.remote.reloadZones') : t('more.remote.loadZones')),
        },
        zonesBody !== null ? h('div', { style: STACK_STYLE }, zonesBody) : h(C.Empty, { icon: 'remote', title: t('more.remote.loadZones'), hint: t('more.remote.zonesSubtitle') }),
      ),
      h(
        C.Card,
        { title: t('more.remote.formTitle'), subtitle: t('more.remote.formSubtitle') },
        h(
          'div',
          { style: STACK_STYLE },
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px', alignItems: 'flex-end' } },
            h(
              Field,
              { id: 'acc-more-remote-zone', label: t('more.remote.zoneLabel'), hint: t('more.remote.zoneSelectHint') },
              h('input', {
                id: 'acc-more-remote-zone',
                className: 'acc-input acc-mono',
                type: 'text',
                readOnly: true,
                value: zoneId,
                placeholder: t('more.remote.zonePlaceholder'),
              }),
            ),
            h(
              Field,
              { id: 'acc-more-remote-hostname', label: t('more.remote.hostnameLabel') },
              h('input', {
                id: 'acc-more-remote-hostname',
                className: 'acc-input acc-mono',
                type: 'text',
                value: hostname,
                placeholder: t('more.remote.hostnamePlaceholder'),
                spellCheck: false,
                onChange: (event) => { setHostname(event.target.value); clearPreview() },
              }),
            ),
            h(
              Field,
              { id: 'acc-more-remote-tunnel-name', label: t('more.remote.tunnelNameLabel') },
              h('input', {
                id: 'acc-more-remote-tunnel-name',
                className: 'acc-input acc-mono',
                type: 'text',
                value: tunnelName,
                placeholder: t('more.remote.tunnelNamePlaceholder'),
                spellCheck: false,
                onChange: (event) => { setTunnelName(event.target.value); setTunnelId(''); clearPreview() },
              }),
            ),
            h(
              Field,
              { id: 'acc-more-remote-port', label: t('more.remote.portLabel') },
              h('input', {
                id: 'acc-more-remote-port',
                className: 'acc-input acc-mono',
                type: 'number',
                min: 1,
                max: 65535,
                value: port,
                placeholder: t('more.remote.portPlaceholder'),
                'aria-invalid': !portValid,
                onChange: (event) => { setPort(event.target.value); clearPreview() },
              }),
            ),
          ),
          h(
            C.Toolbar,
            null,
            h(C.Btn, { tone: 'default', onClick: runPreview, disabled: !formReady || previewBusy }, previewBusy ? t('more.remote.previewing') : t('more.remote.preview')),
            h(C.Btn, { tone: 'primary', onClick: () => { setApplyError(null); setConfirmApply(true) }, disabled: previewData === null || previewBusy || applyBusy, title: previewData === null ? t('more.remote.applyNeedsPreview') : t('more.remote.apply') }, t('more.remote.apply')),
            tokenConfigured ? null : h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, t('more.remote.zonesNeedToken')),
          ),
          previewError !== null ? h(C.ErrorBox, { error: displayError(previewError, t('more.remote.previewFailed')), onRetry: runPreview, label: t('more.remote.previewFailed') }) : null,
          previewData !== null
            ? h(
                'div',
                { style: STACK_STYLE },
                h(C.Notice, { tone: 'info' }, t('more.remote.previewReadOnly')),
                h(C.KeyValues, {
                  items: [
                    { label: t('more.remote.previewPublicUrl'), value: previewPublicUrl ? h(C.Mono, { text: previewPublicUrl }) : '—' },
                    { label: t('more.remote.previewTunnel'), value: `${previewTunnel.mode === 'reuse' ? t('more.remote.previewTunnelReuse') : t('more.remote.previewTunnelCreate')} · ${String(previewTunnel.name ?? '—')}${previewTunnel.id ? ` · ${String(previewTunnel.id)}` : ''}` },
                    { label: t('more.remote.previewTargetPort'), value: previewPort },
                  ],
                }),
                previewWarnings.length > 0
                  ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.remote.previewWarnings')), previewWarnings.map((warning, index) => h('span', { key: `warn-${index}` }, warning))))
                  : null,
                previewSteps.length > 0
                  ? h(
                      'div',
                      { style: STACK_STYLE },
                      h('span', { className: 'acc-section-title' }, t('more.remote.previewSteps')),
                      previewSteps.map((step, index) => {
                        const value = isRecord(step) ? step : {}
                        const stepDetail = hostText(value.detail)
                        return h(
                          'div',
                          { key: `step-${index}`, className: 'acc-row', style: { gap: '6px', alignItems: 'flex-start' } },
                          h(C.Badge, { tone: 'neutral' }, String(value.action ?? '')),
                          stepDetail.length > 0 ? h('span', { style: { fontSize: '12px', wordBreak: 'break-word' } }, stepDetail) : null,
                        )
                      }),
                    )
                  : null,
                h('span', { className: 'acc-section-title' }, t('more.remote.previewIngress')),
                h(C.Code, { text: previewCodes }),
                h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, previewDns === null ? t('more.remote.previewDnsNone') : `${t('more.remote.previewDns')}: ${JSON.stringify(previewDns)}`),
              )
            : null,
        ),
      ),
      applyData !== null
        ? h(
            C.Card,
            {
              title: t('more.remote.resultTitle'),
              actions: h(C.Btn, { tone: 'default', onClick: runVerify, disabled: targetHost === '' || verifyState.status === 'loading' }, verifyState.status === 'loading' ? t('more.remote.verifying') : t('more.remote.verify')),
            },
            h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  { label: t('more.remote.publicUrl'), value: applyData.publicUrl ? h(C.Mono, { text: String(applyData.publicUrl) }) : '—' },
                  { label: t('more.remote.tunnel'), value: `${String(applyData.tunnelName ?? '—')} · ${String(applyData.tunnelId ?? '—')}` },
                  { label: t('more.remote.ingressPort'), value: applyData.targetPort === null || applyData.targetPort === undefined ? '—' : String(applyData.targetPort) },
                ],
              }),
              appliedSteps.length > 0
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, appliedSteps.map((step, index) => h('span', { key: `applied-${index}`, className: 'acc-muted', style: SMALL_MUTED_STYLE }, `✓ ${step}`)))
                : null,
              verifyState.status === 'error' ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.remote.verifyUnavailable'), verifyState.error)) : null,
              verifyData !== null
                ? verifyData.available === false
                  ? h(C.Notice, { tone: 'danger' }, `${verifyReason.length > 0 ? verifyReason : t('more.remote.verifyUnavailable')}${verifyHint.length > 0 ? ` — ${verifyHint}` : ''}`)
                  : h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      h(
                        C.Notice,
                        { tone: verifyData.reachable === true ? 'success' : 'warn' },
                        verifyData.reachable === true
                          ? t('more.remote.verifyOk', { status: String(verifyData.status ?? '—'), url: String(verifyData.url ?? '—') })
                          : t('more.remote.verifyFailed', { status: String(verifyData.status ?? '—'), url: String(verifyData.url ?? '—') }),
                      ),
                      verifyHint.length > 0 ? h('span', { className: 'acc-muted', style: SMALL_MUTED_STYLE }, verifyHint) : null,
                    )
                : null,
              h('span', { className: 'acc-section-title' }, t('more.remote.connectorTitle')),
              h(C.Notice, { tone: 'warn' }, t('more.remote.connectorWarning')),
              connectorState.status === 'error' ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.remote.connectorFailed'), connectorState.error)) : null,
              connectorToken.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h(
                      'div',
                      { className: 'acc-row', style: { justifyContent: 'space-between' } },
                      h('span', { className: 'acc-label' }, t('more.remote.connectorToken')),
                      h('div', { className: 'acc-row', style: { gap: '4px' } }, h(CopyButton, { t, text: connectorToken, label: t('more.remote.copyToken') }), h(C.Btn, { tone: 'ghost', onClick: reloadConnector, disabled: connectorState.status === 'loading' }, connectorState.status === 'loading' ? t('more.remote.reloadingConnector') : t('more.remote.reloadConnector'))),
                    ),
                    h(C.Code, { text: connectorToken }),
                  )
                : null,
              connectorCommand.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('div', { className: 'acc-row', style: { justifyContent: 'space-between' } }, h('span', { className: 'acc-label' }, t('more.remote.connectorCommand')), h(CopyButton, { t, text: connectorCommand, label: t('more.remote.copyCommand') })),
                    h(C.Code, { text: connectorCommand }),
                  )
                : null,
              connectorDocker.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('div', { className: 'acc-row', style: { justifyContent: 'space-between' } }, h('span', { className: 'acc-label' }, t('more.remote.connectorDocker')), h(CopyButton, { t, text: connectorDocker, label: t('more.remote.copyDocker') })),
                    h(C.Code, { text: connectorDocker }),
                  )
                : null,
              connectorUnit.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('div', { className: 'acc-row', style: { justifyContent: 'space-between' } }, h('span', { className: 'acc-label' }, t('more.remote.connectorSystemd')), h(CopyButton, { t, text: connectorUnit, label: t('more.remote.copyUnit') })),
                    h(C.Code, { text: connectorUnit }),
                  )
                : null,
              nextSteps.length > 0
                ? h(
                    'div',
                    { style: STACK_STYLE },
                    h('span', { className: 'acc-section-title' }, t('more.remote.nextSteps')),
                    nextSteps.map((step, index) => h('span', { key: `next-${index}`, style: { fontSize: '12px' } }, `${index + 1}. ${step}`)),
                  )
                : null,
            ),
          )
        : null,
      clearOpen
        ? h(
            ConfirmModal,
            {
              t,
              title: t('more.remote.tokenClearConfirmTitle'),
              confirmLabel: t('more.remote.tokenClear'),
              busyLabel: t('more.remote.tokenClearing'),
              busy: tokenBusy === 'clear',
              danger: true,
              onClose: () => { if (tokenBusy !== 'clear') { setClearOpen(false); setClearError(null) } },
              onConfirm: runClearToken,
            },
            h(C.Notice, { tone: 'warn' }, t('more.remote.tokenClearConfirmBody')),
            clearError !== null ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.remote.tokenClearFailed'), clearError)) : null,
          )
        : null,
      confirmApply && previewData !== null
        ? h(
            ConfirmModal,
            {
              t,
              title: t('more.remote.applyConfirmTitle'),
              confirmLabel: t('more.remote.applyConfirmCta'),
              busyLabel: t('more.remote.applying'),
              busy: applyBusy,
              danger: true,
              onClose: () => { if (!applyBusy) { setConfirmApply(false); setApplyError(null) } },
              onConfirm: runApply,
            },
            h(C.Notice, { tone: 'warn' }, t('more.remote.applyConfirmBody')),
            h(C.KeyValues, {
              items: [
                { label: t('more.remote.previewPublicUrl'), value: previewPublicUrl || '—' },
                { label: t('more.remote.previewTunnel'), value: `${previewTunnel.mode === 'reuse' ? t('more.remote.previewTunnelReuse') : t('more.remote.previewTunnelCreate')} · ${String(previewTunnel.name ?? '—')}` },
                { label: t('more.remote.previewTargetPort'), value: previewPort },
              ],
            }),
            previewWarnings.length > 0
              ? h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, h('span', null, t('more.remote.previewWarnings')), previewWarnings.map((warning, index) => h('span', { key: `cwarn-${index}` }, warning))))
              : null,
            applyError !== null ? h(C.Notice, { tone: 'danger' }, errorNoticeText(t('more.remote.applyFailed'), applyError)) : null,
          )
        : null,
    )
  }

  function ZonesTable(props) {
    const t = props.t
    const rows = Array.isArray(props.zones) ? props.zones : []
    return h(C.Table, {
      columns: [
        { key: 'name', label: t('more.remote.colZoneName'), truncate: true, render: (row) => String(isRecord(row) ? row.name ?? '' : '') },
        { key: 'status', label: t('more.remote.colZoneStatus'), render: (row) => enumText(t, 'more.remote.zoneStatus', isRecord(row) ? row.status : null) },
        { key: 'accountName', label: t('more.remote.colZoneAccount'), truncate: true, render: (row) => String(isRecord(row) ? row.accountName || row.accountId || '—' : '—') },
        { key: 'id', label: t('more.remote.colZoneId'), truncate: true, render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.id ?? '' : '') }) },
        {
          key: 'select',
          label: '',
          align: 'right',
          render: (row) => {
            const id = String(isRecord(row) ? row.id ?? '' : '')
            const selected = id === props.zoneId
            return h(C.Btn, { tone: selected ? 'primary' : 'ghost', onClick: () => props.onSelect(row) }, selected ? t('more.remote.zoneSelected') : t('more.remote.zoneSelect'))
          },
        },
      ],
      rows,
      rowKey: 'id',
      empty: null,
    })
  }

  function TunnelsTable(props) {
    const t = props.t
    const rows = Array.isArray(props.tunnels) ? props.tunnels : []
    return h(C.Table, {
      columns: [
        { key: 'name', label: t('more.remote.colTunnelName'), truncate: true, render: (row) => String(isRecord(row) ? row.name ?? '' : '') },
        { key: 'status', label: t('more.remote.colTunnelStatus'), render: (row) => enumText(t, 'more.remote.tunnelStatus', isRecord(row) ? row.status : null) },
        {
          key: 'running',
          label: t('more.remote.colTunnelRunning'),
          render: (row) => {
            const running = isRecord(row) && row.running === true
            return h(C.Badge, { tone: running ? 'success' : 'warn' }, running ? t('more.remote.tunnelOnline') : t('more.remote.tunnelOffline'))
          },
        },
        { key: 'id', label: t('more.remote.colTunnelId'), truncate: true, render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.id ?? '' : '') }) },
        {
          key: 'use',
          label: '',
          align: 'right',
          render: (row) => {
            const value = isRecord(row) ? row : {}
            const id = String(value.id ?? '')
            const selected = id === props.tunnelId
            return h(
              C.Btn,
              {
                tone: selected ? 'primary' : 'ghost',
                title: t('more.remote.tunnelUseAria', { name: String(value.name ?? id) }),
                ariaLabel: t('more.remote.tunnelUseAria', { name: String(value.name ?? id) }),
                onClick: () => props.onUse(row),
              },
              selected ? t('more.remote.tunnelUsed') : t('more.remote.tunnelUse'),
            )
          },
        },
      ],
      rows,
      rowKey: 'id',
      empty: null,
    })
  }

  ACC.registerPage({
    id: 'more',
    titleKey: 'nav.more',
    descriptionKey: 'nav.desc.more',
    order: 80,
    render: (props) => h(MorePage, props),
  })
})()
