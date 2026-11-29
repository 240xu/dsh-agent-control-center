/* Export page — read-only session export to Markdown or JSON.
 *
 * Data flow: `export.diagnostics` gates the page and supplies the policy note,
 * `export.sessions` feeds the picker, `export.summary` describes the selected
 * session, and `export.session` renders the payload. Any response may report
 * `{ available: false, reason, hint }`; that block is shown as given and never
 * replaced by a made-up result.
 *
 * Layout: the host scrolls the settings content column, so this page only adds
 * padding and vertical gaps. It never takes over height or overflow. Every
 * interactive control is a plain `acc-*` primitive or an ACC component.
 */
(function exportPage() {
  const { useState, useEffect, useCallback, useRef } = React

  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }
  const CLAMP_STYLE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
  const MUTED_SMALL_STYLE = { color: 'var(--dsw-alias-label-tertiary, #81858c)', fontSize: '11px' }

  const SEARCH_DEBOUNCE_MS = 250
  const SESSIONS_LIMIT = 50
  const DEFAULT_MAX_BYTES = 256 * 1024
  const MAX_BYTES_OPTIONS = [64 * 1024, 256 * 1024, 1024 * 1024]
  const FALLBACK_FORMATS = ['markdown', 'json']

  /** @param {unknown} value @returns {boolean} */
  function hasText(value) {
    return typeof value === 'string' && value.length > 0
  }

  /** @param {unknown} value @param {Function} t @returns {string} */
  function bytesText(value, t) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.bytes(value) : String(t('common.unknown'))
  }

  /** @param {unknown} value @returns {string} */
  function numberText(value) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.num(value) : '—'
  }

  /** @param {unknown} value @returns {string} */
  function timeText(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return ACC.fmt.relTime(value)
    return hasText(value) ? ACC.fmt.relTime(value) : '—'
  }

  /** @param {unknown} value @returns {string} */
  function dateTimeText(value) {
    return hasText(value) ? ACC.fmt.dateTime(value) : '—'
  }

  /** @param {number} value @param {Function} t @returns {string} */
  function limitLabel(value, t) {
    if (value === 64 * 1024) return t('export.limit64')
    if (value === 256 * 1024) return t('export.limit256')
    if (value === 1024 * 1024) return t('export.limit1m')
    return ACC.fmt.bytes(value)
  }

  /** @param {unknown} value @returns {string} */
  function formatLabel(value) {
    return value === 'json' ? 'JSON' : 'Markdown'
  }

  /** @param {unknown} value @returns {string[]} host warning lines, never objects */
  function warningList(value) {
    if (!Array.isArray(value)) return []
    return value.map((entry) => String(entry)).filter((entry) => entry.length > 0)
  }

  /**
   * Show a host `{available:false}` block verbatim: the reason and the next
   * step. A response without either field gets the localized fallback so an
   * unavailable capability is never rendered as an empty success.
   * @param {{ data?: unknown, t: Function }} props
   */
  function UnavailableNote(props) {
    const t = props.t
    const data = props.data !== null && typeof props.data === 'object' ? props.data : {}
    const reason = hasText(data.reason) ? data.reason : t('export.unknownReason')
    const hint = hasText(data.hint) ? data.hint : t('export.capabilityHint')
    return h(
      C.Notice,
      { tone: 'warn' },
      h(
        'div',
        { style: STACK_STYLE },
        h('div', null, `${t('export.reasonLabel')}: ${reason}`),
        h('div', null, `${t('export.nextStepLabel')}: ${hint}`),
      ),
    )
  }

  /**
   * The always-visible policy line: a localized read-only statement plus the
   * host's own `policy.note` when the diagnostics response carries one.
   * @param {{ policy?: unknown, t: Function }} props
   */
  function PolicyLine(props) {
    const t = props.t
    const policy = props.policy !== null && typeof props.policy === 'object' ? props.policy : null
    const hostNote = policy !== null && hasText(policy.note) ? policy.note : null
    return h(
      C.Notice,
      { tone: 'info' },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px' } },
          h(C.Icon, { name: 'check', size: 14 }),
          h('span', null, t('export.policyNote')),
        ),
        hostNote === null ? null : h('span', { style: MUTED_SMALL_STYLE }, `${t('export.policySource')}: ${hostNote}`),
      ),
    )
  }

  /**
   * Blob download helper. The anchor is never appended to the document, and
   * the object URL is revoked after the click so repeated downloads do not
   * leak URLs; pending timers are cleared on unmount.
   */
  function useDownload() {
    const timers = useRef([])
    useEffect(
      () => () => {
        for (const timer of timers.current) clearTimeout(timer)
        timers.current = []
      },
      [],
    )
    return useCallback((input) => {
      const blob = new Blob([input.text], { type: input.mime })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = input.filename
      anchor.click()
      const timer = setTimeout(() => URL.revokeObjectURL(url), 1000)
      timers.current.push(timer)
    }, [])
  }

  /**
   * The interactive body. It is mounted only after diagnostics proved the
   * capability available, so every request here has a real host method behind
   * it and no component has to guess why the host said "no".
   * @param {{ t: Function, diagnostics: any }} props
   */
  function ExportBody(props) {
    const t = props.t
    const diagnostics = props.diagnostics
    const formats = Array.isArray(diagnostics.formats) && diagnostics.formats.length > 0 ? diagnostics.formats : FALLBACK_FORMATS
    const limits = diagnostics.limits !== null && typeof diagnostics.limits === 'object' ? diagnostics.limits : {}
    const initialFormat = formats.includes('markdown') ? 'markdown' : String(formats[0])
    const rawDefaultBytes = typeof limits.defaultBytes === 'number' && Number.isFinite(limits.defaultBytes) ? limits.defaultBytes : DEFAULT_MAX_BYTES
    const initialMaxBytes = MAX_BYTES_OPTIONS.includes(rawDefaultBytes) ? rawDefaultBytes : DEFAULT_MAX_BYTES

    const [input, setInput] = useState('')
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState(null)
    const [format, setFormat] = useState(initialFormat)
    const [includeToolResults, setIncludeToolResults] = useState(diagnostics.includeToolResultsDefault !== false)
    const [maxBytes, setMaxBytes] = useState(initialMaxBytes)
    const [result, setResult] = useState(null)
    const [generating, setGenerating] = useState(false)
    const [generateError, setGenerateError] = useState(null)
    const [copyState, setCopyState] = useState('idle')
    const [downloadState, setDownloadState] = useState('idle')
    const controllerRef = useRef(null)
    const download = useDownload()

    useEffect(() => {
      const timer = setTimeout(() => setQuery(input.trim()), SEARCH_DEBOUNCE_MS)
      return () => clearTimeout(timer)
    }, [input])

    const feed = ACC.useAsync((context) => ACC.api('export.sessions', { limit: SESSIONS_LIMIT, query }, context), [query])
    const summary = ACC.useAsync(
      (context) => (selectedId === null ? Promise.resolve(null) : ACC.api('export.summary', { id: selectedId }, context)),
      [selectedId],
    )

    const settingsKey = `${selectedId === null ? '' : selectedId}\u0000${format}\u0000${String(maxBytes)}\u0000${includeToolResults ? '1' : '0'}`
    useEffect(() => {
      setResult(null)
      setGenerateError(null)
      setCopyState('idle')
      setDownloadState('idle')
      if (controllerRef.current !== null) {
        controllerRef.current.abort()
        controllerRef.current = null
      }
      setGenerating(false)
    }, [settingsKey])

    useEffect(
      () => () => {
        if (controllerRef.current !== null) controllerRef.current.abort()
      },
      [],
    )

    useEffect(() => {
      if (copyState === 'idle' && downloadState === 'idle') return undefined
      const timer = setTimeout(() => {
        setCopyState('idle')
        setDownloadState('idle')
      }, 2000)
      return () => clearTimeout(timer)
    }, [copyState, downloadState])

    const generate = useCallback(async () => {
      if (selectedId === null) return
      if (controllerRef.current !== null) controllerRef.current.abort()
      const controller = new AbortController()
      controllerRef.current = controller
      setGenerating(true)
      setGenerateError(null)
      setResult(null)
      setCopyState('idle')
      setDownloadState('idle')
      try {
        const data = await ACC.api(
          'export.session',
          { id: selectedId, format, maxBytes, includeToolResults },
          { signal: controller.signal },
        )
        if (controllerRef.current === controller) setResult(data)
      } catch (error) {
        if (error !== null && error !== undefined && error.name === 'AbortError') return
        if (controllerRef.current === controller) {
          setGenerateError(error === null || error === undefined ? new Error(t('export.generateFailed')) : error)
        }
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = null
          setGenerating(false)
        }
      }
    }, [selectedId, format, maxBytes, includeToolResults, t])

    const copyResult = useCallback(() => {
      const text = result !== null && typeof result.text === 'string' ? result.text : ''
      if (text.length === 0) {
        setCopyState('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => setCopyState('done'), () => setCopyState('failed'))
        return
      }
      setCopyState('failed')
    }, [result])

    const downloadResult = useCallback(() => {
      if (result === null || typeof result.text !== 'string' || result.text.length === 0) {
        setDownloadState('failed')
        return
      }
      try {
        const extension = result.format === 'json' ? 'json' : 'md'
        const sourceId = result.sessionId === undefined || result.sessionId === null ? (selectedId === null ? '' : selectedId) : result.sessionId
        download({
          filename: `session-${String(sourceId).slice(0, 8)}.${extension}`,
          mime: result.format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8',
          text: result.text,
        })
        setDownloadState('done')
      } catch {
        setDownloadState('failed')
      }
    }, [result, selectedId, download])

    const feedData = feed.status === 'ready' && feed.data !== null && typeof feed.data === 'object' ? feed.data : null
    const items = feedData !== null && Array.isArray(feedData.items) ? feedData.items : []
    const total = feedData !== null && typeof feedData.total === 'number' ? feedData.total : items.length
    const summaryData = summary.status === 'ready' && summary.data !== null && typeof summary.data === 'object' ? summary.data : null
    const summaryReady = summaryData !== null && summaryData.available === true
    const resultData = result !== null && typeof result === 'object' ? result : null

    /** One focusable session row; Enter/Space select it through native button semantics. */
    function renderSessionRow(row) {
      const rowData = row !== null && typeof row === 'object' ? row : {}
      const id = rowData.id === undefined || rowData.id === null ? '' : String(rowData.id)
      const active = selectedId === id
      const title = hasText(rowData.title) ? rowData.title : t('export.untitled')
      return h(
        'button',
        {
          key: id.length > 0 ? id : title,
          type: 'button',
          className: `acc-list-item${active ? ' is-selected' : ''}`,
          'aria-pressed': active,
          title: id,
          onClick: () => setSelectedId(id),
          style: { flexDirection: 'column', alignItems: 'stretch', gap: '3px' },
        },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px', minWidth: 0 } },
          h('span', { style: { ...CLAMP_STYLE, flex: '1 1 auto', fontWeight: 600 } }, title),
          rowData.archived === true ? h(C.Badge, { tone: 'warn' }, t('export.archived')) : null,
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px' } },
          h('span', { style: MUTED_SMALL_STYLE }, timeText(rowData.updatedAt)),
          h(
            'span',
            { style: MUTED_SMALL_STYLE },
            t('export.eventCount', { count: typeof rowData.eventCount === 'number' ? rowData.eventCount : '—' }),
          ),
          hasText(rowData.origin) ? h('span', { style: MUTED_SMALL_STYLE }, `${t('export.originLabel')}: ${rowData.origin}`) : null,
        ),
      )
    }

    const pickerCard = h(
      C.Card,
      {
        title: t('export.pickTitle'),
        subtitle: feedData !== null && feedData.available === true
          ? `${t('export.sessionsCount', { shown: items.length, total })}${query.length > 0 ? ` · ${t('export.searchActive', { query })}` : ''}`
          : undefined,
      },
      h(
        'div',
        { className: 'acc-row' },
        h('input', {
          className: 'acc-input acc-grow',
          type: 'search',
          value: input,
          placeholder: t('export.searchPlaceholder'),
          'aria-label': t('export.searchAria'),
          onChange: (event) => setInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Escape') setInput('')
          },
        }),
        input.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setInput('') }, t('export.searchClear')) : null,
      ),
      feed.status === 'loading'
        ? h(C.Loading, { label: t('export.loadingSessions') })
        : feed.status === 'error'
          ? h(C.ErrorBox, { error: feed.error, onRetry: feed.reload, label: t('export.loadFailedSessions') })
          : feedData !== null && feedData.available === false
            ? h(
                'div',
                { style: STACK_STYLE },
                h(UnavailableNote, { data: feedData, t }),
                h('div', { className: 'acc-row' }, h(C.Btn, { onClick: feed.reload, icon: 'retry' }, t('common.retry'))),
              )
            : items.length === 0
              ? h(C.Empty, {
                  title: query.length > 0 ? t('export.emptySearch') : t('export.emptySessions'),
                  hint: query.length > 0 ? t('export.emptySearchHint') : t('export.emptySessionsHint'),
                  action: h(
                    'div',
                    { className: 'acc-row' },
                    query.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setInput('') }, t('export.searchClear')) : null,
                    h(C.Btn, { onClick: feed.reload, icon: 'retry' }, t('common.retry')),
                  ),
                })
              : h('div', { className: 'acc-list', role: 'group', 'aria-label': t('export.sessionsListAria') }, items.map(renderSessionRow)),
    )

    const settingsCard = h(
      C.Card,
      { title: t('export.settingsTitle'), subtitle: t('export.settingsHint') },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-field' },
          h('span', { className: 'acc-label' }, t('export.format')),
          h(
            'div',
            { className: 'acc-tabs', role: 'tablist', 'aria-label': t('export.formatAria') },
            formats.map((entry) => {
              const value = String(entry)
              const active = format === value
              return h(
                'button',
                {
                  key: value,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': active,
                  className: `acc-tab${active ? ' is-active' : ''}`,
                  onClick: () => setFormat(value),
                },
                value === 'json' ? t('export.formatJson') : value === 'markdown' ? t('export.formatMarkdown') : value,
              )
            }),
          ),
        ),
        h(
          'label',
          { className: 'acc-row', style: { cursor: 'pointer', alignItems: 'flex-start' } },
          h('input', { type: 'checkbox', checked: includeToolResults, onChange: (event) => setIncludeToolResults(event.target.checked) }),
          h(
            'span',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('span', null, t('export.includeToolResults')),
            h('span', { style: MUTED_SMALL_STYLE }, t('export.includeToolResultsHint')),
          ),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-export-max-bytes' }, t('export.maxBytes')),
          h(
            'select',
            {
              id: 'acc-export-max-bytes',
              className: 'acc-select',
              value: String(maxBytes),
              'aria-label': t('export.maxBytes'),
              onChange: (event) => setMaxBytes(Number(event.target.value)),
            },
            MAX_BYTES_OPTIONS.map((option) => h('option', { key: String(option), value: String(option) }, limitLabel(option, t))),
          ),
          h('span', { style: MUTED_SMALL_STYLE }, t('export.maxBytesHint')),
        ),
      ),
    )

    const counts = summaryReady && summaryData.counts !== null && typeof summaryData.counts === 'object' ? summaryData.counts : {}
    const estimated = summaryReady && summaryData.estimatedBytes !== null && typeof summaryData.estimatedBytes === 'object' ? summaryData.estimatedBytes : {}
    const summaryWarnings = summaryReady ? warningList(summaryData.warnings) : []
    const summaryBlock = h(
      'div',
      { style: STACK_STYLE },
      h(C.KeyValues, {
        items: [
          { label: t('export.countEvents'), value: numberText(counts.events) },
          { label: t('export.countUser'), value: numberText(counts.userMessages) },
          { label: t('export.countAssistant'), value: numberText(counts.assistantMessages) },
          { label: t('export.countToolCalls'), value: numberText(counts.toolCalls) },
          { label: t('export.countToolResults'), value: numberText(counts.toolResults) },
          { label: t('export.countToolErrors'), value: numberText(counts.toolErrors) },
          { label: t('export.countErrors'), value: numberText(counts.errors) },
        ],
      }),
      h(
        'div',
        { className: 'acc-row' },
        h(C.Badge, { tone: 'neutral' }, `${t('export.estimatedMarkdown')}: ${bytesText(estimated.markdown, t)}`),
        h(C.Badge, { tone: 'neutral' }, `${t('export.estimatedJson')}: ${bytesText(estimated.json, t)}`),
      ),
      summaryWarnings.length === 0 ? null : h(C.Notice, { tone: 'info' }, `${t('export.warnings')}: ${summaryWarnings.join(' · ')}`),
    )

    const resultWarnings = resultData !== null && resultData.available === true ? warningList(resultData.warnings) : []
    const generationBlock = generateError !== null
      ? h(C.ErrorBox, { error: generateError, onRetry: generate, label: t('export.generateFailed') })
      : resultData === null
        ? h(C.Notice, { tone: 'info' }, t('export.generateHint'))
        : resultData.available === false
          ? h(
              'div',
              { style: STACK_STYLE },
              h(UnavailableNote, { data: resultData, t }),
              h('div', { className: 'acc-row' }, h(C.Btn, { onClick: generate, icon: 'retry' }, t('common.retry'))),
            )
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  { label: t('export.resultBytes'), value: bytesText(resultData.bytes, t) },
                  { label: t('export.resultTotalBytes'), value: bytesText(resultData.totalBytes, t) },
                  {
                    label: t('export.truncated'),
                    value: h(
                      C.Badge,
                      { tone: resultData.truncated === true ? 'warn' : 'success' },
                      resultData.truncated === true ? t('export.truncatedYes') : t('export.truncatedNo'),
                    ),
                  },
                  { label: t('export.omittedEvents'), value: numberText(resultData.omittedEvents) },
                  { label: t('export.format'), value: formatLabel(resultData.format) },
                  { label: t('export.generatedAt'), value: dateTimeText(resultData.generatedAt) },
                ],
              }),
              resultData.truncated === true
                ? h(C.Notice, { tone: 'warn' }, t('export.truncatedNotice', { count: numberText(resultData.omittedEvents) }))
                : null,
              resultWarnings.length === 0 ? null : h(C.Notice, { tone: 'info' }, `${t('export.warnings')}: ${resultWarnings.join(' · ')}`),
              h(
                'div',
                { className: 'acc-row' },
                h(C.Btn, { tone: 'primary', onClick: copyResult }, copyState === 'done' ? t('export.copied') : t('export.copy')),
                h(C.Btn, { onClick: downloadResult }, downloadState === 'done' ? t('export.downloaded') : t('export.download')),
                h(
                  'span',
                  { style: MUTED_SMALL_STYLE, 'aria-live': 'polite' },
                  copyState === 'failed' ? t('export.copyFailed') : downloadState === 'failed' ? t('export.downloadFailed') : '',
                ),
              ),
              h(
                'div',
                { style: STACK_STYLE },
                h('span', { className: 'acc-label' }, t('export.preview')),
                typeof resultData.text === 'string' && resultData.text.length > 0
                  ? h(C.Code, { text: resultData.text })
                  : h(C.Empty, { title: t('export.previewEmpty') }),
              ),
            )

    const resultBody = selectedId === null
      ? h(C.Empty, { title: t('export.selectHint'), hint: t('export.selectHintHint') })
      : h(
          'div',
          { style: STACK_STYLE },
          summary.status === 'loading'
            ? h(C.Loading, { label: t('export.summaryLoading') })
            : summary.status === 'error'
              ? h(C.ErrorBox, { error: summary.error, onRetry: summary.reload, label: t('export.summaryFailed') })
              : summaryReady
                ? h('div', { style: STACK_STYLE }, summaryBlock, generationBlock)
                : summaryData !== null && summaryData.available === false
                  ? h(
                      'div',
                      { style: STACK_STYLE },
                      h(UnavailableNote, { data: summaryData, t }),
                      h('div', { className: 'acc-row' }, h(C.Btn, { onClick: summary.reload, icon: 'retry' }, t('common.retry'))),
                    )
                  : null,
        )

    const generateButton = h(
      C.Btn,
      {
        tone: 'primary',
        onClick: generate,
        disabled: selectedId === null || !summaryReady || generating,
        title: selectedId === null ? t('export.selectHint') : !summaryReady ? t('export.summaryLoading') : t('export.generateHint'),
      },
      generating ? t('export.generating') : t('export.generate'),
    )

    return h(
      'div',
      { style: STACK_STYLE },
      pickerCard,
      settingsCard,
      h(C.Card, { title: t('export.resultTitle'), subtitle: t('export.resultHint'), actions: generateButton }, resultBody),
    )
  }

  /**
   * The capability reader. It runs only after the host's module registry
   * proved an `export` module is loaded, so `export.diagnostics` cannot fail
   * merely because an older plugin build never registered the methods.
   * @param {{ t: Function, moduleEntry: any }} props
   */
  function ExportCapability(props) {
    const t = props.t
    const moduleEntry = props.moduleEntry !== null && typeof props.moduleEntry === 'object' ? props.moduleEntry : {}
    const diagnostics = ACC.useAsync((context) => ACC.api('export.diagnostics', {}, context), [])
    const policy = diagnostics.status === 'ready' && diagnostics.data !== null && typeof diagnostics.data === 'object' ? diagnostics.data.policy : null
    const top = h(PolicyLine, { t, policy })

    if (diagnostics.status === 'loading') {
      return h('div', { style: PAGE_STYLE }, top, h(C.Loading, { label: t('export.loading') }))
    }

    if (diagnostics.status === 'error') {
      const failure = diagnostics.error !== null && typeof diagnostics.error === 'object' ? diagnostics.error : {}
      const hostHint = hasText(failure.hint) ? failure.hint : ''
      const errorForBox = {
        code: String(failure.code || failure.name || 'error'),
        message: hasText(failure.message) ? failure.message : t('export.loadFailed'),
        hint: hostHint.length > 0 ? hostHint : t('export.unavailableHint'),
      }
      return h(
        'div',
        { style: PAGE_STYLE },
        top,
        h(C.Notice, { tone: 'warn' }, t('export.errorHint')),
        h(C.ErrorBox, { error: errorForBox, onRetry: diagnostics.reload, label: t('export.loadFailed') }),
      )
    }

    const data = diagnostics.data !== null && typeof diagnostics.data === 'object' ? diagnostics.data : {}
    if (data.available !== true) {
      // The module probe knows why a loaded module is degraded; without it the
      // note falls back to the localized capability hint.
      const shown = { available: false, reason: hasText(data.reason) ? data.reason : moduleEntry.detail, hint: data.hint }
      return h(
        'div',
        { style: PAGE_STYLE },
        top,
        h(
          'div',
          { style: STACK_STYLE },
          h(UnavailableNote, { data: shown, t }),
          h('div', { className: 'acc-row' }, h(C.Btn, { onClick: diagnostics.reload, icon: 'retry' }, t('common.retry'))),
        ),
      )
    }

    return h('div', { style: PAGE_STYLE }, top, h(ExportBody, { t, diagnostics: data }))
  }

  /**
   * Page entry: read the host's module registry first and keep the policy line
   * on screen in every state. A host build without the `export` module gets an
   * explicit unavailable error with the next step instead of a request that
   * could only 404; a host that has the module proceeds to the capability
   * reader. Loading and failure stay distinct states too.
   * @param {{ t: Function }} props
   */
  function ExportPage(props) {
    const t = props.t
    const health = ACC.useAsync((context) => ACC.health(context), [])
    const top = h(PolicyLine, { t, policy: null })

    if (health.status === 'loading') {
      return h('div', { style: PAGE_STYLE }, top, h(C.Loading, { label: t('export.loading') }))
    }

    if (health.status === 'error') {
      return h('div', { style: PAGE_STYLE }, top, h(C.ErrorBox, { error: health.error, onRetry: health.reload, label: t('export.loadFailed') }))
    }

    const healthData = health.data !== null && typeof health.data === 'object' ? health.data : {}
    const modules = Array.isArray(healthData.modules) ? healthData.modules : []
    const moduleEntry = modules.find((entry) => entry !== null && typeof entry === 'object' && entry.id === 'export')

    if (moduleEntry === undefined) {
      const version = hasText(healthData.version) ? healthData.version : t('common.unknown')
      return h(
        'div',
        { style: PAGE_STYLE },
        top,
        h(C.Notice, { tone: 'warn' }, t('export.errorHint')),
        h(C.ErrorBox, {
          error: { code: 'not_found', message: t('export.moduleMissing', { version }), hint: t('export.unavailableHint') },
          onRetry: health.reload,
          label: t('export.loadFailed'),
        }),
      )
    }

    return h(ExportCapability, { t, moduleEntry })
  }

  ACC.registerPage({
    id: 'export',
    titleKey: 'nav.export',
    descriptionKey: 'nav.desc.export',
    icon: 'download',
    order: 110,
    group: 'insight',
    render: (props) => h(ExportPage, props),
  })
})()
