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
    text: 'var(--acc-fg, var(--dsw-alias-label-primary))',
    weak: 'var(--acc-fg-weak, var(--dsw-alias-label-secondary))',
    faint: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary))',
    border: 'var(--acc-border, var(--dsw-alias-border-l2))',
    hover: 'var(--acc-hover)',
    bar: 'var(--acc-accent, var(--dsw-alias-state-business-primary))',
    barAlt: [
      'var(--acc-success, var(--dsw-alias-state-success-primary))',
      'var(--acc-warn, var(--dsw-alias-state-warn-primary))',
      'var(--acc-danger, var(--dsw-alias-state-error-primary))',
    ],
    warnText: 'var(--acc-warn-text)',
    dangerText: 'var(--acc-danger-text)',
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

  /** Local wall-clock `HH:mm`, or '' when the value is missing/invalid. */
  function clockTime(value) {
    if (value === null || value === undefined) return ''
    const text = ACC.fmt.dateTime(value)
    return text === '未知' ? '' : text.slice(11, 16)
  }

  /** Backend prose kept in Chinese; the English UI drops untranslated CJK text. */
  function hostText(value) {
    const text = String(value === null || value === undefined ? '' : value)
    if (text.length === 0) return ''
    return ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text) ? '' : text
  }

  /** Allow browser jumps only for http(s) URLs; every other scheme is refused. */
  function safeHttpUrl(value) {
    const text = String(value === null || value === undefined ? '' : value).trim()
    if (text.length === 0) return null
    try {
      if (typeof URL === 'function') {
        const parsed = new URL(text)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? text : null
      }
      return /^https?:\/\//i.test(text) ? text : null
    } catch {
      return null
    }
  }

  /** Provider name: localized host text when safe, then the stable flavour/id. */
  function providerLabel(provider) {
    const label = hostText(provider?.label)
    if (label.length > 0) return label
    const flavor = hostText(provider?.flavor)
    if (flavor.length > 0) return flavor
    const id = hostText(provider?.id)
    return id.length > 0 ? id : '—'
  }

  /** Backend error prose with a localized fallback; never includes the code. */
  function errorText(error, fallback) {
    const record = error !== null && typeof error === 'object' ? error : {}
    const rawMessage = record.message !== undefined ? record.message : error
    const message = hostText(rawMessage)
    const hint = hostText(record.hint)
    return { message: message.length > 0 ? message : fallback, hint }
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
    if (source === 'override') return t('usage.priceSourceOverride')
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
    const track = h(
      'span',
      {
        'aria-hidden': 'true',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          width: '26px',
          height: '14px',
          padding: '2px',
          flex: 'none',
          borderRadius: '999px',
          background: props.enabled ? TOKENS.bar : TOKENS.border,
          transition: 'background-color .12s ease',
        },
      },
      h('span', {
        style: {
          width: '10px',
          height: '10px',
          borderRadius: '50%',
          background: 'var(--acc-card)',
          transform: props.enabled ? 'translateX(12px)' : 'translateX(0)',
          transition: 'transform .12s ease',
        },
      }),
    )
    return h(
      'button',
      {
        type: 'button',
        role: 'switch',
        tabIndex: props.busy ? -1 : 0,
        'aria-checked': props.enabled,
        'aria-label': `${props.t('usage.switch')}: ${label}`,
        title: props.t('usage.switchHint'),
        className: 'acc-btn acc-btn-ghost acc-switch',
        disabled: props.busy,
        onClick: props.onToggle,
        style: {
          minWidth: 0,
          padding: '0 8px',
          gap: '6px',
          color: props.enabled ? TOKENS.text : TOKENS.weak,
        },
      },
      track,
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
    const dynamic = (prefix, keyName) => {
      const name = hostText(key.slice(prefix.length))
      return name.length > 0 ? t(keyName, { name }) : t('usage.quotaWindowGeneric')
    }
    if (key.startsWith('model:')) return dynamic('model:', 'usage.quotaWindowModel')
    if (key.startsWith('gemini:')) return dynamic('gemini:', 'usage.quotaWindowGemini')
    if (key.startsWith('window:')) return dynamic('window:', 'usage.quotaWindowNamed')
    if (key.startsWith('rate:')) return dynamic('rate:', 'usage.quotaWindowNamed')
    const label = String(window?.label || '')
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(label)) return t('usage.quotaWindowGeneric')
    return label
  }

  /** Compact window name for the provider summary line; details keep the full name. */
  function windowShortLabel(window, t) {
    const key = String(window?.key || '')
    const known = [
      'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet',
      'primary', 'secondary', 'weekly', 'rolling', 'monthly', 'plan',
      'premium_interactions', 'chat', 'code', 'key_limit', 'free_daily',
      'budget', 'key_quota', 'daily',
    ]
    if (known.includes(key)) return t(`usage.quotaWindowShort.${key}`)
    const dynamic = (prefix) => {
      const name = hostText(key.slice(prefix.length))
      return name.length > 0 ? name : t('usage.quotaWindowGeneric')
    }
    if (key.startsWith('model:')) return dynamic('model:')
    if (key.startsWith('gemini:')) return dynamic('gemini:')
    if (key.startsWith('window:')) return dynamic('window:')
    if (key.startsWith('rate:')) return dynamic('rate:')
    const label = String(window?.label || '')
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(label)) return t('usage.quotaWindowGeneric')
    return label || t('usage.quotaWindowGeneric')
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
   * Compact summary for the provider row; the full window names stay in the
   * tooltip and in the expanded details.
   */
  function quotaSummaryShort(provider, t) {
    if (provider?.status !== 'ok') return '—'
    const parts = []
    if (provider.balance) parts.push(amountText(provider.balance, t))
    const windows = Array.isArray(provider.windows) ? provider.windows : []
    for (const window of windows) {
      const remaining = windowRemaining(window)
      if (remaining === null) continue
      const rounded = Math.round(remaining * 10) / 10
      parts.push(`${windowShortLabel(window, t)} ${t('usage.quotaRemainingPct', { percent: String(rounded) })}`)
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
    const percentColor = used !== null && used >= 90 ? TOKENS.dangerText : used !== null && used >= 70 ? TOKENS.warnText : TOKENS.weak
    const tip = t('usage.quotaUsedTitle', { used: percentText, remaining: used !== null ? `${Math.round((100 - used) * 10) / 10}%` : '—' })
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
        h('span', { style: { fontSize: 12, color: percentColor }, title: tip }, t('usage.quotaUsedPct', { pct: percentText })),
      ),
      h(
        'div',
        { style: { height: '4px', borderRadius: '2px', background: TOKENS.border, overflow: 'hidden' }, role: 'progressbar', 'aria-label': windowLabel(window, t), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': used === null ? 0 : Math.round(used) },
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
          const activationUrl = safeHttpUrl(answer.activationUrl)
          if (activationUrl === null) {
            throw new Error(t('usage.odInvalidUrl'))
          }
          setTicket({
            deviceId: answer.deviceId,
            userCode: String(answer.userCode || ''),
            activationUrl,
            intervalSeconds: Number(answer.intervalSeconds || 2),
          })
          setLeft(Number(answer.expiresInSeconds ?? 0))
          if (typeof window !== 'undefined') {
            window.open(activationUrl, '_blank', 'noopener,noreferrer')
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
      setError,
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
    const { ticket, busy, error, left, start, setTicket, setError } = session
    if (session.status.status === 'loading' || session.status.status === 'error') return null
    if (session.signedIn || !relevant) return null
    const failure = error !== null ? errorText(error, t('usage.odFailed')) : null
    const failureText = failure === null || failure.message === t('usage.odFailed')
      ? t('usage.odFailed')
      : `${t('usage.odFailed')}: ${failure.message}`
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
                    const activationUrl = safeHttpUrl(ticket.activationUrl)
                    if (activationUrl === null) {
                      setError(new Error(t('usage.odInvalidUrl')))
                      return
                    }
                    setError(null)
                    if (typeof window !== 'undefined') window.open(activationUrl, '_blank', 'noopener,noreferrer')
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
        failure !== null
          ? h(
              C.Notice,
              { tone: 'danger' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', null, failureText),
                failure.hint.length > 0
                  ? h('span', { style: { fontSize: 11, color: TOKENS.weak } }, failure.hint)
                  : null,
              ),
            )
          : null,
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
        h('span', { key: `detect-${index}` }, props.t('usage.detectionEntry', { name: hostText(entry?.name) || '—', reason: detectReasonText(entry?.reason, props.t) })),
      ),
      more > 0 ? h('span', null, props.t('usage.detectionMore', { count: String(more) })) : null,
    )
  }

  /** Expanded quota details: full windows, balance, detection, sign-in and refresh. */
  function miniWindowBar(window, t) {
    const used = typeof window.usedPercent === 'number' ? window.usedPercent : null
    const percentText = used === null ? '—' : `${used}%`
    const tone = used !== null && used >= 90 ? TOKENS.barAlt[2] : used !== null && used >= 70 ? TOKENS.barAlt[1] : TOKENS.bar
    const percentColor = used !== null && used >= 90 ? TOKENS.dangerText : used !== null && used >= 70 ? TOKENS.warnText : TOKENS.text
    const tip = t('usage.quotaUsedTitle', { used: percentText, remaining: used !== null ? `${Math.round((100 - used) * 10) / 10}%` : '—' })
    return h(
      'div',
      {
        key: String(window.label || window.windowSeconds || 'window'),
        style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flex: '1 1 80px', maxWidth: '170px' },
      },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '6px', fontSize: '11px' } },
        h('span', { className: 'acc-muted', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, windowLabel(window, t)),
        h('span', { style: { color: percentColor, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }, title: tip }, t('usage.quotaUsedPct', { pct: percentText })),
      ),
      h(
        'div',
        { style: { height: '4px', borderRadius: '2px', background: TOKENS.border, overflow: 'hidden' }, role: 'progressbar', 'aria-label': windowLabel(window, t), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': used === null ? 0 : Math.round(used) },
        h('div', { style: { width: `${Math.min(100, Math.max(0, used === null ? 0 : used))}%`, height: '100%', borderRadius: '2px', background: `color-mix(in srgb, ${tone} 82%, transparent)` } }),
      ),
    )
  }

  function QuotaDetails(props) {
    const { data, t, onRefresh, openDesignRelevant, refreshing } = props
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
      ),
      ...providers.map((provider, index) => {
        const plan = hostText(provider.plan)
        return h(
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
            h('strong', { style: { fontSize: 13, color: TOKENS.text } }, providerLabel(provider)),
            plan.length > 0 ? h(C.Badge, { tone: 'neutral' }, plan) : null,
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
        )
      }),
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

  function QuotaSettingsPanel(props) {
    const { t, onQuotaSaved } = props
    const [savedView, setSavedView] = useState(null)
    const prefsState = ACC.useAsync((context) => ACC.api('prefs.get', {}, context), [])
    const view = savedView || prefsState.data
    const [catalogOpen, setCatalogOpen] = useState(false)
    const spec = [
      { key: 'quotaAutoDetect', kind: 'bool', labelKey: 'usage.qset.autoDetect', hintKey: 'usage.qset.hAutoDetect' },
      { key: 'quotaDetectLocalLogins', kind: 'bool', labelKey: 'usage.qset.localLogins', hintKey: 'usage.qset.hLocalLogins' },
      { key: 'quotaCacheSeconds', kind: 'int', min: 0, max: 3600, unitKey: 'usage.qset.unitSec', labelKey: 'usage.qset.cacheSeconds', hintKey: 'usage.qset.hCacheSeconds', advanced: true },
      { key: 'quotaProxy', kind: 'text', placeholderKey: 'usage.qset.proxyPlaceholder', labelKey: 'usage.qset.proxy', hintKey: 'usage.qset.hProxy', advanced: true },
      { key: 'quotaProviders', kind: 'json-array', placeholderKey: 'usage.qset.providersPlaceholder', labelKey: 'usage.qset.providers', hintKey: 'usage.qset.hProviders', advanced: true },
    ]
    const PrefsFormComp = ACC.prefsForm?.PrefsForm
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      view && PrefsFormComp
        ? h(PrefsFormComp, {
            categoryId: 'quotaInUsage',
            t,
            fields: view.fields !== null && typeof view.fields === 'object' && !Array.isArray(view.fields) ? view.fields : {},
            spec,
            title: t('usage.qset.title'),
            hint: t('usage.qset.hint'),
            advancedLabelKey: 'usage.qset.advanced',
            stickyBar: false,
            onSavedView: (nextView) => {
              setSavedView(nextView)
              if (typeof onQuotaSaved === 'function') onQuotaSaved()
            },
          })
        : prefsState.status === 'error'
          ? h(C.ErrorBox, { error: prefsState.error, label: t('usage.qset.loadFailed'), onRetry: prefsState.reload })
          : h(C.Loading, { label: t('usage.qset.loading') }),
      h(
        'div',
        { style: { border: `0.5px solid ${TOKENS.border}`, borderRadius: 'var(--acc-radius)' } },
        h(
          'button',
          {
            type: 'button',
            className: 'acc-disclosure-head',
            'aria-expanded': catalogOpen,
            onClick: () => setCatalogOpen(!catalogOpen),
            style: { width: '100%', background: 'none', border: 0, textAlign: 'left' },
          },
          h('span', { 'aria-hidden': 'true', className: 'acc-muted', style: { marginRight: '6px' } }, catalogOpen ? '▾' : '▸'),
          h('span', { style: { fontSize: 12 } }, t('usage.qset.catalogLabel')),
        ),
        catalogOpen ? h('div', { style: { padding: '0 12px 10px' } }, h(QuotaCatalog, { t })) : null,
      ),
    )
  }

  /** Compact quota card: one row per source, details folded underneath. */
  function QuotaCard(props) {
    const { data, t, onRefresh, refreshing, error } = props
    const [detailsOpen, setDetailsOpen] = useState(false)
    const [settingsOpen, setSettingsOpen] = useState(false)
    const [settingsVisited, setSettingsVisited] = useState(false)
    const providers = Array.isArray(data.providers) ? data.providers : []
    const openDesignRelevant = openDesignRelevantOf(data)
    const actions = h(
      'div',
      { className: 'acc-row', style: { gap: '6px', flexWrap: 'nowrap', alignItems: 'center' } },
      h(
        C.Badge,
        { tone: 'neutral', title: t('usage.quotaSourcesCount', { count: String(providers.length) }) },
        String(providers.length),
      ),
      h(
        C.Btn,
        {
          tone: 'ghost',
          icon: 'retry',
          onClick: onRefresh,
          disabled: refreshing === true,
          ariaLabel: t('usage.quotaRefresh'),
          title: t('usage.quotaRefresh'),
        },
        refreshing === true ? t('usage.quotaRefreshing') : t('usage.quotaRefresh'),
      ),
    )
    return h(
      C.Card,
      { title: t('usage.quotaTitle'), actions },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        error !== null && error !== undefined
          ? h(C.ErrorBox, { error, label: t('usage.quotaFailed'), onRetry: onRefresh })
          : null,
        ...providers.map((provider, index) => {
          const plan = hostText(provider.plan)
          return h(
            'div',
            {
              key: String(provider.id || index),
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                minWidth: 0,
                ...(index === 0 ? {} : { borderTop: `0.5px solid ${TOKENS.border}`, paddingTop: '8px' }),
              },
            },
            h(
              'div',
              { className: 'acc-row', style: { gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: 13, color: TOKENS.text } }, providerLabel(provider)),
              plan.length > 0 ? h(C.Badge, { tone: 'neutral' }, plan) : null,
              provider.status === 'ok' ? null : h(C.Badge, { tone: 'warn' }, quotaStatusLabel(provider.status, t)),
            ),
            provider.status === 'ok' && Array.isArray(provider.windows) && provider.windows.length > 0
              ? h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', minWidth: 0, marginTop: '2px' } }, ...provider.windows.map((w) => miniWindowBar(w, t)))
              : h(
                  'span',
                  {
                    title: quotaSummary(provider, t),
                    style: { fontSize: 12, lineHeight: '18px', color: TOKENS.weak, textAlign: 'left', overflowWrap: 'anywhere', minWidth: 0 },
                  },
                  quotaSummaryShort(provider, t),
                ),
            provider.status === 'ok' && provider.balance
              ? h('span', { style: { fontSize: '12px', color: TOKENS.text, fontVariantNumeric: 'tabular-nums' } }, `${t('usage.quotaBalance')} ${amountText(provider.balance, t)}`)
              : null,
          )
        }),
        h(C.Disclosure, {
          open: detailsOpen,
          label: t('usage.quotaDetails'),
          onToggle: () => setDetailsOpen((value) => !value),
          children: h(QuotaDetails, { data, t, onRefresh, openDesignRelevant, refreshing }),
        }),
        h(
          'div',
          { className: 'acc-disclosure' },
          h(
            'button',
            {
              type: 'button',
              className: 'acc-disclosure-head',
              'aria-expanded': settingsOpen,
              onClick: () => { setSettingsVisited(true); setSettingsOpen((value) => !value) },
            },
            h('span', { className: 'acc-disclosure-caret', 'aria-hidden': 'true' }, settingsOpen ? '▾' : '▸'),
            h('strong', null, t('usage.qset.disclosureLabel')),
          ),
          settingsVisited
            ? h('div', { style: { display: settingsOpen ? 'block' : 'none' } }, h(QuotaSettingsPanel, { t, onQuotaSaved: () => onRefresh() }))
            : null,
        ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Trend and model section                                                   */
  /* ------------------------------------------------------------------------ */

  /* ------------------------------------------------------------------------ */
  /* Usage calendar heatmap                                                   */
  /* ------------------------------------------------------------------------ */

  /** @param {Date} date @returns {string} local YYYY-MM-DD */
  function localKeyOfDate(date) {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  /** @param {string} key @returns {Date} local noon, avoiding DST edges */
  function localNoonOfDay(key) {
    return new Date(`${key}T12:00:00`)
  }

  /** @param {string} key @param {number} delta @returns {string} */
  function shiftLocalDay(key, delta) {
    const date = localNoonOfDay(key)
    date.setDate(date.getDate() + delta)
    return localKeyOfDate(date)
  }

  /** @param {string} key @returns {number} ISO weekday, Monday=1 .. Sunday=7 */
  function weekdayOfDay(key) {
    const day = localNoonOfDay(key).getDay()
    return day === 0 ? 7 : day
  }

  /**
   * Build the calendar grid: `weeks` columns of seven days ending on today's
   * week. Known days come from `usage.calendar`; earlier/future cells stay
   * unknown so the heatmap never fabricates zero usage for missing history.
   * @param {Array<Record<string, any>>} days
   * @param {{ weeks: number, today: string, firstDay?: number }} options
   */
  function heatmapCells(days, options) {
    const byDate = new Map()
    for (const day of Array.isArray(days) ? days : []) {
      if (day !== null && typeof day === 'object' && typeof day.date === 'string') byDate.set(day.date, day)
    }
    const weeks = options.weeks
    const today = options.today
    const firstDay = options.firstDay ?? 1
    const endDate = localNoonOfDay(today)
    const endWeekday = weekdayOfDay(today)
    // Days from today until the last day of this week (Sunday for Monday-start):
    // gridEnd lands on the week's last day, never on next Monday.
    const offset = (firstDay + 6 - endWeekday + 7) % 7
    const gridEnd = new Date(endDate)
    gridEnd.setDate(gridEnd.getDate() + offset)
    const total = weeks * 7
    const cells = []
    for (let index = 0; index < total; index += 1) {
      const date = new Date(gridEnd)
      date.setDate(gridEnd.getDate() - (total - 1 - index))
      const key = localKeyOfDate(date)
      const day = byDate.get(key) ?? null
      cells.push({
        date: key,
        row: (weekdayOfDay(key) - firstDay + 7) % 7,
        column: Math.floor(index / 7),
        future: key > today,
        known: day !== null,
        day,
      })
    }
    return cells
  }

  /** @param {any} cell @param {'tokens' | 'cost'} metric @returns {number | null} */
  function heatmapDayCurrencies(day) {
    const set = new Set()
    for (const code of Array.isArray(day?.currencies) ? day.currencies : []) {
      if (typeof code === 'string' && code.length > 0) set.add(code)
    }
    if (typeof day?.currency === 'string' && day.currency.length > 0) set.add(day.currency)
    return [...set].sort()
  }

  function heatmapValue(cell, metric) {
    if (cell === null || cell === undefined || cell.known !== true) return null
    if (metric === 'cost') {
      if (typeof cell.day?.cost === 'number' && Number.isFinite(cell.day.cost)) return cell.day.cost
      const map = cell.day?.costByCurrency !== null && typeof cell.day?.costByCurrency === 'object' ? cell.day.costByCurrency : null
      if (map !== null) {
        for (const code of Object.keys(map).sort()) {
          if (typeof map[code] === 'number' && map[code] > 0) return map[code]
        }
      }
      return null
    }
    const tokens = Number(cell.day?.totals?.totalTokens ?? 0)
    return Number.isFinite(tokens) ? tokens : 0
  }

  /** @param {number | null} value @param {number[]} busy @returns {number} */
  function heatmapLevel(value, busy) {
    if (value === null || value === undefined || value <= 0 || busy.length === 0) return 0
    const marks = [0.25, 0.5, 0.75].map((point) => busy[Math.floor((busy.length - 1) * point)])
    return 1 + marks.filter((mark) => value > mark).length
  }

  /** @param {any} cell @param {'tokens' | 'cost'} metric @param {Function} t @returns {string} */
  function describeHeatmapCell(cell, metric, t) {
    if (cell === null || cell === undefined) return ''
    if (cell.known !== true) return `${cell.date} · ${t('usage.heatmapNoData')}`
    const day = cell.day
    if (metric === 'cost') {
      if (day?.hasData !== true) return `${cell.date} · ${t('usage.heatmapNoUsage')}`
      const codes = heatmapDayCurrencies(day)
      if (codes.length > 1) {
        const map = day.costByCurrency !== null && typeof day.costByCurrency === 'object' ? day.costByCurrency : null
        const parts = map
          ? codes.map((code) => (typeof map[code] === 'number' ? `${code === 'CNY' ? '¥' : '$'}${Number(map[code].toFixed(4))} ${code}` : code))
          : codes
        return t('usage.heatmapMixedCost', { date: cell.date, items: parts.join(' + ') })
      }
      if (typeof day.cost === 'number' && typeof day.currency === 'string' && day.currency.length > 0) {
        return `${cell.date} · ${ACC.fmt.money(day.cost, day.currency)}`
      }
      return `${cell.date} · ${t('usage.heatmapNoCost')}`
    }
    const tokens = Number(day?.totals?.totalTokens ?? 0)
    if (tokens <= 0) return `${cell.date} · ${t('usage.heatmapNoUsage')}`
    return t('usage.heatmapPoint', {
      date: cell.date,
      tokens: num(tokens),
      calls: num(Number(day?.totals?.calls ?? 0)),
    })
  }

  /** Compact token count for stats cards: 3.16B / 1.2亿 style short label with full value in tooltip. */
  function compactTokens(value) {
    const n = Number(value) || 0
    if (n >= 1_000_000_000) return `${Number((n / 1_000_000_000).toFixed(2))}B tokens`
    if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M tokens`
    if (n >= 10_000) return `${Number((n / 1_000).toFixed(1))}K tokens`
    return `${num(n)} tokens`
  }

  /** @param {{ label: string, value: string, hint?: string, title?: string }} props */
  function CalendarStat(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
      h('span', { className: 'acc-stat-label' }, props.label),
      h(
        'span',
        {
          className: 'acc-stat-value',
          title: props.title ?? props.value,
          style: { fontSize: 15, lineHeight: '22px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        },
        props.value,
      ),
      props.hint ? h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, props.hint) : null,
    )
  }

  /** @param {{ days: any[], today: string, t: Function }} props */
  function CalendarStats(props) {
    const { days, today, t } = props
    const byDate = new Map(days.map((day) => [day.date, day]))
    let peak = null
    let activeDays = 0
    let unpricedDays = 0
    for (const day of days) {
      const tokens = Number(day?.totals?.totalTokens ?? 0)
      if (day?.hasData === true) {
        activeDays += 1
        if (Number(day.unpricedCount ?? 0) > 0) unpricedDays += 1
      }
      if (tokens > 0 && (peak === null || tokens > peak.tokens)) peak = { date: day.date, tokens }
    }
    let currentStreak = 0
    let cursor = today
    while (byDate.has(cursor)) {
      const tokens = Number(byDate.get(cursor)?.totals?.totalTokens ?? 0)
      if (tokens <= 0) break
      currentStreak += 1
      cursor = shiftLocalDay(cursor, -1)
    }
    let longestStreak = 0
    let run = 0
    for (const day of days) {
      if (Number(day?.totals?.totalTokens ?? 0) > 0) {
        run += 1
        if (run > longestStreak) longestStreak = run
      } else {
        run = 0
      }
    }
    const totalTokens = days.reduce((sum, day) => sum + Number(day?.totals?.totalTokens ?? 0), 0)
    const totalCalls = days.reduce((sum, day) => sum + Number(day?.totals?.calls ?? 0), 0)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h(
        'div',
        { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } },
        t('usage.calendarTotals', { days: String(days.length), tokens: num(totalTokens), calls: num(totalCalls) }),
      ),
      h(
        'div',
        { className: 'acc-stat-grid is-compact', style: { gap: '8px 12px' } },
        h(CalendarStat, {
          label: t('usage.calendarPeakDay'),
          value: peak === null ? '—' : compactTokens(peak.tokens),
          hint: peak === null ? undefined : monthDay(peak.date),
          title: peak === null ? undefined : `${peak.date} · ${num(peak.tokens)} tokens`,
        }),
        h(CalendarStat, { label: t('usage.calendarActiveDays'), value: t('usage.calendarDays', { count: num(activeDays) }) }),
        h(CalendarStat, { label: t('usage.calendarCurrentStreak'), value: t('usage.calendarDays', { count: num(currentStreak) }) }),
        h(CalendarStat, { label: t('usage.calendarLongestStreak'), value: t('usage.calendarDays', { count: num(longestStreak) }) }),
        h(CalendarStat, { label: t('usage.calendarUnpricedDays'), value: t('usage.calendarDays', { count: num(unpricedDays) }) }),
      ),
    )
  }

  /** @param {{ days: any[], today: string, retentionDays: number, t: Function }} props */
  function UsageHeatmap(props) {
    const { days, today, retentionDays, t } = props
    const weeks = Number(props.weeks) > 0 ? Number(props.weeks) : 26
    const [metric, setMetric] = useState('tokens')
    const [selectedDate, setSelectedDate] = useState(today)
    const cells = heatmapCells(days, { weeks, today })
    const activeDate = cells.some((cell) => cell.date === selectedDate) ? selectedDate : today
    const selectedIndex = Math.max(0, cells.findIndex((cell) => cell.date === activeDate))
    const selected = cells[selectedIndex] ?? null
    const busy = cells
      .map((cell) => heatmapValue(cell, metric))
      .filter((value) => typeof value === 'number' && value > 0)
      .sort((left, right) => left - right)
    const currencies = new Set()
    for (const day of days) for (const code of heatmapDayCurrencies(day)) currencies.add(code)
    const hasMixedDay = days.some((day) => heatmapDayCurrencies(day).length > 1)
    const metricLabel = metric === 'tokens' ? t('usage.heatmapTokens') : t('usage.heatmapCost')
    const summary = t('usage.heatmapAria', { weeks: String(weeks), metric: metricLabel })
    const selectCell = (date) => {
      if (typeof date === 'string' && date.length > 0) setSelectedDate(date)
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 10px', flexWrap: 'wrap' } },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px', flexWrap: 'wrap' } },
          h(
            'select',
            {
              className: 'acc-select',
              'aria-label': t('usage.heatmapWeeksAria'),
              value: String(weeks),
              onChange: (event) => props.onWeeksChange?.(Number(event.target.value)),
            },
            [4, 13, 26, 52].map((count) =>
              h('option', { key: String(count), value: String(count) }, t('usage.heatmapWeeks', { weeks: String(count) })),
            ),
          ),
          h(
            'div',
            { className: 'acc-tabs', role: 'group', 'aria-label': t('usage.heatmapMetric'), style: { maxWidth: '100%' } },
            h(
              'button',
              {
                type: 'button',
                className: `acc-tab${metric === 'tokens' ? ' is-active' : ''}`,
                'aria-pressed': metric === 'tokens',
                onClick: () => setMetric('tokens'),
              },
              t('usage.heatmapTokens'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: `acc-tab${metric === 'cost' ? ' is-active' : ''}`,
                'aria-pressed': metric === 'cost',
                onClick: () => setMetric('cost'),
              },
              t('usage.heatmapCost'),
            ),
          ),
        ),
        h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.heatmapLegend')),
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minHeight: '18px' } },
        h(
          'div',
          { 'data-heatmap-readout': 'true', 'aria-live': 'polite', style: { fontSize: 12, lineHeight: '18px', color: TOKENS.text, minHeight: '18px', minWidth: 0 } },
          selected === null ? '' : describeHeatmapCell(selected, metric, t),
        ),
        h('input', {
          type: 'range',
          className: 'acc-heatmap-range',
          'aria-label': t('usage.heatmapRange'),
          'aria-valuetext': selected === null ? '' : describeHeatmapCell(selected, metric, t),
          min: 0,
          max: Math.max(0, cells.length - 1),
          value: selectedIndex,
          onChange: (event) => selectCell(cells[Number(event.target.value)]?.date || today),
        }),
      ),
      h(
        'svg',
        {
          className: 'acc-heatmap',
          viewBox: `0 0 ${weeks * 14} 98`,
          role: 'img',
          'aria-label': summary,
        },
        cells.map((cell) => {
          const value = heatmapValue(cell, metric)
          return h(
            'rect',
            {
              key: cell.date,
              x: cell.column * 14,
              y: cell.row * 14,
              width: 11,
              height: 11,
              rx: 2,
              'data-level': String(heatmapLevel(value, busy)),
              'data-unknown': cell.known === true && cell.future !== true ? 'false' : 'true',
              'data-selected': selected !== null && selected.date === cell.date ? 'true' : 'false',
              style: { cursor: 'pointer' },
              onMouseEnter: () => selectCell(cell.date),
              onClick: () => selectCell(cell.date),
            },
            h('title', null, describeHeatmapCell(cell, metric, t)),
          )
        }),
      ),
      metric === 'cost' && (currencies.size > 1 || hasMixedDay)
        ? h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.heatmapMultiCurrencyNote'))
        : null,
      days.length < Math.min(weeks * 7, retentionDays > 0 ? retentionDays : Infinity) && days.length > 0
        ? h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.heatmapPartialWindowNote', { count: num(days.length) }))
        : null,
    )
  }

  /** @param {{ t: Function, nonce?: number }} props */
  function CalendarPanel(props) {
    const { t, nonce = 0 } = props
    const [weeks, setWeeks] = useState(26)
    const requestDays = Math.max(182, weeks * 7)
    const state = ACC.useAsync((context) => ACC.api('usage.calendar', { days: requestDays }, context), [requestDays, nonce])
    if (state.status === 'loading' && state.data === undefined) {
      return h(C.Loading, { label: t('usage.heatmapLoading'), list: true })
    }
    if (state.status === 'error') {
      const error = state.error || {}
      const missing = ['not_found', 'not_supported', 'not_ready', 'protocol'].includes(String(error.code ?? '')) || /未知方法|unknown method/i.test(String(error.message ?? ''))
      if (missing) return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.heatmapUnavailable'))
      return h(C.ErrorBox, { error: state.error, label: t('usage.heatmapFailed'), onRetry: state.reload })
    }
    const data = state.data !== null && typeof state.data === 'object' ? state.data : null
    if (data === null || data.available !== true) {
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.heatmapUnavailable'))
    }
    const days = Array.isArray(data.days) ? data.days : []
    const today = typeof data.today === 'string' && data.today.length > 0 ? data.today : String(days[days.length - 1]?.date ?? '')
    const hasAnyData = days.some((day) => day?.hasData === true)
    if (!hasAnyData && today.length > 0) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '10px', borderTop: `0.5px solid ${TOKENS.border}` } },
        h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 500, color: TOKENS.text } }, t('usage.calendarTitle')),
        h(C.Empty, {
          title: data.pending === true ? t('usage.pendingTitle') : t('usage.calendarNoHistory'),
          hint: data.historyReplay === false && data.since
            ? t('usage.calendarSinceHint', { since: String(data.since).slice(0, 10) })
            : t('usage.calendarNoHistoryHint'),
          icon: 'inbox',
        }),
      )
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '10px', borderTop: `0.5px solid ${TOKENS.border}` } },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 500, color: TOKENS.text } }, t('usage.calendarTitle')),
        h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.calendarHint')),
      ),
      h(CalendarStats, { days, today, t }),
      h(UsageHeatmap, { days, today, retentionDays: Number(data.retentionDays ?? 0), weeks, onWeeksChange: setWeeks, t }),
    )
  }

  /**
   * Model table over the trend window, loaded only when the section opens.
   * @param {{ t: Function }} props
   */
  /** Render a formatted cost plus optional period delta and outlier warning. */
  function costWithInsights(row, currency, t, options = {}) {
    const text = typeof row?.cost === 'number' && currency ? ACC.fmt.money(row.cost, currency) : '—'
    const delta = row?.delta && typeof row.delta === 'object' ? row.delta.cost : null
    const outlier = row?.outlier === true
    const multiple = typeof row?.multiple === 'number' && Number.isFinite(row.multiple) && row.multiple >= 1 ? row.multiple : null
    const deltaText = typeof delta === 'number' && Number.isFinite(delta)
      ? (delta > 0 ? `+${delta}%` : `${delta}%`)
      : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '2px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end', gap: '4px' } },
        h('span', null, text),
        outlier
          ? h(C.Badge, { tone: 'warn', title: t('usage.outlierTitle', { factor: String(options.factor ?? ''), multiple: multiple !== null ? String(multiple.toFixed(1)) : '' }) }, multiple !== null ? t('usage.outlierBadge', { multiple: Number(multiple.toFixed(1)) }) : t('usage.outlierBadgeShort'))
          : null,
      ),
      deltaText !== null
        ? h('span', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '14px' } }, t('usage.deltaVsPrev', { value: deltaText }))
        : null,
    )
  }

  function ModelTable(props) {
    const t = props.t
    const nonce = Number(props.nonce ?? 0)
    const onOpenPricing = props.onOpenPricing
    const [query, setQuery] = useState('')
    const [sortBy, setSortBy] = useState('cost')
    const [onlyUnpriced, setOnlyUnpriced] = useState(false)
    const [showAllModels, setShowAllModels] = useState(false)
    const state = ACC.useAsync((context) => ACC.api('usage.byModel', { days: TREND_DAYS }, context), [nonce])
    if (state.status === 'loading' && !state.data) return h(C.Loading, { label: t('usage.modelsLoading'), list: true })
    if (state.status === 'error' && !state.data) {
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
    const stateOf = (row) => (row && typeof row.pricingState === 'string' ? row.pricingState : (row?.cost === null || row?.cost === undefined ? 'unpriced' : 'priced'))
    const needsPrice = (row) => stateOf(row) !== 'priced'
    const unpricedCount = rows.filter(needsPrice).length
    const effectiveOnlyUnpriced = onlyUnpriced && unpricedCount > 0
    const needle = query.trim().toLowerCase()
    const filtered = rows.filter((row) => {
      if (effectiveOnlyUnpriced && !needsPrice(row)) return false
      if (needle.length === 0) return true
      const model = String(row?.model ?? '').toLowerCase()
      const providers = Array.isArray(row?.providers) ? row.providers.map((e) => String(e?.provider ?? '').toLowerCase()).join(' ') : ''
      return model.includes(needle) || providers.includes(needle)
    })
    const sorted = [...filtered].sort((left, right) => {
      const lt = left?.totals || {}
      const rt = right?.totals || {}
      if (sortBy === 'tokens') return Number(rt.totalTokens ?? 0) - Number(lt.totalTokens ?? 0)
      if (sortBy === 'calls') return Number(rt.calls ?? 0) - Number(lt.calls ?? 0)
      const lc = typeof left?.cost === 'number' ? left.cost : -1
      const rc = typeof right?.cost === 'number' ? right.cost : -1
      if (rc !== lc) return rc - lc
      return Number(rt.totalTokens ?? 0) - Number(lt.totalTokens ?? 0)
    })

    const sortBtn = (id, label) => h(
      'button',
      {
        key: id,
        type: 'button',
        className: `acc-tab${sortBy === id ? ' is-active' : ''}`,
        'aria-pressed': sortBy === id,
        onClick: () => setSortBy(id),
      },
      label,
    )

    const toolbar = h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
      h('input', {
        type: 'search',
        className: 'acc-input',
        value: query,
        placeholder: t('usage.modelFilterPlaceholder'),
        'aria-label': t('usage.modelFilterLabel'),
        style: { flex: '1 1 140px', minWidth: 0, width: 'auto' },
        onChange: (event) => setQuery(event.target.value),
      }),
      h('div', { className: 'acc-tabs', role: 'group', 'aria-label': t('usage.modelSortLabel') },
        sortBtn('cost', t('usage.statCost')),
        sortBtn('tokens', 'Tokens'),
        sortBtn('calls', t('usage.modelSortCalls')),
      ),
      unpricedCount > 0 || onlyUnpriced
        ? h(
            'button',
            {
              type: 'button',
              className: `acc-btn ${effectiveOnlyUnpriced ? 'acc-btn-primary' : 'acc-btn-ghost'}`,
              'aria-pressed': effectiveOnlyUnpriced,
              disabled: unpricedCount === 0 && !onlyUnpriced,
              onClick: () => setOnlyUnpriced(!onlyUnpriced),
              'aria-label': t('usage.modelOnlyUnpriced', { count: num(unpricedCount) }),
            },
            t('usage.modelOnlyUnpriced', { count: num(unpricedCount) }),
          )
        : null,
      needle.length > 0 || effectiveOnlyUnpriced
        ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.modelFilteredCount', { shown: num(sorted.length), total: num(rows.length) }))
        : null,
    )

    const collapsedView = !showAllModels && needle.length === 0 && !effectiveOnlyUnpriced
    const visibleRows = collapsedView ? sorted.slice(0, 10) : sorted
    const table = sorted.length === 0
      ? h(C.Empty, { title: t('usage.modelFilterEmpty'), icon: 'inbox' })
      : h(
          C.Table,
          {
            columns: [
              {
                key: 'model',
                label: t('usage.byModelColumnModel'),
                render: (row) => {
                  const modelName = hostText(row.model) || '—'
                  const providers = Array.isArray(row.providers)
                    ? row.providers.map((entry) => hostText(entry?.provider)).filter((entry) => entry.length > 0)
                    : []
                  const price = typeof row.perMillion === 'number' && Number.isFinite(row.perMillion)
                    ? `${ACC.fmt.money(row.perMillion, row.currency || singleCurrency || 'USD', 3)}/M`
                    : null
                  const sub = [providers.join(', '), price].filter(Boolean).join(' · ')
                  return h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 } },
                    h('span', { title: modelName, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, modelName),
                    sub.length > 0
                      ? h('span', { style: { fontSize: 11, color: TOKENS.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, sub)
                      : null,
                  )
                },
              },
              {
                key: 'tokens',
                label: t('usage.byModelColumnTokens'),
                align: 'right',
                render: (row) => {
                  const calls = num(Number(row?.totals?.calls ?? 0))
                  return h(
                    'div',
                    { style: { display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1px', minWidth: 0 } },
                    h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, num(Number(row?.totals?.totalTokens ?? 0))),
                    h('span', { style: { fontSize: 11, color: TOKENS.faint, fontVariantNumeric: 'tabular-nums' } }, t('usage.callsShort', { count: calls })),
                  )
                },
              },
              {
                key: 'cost',
                label: t('usage.byModelColumnCost'),
                align: 'right',
                render: (row) => {
                  const pstate = stateOf(row)
                  const cbc = row.costByCurrency && typeof row.costByCurrency === 'object' ? Object.entries(row.costByCurrency) : []
                  let costNode
                  if (pstate !== 'unpriced' && cbc.length > 1) {
                    const text = cbc.slice(0, 2).map(([cur, val]) => ACC.fmt.money(Number(val), cur)).join(' + ') + (cbc.length > 2 ? ` +${cbc.length - 2}` : '')
                    costNode = h('span', { title: t('usage.multiCurrency'), style: { fontVariantNumeric: 'tabular-nums' } }, text)
                  } else {
                    costNode = costWithInsights(row, row.currency || singleCurrency, t)
                  }
                  const targetProvider = Array.isArray(row.unpricedProviders) && row.unpricedProviders.length > 0
                    ? String(row.unpricedProviders[0] || '')
                    : (Array.isArray(row.providers) && row.providers.length > 0 ? String(row.providers[0].provider || '') : '')
                  return h(
                    'div',
                    { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } },
                    costNode,
                    pstate === 'partial' ? h(C.Badge, { tone: 'warn' }, t('usage.partialPriceBadge')) : null,
                    needsPrice(row) && typeof onOpenPricing === 'function'
                      ? h(
                          C.Btn,
                          { tone: 'ghost', onClick: () => onOpenPricing(String(row.model || ''), targetProvider) },
                          t('usage.pricingAddPrice'),
                        )
                      : null,
                  )
                },
              },
            ],
            rows: visibleRows,
          },
        )

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 } },
      toolbar,
      table,
      sorted.length > 10 && needle.length === 0 && !effectiveOnlyUnpriced
        ? h(
            'div',
            { className: 'acc-row' },
            h('button', {
              type: 'button',
              className: 'acc-btn acc-btn-ghost',
              'aria-pressed': showAllModels,
              onClick: () => setShowAllModels(!showAllModels),
            }, showAllModels ? t('usage.modelsCollapseList') : t('usage.modelsExpandAll', { count: num(sorted.length) })),
          )
        : null,
    )
  }

  /**
   * Provider table over the same trend window, loaded lazily the first time the
   * provider view is selected and kept mounted afterwards so switching back does
   * not repeat the request.
   * @param {{ t: Function, nonce?: number }} props
   */
  function ProviderTable(props) {
    const t = props.t
    const nonce = Number(props.nonce ?? 0)
    const state = ACC.useAsync((context) => ACC.api('usage.byProvider', { days: TREND_DAYS }, context), [nonce])
    if (state.status === 'loading' && (state.data === undefined || state.data === null)) {
      return h(C.Loading, { label: t('usage.providersLoading'), list: true })
    }
    if (state.status === 'error') {
      const error = state.error || {}
      const unknownMethod = error.code === 'not_found' || /未知方法|unknown method/i.test(String(error.message ?? ''))
      if (unknownMethod) return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.providersUnavailable'))
      return h(C.ErrorBox, { error, label: t('usage.providersFailed'), onRetry: state.reload })
    }
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      const reason = hostText(data.reason)
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, reason.length > 0 ? reason : t('usage.providersUnavailable'))
    }
    const rows = Array.isArray(data.providers) ? data.providers : []
    if (rows.length === 0) return h(C.Empty, { title: t('usage.providersEmpty'), hint: t('usage.providersEmptyHint'), icon: 'inbox' })
    const singleCurrency = Array.isArray(data.currencies) && data.currencies.length === 1 ? String(data.currencies[0]) : null
    return h(C.Table, {
      columns: [
        {
          key: 'provider',
          label: t('usage.byProviderColumnProvider'),
          render: (row) => {
            const name = row.unknown === true ? t('usage.unknownProvider') : (hostText(row.provider) || '—')
            return h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name)
          },
        },
        {
          key: 'models',
          label: t('usage.byProviderColumnModels'),
          align: 'right',
          render: (row) => num(Array.isArray(row.models) ? row.models.length : 0),
        },
        { key: 'calls', label: t('usage.byProviderColumnCalls'), align: 'right', render: (row) => num(Number(row?.totals?.calls ?? 0)) },
        { key: 'tokens', label: t('usage.byProviderColumnTokens'), align: 'right', render: (row) => num(Number(row?.totals?.totalTokens ?? 0)) },
        {
          key: 'cost',
          label: t('usage.byProviderColumnCost'),
          align: 'right',
          render: (row) => costWithInsights(row, row.currency || singleCurrency, t),
        },
      ],
      rows,
    })
  }

  /**
   * Trend body: compact 30-day strip plus the on-demand model/provider table.
   * @param {{ trend: Record<string, any>, tz: string, t: Function, nonce?: number }} props
   */
  function TrendModelsBody(props) {
    const { trend, tz, t, nonce = 0, onOpenPricing } = props
    const [providerView, setProviderView] = useState(false)
    const [providerVisited, setProviderVisited] = useState(false)
    const view = providerView ? 'provider' : 'model'
    const changeView = (next) => {
      const provider = next === 'provider'
      setProviderView(provider)
      if (provider) setProviderVisited(true)
    }
    const toggle = h(
      'div',
      { className: 'acc-tabs', role: 'group', 'aria-label': t('usage.trendViewLabel') },
      h(
        'button',
        {
          type: 'button',
          className: `acc-tab${view === 'model' ? ' is-active' : ''}`,
          'aria-pressed': view === 'model',
          onClick: () => changeView('model'),
        },
        t('usage.trendViewModel'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: `acc-tab${view === 'provider' ? ' is-active' : ''}`,
          'aria-pressed': view === 'provider',
          onClick: () => changeView('provider'),
        },
        t('usage.trendViewProvider'),
      ),
    )
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 12px' } },
        h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.tzNote', { tz })),
        trend.truncated === true
          ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.truncatedCompact', {
            shown: String(Array.isArray(trend.providers) ? trend.providers.length : 0),
            total: String(trend.totalProviders ?? (Array.isArray(trend.providers) ? trend.providers.length : 0)),
          }))
          : null,
      ),
      h(CalendarPanel, { t, nonce }),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 12px' } },
        h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 500, color: TOKENS.text } }, view === 'provider' ? t('usage.byProviderTitle') : t('usage.byModelTitle')),
        toggle,
      ),
      h(
        'div',
        { style: { display: view === 'model' ? 'flex' : 'none', flexDirection: 'column', gap: '6px', minWidth: 0 } },
        h(ModelTable, { t, nonce: props.nonce, onOpenPricing }),
      ),
      providerVisited
        ? h(
            'div',
            { style: { display: view === 'provider' ? 'flex' : 'none', flexDirection: 'column', gap: '6px', minWidth: 0 } },
            h(ProviderTable, { t, nonce: props.nonce }),
          )
        : null,
    )
  }

  function TrendModelsSection(props) {
    const { trend, tz, t, nonce, onOpenPricing } = props
    const [open, setOpen] = useState(false)
    const days = Number(trend?.days)
    const totals = trend?.totals && typeof trend.totals === 'object' ? trend.totals : {}
    const hint = t('usage.trendModelsHintWithTotals', {
      days: String(days > 0 ? days : TREND_DAYS),
      tokens: num(Number(totals.totalTokens ?? 0)),
      calls: num(Number(totals.calls ?? 0)),
    })
    return h(C.Disclosure, {
      open,
      label: t('usage.trendModelsTitle'),
      hint,
      onToggle: () => setOpen((value) => !value),
      children: h(TrendModelsBody, {
        trend: trend && typeof trend === 'object' ? trend : {},
        tz,
        t,
        nonce,
        onOpenPricing,
      }),
    })
  }

  /* ------------------------------------------------------------------------ */
  /* Records section                                                           */
  /* ------------------------------------------------------------------------ */

  /** Recent-call table, loaded only when the section opens. */
  function RecordsBody(props) {
    const t = props.t
    const nonce = Number(props.nonce ?? 0)
    const [rawLimit, setLimit] = ACC.useState(50)
    const limit = rawLimit === 200 ? 200 : 50
    const state = ACC.useAsync((context) => ACC.api('usage.records', { days: TREND_DAYS, limit }, context), [limit, nonce])
    const unknownMethod = state.status === 'error' && (state.error?.code === 'not_found' || /未知方法|unknown method/i.test(String(state.error?.message ?? '')))
    if (unknownMethod) return null
    if (state.status === 'loading' && !state.data) return h(C.Loading, { label: t('usage.recordsLoading'), list: true })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, label: t('usage.recordsFailed'), onRetry: state.reload })
    const data = state.status === 'ready' && state.data !== null && typeof state.data === 'object' ? state.data : null
    if (data === null || data.available !== true) {
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.recordsUnavailable'))
    }
    const rows = Array.isArray(data.records) ? data.records : []
    const partialNotice = data.partial === true
      ? h(C.Notice, { tone: 'warn' }, t('usage.recordsPartial', { count: num(Number(data.sessionsSkippedSlow ?? 0)) }))
      : null
    if (rows.length === 0) {
      return partialNotice !== null
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, partialNotice, h(C.Empty, { title: t('usage.recordsEmpty'), hint: t('usage.recordsEmptyHint'), icon: 'inbox' }))
        : h(C.Empty, { title: t('usage.recordsEmpty'), hint: t('usage.recordsEmptyHint'), icon: 'inbox' })
    }
    const singleCurrency = Array.isArray(data.currencies) && data.currencies.length === 1 ? String(data.currencies[0]) : null
    const breakdown = (row) => t('usage.recordsBreakdown', {
      input: num(Number(row.uncachedInputTokens ?? 0)),
      read: num(Number(row.cacheReadTokens ?? 0)),
      write: num(Number(row.cacheWriteTokens ?? 0)),
      output: num(Number(row.outputTokens ?? 0)),
    })
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      partialNotice,
      h(C.Table, {
        columns: [
          { key: 'time', label: t('usage.recordsTime'), render: (row) => dateTime(row.at) },
          {
            key: 'model',
            label: t('usage.recordsModel'),
            render: (row) => {
              const model = hostText(row.model) || '—'
              const provider = row.provider ? hostText(row.provider) : ''
              return provider.length > 0 ? `${provider} · ${model}` : model
            },
          },
          {
            key: 'breakdown',
            label: t('usage.recordsDetail'),
            render: (row) => h(
              'span',
              { style: { fontSize: 11, color: TOKENS.faint, whiteSpace: 'nowrap' } },
              breakdown(row),
            ),
          },
          { key: 'tokens', label: t('usage.recordsTokens'), align: 'right', render: (row) => num(Number(row.totalTokens ?? 0)) },
          {
            key: 'cost',
            label: t('usage.recordsCost'),
            align: 'right',
            render: (row) => {
              const currency = row.currency || singleCurrency
              return typeof row.cost === 'number' && currency ? ACC.fmt.money(row.cost, currency) : '—'
            },
          },
        ],
        rows,
      }),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('span', { style: { fontSize: 11, color: TOKENS.faint } }, data.truncated === true
          ? t('usage.recordsTruncated', { shown: String(rows.length), total: String(data.total ?? rows.length) })
          : t('usage.recordsScopeSummary', { shown: num(rows.length), scanned: num(Number(data.sessionsScanned ?? 0)) })),
        h(
          'div',
          { className: 'acc-tabs', role: 'group', 'aria-label': t('usage.recordsLimitLabel') },
          [50, 200].map((count) =>
            h(
              'button',
              {
                key: String(count),
                type: 'button',
                className: `acc-tab${limit === count ? ' is-active' : ''}`,
                'aria-pressed': limit === count,
                title: t('usage.recordsLimitOption', { count: String(count) }),
                'aria-label': t('usage.recordsLimitOption', { count: String(count) }),
                onClick: () => setLimit(count),
              },
              String(count),
            ),
          ),
        ),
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
  const DIAGNOSE_ISSUE_KEYS = {
    'invalid-day-keys': 'usage.diagnoseIssueInvalidDayKeys',
    'stale-days': 'usage.diagnoseIssueStaleDays',
    'no-history-replay': 'usage.diagnoseIssueNoHistoryReplay',
    'replay-failed': 'usage.diagnoseIssueReplayFailed',
    'no-live-capture': 'usage.diagnoseIssueNoLiveCapture',
    'empty-ledger': 'usage.diagnoseIssueEmptyLedger',
  }

  /**
   * Result of one ledger self-check: availability, issue list, ledger stats and
   * replay/live-capture capability. Host prose that would leak CJK into English
   * is dropped in favour of the localized issue label.
   * @param {{ data: Record<string, any>, t: Function }} props
   */
  function DiagnoseResult(props) {
    const data = props.data
    const t = props.t
    if (data.available !== true) {
      const reason = hostText(data.reason)
      const hint = hostText(data.hint)
      return h(
        C.Notice,
        { tone: 'warn' },
        h('span', null, reason.length > 0 ? reason : t('usage.diagnoseUnavailable'), hint.length > 0 ? ` — ${hint}` : ''),
      )
    }
    const issues = Array.isArray(data.issues) ? data.issues : []
    const stats = data.stats !== null && typeof data.stats === 'object' ? data.stats : {}
    const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
    const ok = data.ok === true
    const firstDay = typeof stats.firstDay === 'string' ? stats.firstDay : ''
    const lastDay = typeof stats.lastDay === 'string' ? stats.lastDay : ''
    const range = firstDay.length > 0 || lastDay.length > 0 ? `${firstDay || '—'} → ${lastDay || '—'}` : '—'
    const replayWindow = t('usage.diagnoseReplayValue', {
      days: num(Number(data.replayWindowDays ?? 0)),
      sessions: num(Number(data.replaySessionLimit ?? 0)),
    })
    const lastError = hostText(source.lastError)
    const items = [
      { label: t('usage.diagnoseDays'), value: num(Number(stats.dayCount ?? 0)) },
      { label: t('usage.diagnoseRange'), value: range },
      { label: t('usage.diagnoseCalls'), value: num(Number(stats.calls ?? 0)) },
      { label: t('usage.diagnoseTokens'), value: num(Number(stats.totalTokens ?? 0)) },
      { label: t('usage.diagnoseCursor'), value: num(Number(stats.cursorSessions ?? 0)) },
      { label: t('usage.diagnoseReplay'), value: replayWindow },
      { label: t('usage.diagnoseEnabled'), value: data.enabled === true ? t('usage.switchOn') : t('usage.switchOff') },
      { label: t('usage.diagnoseCapable'), value: source.capable === true ? t('usage.diagnoseCapableYes') : t('usage.diagnoseCapableNo') },
      { label: t('usage.diagnoseHistory'), value: source.historyReplay === true ? t('usage.switchOn') : t('usage.switchOff') },
      { label: t('usage.diagnoseLive'), value: data.liveCapture === true ? t('usage.switchOn') : t('usage.switchOff') },
      { label: t('usage.diagnoseSourceStatus'), value: hostText(source.status) || '—' },
      { label: t('usage.kvReplay'), value: source.at ? dateTime(source.at) : t('usage.kvReplayNever') },
      { label: t('usage.diagnoseRetention'), value: typeof data.retentionDays === 'number' ? t('usage.retentionValue', { days: num(data.retentionDays) }) : '—' },
    ]
    if (lastError.length > 0) items.push({ label: t('usage.diagnoseLastError'), value: lastError })
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h(C.Badge, { tone: ok ? 'success' : 'warn' }, ok ? t('usage.diagnoseOk') : t('usage.diagnoseIssues', { count: String(issues.length) })),
      ),
      issues.length === 0
        ? h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.diagnoseNoIssues'))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            issues.map((issue, index) => {
              const code = String(issue?.code ?? '')
              const labelKey = DIAGNOSE_ISSUE_KEYS[code]
              const label = labelKey === undefined ? (hostText(code) || t('usage.diagnoseIssueGeneric')) : t(labelKey)
              const detail = hostText(issue?.detail)
              return h(
                'div',
                { key: `${code || 'issue'}-${index}`, className: 'acc-row', style: { gap: '6px', alignItems: 'baseline' } },
                h(C.Badge, { tone: issue?.severity === 'info' ? 'info' : 'warn' }, issue?.severity === 'info' ? t('usage.diagnoseSeverityInfo') : t('usage.diagnoseSeverityWarn')),
                h('span', { style: { fontSize: 12, color: TOKENS.text } }, label),
                detail.length > 0 ? h('span', { style: { fontSize: 11, color: TOKENS.weak } }, detail) : null,
              )
            }),
          ),
      h(C.KeyValues, { items }),
    )
  }

  /**
   * Button-triggered ledger self-check. Nothing is requested until the user asks;
   * the result stays cached for the current mount of Advanced.
   * @param {{ t: Function, refreshToken?: number }} props
   */
  function DiagnosePanel(props) {
    const t = props.t
    const refreshToken = Number(props.refreshToken ?? 0)
    const [nonce, setNonce] = useState(0)
    const state = ACC.useAsync((context) => {
      if (nonce === 0) return Promise.resolve(null)
      return ACC.api('usage.diagnose', {}, context)
    }, [nonce, refreshToken])
    const running = state.status === 'loading' && nonce > 0
    const run = () => setNonce((value) => value + 1)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('strong', { style: { fontSize: 13, color: TOKENS.text } }, t('usage.diagnoseTitle')),
        h(
          C.Btn,
          { tone: 'ghost', icon: 'check', disabled: running, onClick: run },
          running ? t('usage.diagnoseRunning') : nonce > 0 ? t('usage.diagnoseRerun') : t('usage.diagnoseRun'),
        ),
      ),
      nonce === 0 ? h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.diagnoseHint')) : null,
      running ? h(C.Loading, { label: t('usage.diagnoseLoading') }) : null,
      state.status === 'error'
        ? h(C.ErrorBox, { error: state.error, label: t('usage.diagnoseFailed'), onRetry: state.reload })
        : null,
      state.status === 'ready' && state.data !== null && state.data !== undefined && typeof state.data === 'object'
        ? h(DiagnoseResult, { data: state.data, t })
        : null,
    )
  }

  /**
   * Ledger rebuild controls. Both modes go through a blocking confirmation
   * because rebuilding reads every session log and has side effects on the
   * ledger; the result and any backend rejection stay visible in the panel.
   * @param {{ t: Function, onDone?: Function }} props
   */
  function RecomputePanel(props) {
    const t = props.t
    const [pendingMode, setPendingMode] = useState(null)
    const [running, setRunning] = useState(null)
    const [result, setResult] = useState(null)
    const [error, setError] = useState(null)
    const busy = running !== null
    const ask = (mode) => {
      if (busy) return
      setError(null)
      setResult(null)
      setPendingMode(mode)
    }
    const confirm = () => {
      const mode = pendingMode
      if (mode === null) return
      setPendingMode(null)
      setRunning(mode)
      setError(null)
      setResult(null)
      ACC.api('usage.recompute', { mode })
        .then((answer) => {
          const value = answer !== null && typeof answer === 'object' ? answer : { ok: true, mode }
          setResult(value)
          if (typeof props.onDone === 'function') props.onDone(value)
        })
        .catch((reason) => setError(reason))
        .finally(() => setRunning(null))
    }
    const close = () => {
      if (!busy) setPendingMode(null)
    }
    const resultText = result === null
      ? ''
      : t('usage.recomputeDone', {
          sessions: num(Number(result.sessions ?? 0)),
          calls: num(Number(result.calls ?? 0)),
          days: num(Number(result.days ?? 0)),
        })
    const failedSessions = result !== null ? Number(result.failed ?? 0) : 0
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h('strong', { style: { fontSize: 13, color: TOKENS.text } }, t('usage.recomputeTitle')),
      h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.recomputeHint')),
      h(
        'div',
        { className: 'acc-row', style: { gap: '8px' } },
        h(
          C.Btn,
          { tone: 'default', disabled: busy, onClick: () => ask('window'), title: t('usage.recomputeWindowHint') },
          t('usage.recomputeWindow'),
        ),
        h(
          C.Btn,
          { tone: 'default', disabled: busy, onClick: () => ask('full'), title: t('usage.recomputeFullHint') },
          t('usage.recomputeFull'),
        ),
      ),
      running !== null ? h(C.Loading, { label: t('usage.recomputing') }) : null,
      error !== null ? h(C.ErrorBox, { error, label: t('usage.recomputeFailed') }) : null,
      result !== null
        ? h(
            C.Notice,
            { tone: 'success' },
            h(
              'div',
              { className: 'acc-row', style: { gap: '6px' } },
              h('span', null, resultText),
              failedSessions > 0
                ? h('span', { className: 'acc-muted' }, t('usage.recomputeFailedSessions', { count: num(failedSessions) }))
                : null,
            ),
          )
        : null,
      pendingMode !== null
        ? h(
            C.Modal,
            {
              title: t('usage.recomputeConfirmTitle'),
              tone: 'warning',
              onClose: close,
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: close }, t('common.cancel')),
                h(C.Btn, { tone: 'primary', onClick: confirm }, t('usage.recomputeConfirm')),
              ),
            },
            h(
              C.Notice,
              { tone: 'warn' },
              pendingMode === 'full' ? t('usage.recomputeConfirmFull') : t('usage.recomputeConfirmWindow'),
            ),
            h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.recomputeConfirmEffect')),
          )
        : null,
    )
  }

  /**
   * Read-only list of supported quota flavours from `quota.catalog`. Loaded when
   * Advanced opens; each flavour is rendered with only safe (ASCII) host text.
   * @param {{ t: Function }} props
   */
  function QuotaCatalog(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('quota.catalog', {}, context), [])
    const data = state.status === 'ready' && state.data !== null && typeof state.data === 'object' ? state.data : null
    const flavors = data !== null && Array.isArray(data.flavors) ? data.flavors : []
    const unknownMethod = state.status === 'error' && (state.error?.code === 'not_found' || /未知方法|unknown method/i.test(String(state.error?.message ?? '')))
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('strong', { style: { fontSize: 13, color: TOKENS.text } }, t('usage.quotaCatalogTitle')),
        data !== null ? h(C.Badge, { tone: 'neutral' }, String(flavors.length)) : null,
      ),
      state.status === 'loading' ? h(C.Loading, { label: t('usage.quotaCatalogLoading') }) : null,
      unknownMethod
        ? h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.quotaCatalogUnavailable'))
        : state.status === 'error'
          ? h(C.ErrorBox, { error: state.error, label: t('usage.quotaCatalogFailed'), onRetry: state.reload })
          : null,
      data !== null && flavors.length === 0 ? h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.quotaCatalogEmpty')) : null,
      flavors.length > 0
        ? h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: '0 16px' } },
            flavors.map((item, index) => {
              const flavorRaw = String(item?.flavor || '—')
              const flavor = hostText(flavorRaw) || '—'
              const labelText = hostText(item?.label)
              const label = labelText.length > 0 && labelText !== flavor ? labelText : ''
              const kind = item?.kind === 'balance'
                ? t('usage.quotaKindBalance')
                : item?.kind === 'windows'
                  ? t('usage.quotaKindWindows')
                  : hostText(item?.kind)
              const files = Array.isArray(item?.loginFiles)
                ? item.loginFiles.map((entry) => hostText(entry)).filter((entry) => entry.length > 0)
                : []
              const envs = Array.isArray(item?.envs)
                ? item.envs.map((entry) => hostText(entry)).filter((entry) => entry.length > 0)
                : []
              const note = hostText(item?.note)
              return h(
                'div',
                {
                  key: flavorRaw,
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '1px',
                    minWidth: 0,
                    padding: '6px 0',
                    borderTop: index === 0 ? undefined : `0.5px solid ${TOKENS.border}`,
                  },
                },
                h(
                  'div',
                  { className: 'acc-row', style: { gap: '4px 6px' } },
                  h('span', { className: 'acc-mono', style: { fontSize: 12, color: TOKENS.text } }, flavor),
                  label.length > 0 ? h('span', { style: { fontSize: 12, color: TOKENS.weak } }, label) : null,
                  kind.length > 0 ? h(C.Badge, { tone: 'neutral' }, kind) : null,
                  item?.needsKey === true ? h(C.Badge, { tone: 'info' }, t('usage.quotaCatalogNeedsKey')) : null,
                ),
                files.length > 0 || envs.length > 0
                  ? h(
                      'div',
                      { className: 'acc-row', style: { gap: '2px 8px' } },
                      files.map((file) => h('span', { key: `file:${file}`, className: 'acc-mono', style: { fontSize: 11, color: TOKENS.faint } }, file)),
                      envs.length > 0
                        ? h('span', { style: { fontSize: 11, color: TOKENS.faint } }, t('usage.quotaCatalogEnvs', { envs: envs.join(' / ') }))
                        : null,
                    )
                  : null,
                note.length > 0
                  ? h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.faint } }, note)
                  : null,
              )
            }),
          )
        : null,
    )
  }

  /** Quota line when no usable source exists, plus OpenDesign sign-in when relevant. */
  function QuotaOffDetails(props) {
    const { data, t, onRefreshQuota, showOff } = props
    const relevant = openDesignRelevantOf(data)
    const od = useOpenDesignSession({ t, onDone: onRefreshQuota, enabled: relevant })
    const detection = data !== null && data !== undefined && data.detection && typeof data.detection === 'object' ? data.detection : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: `0.5px solid ${TOKENS.border}` } },
      showOff === false ? null : h('span', { style: { fontSize: 12, color: TOKENS.weak } }, t('usage.quotaOff')),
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
      // The page-level notice already reports the failure; do not repeat it here
      // or pair it with an "unconfigured" claim about stale data.
      if (data === null) return null
      return h(QuotaOffDetails, { data, t, onRefreshQuota, showOff: false })
    }
    return h(QuotaOffDetails, { data, t, onRefreshQuota })
  }

  /* ------------------------------------------------------------------------ */
  /* Pricing panel: sources, overrides and unpriced models                     */
  /* ------------------------------------------------------------------------ */

  const PRICE_ORIGIN_KEYS = {
    configured: 'usage.pricingOrigin.config',
    overrides: 'usage.pricingOrigin.overrides',
    table: 'usage.pricingOrigin.table',
    builtin: 'usage.pricingOrigin.builtin',
  }

  function emptyPriceForm() {
    return { model: '', provider: '', currency: 'USD', input: '', output: '', cacheRead: '', cacheWrite: '', offPeak: false, offPeakRatio: '' }
  }

  function priceFormFromEntry(entry) {
    const text = (value) => (value === undefined || value === null ? '' : String(value))
    return {
      model: text(entry?.model),
      provider: text(entry?.provider),
      currency: typeof entry?.currency === 'string' && entry.currency.length > 0 ? entry.currency : 'USD',
      input: text(entry?.input),
      output: text(entry?.output),
      cacheRead: text(entry?.cacheRead),
      cacheWrite: text(entry?.cacheWrite),
      offPeak: entry?.offPeak === true,
      offPeakRatio: text(entry?.offPeakRatio),
    }
  }

  function priceOverrideKey(entry) {
    return `${entry?.provider ?? ''}|${entry?.model ?? ''}|${entry?.currency ?? 'USD'}`
  }

  function formatRate(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (Number.isInteger(value)) return String(value)
    return String(Number(value.toFixed(6)))
  }

  function pricingField(label, control, hint) {
    return h(
      'label',
      { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, fontSize: 11, color: TOKENS.weak } },
      h('span', null, label),
      control,
      hint ? h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.faint } }, hint) : null,
    )
  }

  /** @param {{ t: Function, onChanged?: Function }} props */
  function PricingPanel(props) {
    const { t, onChanged } = props
    const [nonce, setNonce] = useState(0)
    const [form, setForm] = useState(() => (typeof props.initialModel === 'string' && props.initialModel.length > 0 ? { ...emptyPriceForm(), model: props.initialModel, provider: props.initialProvider || '' } : emptyPriceForm()))
    const [editing, setEditing] = useState(null)
    const [formError, setFormError] = useState(null)
    const [saving, setSaving] = useState(false)
    const [notice, setNotice] = useState('')
    const [pendingDelete, setPendingDelete] = useState(null)
    const [deleting, setDeleting] = useState(false)
    const state = ACC.useAsync((context) => ACC.api('usage.prices', {}, context), [nonce])

    const resetForm = () => {
      setForm(emptyPriceForm())
      setEditing(null)
      setFormError(null)
    }
    const updateField = (name, value) => {
      setFormError(null)
      setNotice('')
      setForm((previous) => ({ ...previous, [name]: value }))
    }
    const startAdd = (prefill) => {
      setEditing(null)
      setForm({ ...emptyPriceForm(), ...(prefill !== null && typeof prefill === 'object' ? prefill : {}) })
      setFormError(null)
      setNotice('')
      setPendingDelete(null)
    }
    const startEdit = (entry) => {
      setEditing(priceOverrideKey(entry))
      setForm(priceFormFromEntry(entry))
      setFormError(null)
      setNotice('')
      setPendingDelete(null)
    }
    const describeError = (error) => {
      const info = errorText(error, t('usage.pricingSaveFailed'))
      return info.hint.length > 0 ? `${info.message} — ${info.hint}` : info.message
    }
    const parseRequired = (raw) => {
      const text = String(raw ?? '').trim()
      if (text === '') return null
      const value = Number(text)
      return Number.isFinite(value) && value >= 0 ? value : null
    }
    const parseOptional = (raw) => {
      const text = String(raw ?? '').trim()
      if (text === '') return undefined
      const value = Number(text)
      return Number.isFinite(value) && value >= 0 ? value : null
    }
    const submit = async () => {
      if (saving) return
      const model = String(form.model ?? '').trim()
      if (model.length === 0) {
        setFormError({ message: t('usage.pricingInvalidModel') })
        return
      }
      const input = parseRequired(form.input)
      const output = parseRequired(form.output)
      if (input === null || output === null) {
        setFormError({ message: t('usage.pricingInvalidNumber') })
        return
      }
      const cacheRead = parseOptional(form.cacheRead)
      const cacheWrite = parseOptional(form.cacheWrite)
      if (cacheRead === null || cacheWrite === null) {
        setFormError({ message: t('usage.pricingInvalidNumber') })
        return
      }
      let offPeakRatio
      const ratioText = String(form.offPeakRatio ?? '').trim()
      if (ratioText !== '') {
        const ratio = Number(ratioText)
        if (!Number.isFinite(ratio) || !(ratio > 0) || !(ratio <= 1)) {
          setFormError({ message: t('usage.pricingInvalidRatio') })
          return
        }
        offPeakRatio = ratio
      }
      const entry = { model, currency: form.currency, input, output }
      const provider = String(form.provider ?? '').trim()
      if (provider.length > 0) entry.provider = provider
      if (cacheRead !== undefined) entry.cacheRead = cacheRead
      if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite
      if (form.offPeak === true) {
        entry.offPeak = true
        if (offPeakRatio !== undefined) entry.offPeakRatio = offPeakRatio
      } else if (ratioText !== '') {
        setFormError({ message: t('usage.pricingRatioNeedsOffPeak') })
        return
      }
      setSaving(true)
      setFormError(null)
      setNotice('')
      try {
        await ACC.api('usage.prices.set', { action: 'upsert', entry })
        setNotice('saved')
        resetForm()
        setNonce((value) => value + 1)
        if (typeof onChanged === 'function') onChanged()
        if (props.closeOnSave === true && typeof props.onClose === 'function') { props.onClose(); return }
      } catch (error) {
        setFormError(error)
      } finally {
        setSaving(false)
      }
    }
    const removePending = async () => {
      if (deleting || pendingDelete === null) return
      const target = pendingDelete
      setDeleting(true)
      setFormError(null)
      setNotice('')
      try {
        // Only target the exact entry shown (provider null means unscoped only).
        await ACC.api('usage.prices.set', {
          action: 'delete',
          model: target.model,
          provider: typeof target.provider === 'string' ? target.provider : null,
          currency: target.currency ?? 'USD',
        })
        if (editing === priceOverrideKey(target)) resetForm()
        setPendingDelete(null)
        setNotice('deleted')
        setNonce((value) => value + 1)
        if (typeof onChanged === 'function') onChanged()
      } catch (error) {
        setFormError(error)
      } finally {
        setDeleting(false)
      }
    }

    if (state.status === 'loading' && state.data === undefined) {
      return h(C.Loading, { label: t('usage.pricingLoading'), list: true })
    }
    if (state.status === 'error' && (state.data === undefined || state.data === null)) {
      const error = state.error || {}
      const missing = ['not_found', 'not_supported', 'not_ready', 'protocol'].includes(String(error.code ?? '')) || /未知方法|unknown method/i.test(String(error.message ?? ''))
      if (missing) return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.pricingUnavailable'))
      return h(C.ErrorBox, { error: state.error, label: t('usage.pricingFailed'), onRetry: state.reload })
    }
    const data = state.data !== null && typeof state.data === 'object' ? state.data : null
    if (data === null || data.available !== true) {
      return h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.pricingUnavailable'))
    }
    const counts = data.counts !== null && typeof data.counts === 'object' ? data.counts : {}
    const configuredCount = Number(counts.configured ?? 0)
    const overrideCount = Number(counts.overrides ?? 0)
    const tableCount = Number(counts.table ?? 0)
    const builtinCount = Number(counts.builtin ?? 0)
    const sourceText = priceSourceLabel(data, t, configuredCount + overrideCount + tableCount)
    const entries = Array.isArray(data.entries) ? data.entries : []
    const overrides = Array.isArray(data.overrides) ? data.overrides : []
    const unpriced = Array.isArray(data.unpriced) ? data.unpriced : []
    const totalEntries = Number(data.totalEntries ?? entries.length)
    const peak = data.peak !== null && typeof data.peak === 'object' ? data.peak : null
    const peakText = peakLabel(peak, t)
    const summaryItems = [
      { label: t('usage.pricingSource'), value: sourceText },
      {
        label: t('usage.pricingCounts'),
        value: t('usage.pricingCountsValue', {
          configured: num(configuredCount),
          overrides: num(overrideCount),
          table: num(tableCount),
          builtin: num(builtinCount),
        }),
      },
      { label: t('usage.pricingBuiltinAsOf'), value: typeof data.builtinAsOf === 'string' && data.builtinAsOf.length > 0 ? data.builtinAsOf : '—' },
      { label: t('usage.pricingTablePath'), value: typeof data.tablePath === 'string' && data.tablePath.length > 0 ? data.tablePath : t('usage.pricingTableMissing') },
      { label: t('usage.pricingPeak'), value: peakText.length > 0 ? peakText : '—' },
      { label: t('usage.pricingHolidays'), value: peak?.holidaysConfigured === true ? t('usage.pricingHolidaysConfigured') : t('usage.pricingHolidaysNone') },
      { label: t('usage.pricingOutlierFactor'), value: `×${formatRate(Number(data.outlierFactor ?? 3))}` },
    ]
    const overrideRows = overrides.map((entry) => {
      const key = priceOverrideKey(entry)
      const provider = typeof entry.provider === 'string' && entry.provider.length > 0 ? `${entry.provider} · ` : ''
      const offPeak = entry.offPeak === true || typeof entry.offPeakRatio === 'number'
        ? ` · off-peak ${formatRate(entry.offPeakRatio ?? undefined)}`
        : ''
      return h(
        'div',
        {
          key,
          className: 'acc-row',
          style: { justifyContent: 'space-between', gap: '6px 10px', flexWrap: 'wrap', padding: '4px 0' },
        },
        h(
          'span',
          { style: { fontSize: 12, color: TOKENS.text, minWidth: 0, overflowWrap: 'anywhere' } },
          `${provider}${entry.model} · ${entry.currency} · in ${formatRate(entry.input)} / out ${formatRate(entry.output)} · cacheR ${formatRate(entry.cacheRead)} / cacheW ${formatRate(entry.cacheWrite)}${offPeak}`,
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px', flex: 'none' } },
          h(C.Btn, { tone: 'ghost', onClick: () => startEdit(entry) }, t('usage.pricingEdit')),
          h(C.Btn, { tone: 'ghost', onClick: () => { setPendingDelete(entry); setFormError(null); setNotice('') } }, t('usage.pricingDelete')),
        ),
      )
    })
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 500, color: TOKENS.text } }, t('usage.pricingTitle')),
        h(C.Btn, { tone: 'ghost', icon: 'retry', disabled: state.status === 'loading', onClick: state.reload, ariaLabel: t('usage.pricingRefresh'), title: t('usage.pricingRefresh') }, t('usage.refresh')),
      ),
      h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.pricingNote')),
      h(C.KeyValues, { items: summaryItems }),
      data.overridesError
        ? h(C.Notice, { tone: 'danger' }, t('usage.pricingOverridesError', { reason: hostText(data.overridesError) }))
        : null,
      notice === 'saved' ? h(C.Notice, { tone: 'success' }, t('usage.pricingSaved')) : null,
      notice === 'deleted' ? h(C.Notice, { tone: 'success' }, t('usage.pricingDeleted')) : null,
      formError !== null ? h(C.Notice, { tone: 'danger' }, describeError(formError)) : null,
      unpriced.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
              h('span', { className: 'acc-section-title' }, t('usage.pricingUnpricedTitle')),
              Number(data.totalUnpriced ?? unpriced.length) > 10
                ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.pricingUnpricedTruncated', { total: num(Number(data.totalUnpriced ?? unpriced.length)) }))
                : null,
            ),
            h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.pricingFreeHint')),
            ...unpriced.slice(0, 10).map((row, index) =>
              h(
                'div',
                { key: `unpriced-${index}`, className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 10px', flexWrap: 'wrap' } },
                h(
                  'span',
                  { style: { fontSize: 11, color: TOKENS.weak, minWidth: 0, overflowWrap: 'anywhere' } },
                  t('usage.pricingUnpricedRow', {
                    provider: hostText(row.provider) || '—',
                    model: hostText(row.model) || '—',
                    tokens: num(Number(row.tokens ?? 0)),
                    calls: num(Number(row.calls ?? 0)),
                  }),
                ),
                h(C.Btn, { tone: 'ghost', onClick: () => startAdd({ model: row.model, provider: row.provider ?? '' }) }, t('usage.pricingAddPrice')),
              ),
            ),
          )
        : h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.pricingUnpricedNone')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('span', { className: 'acc-section-title' }, t('usage.pricingOverridesTitle')),
        overrides.length === 0 ? h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, t('usage.pricingOverridesNone')) : overrideRows,
        pendingDelete !== null
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px', border: `0.5px solid ${TOKENS.border}`, borderRadius: 'var(--acc-radius-sm)' } },
              h('span', { style: { fontSize: 12, color: TOKENS.text } }, t('usage.pricingDeleteConfirm')),
              h(
                'span',
                { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } },
                t('usage.pricingDeleteConfirmBody', {
                  provider: hostText(pendingDelete.provider) || '—',
                  model: hostText(pendingDelete.model) || '—',
                }),
              ),
              h(
                'div',
                { className: 'acc-row', style: { gap: '6px' } },
                h(C.Btn, { tone: 'ghost', disabled: deleting, onClick: () => setPendingDelete(null) }, t('common.cancel')),
                h(C.Btn, { tone: 'danger', disabled: deleting, onClick: removePending }, deleting ? t('common.loading') : t('usage.pricingDelete')),
              ),
            )
          : null,
      ),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: `0.5px solid ${TOKENS.border}` } },
        h('span', { className: 'acc-section-title' }, editing === null ? t('usage.pricingFormTitle') : t('usage.pricingEditTitle')),
        h(
          'div',
          { className: 'acc-grid-fit', style: { gap: '8px' } },
          pricingField(
            t('usage.pricingFormModel'),
            h('input', {
              className: 'acc-input',
              type: 'text',
              value: form.model,
              disabled: editing !== null,
              'aria-label': t('usage.pricingFormModel'),
              spellCheck: 'false',
              onChange: (event) => updateField('model', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormProvider'),
            h('input', {
              className: 'acc-input',
              type: 'text',
              value: form.provider,
              disabled: editing !== null,
              'aria-label': t('usage.pricingFormProvider'),
              spellCheck: 'false',
              onChange: (event) => updateField('provider', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormCurrency'),
            h(
              'select',
              {
                className: 'acc-select',
                value: form.currency,
                disabled: editing !== null,
                'aria-label': t('usage.pricingFormCurrency'),
                onChange: (event) => updateField('currency', event.target.value),
              },
              ['USD', 'CNY', 'EUR'].map((currency) => h('option', { key: currency, value: currency }, currency)),
            ),
          ),
          pricingField(
            t('usage.pricingFormInput'),
            h('input', {
              className: 'acc-input',
              type: 'number',
              min: 0,
              step: 'any',
              value: form.input,
              'aria-label': t('usage.pricingFormInput'),
              onChange: (event) => updateField('input', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormOutput'),
            h('input', {
              className: 'acc-input',
              type: 'number',
              min: 0,
              step: 'any',
              value: form.output,
              'aria-label': t('usage.pricingFormOutput'),
              onChange: (event) => updateField('output', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormCacheRead'),
            h('input', {
              className: 'acc-input',
              type: 'number',
              min: 0,
              step: 'any',
              value: form.cacheRead,
              'aria-label': t('usage.pricingFormCacheRead'),
              onChange: (event) => updateField('cacheRead', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormCacheWrite'),
            h('input', {
              className: 'acc-input',
              type: 'number',
              min: 0,
              step: 'any',
              value: form.cacheWrite,
              'aria-label': t('usage.pricingFormCacheWrite'),
              onChange: (event) => updateField('cacheWrite', event.target.value),
            }),
          ),
          pricingField(
            t('usage.pricingFormOffPeakRatio'),
            h('input', {
              className: 'acc-input',
              type: 'number',
              min: 0,
              max: 1,
              step: '0.01',
              value: form.offPeakRatio,
              disabled: form.offPeak !== true,
              placeholder: '0.5',
              'aria-label': t('usage.pricingFormOffPeakRatio'),
              onChange: (event) => updateField('offPeakRatio', event.target.value),
            }),
            form.offPeak === true && String(form.offPeakRatio).trim() === '' ? t('usage.pricingRatioDefaultHint') : undefined,
          ),
          h(
            'label',
            { className: 'acc-row', style: { gap: '6px', fontSize: 12, color: TOKENS.text, alignSelf: 'end', minHeight: '30px' } },
            h('input', {
              type: 'checkbox',
              checked: form.offPeak === true,
              'aria-label': t('usage.pricingFormOffPeak'),
              onChange: (event) => {
                const checked = event.target.checked
                setForm((previous) => ({ ...previous, offPeak: checked, offPeakRatio: checked ? previous.offPeakRatio : '' }))
                setFormError(null)
              },
            }),
            t('usage.pricingFormOffPeak'),
          ),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h(C.Btn, { tone: 'primary', disabled: saving, onClick: submit }, saving ? t('common.loading') : t('usage.pricingFormSave')),
          h(C.Btn, { tone: 'ghost', disabled: saving, onClick: resetForm }, t('usage.pricingFormCancel')),
          notice === 'saved' ? h('span', { style: { fontSize: '12px', color: TOKENS.weak } }, t('usage.pricingSaved')) : null,
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
          h('span', { className: 'acc-section-title' }, t('usage.pricingEntriesTitle')),
          totalEntries > entries.length
            ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('usage.pricingEntriesTruncated', { total: num(totalEntries), shown: num(entries.length) }))
            : null,
        ),
        entries.length === 0
          ? h('span', { className: 'acc-muted', style: { fontSize: 12 } }, t('usage.pricingEntriesEmpty'))
          : h(C.Table, {
              columns: [
                { key: 'model', label: t('usage.pricingColModel'), truncate: true },
                { key: 'provider', label: t('usage.pricingColProvider'), truncate: true },
                { key: 'currency', label: t('usage.pricingColCurrency'), align: 'right' },
                { key: 'input', label: t('usage.pricingColInput'), align: 'right', render: (row) => formatRate(row.input) },
                { key: 'output', label: t('usage.pricingColOutput'), align: 'right', render: (row) => formatRate(row.output) },
                { key: 'cacheRead', label: t('usage.pricingColCacheRead'), align: 'right', render: (row) => formatRate(row.cacheRead) },
                { key: 'cacheWrite', label: t('usage.pricingColCacheWrite'), align: 'right', render: (row) => formatRate(row.cacheWrite) },
                {
                  key: 'offPeak',
                  label: t('usage.pricingColOffPeak'),
                  render: (row) => (row.offPeak === true || typeof row.offPeakRatio === 'number'
                    ? formatRate(typeof row.offPeakRatio === 'number' ? row.offPeakRatio : Number(peak?.offPeakRatio ?? 0.5))
                    : '—'),
                },
                {
                  key: 'origin',
                  label: t('usage.pricingColOrigin'),
                  render: (row) => h(C.Badge, { tone: row.origin === 'overrides' ? 'info' : 'neutral' }, t(PRICE_ORIGIN_KEYS[row.origin] ?? PRICE_ORIGIN_KEYS.configured)),
                },
              ],
              rows: entries,
            }),
      ),
    )
  }

  /** Advanced body: log limit, scope, price caliber, consistency and replay detail. */
  function AdvancedBody(props) {
    const { overview, t, onRecomputed, onPricesChanged } = props
    const [refreshToken, setRefreshToken] = useState(0)
    const onRecomputeDone = useCallback(() => {
      setRefreshToken((value) => value + 1)
      if (typeof onRecomputed === 'function') onRecomputed()
    }, [onRecomputed])
    const source = overview.source && typeof overview.source === 'object' ? overview.source : {}
    const calibration = overview.calibration && typeof overview.calibration === 'object' ? overview.calibration : {}
    const consistency = overview.consistency && typeof overview.consistency === 'object' ? overview.consistency : {}
    const replay = overview.replay && typeof overview.replay === 'object' ? overview.replay : {}
    const partial = overview.partial && typeof overview.partial === 'object' ? overview.partial : {}
    const invalidDayKeys = Number(consistency.invalidDayKeyCount ?? 0)
    const partialVisible = partial.available === true && Number(partial.skippedLarge ?? 0) > 0
    const ids = Array.isArray(partial.ids) ? partial.ids.filter((id) => typeof id === 'string').slice(0, 5) : []
    const retentionDays = calibration.retentionDays ?? source.retentionDays
    const sinceText = source.since ? dateTime(source.since) : t('usage.scopeFullHistory')
    const items = [
      { label: t('usage.kvSince'), value: sinceText },
      { label: t('usage.kvRetention'), value: retentionDays !== undefined && retentionDays !== null ? t('usage.retentionValue', { days: String(retentionDays) }) : '—' },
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
      h(DiagnosePanel, { t, refreshToken }),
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
      h(
        'div',
        { style: { paddingTop: '10px', borderTop: `0.5px solid ${TOKENS.border}` } },
        h(RecomputePanel, { t, onDone: onRecomputeDone }),
      ),
    )
  }

  function AdvancedSection(props) {
    const { overview, t, onRecomputed, onPricesChanged } = props
    const [open, setOpen] = useState(false)
    return h(C.Disclosure, {
      open,
      label: t('usage.advancedTitle'),
      hint: t('usage.advancedHint'),
      onToggle: () => setOpen((value) => !value),
      children: h(AdvancedBody, {
        overview,
        t,
        onRecomputed,
        onPricesChanged,
      }),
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
        if (previous.data === undefined || previous.data === null) return { status: 'loading' }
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
    return h('div', { className: 'acc-usage-page', style: PAGE_STYLE }, children)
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
    const [pricingModal, setPricingModal] = useState(null)
    const openPricing = useCallback((model = '', provider = '') => setPricingModal({ model: model || '', provider: provider || '' }), [])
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
    const refreshAfterPricing = useCallback(() => {
      // Costs are computed from the latest price set at read time; re-reading the
      // ledger without forcing a session-log replay is enough, and the updated
      // generatedAt drives table/calendar refreshes once via overviewStamp.
      state.reload(false)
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
      // While the ledger replay is pending the page refreshes the overview every
      // 2 seconds; bumping the tables on each poll would abort and restart every
      // open table request before it could finish. Wait until replay settles,
      // then refresh them once with the fresh stamp.
      if (data !== null && data.pending === true) return
      setTablesNonce((value) => value + 1)
    }, [overviewStamp, data === null ? false : data.pending === true])

    const refreshQuota = useCallback(() => {
      quotaForceRef.current = true
      setQuotaNonce((value) => value + 1)
    }, [])

    const refreshAll = useCallback(() => {
      state.reload(true)
      refreshQuota()
    }, [state.reload, refreshQuota])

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
    const updatedClock = clockTime(overview.updatedAt || overview.generatedAt)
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
    const quotaErrorVisible = quotaState.status === 'error' && !quotaUsable
    const quotaErrorText = quotaErrorVisible ? hostText(quotaError?.message ?? quotaError ?? '') : ''
    const refreshingAll = state.refreshing === true || quotaRefreshing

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
    const cellValue = (value) => (hasDayData ? num(Number(value ?? 0)) : '—')
    const rawCost = typeof day.cost === 'number' && Number.isFinite(day.cost) ? day.cost : null
    const pricedKnown = typeof day.priced === 'boolean' ? day.priced : rawCost !== null
    const dayCurrency = typeof day.currency === 'string' && day.currency.length > 0
      ? day.currency
      : Array.isArray(day.currencies) && day.currencies.length === 1 ? String(day.currencies[0]) : null
    const costText = hasDayData && rawCost !== null && pricedKnown && dayCurrency !== null
      ? ACC.fmt.money(rawCost, dayCurrency)
      : '—'
    const unpricedCount = Number(day.unpricedCount)
    const unpricedKnown = Number.isFinite(unpricedCount) && unpricedCount > 0
    const unpricedBadge = hasDayData && unpricedKnown
      ? h(
          C.Badge,
          { tone: 'warn', title: t('usage.unpricedCountNote', { count: num(unpricedCount) }) },
          t('usage.costPartialBadge', { count: num(unpricedCount) }),
        )
      : undefined
    const multiCurrency = Array.isArray(day.currencies) && day.currencies.length > 1
    const pricesKnown = overview.prices !== undefined && overview.prices !== null && typeof overview.prices === 'object'
    const pricesConfigured = Number(overview.prices?.counts?.configured ?? 0) + Number(overview.prices?.counts?.overrides ?? 0) + Number(overview.prices?.counts?.table ?? 0)
    const footParts = []
    if (pricesKnown) footParts.push(priceSourceLabel(overview.prices, t, pricesConfigured))
    if (Number.isFinite(unpricedCount) && unpricedCount > 0) {
      footParts.push(t('usage.unpricedCountNote', { count: num(unpricedCount) }))
    }
    if (multiCurrency) footParts.push(t('usage.multiCurrency'))

    const bucketCell = (label, value, title) =>
      h(
        'div',
        {
          title,
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '1px',
            minWidth: 0,
            padding: '6px 8px',
            border: `0.5px solid ${TOKENS.border}`,
            borderRadius: '6px',
          },
        },
        h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.weak } }, label),
        h(
          'strong',
          {
            style: {
              fontSize: 12,
              lineHeight: '18px',
              color: hasDayData ? TOKENS.text : TOKENS.faint,
              fontWeight: 500,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontVariantNumeric: 'tabular-nums',
            },
          },
          value,
        ),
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
          { className: 'acc-row', style: { gap: '8px', justifyContent: 'flex-end' } },
          h('span', { title: t('usage.switchHint'), style: { fontSize: 12, color: TOKENS.weak } }, t('usage.switch')),
          h(Switch, { enabled, busy: switching, onToggle: toggle, t }),
          updatedClock.length > 0
            ? h(
                'span',
                { style: { fontSize: 11, color: TOKENS.faint, whiteSpace: 'nowrap' } },
                t('usage.updatedAt', { time: updatedClock }),
              )
            : null,
          h(
            C.Btn,
            {
              tone: 'ghost',
              icon: 'retry',
              onClick: refreshAll,
              disabled: refreshingAll || switching,
              title: t('usage.updatedAt', { time: updatedAt }),
              ariaLabel: t('usage.refreshUsage'),
            },
            refreshingAll ? t('usage.refreshing') : t('usage.refresh'),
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
      quotaErrorVisible
        ? h(
            C.Notice,
            { tone: 'warn' },
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'space-between', gap: '6px 10px' } },
              h(
                'span',
                null,
                h('strong', null, t('usage.quotaFailed')),
                ' ',
                h('span', { className: 'acc-muted' }, quotaErrorText.length > 0 ? quotaErrorText : t('usage.quotaFailedNoSources')),
              ),
              h(
                C.Btn,
                { tone: 'ghost', icon: 'retry', disabled: quotaRefreshing, onClick: refreshQuota, ariaLabel: t('usage.quotaRefresh'), title: t('usage.quotaRefresh') },
                quotaRefreshing ? t('usage.quotaRefreshing') : t('usage.quotaRefresh'),
              ),
            ),
          )
        : null,
      h(
        C.Card,
        {
          title: t('usage.summaryTitle'),
          subtitle: hasDayData
            ? undefined
            : `${t('usage.dayNoData', { date: selected || t('usage.today') })} · ${t('usage.dayNoDataHint')}`,
          actions: overview.peak && typeof overview.peak === 'object'
            ? h(
                C.Badge,
                {
                  tone: overview.peak.state === 'peak' ? 'warn' : 'success',
                  title: peakLabel(overview.peak, t),
                },
                overview.peak.state === 'peak' ? t('usage.peakOn') : t('usage.peakOff'),
              )
            : undefined,
        },
        h(
          'div',
          { className: 'acc-metric-grid' },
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
            value: hasDayData ? hitRate(day.cache, totals) : '—',
            bar: hasDayData ? hitShare(day.cache, totals) : null,
            hint: cacheScopeNote(day.cache, t),
          }),
        ),
        h(
          'div',
          { className: 'acc-bucket-grid' },
          bucketCell(t('usage.statInput'), cellValue(totals.uncachedInputTokens), t('usage.statInputTitle')),
          bucketCell(t('usage.statCacheRead'), cellValue(totals.cacheReadTokens)),
          bucketCell(t('usage.statCacheWrite'), cellValue(totals.cacheWriteTokens)),
          bucketCell(t('usage.statOutput'), cellValue(totals.outputTokens), t('usage.outputHint')),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px 10px', flexWrap: 'wrap' } },
          footParts.length > 0
            ? h('p', { style: { margin: 0, fontSize: 11, lineHeight: '16px', color: TOKENS.weak, flex: '1 1 200px' } }, footParts.join(' · '))
            : h('span', null),
          h(C.Btn, { tone: 'ghost', onClick: () => openPricing('', '') }, t('usage.pricingManageBtn')),
        ),
      ),
      quotaUsable
        ? h(QuotaCard, { data: quotas, t, onRefresh: refreshQuota, refreshing: quotaRefreshing, error: quotaError })
        : null,
      h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 0,
            padding: '2px 12px',
            border: `0.5px solid ${TOKENS.border}`,
            borderRadius: 'var(--acc-radius)',
            background: 'var(--acc-card)',
          },
        },
        h('div', { style: { padding: '10px 0' } }, h(TrendModelsSection, { trend, tz, t, nonce: tablesNonce, onOpenPricing: openPricing })),
        h(
          'div',
          { style: { padding: '10px 0', borderTop: `0.5px solid ${TOKENS.border}` } },
          h(RecordsSection, { t, nonce: tablesNonce }),
        ),
        h(
          'div',
          { style: { padding: '10px 0', borderTop: `0.5px solid ${TOKENS.border}` } },
          h(AdvancedSection, { overview, t, onRecomputed: refreshOverview, onPricesChanged: refreshAfterPricing }),
        ),
      ),
      pricingModal !== null
        ? h(
            C.Modal,
            {
              key: `${pricingModal.model}:${pricingModal.provider}`,
              title: t('usage.pricingModalTitle'),
              onClose: () => setPricingModal(null),
              footer: h(C.Btn, { onClick: () => setPricingModal(null) }, t('common.close')),
            },
            h(PricingPanel, {
              t,
              initialModel: pricingModal.model,
              initialProvider: pricingModal.provider,
              closeOnSave: pricingModal.model.length > 0,
              onClose: () => setPricingModal(null),
              onChanged: refreshAfterPricing,
            }),
          )
        : null,
    ])
  }

  ACC.usageSettings = { PricingPanel, QuotaCatalog }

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
