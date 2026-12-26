/* Usage page — real token accounting (module D).
 *
 * One control row, one headline card and three collapsed sections:
 *   controls (date stepper + collection switch) → compact status line → the
 *   headline card (spend, tokens, calls, cache hit, four buckets, footnote) →
 *   a subscription-quota card only when sources exist → collapsed
 *   "Trend and models", "Usage records" and "Advanced" disclosures.
 *
 * Rules that stay visible in the UI:
 *   - A day without records says "该日没有用量记录" and shows em dashes, never
 *     fabricated zeroes; cost without a price shows "—", never a wrong amount.
 *   - Auto-refresh runs only while collection is enabled and the tab is visible.
 *   - Colours are host alias tokens only; there is no dark-mode branch here. */
(function usagePage() {
  const POLL_INTERVAL_MS = 60_000
  const PENDING_POLL_INTERVAL_MS = 2_000
  const TREND_DAYS = 30
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }

  /* Host theme tokens only: aliases flip with the host's dark theme, so this
   * page never declares its own colours or a dark-mode branch. */
  const TOKENS = {
    text: 'var(--dsw-alias-label-primary, #0f1115)',
    weak: 'var(--dsw-alias-label-secondary, #61666b)',
    faint: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))',
    border: 'var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
    hover: 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))',
    bar: 'var(--dsw-alias-state-business-primary, #4176e6)',
    barAlt: [
      'var(--dsw-alias-state-success-primary, #22c55e)',
      'var(--dsw-alias-state-warn-primary, #f59e0b)',
      'var(--dsw-alias-state-error-primary, #ec1313)',
    ],
  }

  /* ------------------------------------------------------------------------ */
  /* Formatting helpers                                                       */
  /* ------------------------------------------------------------------------ */

  /** @param {number} value @returns {string} */
  function num(value) {
    return ACC.fmt.num(typeof value === 'number' ? value : 0)
  }

  /** @param {unknown} key @returns {string} `MM-DD` for a `YYYY-MM-DD` local day */
  function monthDay(key) {
    const text = String(key ?? '')
    return text.length >= 10 ? text.slice(5) : text
  }

  /** @param {unknown} value @returns {string} */
  function dateTime(value) {
    const text = ACC.fmt.dateTime(value)
    return text === '未知' ? '—' : text
  }

  /** Human duration for a window or a countdown, in the active locale's units. */
  function span(seconds, t) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
    const day = Math.floor(seconds / 86400)
    const hour = Math.floor((seconds % 86400) / 3600)
    const minute = Math.floor((seconds % 3600) / 60)
    const unit = (key, value) => `${value}${t(key)}`
    if (day > 0) return hour > 0 ? `${unit('usage.unitDay', day)} ${unit('usage.unitHour', hour)}` : unit('usage.unitDay', day)
    if (hour > 0) return minute > 0 ? `${unit('usage.unitHour', hour)} ${unit('usage.unitMinute', minute)}` : unit('usage.unitHour', hour)
    return unit('usage.unitMinute', Math.max(1, minute))
  }

  /* ------------------------------------------------------------------------ */
  /* Cache helpers                                                            */
  /* ------------------------------------------------------------------------ */

  /**
   * Cache reads as a share of billed input, over the routes that report cache
   * activity. The server sends both scopes; prefer the cache-capable one and
   * fall back to raw totals when a host predates `day.cache`.
   * @param {Record<string, any>} cache
   * @param {Record<string, any>} totals
   */
  function hitShare(cache, totals) {
    if (cache !== null && cache !== undefined && typeof cache === 'object') {
      const rate = cache.hitRate
      return typeof rate === 'number' && Number.isFinite(rate) ? rate * 100 : null
    }
    const billed = Number(totals?.billedInputTokens ?? 0)
    if (!(billed > 0)) return null
    return (Number(totals?.cacheReadTokens ?? 0) / billed) * 100
  }

  /** @returns {string} one decimal, or an em dash when there is nothing to divide */
  function hitRate(cache, totals) {
    const share = hitShare(cache, totals)
    return share === null ? '—' : `${share.toFixed(1)}%`
  }

  /**
   * One line saying what the headline hit rate covers when a route has no cache
   * accounting: a route with no cache fields is not a 0% hit rate.
   * @param {Record<string, any> | null} cache
   * @param {Function} t
   * @returns {string}
   */
  function cacheScopeNote(cache, t) {
    if (cache === null || cache === undefined || typeof cache !== 'object') return ''
    const excluded = Number(cache.excludedRoutes ?? 0)
    if (!(excluded > 0)) return ''
    return t('usage.cacheScope', { count: String(excluded), input: ACC.fmt.tokens(Number(cache.excludedInput ?? 0)) })
  }

  /* ------------------------------------------------------------------------ */
  /* Price / peak helpers                                                     */
  /* ------------------------------------------------------------------------ */

  /**
   * Label for the resolved price source, so cost is never shown without saying
   * which table produced it.
   * @param {{ source?: string, builtinAsOf?: string, tablePath?: string | null } | undefined} prices
   * @param {Function} t
   * @param {number} configured
   * @returns {string}
   */
  function priceSourceLabel(prices, t, configured) {
    const source = prices?.source ?? (configured > 0 ? 'config' : 'none')
    if (source === 'none') return t('usage.priceSourceNone')
    if (source === 'config') return t('usage.priceSourceConfig')
    if (source === 'table') return t('usage.priceSourceTable')
    if (source === 'builtin') return t('usage.priceSourceBuiltin', { asOf: String(prices?.builtinAsOf || '') })
    return t('usage.priceSourceMixed')
  }

  /**
   * "Peak now, next change at 14:30" plus the off-peak note and holiday caveat.
   * @param {{ state?: string, nextChangeAt?: string | null, offPeakRatio?: number, holidaysConfigured?: boolean } | undefined} peak
   * @param {Function} t
   * @returns {string}
   */
  function peakLabel(peak, t) {
    if (peak === undefined || peak === null) return ''
    const state = peak.state === 'peak' ? t('usage.peakOn') : t('usage.peakOff')
    const ratio = Number(peak.offPeakRatio ?? 0.5) * 100
    const detail = peak.state === 'peak' ? t('usage.peakPeakDetail') : t('usage.peakOffDetail', { ratio: String(Math.round(ratio)) })
    const next = peak.nextChangeAt ? t('usage.peakNext', { time: dateTime(peak.nextChangeAt) }) : ''
    const unconfigured = peak.holidaysConfigured === false ? t('usage.peakNoHolidays') : ''
    return [state, detail, next, unconfigured].filter((part) => part.length > 0).join(' · ')
  }

  /* ------------------------------------------------------------------------ */
  /* Shared metric                                                             */
  /* ------------------------------------------------------------------------ */

  /**
   * One compact metric. The hero number carries the weight; secondary numbers
   * share one smaller size so the row reads as a hierarchy, not four cards.
   * @param {{ label: string, value: string, hero?: boolean, bar?: number | null, title?: string, hint?: string }} props
   */
  function Metric(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }, title: props.title },
      h('span', { className: 'acc-stat-label' }, props.label),
      h(
        'span',
        {
          className: 'acc-stat-value',
          style: props.hero === true ? { fontSize: 20, lineHeight: '28px' } : { fontSize: 14, lineHeight: '22px' },
        },
        props.extra === undefined || props.extra === null
          ? props.value
          : h('span', { className: 'acc-row', style: { gap: '6px', alignItems: 'baseline' } }, props.value, props.extra),
      ),
      typeof props.bar === 'number'
        ? h(
            'div',
            { style: { height: '3px', borderRadius: '2px', background: TOKENS.hover, overflow: 'hidden', marginTop: '2px' } },
            h('div', { style: { height: '100%', width: `${Math.max(0, Math.min(100, props.bar))}%`, background: TOKENS.bar } }),
          )
        : null,
      typeof props.hint === 'string' && props.hint.length > 0
        ? h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.faint } }, props.hint)
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Controls                                                                  */
  /* ------------------------------------------------------------------------ */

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
        tabIndex: props.busy ? -1 : 0,
        'aria-checked': props.enabled,
        'aria-label': `${props.t('usage.switch')}: ${label}`,
        title: props.t('usage.switchHint'),
        className: `acc-btn acc-switch${props.enabled ? ' acc-btn-primary' : ''}`,
        disabled: props.busy,
        onClick: props.onToggle,
      },
      label,
    )
  }

  /**
   * Compact day picker: `‹ date ›` with a select grouped by month, plus a
   * "today" shortcut when another day is selected. The list can hold one entry
   * per recorded day, so grouping keeps the dropdown usable.
   * @param {{ dates: string[], today: string, selected: string, onPick: Function, t: Function }} props
   */
  function DatePicker(props) {
    const dates = props.dates
    const selectedIndex = dates.indexOf(props.selected)
    const previous = selectedIndex > 0 ? dates[selectedIndex - 1] : null
    const next = selectedIndex >= 0 && selectedIndex < dates.length - 1 ? dates[selectedIndex + 1] : null
    const byMonth = new Map()
    for (const key of dates) {
      const month = key.slice(0, 7)
      if (!byMonth.has(month)) byMonth.set(month, [])
      byMonth.get(month).push(key)
    }
    return h(
      'div',
      { className: 'acc-row', style: { gap: '4px' } },
      h(
        C.Btn,
        {
          tone: 'ghost',
          disabled: previous === null,
          onClick: () => props.onPick(previous),
          title: previous ? monthDay(previous) : props.t('usage.dateEdge'),
          ariaLabel: props.t('usage.datePrev'),
        },
        '‹',
      ),
      h(
        'select',
        {
          className: 'acc-select',
          value: props.selected,
          'aria-label': props.t('usage.dateLabel'),
          title: props.t('usage.dateHint'),
          onChange: (event) => props.onPick(event.target.value),
        },
        [...byMonth.entries()].map(([month, keys]) =>
          h(
            'optgroup',
            { key: month, label: month },
            keys.map((key) =>
              h('option', { key, value: key }, key === props.today ? `${props.t('usage.today')} · ${key.slice(5)}` : key.slice(5)),
            ),
          ),
        ),
      ),
      h(
        C.Btn,
        {
          tone: 'ghost',
          disabled: next === null,
          onClick: () => props.onPick(next),
          title: next ? monthDay(next) : props.t('usage.dateEdge'),
          ariaLabel: props.t('usage.dateNext'),
        },
        '›',
      ),
      props.selected === props.today
        ? null
        : h(C.Btn, { tone: 'ghost', onClick: () => props.onPick(props.today), title: props.today }, props.t('usage.dateToday')),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Quota                                                                     */
  /* ------------------------------------------------------------------------ */

  /** Balance text: money keeps its currency symbol, credits stay unitless. */
  function amountText(balance, t) {
    const amount = typeof balance?.amount === 'number' && Number.isFinite(balance.amount) ? balance.amount : null
    if (amount === null) return t('usage.quotaBalanceUnknown')
    if (balance.currency === 'credits') return `${num(amount)} ${t('usage.quotaCredits')}`
    const currency = typeof balance.currency === 'string' && balance.currency.length > 0 ? balance.currency : 'USD'
    const used = typeof balance.used === 'number' && typeof balance.limit === 'number'
      ? ` · ${t('usage.quotaBalanceUsed', { used: num(balance.used), limit: num(balance.limit) })}`
      : ''
    return `${ACC.fmt.money(amount, currency)}${used}`
  }

  /** Window name: known keys are localized, dynamic keys get a localized shape, and a CJK server label never leaks into English. */
  function windowLabel(window, t) {
    const known = [
      'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet',
      'primary', 'secondary', 'weekly', 'rolling', 'monthly', 'plan',
      'premium_interactions', 'chat', 'code', 'key_limit', 'free_daily',
      'budget', 'key_quota', 'daily',
    ]
    const key = String(window?.key || '')
    if (known.includes(key)) return t(`usage.quotaWindow.${key}`)
    if (key.startsWith('model:')) return t('usage.quotaWindowModel', { name: key.slice(6) })
    if (key.startsWith('gemini:')) return t('usage.quotaWindowGemini', { name: key.slice(7) })
    if (key.startsWith('window:')) return t('usage.quotaWindowNamed', { name: key.slice(7) })
    if (key.startsWith('rate:')) return t('usage.quotaWindowNamed', { name: key.slice(5) })
    const label = String(window?.label || '')
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(label)) return t('usage.quotaWindowGeneric')
    return label
  }

  /** @param {{ key?: string }} window @returns {number | null} remaining share, 0..100 */
  function windowRemaining(window) {
    const used = typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent) ? window.usedPercent : null
    if (used !== null) return Math.max(0, Math.min(100, 100 - used))
    const limit = Number(window?.limit)
    const remaining = Number(window?.remaining)
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
      return Math.max(0, Math.min(100, (remaining / limit) * 100))
    }
    return null
  }

  const QUOTA_STATUSES = ['unauthenticated', 'rate_limited', 'not_found', 'provider_error', 'request_failed', 'invalid_response', 'invalid_credentials', 'unreachable']

  /** @param {unknown} status @param {Function} t @returns {string} */
  function quotaStatusLabel(status, t) {
    const key = String(status || '')
    return QUOTA_STATUSES.includes(key) ? t(`usage.quotaStatus.${key}`) : t('usage.quotaStatusUnknown')
  }

  /**
   * One compact summary for a provider row: balance or the remaining share of
   * each window. An unhealthy provider shows "—" beside its status badge.
   * @param {Record<string, any>} provider
   * @param {Function} t
   * @returns {string}
   */
  function quotaSummary(provider, t) {
    if (provider?.status !== 'ok') return '—'
    const parts = []
    if (provider.balance) parts.push(amountText(provider.balance, t))
    const windows = Array.isArray(provider.windows) ? provider.windows : []
    for (const window of windows) {
      const remaining = windowRemaining(window)
      if (remaining === null) continue
      const rounded = Math.round(remaining * 10) / 10
      parts.push(`${windowLabel(window, t)} ${t('usage.quotaRemainingPct', { percent: String(rounded) })}`)
    }
    return parts.length > 0 ? parts.join(' · ') : '—'
  }

  /**
   * One subscription window: name, bar, percent and reset countdown.
   * @param {{ window: Record<string, any>, t: Function }} props
   */
  function QuotaWindow(props) {
    const t = props.t
    const window = props.window
    const used = typeof window.usedPercent === 'number' ? window.usedPercent : null
    const percentText = used === null ? '—' : `${used}%`
    const reset = typeof window.resetsInSeconds === 'number'
      ? t('usage.quotaResetsIn', { span: span(window.resetsInSeconds, t) || String(window.resetsInSeconds) })
      : (window.resetAt ? t('usage.quotaResetsAt', { time: dateTime(window.resetAt) }) : null)
    const amounts = window.limit === null || window.limit === undefined
      ? null
      : t('usage.quotaAmounts', { used: num(window.used), limit: num(window.limit), remaining: num(window.remaining) })
    const tone = used !== null && used >= 90 ? TOKENS.barAlt[2] : used !== null && used >= 70 ? TOKENS.barAlt[1] : TOKENS.bar
    return h(
      'div',
      { className: 'acc-quota-window', style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'baseline' } },
        h(
          'span',
          { style: { fontSize: 12, color: TOKENS.text } },
          window.windowSeconds ? `${windowLabel(window, t)} · ${span(window.windowSeconds, t)}` : windowLabel(window, t),
        ),
        h('span', { style: { fontSize: 12, color: used !== null && used >= 70 ? TOKENS.barAlt[1] : TOKENS.weak } }, percentText),
      ),
      h(
        'div',
        { style: { height: '4px', borderRadius: '2px', background: TOKENS.border, overflow: 'hidden' } },
        h('div', {
          style: {
            width: `${Math.min(100, Math.max(0, used === null ? 0 : used))}%`,
            height: '100%',
            borderRadius: '2px',
            background: `color-mix(in srgb, ${tone} 82%, transparent)`,
          },
        }),
      ),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('span', { style: { fontSize: 11, color: TOKENS.faint } }, [amounts, reset].filter(Boolean).join(' · ') || null),
      ),
    )
  }

  /**
   * The OpenDesign account session: sign-in state, the device-authorization
   * ticket and the sign-out action, kept in one place so the provider row and the
   * sign-in card cannot disagree about whether an account is connected.
   * @param {{ t: Function, onDone?: Function }} props
   */
  function useOpenDesignSession(props) {
    const t = props.t
    const enabled = props.enabled !== false
    const [nonce, setNonce] = ACC.useState(0)
    const [ticket, setTicket] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)
    const [error, setError] = ACC.useState(null)
    const [left, setLeft] = ACC.useState(0)
    const status = ACC.useAsync((context) => {
      if (!enabled) return null
      return ACC.api('quota.opendesign.status', {}, context)
    }, [nonce, enabled])

    // Poll only while a ticket is open and the code still has time on it.
    ACC.useEffect(() => {
      if (ticket === null) return undefined
      let alive = true
      const timer = setInterval(() => {
        if (!alive) return
        ACC.api('quota.opendesign.poll', { deviceId: ticket.deviceId })
          .then((answer) => {
            if (!alive) return
            if (answer?.state === 'authorized') {
              setTicket(null)
              setBusy(false)
              setError(null)
              setNonce((value) => value + 1)
              if (typeof props.onDone === 'function') props.onDone()
              return
            }
            setLeft(Number(answer?.expiresInSeconds ?? 0))
          })
          .catch((reason) => {
            if (!alive) return
            setTicket(null)
            setBusy(false)
            setError(reason)
            setNonce((value) => value + 1)
          })
      }, Math.max(1, Number(ticket.intervalSeconds || 2)) * 1000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [ticket])

    const start = ACC.useCallback(() => {
      setBusy(true)
      setError(null)
      ACC.api('quota.opendesign.start', {})
        .then((answer) => {
          if (typeof answer?.deviceId !== 'string' || answer.deviceId.length === 0) {
            throw new Error(t('usage.odStartIncomplete'))
          }
          setTicket({
            deviceId: answer.deviceId,
            userCode: String(answer.userCode || ''),
            activationUrl: String(answer.activationUrl || ''),
            intervalSeconds: Number(answer.intervalSeconds || 2),
          })
          setLeft(Number(answer.expiresInSeconds ?? 0))
          if (typeof window !== 'undefined' && typeof answer.activationUrl === 'string' && answer.activationUrl.length > 0) {
            window.open(answer.activationUrl, '_blank', 'noopener,noreferrer')
          }
        })
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }, [])

    const signOut = ACC.useCallback(() => {
      setBusy(true)
      ACC.api('quota.opendesign.signOut', {})
        .then(() => {
          setError(null)
          setNonce((value) => value + 1)
          if (typeof props.onDone === 'function') props.onDone()
        })
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }, [])

    const state = enabled && status.status === 'ready' && status.data !== null && typeof status.data === 'object' ? status.data : {}
    return {
      status,
      state,
      signedIn: state.signedIn === true,
      busy,
      error,
      ticket,
      left,
      start,
      signOut,
      setTicket,
    }
  }

  /** @param {{ flavor?: unknown }} provider @returns {boolean} */
  function openDesignProvider(provider) {
    return String(provider?.flavor ?? '').startsWith('opendesign')
  }

  /** @param {Record<string, any> | null} data @returns {boolean} */
  function openDesignRelevantOf(data) {
    const skipped = data !== null && data !== undefined && Array.isArray(data.detection?.skipped) ? data.detection.skipped : []
    if (skipped.some((entry) => /OpenDesign|VELA_CONTROL_KEY|Vela/i.test(String(entry?.reason ?? '')))) return true
    const providers = data !== null && data !== undefined && Array.isArray(data.providers) ? data.providers : []
    return providers.some((entry) => openDesignProvider(entry))
  }

  /**
   * OpenDesign sign-in card: the device-authorization flow, run by this plugin
   * instead of the OD CLI. One browser jump, then a poll; the key is stored by
   * the host's credential service, never shown here.
   * @param {{ t: Function, relevant?: boolean, session: ReturnType<typeof useOpenDesignSession> }} props
   */
  function OpenDesignSignIn(props) {
    const t = props.t
    const relevant = props.relevant === true
    const session = props.session
    const { ticket, busy, error, left, start, setTicket } = session
    if (session.status.status === 'loading' || session.status.status === 'error') return null
    if (session.signedIn || !relevant) return null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: `0.5px solid ${TOKENS.border}` } },
      h('strong', { style: { fontSize: 13, color: TOKENS.text } }, t('usage.odTitle')),
      h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.odSignedOutHint')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        ticket === null
          ? h(
              'div',
              { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
              h(C.Btn, { tone: 'primary', disabled: busy, onClick: start }, busy ? t('usage.odStarting') : t('usage.odSignIn')),
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h(C.Notice, { tone: 'info' }, t('usage.odAwaitingOpen')),
              h(
                'div',
                { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                h('strong', { className: 'acc-mono', style: { fontSize: 13, letterSpacing: '.08em' } }, ticket.userCode),
                h(C.Btn, {
                  tone: 'ghost',
                  onClick: () => {
                    if (typeof window !== 'undefined') window.open(ticket.activationUrl, '_blank', 'noopener,noreferrer')
                  },
                }, t('usage.odReopen')),
                h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.odCountdown', { seconds: String(Math.max(0, left)) })),
                h(C.Btn, { tone: 'ghost', onClick: () => setTicket(null) }, t('usage.odCancel')),
              ),
              h(
                'div',
                {
                  className: 'acc-mono',
                  title: ticket.activationUrl,
                  style: {
                    display: 'block',
                    width: '100%',
                    fontSize: 11,
                    color: TOKENS.weak,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    lineHeight: '16px',
                  },
                },
                ticket.activationUrl,
              ),
            ),
        error !== null ? h(C.ErrorBox, { error, label: t('usage.odFailed') }) : null,
        h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.odScopeNote')),
      ),
    )
  }

  const DETECT_REASON_KEYS = [
    [/OpenDesign|VELA_CONTROL_KEY|Vela/i, 'usage.detectReasonOpenDesign'],
    [/未登录|unauthorized|not authenticated|sign in/i, 'usage.detectReasonNotSignedIn'],
    [/未启用|not enabled/i, 'usage.detectReasonNotEnabled'],
    [/apiKeyEnv|凭据|credential/i, 'usage.detectReasonNoCredential'],
  ]

  /** Map a host detection reason to one short localized phrase. */
  function detectReasonText(reason, t) {
    const text = String(reason ?? '')
    for (const [pattern, key] of DETECT_REASON_KEYS) {
      if (pattern.test(text)) return t(key)
    }
    return t('usage.detectReasonGeneric')
  }

  /**
   * Auto-detection summary: counts plus a bounded, localized list of skipped
   * endpoints. Shown only inside expanded areas, never raw on first paint.
   * @param {{ detection: Record<string, any>, t: Function }} props
   */
  function DetectionSummary(props) {
    const detection = props.detection || {}
    if (detection.enabled !== true) return null
    const found = Number(detection.detected ?? 0)
    const skipped = Array.isArray(detection.skipped) ? detection.skipped : []
    const shown = skipped.slice(0, 6)
    const more = skipped.length - shown.length
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 11, color: TOKENS.faint } },
      h('span', null, props.t('usage.quotaDetectedLine', { count: String(found), skipped: String(skipped.length) })),
      ...shown.map((entry, index) =>
        h('span', { key: `detect-${index}` }, props.t('usage.detectionEntry', { name: String(entry?.name ?? '—'), reason: detectReasonText(entry?.reason, props.t) })),
      ),
      more > 0 ? h('span', null, props.t('usage.detectionMore', { count: String(more) })) : null,
    )
  }

  /** Expanded quota details: full windows, balance, detection, sign-in and refresh. */
  function QuotaDetails(props) {
    const { data, t, onRefresh, openDesignRelevant } = props
    const od = useOpenDesignSession({ t, onDone: onRefresh, enabled: openDesignRelevant === true })
    const providers = Array.isArray(data.providers) ? data.providers : []
    const showOpenDesign = openDesignRelevant === true && od.status.status === 'ready'
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.quotaFootnote', { seconds: String(data.cacheSeconds || 300) })),
        h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: onRefresh, ariaLabel: t('usage.quotaRefresh') }, t('usage.quotaRefresh')),
      ),
      ...providers.map((provider, index) =>
        h(
          'div',
          {
            key: String(provider.id || index),
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              ...(index === 0 ? {} : { borderTop: `0.5px solid ${TOKENS.border}`, paddingTop: '8px' }),
            },
          },
          h(
            'div',
            { className: 'acc-row', style: { gap: '6px' } },
            h('strong', { style: { fontSize: 13, color: TOKENS.text } }, String(provider.label || provider.id || '—')),
            provider.plan ? h(C.Badge, { tone: 'neutral' }, String(provider.plan)) : null,
            provider.kind === 'balance' ? h(C.Badge, { tone: 'neutral' }, t('usage.quotaKindBalance')) : null,
            provider.status === 'ok' ? null : h(C.Badge, { tone: 'warn' }, quotaStatusLabel(provider.status, t)),
          ),
          provider.status === 'ok'
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                provider.balance
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                      h(
                        'div',
                        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'baseline', gap: '8px' } },
                        h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.quotaBalance')),
                        h('strong', { style: { fontSize: 13, color: TOKENS.text } }, amountText(provider.balance, t)),
                      ),
                      typeof provider.balance.expiresAt === 'number' && provider.balance.expiresAt > 0
                        ? h(
                            'span',
                            { style: { fontSize: 11, color: TOKENS.faint, textAlign: 'right' } },
                            t('usage.quotaBalanceExpires', { at: dateTime(provider.balance.expiresAt * 1000) }),
                          )
                        : null,
                    )
                  : null,
                ...(Array.isArray(provider.windows) ? provider.windows : []).map((window, windowIndex) =>
                  h(QuotaWindow, { key: `${String(provider.id || index)}-${windowIndex}`, window, t }),
                ),
              )
            : h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.quotaFailureHint')),
        ),
      ),
      showOpenDesign
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            od.signedIn
              ? h(
                  'div',
                  { className: 'acc-row', style: { gap: '8px' } },
                  h(C.Badge, { tone: 'success' }, t('usage.odSignedIn')),
                  h(
                    C.Btn,
                    { tone: 'ghost', disabled: od.busy, onClick: od.signOut, ariaLabel: t('usage.odSignOut') },
                    od.busy ? t('usage.odSigningOut') : t('usage.odSignOutShort'),
                  ),
                )
              : null,
            h(OpenDesignSignIn, { t, relevant: openDesignRelevant, session: od }),
          )
        : null,
      data.detection ? h(DetectionSummary, { detection: data.detection, t }) : null,
    )
  }

  /** Compact quota card: one row per source, details folded underneath. */
  function QuotaCard(props) {
    const { data, t, onRefresh, refreshing, error } = props
    const [detailsOpen, setDetailsOpen] = useState(false)
    const providers = Array.isArray(data.providers) ? data.providers : []
    const openDesignRelevant = openDesignRelevantOf(data)
    return h(
      C.Card,
      { title: t('usage.quotaTitle') },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        refreshing === true ? h('span', { style: { fontSize: 11, color: TOKENS.weak } }, t('usage.quotaRefreshing')) : null,
        error !== null && error !== undefined
          ? h(C.ErrorBox, { error, label: t('usage.quotaFailed'), onRetry: onRefresh })
          : null,
        ...providers.map((provider, index) =>
          h(
            'div',
            {
              key: String(provider.id || index),
              className: 'acc-row',
              style: {
                justifyContent: 'space-between',
                gap: '8px 12px',
                ...(index === 0 ? {} : { borderTop: `0.5px solid ${TOKENS.border}`, paddingTop: '8px' }),
              },
            },
            h(
              'div',
              { className: 'acc-row', style: { gap: '6px', minWidth: 0 } },
              h('strong', { style: { fontSize: 13, color: TOKENS.text } }, String(provider.label || provider.id || '—')),
              provider.plan ? h(C.Badge, { tone: 'neutral' }, String(provider.plan)) : null,
              provider.status === 'ok' ? null : h(C.Badge, { tone: 'warn' }, quotaStatusLabel(provider.status, t)),
            ),
            h('span', { style: { fontSize: 12, color: TOKENS.weak, textAlign: 'right' } }, quotaSummary(provider, t)),
          ),
        ),
        h(C.Disclosure, {
          open: detailsOpen,
          label: t('usage.quotaDetails'),
          onToggle: () => setDetailsOpen((value) => !value),
          children: h(QuotaDetails, { data, t, onRefresh, openDesignRelevant }),
        }),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Trend and model section                                                   */
  /* ------------------------------------------------------------------------ */

  /**
   * One slim bar per day of the window. Empty days are rendered too so gaps stay
   * visible; every bar is focusable with a full text label.
   * @param {{ series: any[], t: Function }} props
   */
  function DailyStrip(props) {
    const series = Array.isArray(props.series) ? props.series : []
    if (series.length === 0) return null
    const max = series.reduce((value, entry) => Math.max(value, Number(entry?.totals?.totalTokens) || 0), 0)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      h(
        'div',
        {
          role: 'group',
          'aria-label': props.t('usage.dailyAria', { days: String(series.length) }),
          style: { display: 'flex', alignItems: 'flex-end', gap: '2px', height: '40px' },
        },
        series.map((entry, index) => {
          const day = String(entry?.day || entry?.date || index)
          const tokens = Number(entry?.totals?.totalTokens) || 0
          const calls = Number(entry?.totals?.calls) || 0
          const label = tokens > 0
            ? props.t('usage.dailyPoint', { date: day, tokens: num(tokens), calls: num(calls) })
            : props.t('usage.dailyEmpty', { date: day })
          return h(
            'div',
            {
              key: day,
              role: 'img',
              tabIndex: 0,
              'aria-label': label,
              title: label,
              style: {
                flex: '1 1 0',
                minWidth: '3px',
                height: max > 0 && tokens > 0 ? `${Math.max(6, Math.round((tokens / max) * 100))}%` : '2px',
                background: tokens > 0 ? TOKENS.bar : TOKENS.border,
                borderRadius: '2px 2px 0 0',
              },
            },
          )
        }),
      ),
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: TOKENS.faint } },
        h('span', null, monthDay(series[0]?.day || series[0]?.date)),
        h('span', null, monthDay(series[series.length - 1]?.day || series[series.length - 1]?.date)),
      ),
    )
  }

  /**
   * Model table over the trend window, loaded only when the section opens.
   * @param {{ t: Function }} props
   */
  function ModelTable(props) {
    const t = props.t
    const nonce = Number(props.nonce ?? 0)
    const state = ACC.useAsync((context) => ACC.api('usage.byModel', { days: TREND_DAYS }, context), [nonce])
    if (state.status === 'loading') return h(C.Loading, { label: t('usage.modelsLoading'), list: true })
    if (state.status === 'error') {
      const error = state.error || {}
      const unknownMethod = error.code === 'not_found' || /未知方法|unknown method/i.test(String(error.message ?? ''))
      if (unknownMethod) return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.modelsUnavailable'))
      return h(C.ErrorBox, { error, label: t('usage.modelsFailed'), onRetry: state.reload })
    }
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.modelsUnavailable'))
    }
    const rows = Array.isArray(data.models) ? data.models : []
    if (rows.length === 0) return h(C.Empty, { title: t('usage.modelsEmpty'), hint: t('usage.modelsEmptyHint'), icon: 'inbox' })
    const singleCurrency = Array.isArray(data.currencies) && data.currencies.length === 1 ? String(data.currencies[0]) : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 500, color: TOKENS.text } }, t('usage.byModelTitle')),
      h(C.Table, {
        columns: [
          {
            key: 'model',
            label: t('usage.byModelColumnModel'),
            render: (row) => {
              const providers = Array.isArray(row.providers) ? row.providers.map((entry) => String(entry?.provider ?? '')).filter((entry) => entry.length > 0) : []
              return h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 } },
                h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(row.model || '—')),
                providers.length > 0
                  ? h('span', { style: { fontSize: 11, color: TOKENS.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, providers.join(', '))
                  : null,
              )
            },
          },
          { key: 'tokens', label: t('usage.byModelColumnTokens'), align: 'right', render: (row) => num(Number(row?.totals?.totalTokens ?? 0)) },
          { key: 'calls', label: t('usage.byModelColumnCalls'), align: 'right', render: (row) => num(Number(row?.totals?.calls ?? 0)) },
          {
            key: 'cost',
            label: t('usage.byModelColumnCost'),
            align: 'right',
            render: (row) => (typeof row.cost === 'number' ? ACC.fmt.money(row.cost, row.currency || singleCurrency) : '—'),
          },
        ],
        rows,
      }),
    )
  }

  /**
   * Trend body: compact 30-day strip plus the on-demand model table.
   * @param {{ trend: Record<string, any>, tz: string, t: Function }} props
   */
  function TrendModelsBody(props) {
    const { trend, tz, t } = props
    const series = Array.isArray(trend.series) ? trend.series : []
    const totals = trend.totals && typeof trend.totals === 'object' ? trend.totals : {}
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 12px' } },
          h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.windowTotals', {
            tokens: num(Number(totals.totalTokens ?? 0)),
            calls: num(Number(totals.calls ?? 0)),
            days: String(trend.daysWithData ?? 0),
          })),
          h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.tzNote', { tz })),
        ),
        trend.truncated === true
          ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.truncatedCompact', {
            shown: String(Array.isArray(trend.providers) ? trend.providers.length : 0),
            total: String(trend.totalProviders ?? (Array.isArray(trend.providers) ? trend.providers.length : 0)),
          }))
          : null,
        series.length > 0
          ? h(DailyStrip, { series, t })
          : h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.noTrend')),
      ),
      h(ModelTable, { t, nonce: props.nonce }),
    )
  }

  function TrendModelsSection(props) {
    const { trend, tz, t, nonce } = props
    const [open, setOpen] = useState(false)
    const days = Number(trend?.days)
    return h(C.Disclosure, {
      open,
      label: t('usage.trendModelsTitle'),
      hint: t('usage.trendModelsHint', { days: String(days > 0 ? days : TREND_DAYS) }),
      onToggle: () => setOpen((value) => !value),
      children: h(TrendModelsBody, { trend: trend && typeof trend === 'object' ? trend : {}, tz, t, nonce }),
    })
  }

  /* ------------------------------------------------------------------------ */
  /* Records section                                                           */
  /* ------------------------------------------------------------------------ */

  /** Recent-call table, loaded only when the section opens. */
  function RecordsBody(props) {
    const t = props.t
    const nonce = Number(props.nonce ?? 0)
    const [limit, setLimit] = ACC.useState(50)
    const state = ACC.useAsync((context) => ACC.api('usage.records', { days: TREND_DAYS, limit }, context), [limit, nonce])
    const unknownMethod = state.status === 'error' && (state.error?.code === 'not_found' || /未知方法|unknown method/i.test(String(state.error?.message ?? '')))
    if (unknownMethod) return null
    if (state.status === 'loading') return h(C.Loading, { label: t('usage.recordsLoading'), list: true })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, label: t('usage.recordsFailed'), onRetry: state.reload })
    const data = state.status === 'ready' && state.data !== null && typeof state.data === 'object' ? state.data : null
    if (data === null || data.available !== true) {
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.recordsUnavailable'))
    }
    const rows = Array.isArray(data.records) ? data.records : []
    if (rows.length === 0) return h(C.Empty, { title: t('usage.recordsEmpty'), hint: t('usage.recordsEmptyHint'), icon: 'inbox' })
    const singleCurrency = Array.isArray(data.currencies) && data.currencies.length === 1 ? String(data.currencies[0]) : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h(C.Table, {
        columns: [
          { key: 'time', label: t('usage.recordsTime'), render: (row) => dateTime(row.at) },
          {
            key: 'model',
            label: t('usage.recordsModel'),
            render: (row) => {
              const model = String(row.model || '—')
              const provider = row.provider ? String(row.provider) : ''
              return provider.length > 0 ? `${provider} · ${model}` : model
            },
          },
          { key: 'tokens', label: t('usage.recordsTokens'), align: 'right', render: (row) => num(Number(row.totalTokens ?? 0)) },
          {
            key: 'cost',
            label: t('usage.recordsCost'),
            align: 'right',
            render: (row) => (typeof row.cost === 'number' ? ACC.fmt.money(row.cost, row.currency || singleCurrency) : '—'),
          },
        ],
        rows,
      }),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        data.truncated === true
          ? h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.recordsTruncated', { shown: String(rows.length), total: String(data.total ?? rows.length) }))
          : h('span'),
        limit < 200 ? h(C.Btn, { tone: 'ghost', onClick: () => setLimit((value) => Math.min(200, value + 50)) }, t('usage.recordsMore')) : null,
      ),
    )
  }

  function RecordsSection(props) {
    const t = props.t
    const [open, setOpen] = useState(false)
    return h(C.Disclosure, {
      open,
      label: t('usage.recordsTitle'),
      hint: t('usage.recordsHint'),
      onToggle: () => setOpen((value) => !value),
      children: h(RecordsBody, { t, nonce: props.nonce }),
    })
  }

  /* ------------------------------------------------------------------------ */
  /* Advanced section                                                          */
  /* ------------------------------------------------------------------------ */

  /**
   * The one deployment setting worth editing here: how large a session log the
   * statistics will read. Rendered inside the Advanced disclosure, so its read
   * is lazy as well.
   * @param {{ t: Function }} props
   */
  function LimitsEditor(props) {
    const t = props.t
    const [limit, setLimit] = ACC.useState('')
    const [busy, setBusy] = ACC.useState(false)
    const [error, setError] = ACC.useState(null)
    const [saved, setSaved] = ACC.useState(false)
    const [nonce, setNonce] = ACC.useState(0)
    const state = ACC.useAsync((context) => ACC.api('usage.limits.get', {}, context), [nonce])

    ACC.useEffect(() => {
      if (state.status !== 'ready' || state.data === null || state.data === undefined) return
      const bytes = state.data.maxLogBytes
      setLimit(typeof bytes === 'number' && Number.isFinite(bytes) ? String(Math.round(bytes / (1024 * 1024))) : '')
    }, [state.status, state.data])

    const save = ACC.useCallback(() => {
      setBusy(true)
      setError(null)
      setSaved(false)
      const mib = limit.trim() === '' ? null : Number(limit.trim())
      if (mib !== null && (!Number.isFinite(mib) || mib < 1)) {
        setError({ message: t('usage.limitInvalid') })
        setBusy(false)
        return
      }
      ACC.api('usage.limits.set', { maxLogBytes: mib === null ? null : Math.round(mib * 1024 * 1024) })
        .then(() => {
          setSaved(true)
          setNonce((value) => value + 1)
        })
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }, [limit])

    const data = state.status === 'ready' && state.data && typeof state.data === 'object' ? state.data : {}
    const source = String(data.source || '')
    const sourceText =
      source === 'settings' ? t('usage.endpointFromSettings')
        : source === 'config' ? t('usage.endpointFromConfig')
          : source === 'default' ? t('usage.endpointFromDefault')
            : ''

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h(
        'div',
        { className: 'acc-row', style: { gap: '8px' } },
        h('strong', { style: { fontSize: 13, color: TOKENS.text } }, t('usage.limitTitle')),
        sourceText === '' ? null : h('span', { className: 'acc-muted', style: { fontSize: 11 } }, sourceText),
      ),
      state.status === 'loading' ? h(C.Loading, { label: t('common.loading') }) : null,
      state.status === 'error' ? h(C.ErrorBox, { error: state.error, onRetry: state.reload }) : null,
      state.status === 'ready'
        ? h(
            'div',
            { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('label', { className: 'acc-muted', htmlFor: 'acc-max-log-mib', style: { flex: '0 0 auto', fontSize: 12 } }, t('usage.limitLabel')),
            h('input', {
              id: 'acc-max-log-mib',
              type: 'text',
              className: 'acc-input acc-mono',
              value: limit,
              placeholder: String(Math.round((data.defaultMaxLogBytes || 0) / (1024 * 1024)) || '128'),
              onChange: (event) => setLimit(event.target.value),
              spellCheck: 'false',
              style: { flex: '1 1 140px', maxWidth: '160px', minWidth: 0 },
            }),
            h(C.Btn, { tone: 'primary', disabled: busy, onClick: save }, busy ? t('usage.endpointSaving') : t('usage.endpointSave')),
          )
        : null,
      state.status === 'ready' ? h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.limitHint')) : null,
      saved ? h('span', { style: { fontSize: 11, color: TOKENS.weak } }, t('usage.endpointSaved')) : null,
      error !== null ? h(C.ErrorBox, { error, label: t('usage.endpointFailed') }) : null,
    )
  }

  /** Quota line when no usable source exists, plus OpenDesign sign-in when relevant. */
  function QuotaOffDetails(props) {
    const { data, t, onRefreshQuota } = props
    const relevant = openDesignRelevantOf(data)
    const od = useOpenDesignSession({ t, onDone: onRefreshQuota, enabled: relevant })
    const detection = data !== null && data !== undefined && data.detection && typeof data.detection === 'object' ? data.detection : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: `0.5px solid ${TOKENS.border}` } },
      h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.quotaOff')),
      detection !== null ? h(DetectionSummary, { detection, t }) : null,
      relevant && od.signedIn
        ? h(
            'div',
            { className: 'acc-row', style: { gap: '8px' } },
            h(C.Badge, { tone: 'success' }, t('usage.odSignedIn')),
            h(
              C.Btn,
              { tone: 'ghost', disabled: od.busy, onClick: od.signOut, ariaLabel: t('usage.odSignOut') },
              od.busy ? t('usage.odSigningOut') : t('usage.odSignOutShort'),
            ),
          )
        : null,
      h(OpenDesignSignIn, { t, relevant, session: od }),
    )
  }

  /** Lazy quota status for the Advanced area; silent when the quota card renders. */
  function QuotaOffNote(props) {
    const { quotaState, t, onRefreshQuota } = props
    if (quotaState.status === 'loading' && (quotaState.data === null || quotaState.data === undefined)) return null
    const data = quotaState.data !== null && typeof quotaState.data === 'object' ? quotaState.data : null
    const providers = data !== null && Array.isArray(data.providers) ? data.providers : []
    const usable = data !== null && data.available === true && providers.length > 0
    if (usable) return null
    if (quotaState.status === 'error') {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.quotaOff')),
        h(C.ErrorBox, { error: quotaState.error, label: t('usage.quotaFailed'), onRetry: onRefreshQuota }),
      )
    }
    return h(QuotaOffDetails, { data, t, onRefreshQuota })
  }

  /** Advanced body: log limit, scope, price caliber, consistency and replay detail. */
  function AdvancedBody(props) {
    const { overview, t, quotaState, onRefreshQuota } = props
    const source = overview.source && typeof overview.source === 'object' ? overview.source : {}
    const calibration = overview.calibration && typeof overview.calibration === 'object' ? overview.calibration : {}
    const prices = overview.prices && typeof overview.prices === 'object' ? overview.prices : {}
    const consistency = overview.consistency && typeof overview.consistency === 'object' ? overview.consistency : {}
    const replay = overview.replay && typeof overview.replay === 'object' ? overview.replay : {}
    const partial = overview.partial && typeof overview.partial === 'object' ? overview.partial : {}
    const invalidDayKeys = Number(consistency.invalidDayKeyCount ?? 0)
    const partialVisible = partial.available === true && Number(partial.skippedLarge ?? 0) > 0
    const ids = Array.isArray(partial.ids) ? partial.ids.filter((id) => typeof id === 'string').slice(0, 5) : []
    const pricesConfigured = Number(prices.counts?.configured ?? 0) + Number(prices.counts?.table ?? 0)
    const retentionDays = calibration.retentionDays ?? source.retentionDays
    const sinceText = source.since ? dateTime(source.since) : t('usage.scopeFullHistory')
    const priceText = priceSourceLabel(prices, t, pricesConfigured)
      + (prices.tablePath ? ` · ${t('usage.priceTablePath', { path: String(prices.tablePath) })}` : '')
    const items = [
      { label: t('usage.kvSince'), value: sinceText },
      { label: t('usage.kvRetention'), value: retentionDays !== undefined && retentionDays !== null ? t('usage.retentionValue', { days: String(retentionDays) }) : '—' },
      { label: t('usage.kvPriceSource'), value: priceText },
      { label: t('usage.kvPriceCaliber'), value: t('usage.priceCaliber') },
      { label: t('usage.kvReplay'), value: replay.lastAt ? dateTime(replay.lastAt) : t('usage.kvReplayNever') },
      { label: t('usage.kvConsistency'), value: invalidDayKeys > 0 ? t('usage.consistencyWarn', { count: num(invalidDayKeys) }) : t('usage.consistencyOk') },
    ]
    if (typeof source.liveCapture === 'boolean') {
      items.push({ label: t('usage.kvLive'), value: source.liveCapture ? t('usage.switchOn') : t('usage.switchOff') })
    }
    if (source.historyReplay === false) {
      items.push({ label: t('usage.kvReplayMode'), value: t('usage.replayLimited') })
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(LimitsEditor, { t }),
      h(C.KeyValues, { items }),
      partialVisible
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 11, color: TOKENS.weak } },
            h('span', null, t('usage.partialCompact', { count: num(Number(partial.skippedLarge ?? 0)), limit: ACC.fmt.bytes(partial.maxBytes) })),
            ids.length > 0 ? h('span', null, t('usage.partialSessions', { ids: ids.join(', ') })) : null,
            h('span', { style: { color: TOKENS.faint } }, t('usage.partialAction')),
          )
        : null,
      h(QuotaOffNote, { quotaState, t, onRefreshQuota }),
    )
  }

  function AdvancedSection(props) {
    const { overview, t, quotaState, onRefreshQuota } = props
    const [open, setOpen] = useState(false)
    return h(C.Disclosure, {
      open,
      label: t('usage.advancedTitle'),
      onToggle: () => setOpen((value) => !value),
      children: h(AdvancedBody, { overview, t, quotaState, onRefreshQuota }),
    })
  }

  /* ------------------------------------------------------------------------ */
  /* Overview data hook                                                        */
  /* ------------------------------------------------------------------------ */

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
    const lastDateRef = useRef(query.date)
    queryRef.current = query
    useEffect(() => {
      const controller = new AbortController()
      let alive = true
      const force = forceRef.current
      forceRef.current = false
      const dateChanged = lastDateRef.current !== queryRef.current.date
      lastDateRef.current = queryRef.current.date
      setState((previous) => {
        if (dateChanged || previous.data === undefined || previous.data === null) return { status: 'loading' }
        return { ...previous, status: 'loading', refreshing: true, error: undefined }
      })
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
          setState((previous) => ({ status: 'error', error, data: previous.data, refreshing: false }))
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

  /** Page root: the host content column already scrolls, so no height/overflow. */
  function pageRoot(children) {
    return h('div', { style: PAGE_STYLE }, children)
  }

  /* ------------------------------------------------------------------------ */
  /* Page                                                                      */
  /* ------------------------------------------------------------------------ */

  /** @param {{ t: Function }} props */
  function UsagePage(props) {
    const t = props.t
    const [date, setDate] = useState('')
    const [switching, setSwitching] = useState(false)
    const [toggleError, setToggleError] = useState(null)
    const [quotaNonce, setQuotaNonce] = useState(0)
    const [tablesNonce, setTablesNonce] = useState(0)
    const quotaForceRef = useRef(false)
    const generatedAtRef = useRef(null)
    const quotaState = ACC.useAsync((context) => {
      const force = quotaForceRef.current
      quotaForceRef.current = false
      return ACC.api('quota.list', force ? { force: true } : {}, context)
    }, [quotaNonce])
    const state = useOverview({ date, enabled: true })
    const data = state.data !== undefined && state.data !== null ? state.data : null
    const enabled = data === null ? true : data.enabled !== false
    const reloadRef = useRef(state.reload)
    reloadRef.current = state.reload
    const overviewStamp = data !== null && typeof data.generatedAt === 'string' ? data.generatedAt : null
    const refreshOverview = useCallback(() => {
      state.reload(true)
    }, [state.reload])
    // The folded model/records tables stay mounted when open; bump their read
    // nonce whenever a fresh overview arrives so they follow the main card.
    useEffect(() => {
      if (overviewStamp === null) return
      if (generatedAtRef.current === null) {
        generatedAtRef.current = overviewStamp
        return
      }
      if (generatedAtRef.current === overviewStamp) return
      generatedAtRef.current = overviewStamp
      setTablesNonce((value) => value + 1)
    }, [overviewStamp])

    const refreshQuota = useCallback(() => {
      quotaForceRef.current = true
      setQuotaNonce((value) => value + 1)
    }, [])

    // Auto-refresh only while collection is enabled: a disabled ledger has
    // nothing new to show. While the first replay runs the page polls faster so
    // the progress line advances instead of showing stale numbers for a minute.
    useEffect(() => {
      if (!enabled) return undefined
      const pending = data !== null && data.pending === true
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden === true) return
        reloadRef.current(false)
      }, pending ? PENDING_POLL_INTERVAL_MS : POLL_INTERVAL_MS)
      return () => clearInterval(timer)
    }, [enabled, data === null ? false : data.pending === true])

    if (state.status === 'loading' && data === null) return h(C.Loading, { label: t('usage.loading') })
    if (state.status === 'error' && data === null) {
      const error = state.error || {}
      const missing = ['not_found', 'not_supported', 'not_ready', 'protocol'].includes(String(error.code ?? ''))
      return pageRoot([
        h(C.ErrorBox, { error, onRetry: () => state.reload(false), label: missing ? t('usage.hostMissing') : t('usage.failed') }),
        h(C.Notice, { tone: missing ? 'info' : 'warn' }, missing ? t('usage.hostMissingHint') : t('usage.failedHint')),
      ])
    }
    const staleError = state.status === 'error' ? state.error || {} : null

    const overview = data || {}
    const day = overview.day && typeof overview.day === 'object' ? overview.day : {}
    const totals = day.totals && typeof day.totals === 'object' ? day.totals : {}
    const source = overview.source && typeof overview.source === 'object' ? overview.source : {}
    const consistency = overview.consistency && typeof overview.consistency === 'object' ? overview.consistency : {}
    const availableDays = Array.isArray(overview.availableDays) ? overview.availableDays : []
    const today = typeof overview.today?.date === 'string'
      ? overview.today.date
      : typeof day.date === 'string' ? day.date : ''
    const dates = [...new Set([...availableDays, today, typeof day.date === 'string' ? day.date : ''].filter((key) => typeof key === 'string' && key.length === 10))].sort()
    const selected = date.length > 0 && dates.includes(date) ? date : today
    const updatedAt = overview.updatedAt ? dateTime(overview.updatedAt) : t('usage.never')
    const hasDayData = day.hasData === true
    const pending = overview.pending === true
    const partial = overview.partial && typeof overview.partial === 'object' ? overview.partial : {}
    const partialVisible = partial.available === true && Number(partial.skippedLarge ?? 0) > 0
    const replay = overview.replay && typeof overview.replay === 'object' && overview.replay.progress && typeof overview.replay.progress === 'object'
      ? overview.replay.progress
      : {}
    const progressText = Number(replay.total ?? 0) > 0
      ? t('usage.pendingProgress', { scanned: num(Number(replay.scanned ?? 0)), total: num(Number(replay.total ?? 0)) })
      : t('usage.pendingProgressUnknown')
    const trend = overview.trend && typeof overview.trend === 'object' ? overview.trend : {}
    const tz = String(overview.calibration?.timezone || 'local')
    const quotas = quotaState.data !== null && typeof quotaState.data === 'object' ? quotaState.data : null
    const quotaUsable = quotas !== null && quotas.available === true && Array.isArray(quotas.providers) && quotas.providers.length > 0
    const quotaRefreshing = quotaState.status === 'loading' && quotas !== null
    const quotaError = quotaState.status === 'error' ? quotaState.error : null

    const toggle = async () => {
      setSwitching(true)
      setToggleError(null)
      try {
        await ACC.api('usage.setEnabled', { enabled: !enabled })
        state.reload(true)
      } catch (error) {
        setToggleError(error)
      } finally {
        setSwitching(false)
      }
    }

    // One compact status line, highest priority first; details live in Advanced.
    let statusNotice = null
    if (!enabled) {
      statusNotice = { tone: 'warn', title: t('usage.disabledTitle'), body: t('usage.disabledHint') }
    } else if (pending) {
      statusNotice = { tone: 'info', title: t('usage.pendingTitle'), body: progressText }
    } else if (partialVisible) {
      statusNotice = {
        tone: 'warn',
        title: t('usage.partialTitle'),
        body: t('usage.partialCompact', { count: num(Number(partial.skippedLarge ?? 0)), limit: ACC.fmt.bytes(partial.maxBytes) }),
      }
    } else if (source.historyReplay === false) {
      statusNotice = {
        tone: 'info',
        title: t('usage.scopeLimitedTitle'),
        body: t('usage.scopeLimited', { since: source.since ? dateTime(source.since) : t('usage.never') }),
      }
    }

    // No record on the selected day has no bucket sizes either: printing 0 made
    // the detail line contradict the em dashes above it.
    const cellValue = (value) => (hasDayData && pending !== true ? num(Number(value ?? 0)) : '—')
    const rawCost = typeof day.cost === 'number' && Number.isFinite(day.cost) ? day.cost : null
    const pricedKnown = typeof day.priced === 'boolean' ? day.priced : rawCost !== null
    const dayCurrency = typeof day.currency === 'string' && day.currency.length > 0
      ? day.currency
      : Array.isArray(day.currencies) && day.currencies.length === 1 ? String(day.currencies[0]) : null
    const costText = hasDayData && pending !== true && rawCost !== null && pricedKnown && dayCurrency !== null
      ? ACC.fmt.money(rawCost, dayCurrency)
      : '—'
    const unpricedCount = Number(day.unpricedCount)
    const unpricedKnown = Number.isFinite(unpricedCount) && unpricedCount > 0
    const unpricedBadge = hasDayData && pending !== true && unpricedKnown
      ? h(
          C.Badge,
          { tone: 'warn', title: t('usage.unpricedCountNote', { count: num(unpricedCount) }) },
          t('usage.costPartialBadge', { count: num(unpricedCount) }),
        )
      : undefined
    const multiCurrency = Array.isArray(day.currencies) && day.currencies.length > 1
    const pricesKnown = overview.prices !== undefined && overview.prices !== null && typeof overview.prices === 'object'
    const pricesConfigured = Number(overview.prices?.counts?.configured ?? 0) + Number(overview.prices?.counts?.table ?? 0)
    const footParts = []
    if (overview.peak && typeof overview.peak === 'object') {
      footParts.push(overview.peak.state === 'peak' ? t('usage.peakOn') : t('usage.peakOff'))
    }
    if (pricesKnown) footParts.push(priceSourceLabel(overview.prices, t, pricesConfigured))
    if (Number.isFinite(unpricedCount) && unpricedCount > 0) {
      footParts.push(t('usage.unpricedCountNote', { count: num(unpricedCount) }))
    }
    if (multiCurrency) footParts.push(t('usage.multiCurrency'))

    const bucketCell = (label, value, title) =>
      h(
        'span',
        { title, style: { fontSize: 12, color: TOKENS.weak, whiteSpace: 'nowrap' } },
        label,
        ' ',
        h('strong', { style: { color: hasDayData && pending !== true ? TOKENS.text : TOKENS.faint, fontWeight: 500 } }, value),
      )

    return pageRoot([
      staleError !== null
        ? h(C.ErrorBox, { error: staleError, onRetry: refreshOverview, label: t('usage.failed') })
        : null,
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: '8px 12px' } },
        h(DatePicker, { dates: dates.length > 0 ? dates : [today], today, selected, onPick: (key) => setDate(key === today ? '' : key), t }),
        h(
          'div',
          { className: 'acc-row', style: { gap: '10px' } },
          h('span', { title: t('usage.switchHint'), style: { fontSize: 12, color: TOKENS.weak } }, t('usage.switch')),
          h(Switch, { enabled, busy: switching, onToggle: toggle, t }),
          h(
            C.Btn,
            {
              tone: 'ghost',
              icon: 'retry',
              onClick: refreshOverview,
              disabled: state.refreshing === true || switching,
              title: t('usage.updatedAt', { time: updatedAt }),
              ariaLabel: t('usage.refreshUsage'),
            },
            state.refreshing === true ? t('usage.refreshing') : t('usage.refresh'),
          ),
        ),
      ),
      statusNotice !== null
        ? h(
            C.Notice,
            { tone: statusNotice.tone },
            h(
              'div',
              { className: 'acc-row', style: { gap: '6px' } },
              h('strong', null, statusNotice.title),
              h('span', { className: 'acc-muted' }, statusNotice.body),
            ),
          )
        : null,
      toggleError !== null ? h(C.ErrorBox, { error: toggleError, label: t('usage.toggleFailed'), onRetry: toggle }) : null,
      h(
        C.Card,
        {
          title: t('usage.summaryTitle'),
          subtitle: hasDayData
            ? undefined
            : `${t('usage.dayNoData', { date: selected || t('usage.today') })} · ${t('usage.dayNoDataHint')}`,
        },
        h(
          'div',
          { className: 'acc-row', style: { alignItems: 'flex-start', gap: '12px 24px' } },
          h(Metric, {
            label: t('usage.statCost'),
            value: costText,
            hero: true,
            title: t('usage.costEstimate'),
            extra: unpricedBadge,
          }),
          h(Metric, { label: t('usage.statTotal'), value: cellValue(totals.totalTokens) }),
          h(Metric, { label: t('usage.statCalls'), value: cellValue(totals.calls) }),
          h(Metric, {
            label: t('usage.statCacheHit'),
            value: hasDayData && pending !== true ? hitRate(day.cache, totals) : '—',
            bar: hasDayData && pending !== true ? hitShare(day.cache, totals) : null,
            hint: cacheScopeNote(day.cache, t),
          }),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px 16px' } },
          bucketCell(t('usage.statInput'), cellValue(totals.uncachedInputTokens), t('usage.statInputTitle')),
          bucketCell(t('usage.statCacheRead'), cellValue(totals.cacheReadTokens)),
          bucketCell(t('usage.statCacheWrite'), cellValue(totals.cacheWriteTokens)),
          bucketCell(t('usage.statOutput'), cellValue(totals.outputTokens), t('usage.outputHint')),
        ),
        footParts.length > 0
          ? h(
              'p',
              {
                title: peakLabel(overview.peak, t),
                style: { margin: 0, fontSize: 11, lineHeight: '16px', color: TOKENS.weak },
              },
              footParts.join(' · '),
            )
          : null,
      ),
      quotaUsable
        ? h(QuotaCard, { data: quotas, t, onRefresh: refreshQuota, refreshing: quotaRefreshing, error: quotaError })
        : null,
      h(TrendModelsSection, { trend, tz, t, nonce: tablesNonce }),
      h(RecordsSection, { t, nonce: tablesNonce }),
      h(AdvancedSection, { overview, t, quotaState, onRefreshQuota: refreshQuota }),
    ])
  }

  ACC.registerPage({
    id: 'usage',
    titleKey: 'nav.usage',
    order: 50,
    group: 'insight',
    // 使用统计在设置里是一个一级分区；控制台再列一次就是同一个东西出现两遍。
    inConsole: false,
    render: (props) => h(UsagePage, props),
  })
})()
