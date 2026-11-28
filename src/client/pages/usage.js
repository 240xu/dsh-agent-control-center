/* Usage page — real token accounting (module D).
 * Six headline cells for the selected local day, a pure-CSS provider/model bar
 * chart for the trend window, the accounting definition, and three explicit
 * states: loading, empty, error (a missing host method is labelled differently
 * from a real failure). Auto-refresh only runs while collection is enabled. */
(function usagePage() {
  const POLL_INTERVAL_MS = 60_000
  const TREND_DAYS = 30

  /* Host theme tokens only: aliases flip with the host's dark theme, so this
   * page never declares its own colours or a dark-mode branch. */
  const TOKENS = {
    text: 'var(--dsw-alias-label-primary, #0f1115)',
    weak: 'var(--dsw-alias-label-secondary, #61666b)',
    faint: 'var(--dsw-alias-label-tertiary, #81858c)',
    border: 'var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
    hover: 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))',
    card: 'var(--dsw-alias-settings-card-fill, #fff)',
    radius: 'var(--dsw-radius-sm, 8px)',
    bar: 'var(--dsw-alias-state-business-primary, #4176e6)',
    barAlt: [
      'var(--dsw-alias-state-success-primary, #22c55e)',
      'var(--dsw-alias-state-warn-primary, #f59e0b)',
      'var(--dsw-alias-state-error-primary, #ec1313)',
    ],
  }

  /** Page root: the host content column already scrolls, so no height/overflow. */
  function pageRoot(children) {
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' } }, children)
  }

  /** @param {unknown} key @returns {string} `MM-DD` for a `YYYY-MM-DD` local day */
  function monthDay(key) {
    const text = String(key ?? '')
    return text.length >= 10 ? text.slice(5) : text
  }

  /** @param {number} share @returns {string} a CSS width percentage */
  function width(share) {
    const value = typeof share === 'number' && Number.isFinite(share) ? share : 0
    return `${Math.max(0, Math.min(1, value)) * 100}%`
  }

  /** @param {number} value @returns {string} */
  function num(value) {
    return ACC.fmt.num(typeof value === 'number' ? value : 0)
  }

  /** @param {{ label: unknown, value: unknown, hint?: unknown, tone?: string }} props */
  function StatCell(props) {
    return h(
      'div',
      { className: 'acc-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '2px' } },
      h('span', { className: 'acc-stat-label' }, props.label),
      h(
        'span',
        { className: 'acc-stat-value', style: props.tone === 'weak' ? { fontSize: '13px', color: TOKENS.weak } : undefined },
        props.value,
      ),
      props.hint ? h('span', { className: 'acc-stat-label', style: { fontSize: '11px' } }, props.hint) : null,
    )
  }

  /**
   * Accessible switch: real `role="switch"` with `aria-checked`, plus a visible
   * state word so the state never depends on colour alone.
   * @param {{ enabled: boolean, busy: boolean, onToggle: Function, t: Function }} props
   */
  function Switch(props) {
    const label = props.busy ? props.t('usage.switchBusy') : props.enabled ? props.t('usage.switchOn') : props.t('usage.switchOff')
    return h(
      'button',
      {
        type: 'button',
        role: 'switch',
        'aria-checked': props.enabled,
        'aria-label': `${props.t('usage.switch')}: ${label}`,
        className: `acc-btn${props.enabled ? ' acc-btn-primary' : ''}`,
        disabled: props.busy,
        onClick: props.onToggle,
      },
      label,
    )
  }

  /**
   * One provider bar with model segments. The row is keyboard focusable and
   * carries a full text equivalent (aria-label + title); the model breakdown is
   * also printed as visible text next to the bar, so the chart is readable
   * without colour, hover, or a pointer device.
   * @param {{ row: any, t: Function }} props
   */
  function TrendRow(props) {
    const row = props.row
    const providerName = row.unknown ? props.t('usage.unknownProvider') : String(row.provider)
    const modelText = row.models
      .map((model) => `${model.unknown ? props.t('usage.unknownProvider') : model.model} ${num(model.totals.totalTokens)} tokens · ${num(model.totals.calls)} ${props.t('usage.calls')}`)
      .join('；')
    const text = props.t('usage.chartAria', {
      provider: providerName,
      tokens: num(row.totals.totalTokens),
      calls: num(row.totals.calls),
      models: modelText.length > 0 ? modelText : props.t('usage.dayEmpty'),
    })
    return h(
      'div',
      {
        role: 'group',
        tabIndex: 0,
        className: 'acc-usage-row',
        'aria-label': text,
        title: text,
        style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '4px 0' },
      },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h(
          'span',
          { style: { flex: '0 0 132px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          providerName,
          row.unknown ? h(C.Badge, { tone: 'warn', title: props.t('usage.unknownTag') }, 'unknown') : null,
        ),
        // The track is the full width; the bar width is the provider's share of
        // the biggest provider, so bars stay comparable across rows.
        h(
          'span',
          {
            'aria-hidden': 'true',
            style: { flex: '1 1 auto', height: '14px', background: TOKENS.hover, borderRadius: TOKENS.radius, overflow: 'hidden', border: `0.5px solid ${TOKENS.border}` },
          },
          h(
            'span',
            { style: { display: 'flex', width: width(row.share), height: '100%', borderRadius: TOKENS.radius, overflow: 'hidden' } },
            row.models.map((model, index) =>
              h('span', {
                key: `${model.model}-${index}`,
                title: `${model.unknown ? props.t('usage.unknownProvider') : model.model}: ${num(model.totals.totalTokens)} tokens · ${num(model.totals.calls)} ${props.t('usage.calls')}`,
                style: {
                  width: width(model.share),
                  height: '100%',
                  background: index === 0 ? TOKENS.bar : TOKENS.barAlt[(index - 1) % TOKENS.barAlt.length],
                },
              }),
            ),
          ),
        ),
        h(
          'span',
          { style: { flex: '0 0 auto', display: 'flex', gap: '6px', alignItems: 'baseline', color: TOKENS.weak } },
          h('strong', { style: { color: TOKENS.text } }, num(row.totals.totalTokens)),
          h('span', null, `tokens · ${num(row.totals.calls)} ${props.t('usage.calls')}`),
        ),
      ),
      h('div', { className: 'acc-muted', style: { fontSize: '11px', paddingLeft: '140px', color: TOKENS.faint } }, modelText),
    )
  }

  /** @param {{ trend: any, t: Function }} props */
  function TrendChart(props) {
    const trend = props.trend || {}
    const rows = Array.isArray(trend.providers) ? trend.providers : []
    const summary = props.t('usage.chartSummary', {
      days: String(trend.days ?? TREND_DAYS),
      tokens: num(trend.totals && trend.totals.totalTokens),
      calls: num(trend.totals && trend.totals.calls),
      providers: String(trend.totalProviders ?? rows.length),
    })
    return h(
      C.Card,
      { title: props.t('usage.trendTitle', { days: String(trend.days ?? TREND_DAYS) }), subtitle: props.t('usage.trendHint') },
      h(
        'div',
        { role: 'img', 'aria-label': summary, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        rows.length === 0
          ? h('div', { style: { color: TOKENS.weak } }, props.t('usage.noTrend'))
          : rows.map((row, index) => h(TrendRow, { key: `${row.provider}-${index}`, row, t: props.t })),
      ),
      h(
        'div',
        { className: 'acc-muted', style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', borderTop: `0.5px solid ${TOKENS.border}`, paddingTop: '6px', color: TOKENS.faint } },
        h('span', null, monthDay(trend.from)),
        h('span', null, props.t('usage.axis', { from: monthDay(trend.from), to: monthDay(trend.to) })),
        h('span', null, monthDay(trend.to)),
      ),
      trend.truncated === true
        ? h(C.Truncated, { truncated: true, label: props.t('usage.truncated', { shown: String(rows.length), total: String(trend.totalProviders ?? rows.length) }) })
        : null,
    )
  }

  /** @param {{ day: any, t: Function }} props */
  function DayTable(props) {
    const day = props.day || {}
    const rows = []
    for (const provider of Array.isArray(day.providers) ? day.providers : []) {
      for (const model of Array.isArray(provider.models) ? provider.models : []) {
        rows.push({
          key: `${provider.provider}/${model.model}`,
          provider: provider.unknown ? props.t('usage.unknownProvider') : provider.provider,
          model: model.unknown ? props.t('usage.unknownProvider') : model.model,
          tokens: model.totals.totalTokens,
          calls: model.totals.calls,
        })
      }
    }
    return h(
      C.Card,
      { title: props.t('usage.dayBreakdown', { date: day.date ?? '' }) },
      h(C.Table, {
        columns: [
          { key: 'provider', label: props.t('usage.provider') },
          { key: 'model', label: props.t('usage.model') },
          { key: 'tokens', label: props.t('usage.tokens'), align: 'right', render: (row) => num(row.tokens) },
          { key: 'calls', label: props.t('usage.calls'), align: 'right', render: (row) => num(row.calls) },
        ],
        rows,
        rowKey: 'key',
        empty: h('div', { style: { color: TOKENS.weak } }, props.t('usage.dayEmpty')),
      }),
    )
  }

  /** @param {{ data: any, t: Function }} props */
  function Caliber(props) {
    const data = props.data
    const calibration = data.calibration || {}
    const days = String(data.retentionDays ?? calibration.retentionDays ?? '')
    const timezone = String(calibration.timezone ?? 'local')
    return h(
      C.Card,
      { title: props.t('usage.caliberTitle') },
      h('ul', { style: { margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '4px' } }, [
        h('li', { key: 'total' }, props.t('usage.caliberTotal')),
        h('li', { key: 'input' }, props.t('usage.caliberBilledInput')),
        h('li', { key: 'calls' }, props.t('usage.caliberCalls')),
        h('li', { key: 'day' }, props.t('usage.caliberDay', { timezone })),
        h('li', { key: 'unknown' }, props.t('usage.caliberUnknown')),
        h('li', { key: 'reasoning' }, props.t('usage.caliberReasoning')),
        h('li', { key: 'deleted' }, props.t('usage.caliberDeleted')),
        h('li', { key: 'cost' }, props.t('usage.caliberCost')),
        h('li', { key: 'retention' }, props.t('usage.caliberRetention', { days })),
      ]),
    )
  }

  /**
   * Load one overview and expose reload(force). Reads use the plugin transport
   * only; the request is aborted on unmount or when the date changes.
   * @param {{ date: string, enabled: boolean }} query
   */
  function useOverview(query) {
    const [state, setState] = useState({ status: 'loading' })
    const [nonce, setNonce] = useState(0)
    const forceRef = useRef(false)
    const queryRef = useRef(query)
    queryRef.current = query
    useEffect(() => {
      const controller = new AbortController()
      let alive = true
      const force = forceRef.current
      forceRef.current = false
      setState((previous) => (previous.status === 'ready' ? { ...previous, refreshing: true } : { status: 'loading' }))
      const current = queryRef.current
      const params = { days: TREND_DAYS }
      if (current.date.length > 0) params.date = current.date
      if (force) params.refresh = true
      ACC.api('usage.overview', params, { signal: controller.signal }).then(
        (data) => {
          if (alive) setState({ status: 'ready', data, refreshing: false })
        },
        (error) => {
          if (!alive || (error && error.name === 'AbortError')) return
          setState({ status: 'error', error })
        },
      )
      return () => {
        alive = false
        controller.abort()
      }
    }, [nonce, query.date, query.enabled])
    return {
      ...state,
      reload: useCallback((force = false) => {
        if (force) forceRef.current = true
        setNonce((value) => value + 1)
      }, []),
    }
  }

  /** @param {{ t: Function }} props */
  function UsagePage(props) {
    const t = props.t
    const [date, setDate] = useState('')
    const [switching, setSwitching] = useState(false)
    const state = useOverview({ date, enabled: true })
    const data = state.status === 'ready' ? state.data : null
    const enabled = data === null ? true : data.enabled !== false
    const reloadRef = useRef(state.reload)
    reloadRef.current = state.reload

    // Auto-refresh only while collection is enabled (spec D2-4 / acceptance 5).
    useEffect(() => {
      if (!enabled) return undefined
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden === true) return
        reloadRef.current(false)
      }, POLL_INTERVAL_MS)
      return () => clearInterval(timer)
    }, [enabled])

    if (state.status === 'loading') return h(C.Loading, { label: t('usage.loading') })
    if (state.status === 'error') {
      const error = state.error || {}
      const missing = ['not_found', 'not_supported', 'not_ready', 'protocol'].includes(String(error.code ?? ''))
      return pageRoot([
        h(C.ErrorBox, { error, onRetry: () => state.reload(false), label: missing ? t('usage.hostMissing') : t('usage.failed') }),
        h(C.Notice, { tone: missing ? 'info' : 'warn' }, missing ? t('usage.hostMissingHint') : t('usage.failedHint')),
      ])
    }

    const overview = state.data || {}
    const day = overview.day || {}
    const totals = day.totals || {}
    const source = overview.source || {}
    const availableDays = Array.isArray(overview.availableDays) ? overview.availableDays : []
    const today = overview.today && overview.today.date ? overview.today.date : ''
    const options = []
    if (today.length > 0) options.push({ value: today, label: t('usage.today') })
    for (const key of availableDays) if (key !== today) options.push({ value: key, label: monthDay(key) })
    const selected = date.length > 0 ? date : today
    const updatedAt = overview.updatedAt ? ACC.fmt.dateTime(overview.updatedAt) : t('usage.never')
    const empty = day.hasData !== true && Array.isArray(overview.trend && overview.trend.providers) && overview.trend.providers.length === 0

    const toggle = async () => {
      setSwitching(true)
      try {
        await ACC.api('usage.setEnabled', { enabled: !enabled })
        state.reload(true)
      } catch (error) {
        setSwitching(false)
        return
      }
      setSwitching(false)
    }

    return pageRoot([
      h(
        C.Card,
        {
          title: t('usage.title'),
          subtitle: t('usage.description'),
          actions: h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', { style: { fontSize: '11px', color: TOKENS.weak } }, t('usage.updatedAt', { time: updatedAt })),
            h(
              C.Btn,
              { onClick: () => state.reload(true), disabled: state.refreshing === true || switching, title: t('usage.refresh') },
              state.refreshing === true ? t('usage.refreshing') : t('usage.refresh'),
            ),
          ),
        },
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between' } },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' } },
            h('span', { style: { color: TOKENS.weak } }, t('usage.dateLabel')),
            h(
              'select',
              {
                className: 'acc-select',
                value: selected,
                'aria-label': t('usage.dateLabel'),
                onChange: (event) => setDate(event.target.value === today ? '' : event.target.value),
              },
              options.map((option) => h('option', { key: option.value, value: option.value }, `${option.label} ${monthDay(option.value)}`)),
            ),
          ),
          h(
            'div',
            { className: 'acc-row' },
            h('span', { style: { fontSize: '12px', color: TOKENS.weak } }, t('usage.switch')),
            h(Switch, { enabled, busy: switching, onToggle: toggle, t }),
          ),
        ),
        h('p', { style: { margin: 0, fontSize: '11px', color: TOKENS.faint } }, t('usage.switchHint')),
        enabled ? null : h(C.Notice, { tone: 'warn' }, `${t('usage.disabledTitle')} — ${t('usage.disabledHint')}`),
        source.historyReplay === false
          ? h(
              C.Notice,
              { tone: 'warn' },
              h('div', null, t('usage.since', { since: source.since ? ACC.fmt.dateTime(source.since) : t('usage.never') })),
              h('div', null, t('usage.sinceReason', { reason: String(source.sinceReason || t('usage.replayUnavailable')) })),
            )
          : null,
      ),

      empty
        ? h(C.Empty, {
            title: t('usage.empty'),
            hint:
              source.historyReplay === false && source.since
                ? `${t('usage.emptyHint')} ${t('usage.emptySince', { since: ACC.fmt.dateTime(source.since) })}`
                : t('usage.emptyHint'),
            action: h(C.Btn, { onClick: () => state.reload(true) }, t('usage.refresh')),
          })
        : h(
            'div',
            { className: 'acc-stat-grid' },
            h(StatCell, { label: t('usage.statTotal'), value: num(totals.totalTokens) }),
            h(StatCell, {
              label: t('usage.statInput'),
              value: num(totals.billedInputTokens),
              hint: t('usage.inputHint', {
                uncached: num(totals.uncachedInputTokens),
                read: num(totals.cacheReadTokens),
                write: num(totals.cacheWriteTokens),
              }),
            }),
            h(StatCell, { label: t('usage.statOutput'), value: num(totals.outputTokens), hint: `${t('usage.caliberReasoning')}` }),
            h(StatCell, { label: t('usage.statCacheRead'), value: num(totals.cacheReadTokens) }),
            h(StatCell, { label: t('usage.statCacheWrite'), value: num(totals.cacheWriteTokens) }),
            h(StatCell, { label: t('usage.statCalls'), value: num(totals.calls), hint: t('usage.callsHint') }),
          ),

      empty ? null : h(TrendChart, { trend: overview.trend, t }),
      empty ? null : h(DayTable, { day, t }),
      h(Caliber, { data: overview, t }),
    ])
  }

  ACC.registerPage({
    id: 'usage',
    titleKey: 'nav.usage',
    order: 50,
    render: (props) => h(UsagePage, props),
  })
})()
