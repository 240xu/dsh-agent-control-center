/* Usage page — real token accounting (module D).
 *
 * Page order: controls (date stepper + collection switch) → six headline cells
 * for the selected local day → 30-day provider chart (name, tokens, calls and a
 * share bar per row, plus a per-day strip with a text equivalent for empty
 * days) → per-model breakdown → collapsible accounting definition.
 *
 * Rules that stay visible in the UI:
 *   - A day without records says "该日没有用量记录" instead of rendering zeroes
 *     as data; the statistics start point is shown when replay is unavailable.
 *   - Auto-refresh runs only while collection is enabled and the tab is visible.
 *   - Colours are host alias tokens only; there is no dark-mode branch here. */
(function usagePage() {
  const POLL_INTERVAL_MS = 60_000
  const PENDING_POLL_INTERVAL_MS = 2_000
  const TREND_DAYS = 30

  /* Host theme tokens only: aliases flip with the host's dark theme, so this
   * page never declares its own colours or a dark-mode branch. */
  const TOKENS = {
    text: 'var(--dsw-alias-label-primary, #0f1115)',
    weak: 'var(--dsw-alias-label-secondary, #61666b)',
    faint: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))',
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

  /**
   * Auto-detection summary: the counts stay visible, the per-endpoint reasons open
   * on demand. Printed in full they were eight faint lines at the bottom of the
   * card, which is what made it look like a log dump.
   * @param {{ detection: Record<string, any>, t: Function }} props
   */
  function DetectionNote(props) {
    const [open, setOpen] = useState(false)
    const detection = props.detection
    const found = Number(detection.detected ?? 0)
    const skipped = Array.isArray(detection.skipped) ? detection.skipped : []
    const notes = Array.isArray(detection.notes) ? detection.notes : []
    // The panel prints a bounded slice of both lists; the received count is what
    // makes a capped slice legible as a slice instead of a complete inventory.
    const parts = [...skipped.slice(0, 12).map((entry) => `${entry.name}：${entry.reason}`), ...notes.slice(0, 4)]
    const received = skipped.length + notes.length
    if (skipped.length === 0 && notes.length === 0) {
      return h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, props.t('usage.quotaDetectedLine', { count: String(found), skipped: '0' }))
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
      h(
        'button',
        { type: 'button', className: 'acc-disclosure-head', onClick: () => setOpen((value) => !value), 'aria-expanded': open, style: { padding: '2px 0' } },
        h('span', { 'aria-hidden': 'true', className: 'acc-disclosure-caret' }, open ? '▾' : '▸'),
        h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, props.t('usage.quotaDetectedLine', { count: String(found), skipped: String(skipped.length) })),
      ),
      open
        ? h(
            'div',
            { style: { fontSize: '11px', color: TOKENS.faint, display: 'flex', flexDirection: 'column', gap: '2px', paddingLeft: '18px' } },
            ...parts.map((part, index) =>
              h('span', { key: `detect-${index}` }, part),
            ),
            parts.length < received
              ? h('span', { style: { color: TOKENS.weak } }, props.t('usage.detectionShown', { shown: String(parts.length), total: String(received) }))
              : null,
          )
        : null,
    )
  }

  /** Balance text: money keeps its currency symbol, credits stay unitless. */
  function amountText(balance, t) {
    const amount = typeof balance.amount === 'number' && Number.isFinite(balance.amount) ? balance.amount : null
    if (amount === null) return t('usage.quotaBalanceUnknown')
    if (balance.currency === 'credits') return `${num(amount)} ${t('usage.quotaCredits')}`
    const symbol = balance.currency === 'CNY' ? '¥' : balance.currency === 'USD' ? '$' : `${String(balance.currency || '')} `
    const used = typeof balance.used === 'number' && typeof balance.limit === 'number'
      ? ` · ${t('usage.quotaBalanceUsed', { used: num(balance.used), limit: num(balance.limit) })}`
      : ''
    return `${symbol}${num(amount)}${used}`
  }

  /** Window name: known keys are localized, anything else falls back to the server label. */
  function windowLabel(window, t) {
    const known = [
      'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet',
      'primary', 'secondary', 'weekly', 'rolling', 'monthly', 'plan',
      'premium_interactions', 'chat', 'code', 'key_limit', 'free_daily',
    ]
    const key = String(window.key || '')
    if (known.includes(key)) return t(`usage.quotaWindow.${key}`)
    return String(window.label || '')
  }

  /** One subscription window: name, bar, percent and reset countdown. */
  function QuotaWindow(props) {
    const t = props.t
    const window = props.window
    const used = typeof window.usedPercent === 'number' ? window.usedPercent : null
    const percentText = used === null ? '—' : `${used}%`
    const reset = typeof window.resetsInSeconds === 'number'
      ? t('usage.quotaResetsIn', { span: span(window.resetsInSeconds, t) || String(window.resetsInSeconds) })
      : (window.resetAt ? t('usage.quotaResetsAt', { time: ACC.l10n.dateTime(window.resetAt, t) }) : null)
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
        h('span', { style: { fontSize: '12px', color: TOKENS.text } },
          window.windowSeconds ? `${windowLabel(window, t)} · ${span(window.windowSeconds, t)}` : windowLabel(window, t)),
        h('span', { style: { fontSize: '12px', color: used !== null && used >= 70 ? TOKENS.barAlt[1] : TOKENS.weak } }, percentText),
      ),
      h(
        'div',
        { style: { height: '4px', borderRadius: '2px', background: TOKENS.border, overflow: 'hidden' } },
        h('div', {
          style: {
            width: `${Math.min(100, Math.max(0, used === null ? 0 : used))}%`,
            height: '100%',
            borderRadius: '2px',
            // Mixing into the track keeps the fill readable in both themes
            // instead of stacking two saturated colours.
            background: `color-mix(in srgb, ${tone} 82%, transparent)`,
          },
        }),
      ),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, [amounts, reset].filter(Boolean).join(' · ') || null),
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
    const [nonce, setNonce] = ACC.useState(0)
    const [ticket, setTicket] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)
    const [error, setError] = ACC.useState(null)
    const [left, setLeft] = ACC.useState(0)
    const status = ACC.useAsync((context) => ACC.api('quota.opendesign.status', {}, context), [nonce])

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
          // Polling needs the device id; a response without one is a bug, not a reason to retry blind.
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
          // Opened inside the click's user gesture, so the browser allows it.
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

    const state = status.status === 'ready' && status.data !== null && typeof status.data === 'object' ? status.data : {}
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

  /**
   * Whether a quota row is the OpenDesign account whose sign-out action belongs
   * in its header. Cloud rows carry `opendesign*` flavors; a bare balance row
   * (generic wallet) does not.
   * @param {{ flavor?: unknown }} provider
   * @returns {boolean}
   */
  function openDesignProvider(provider) {
    return String(provider?.flavor ?? '').startsWith('opendesign')
  }

  /**
   * OpenDesign sign-in card: the device-authorization flow, run by this plugin
   * instead of the OD CLI. One browser jump, then a poll; the key is stored by
   * the host's credential service, never shown here.
   * @param {{ t: Function, relevant?: boolean, session: ReturnType<typeof useOpenDesignSession> }} props
   */
  function OpenDesignSignIn(props) {
    const t = props.t
    // A deployment that never configured OpenDesign gets no card until the user
    // signs in; once a key is stored the card stays so it can be signed out.
    const relevant = props.relevant === true
    const session = props.session
    const { ticket, busy, error, left, start, setTicket } = session
    if (session.status.status === 'loading') return null
    if (session.status.status === 'error') return null
    const signedIn = session.signedIn
    if (!signedIn && !relevant) return null
    // Signed in: the provider row carries the one action, so the card would be a
    // second copy of the same state.
    if (signedIn) return null

    return h(
      'div',
      {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          paddingTop: '10px',
          borderTop: `1px solid ${TOKENS.border}`,
        },
      },
      h('strong', { style: { fontSize: '13px', color: TOKENS.text } }, t('usage.odTitle')),
      h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.odSignedOutHint')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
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
                h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.odCountdown', { seconds: String(Math.max(0, left)) })),
                h(C.Btn, { tone: 'ghost', onClick: () => setTicket(null) }, t('usage.odCancel')),
              ),
              // The full URL matters when the popup was blocked, so it wraps instead of clipping.
              h(
                'div',
                {
                  className: 'acc-mono',
                  title: ticket.activationUrl,
                  style: {
                    display: 'block',
                    width: '100%',
                    fontSize: '11px',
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
        h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.odScopeNote')),
      ),
    )
  }

  /**
   * The one deployment setting that is not worth a config edit: how large a
   * session log the statistics will read. The quota endpoint is no longer
   * configurable, because there is only one OpenDesign path left — the account's
   * control plane, reached with the key the sign-in flow stores.
   * @param {{ t: Function }} props
   */
  function LimitsBlock(props) {
    const t = props.t
    const [open, setOpen] = ACC.useState(false)
    const [limit, setLimit] = ACC.useState('')
    const [busy, setBusy] = ACC.useState(false)
    const [error, setError] = ACC.useState(null)
    const [saved, setSaved] = ACC.useState(false)
    const [nonce, setNonce] = ACC.useState(0)
    const state = ACC.useAsync((context) => (open ? ACC.api('usage.limits.get', {}, context) : Promise.resolve(null)), [open, nonce])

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
          // Re-read this block only: refreshing the whole card would unmount it and
          // throw away the confirmation the user is owed.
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
        'button',
        {
          type: 'button',
          className: 'acc-disclosure-head',
          onClick: () => setOpen((value) => !value),
          'aria-expanded': open,
        },
        h('span', { 'aria-hidden': 'true', className: 'acc-disclosure-caret' }, open ? '▾' : '▸'),
        h('strong', null, t('usage.limitTitle')),
        sourceText === '' ? null : h('span', { className: 'acc-muted' }, sourceText),
      ),
      open
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingLeft: '18px' } },
            state.status === 'loading' ? h(C.Loading, { label: t('common.loading') }) : null,
            state.status === 'error' ? h(C.ErrorBox, { error: state.error, onRetry: state.reload }) : null,
            state.status === 'ready'
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                    h('label', { className: 'acc-muted', htmlFor: 'acc-max-log-mib', style: { flex: '0 0 auto', minWidth: '92px' } }, t('usage.limitLabel')),
                    h('input', {
                      id: 'acc-max-log-mib',
                      type: 'text',
                      className: 'acc-input acc-mono',
                      value: limit,
                      placeholder: String(Math.round((data.defaultMaxLogBytes || 0) / (1024 * 1024)) || '128'),
                      onChange: (event) => setLimit(event.target.value),
                      spellCheck: 'false',
                      style: { flex: '1 1 200px', minWidth: 0 },
                    }),
                    h(C.Btn, { tone: 'primary', disabled: busy, onClick: save }, busy ? t('usage.endpointSaving') : t('usage.endpointSave')),
                  ),
                  h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.limitHint')),
                )
              : null,
            saved ? h('span', { style: { fontSize: '11px', color: TOKENS.weak } }, t('usage.endpointSaved')) : null,
            error !== null ? h(C.ErrorBox, { error, label: t('usage.endpointFailed') }) : null,
          )
        : null,
    )
  }

  /** Subscription windows reported by the configured provider(s). */
  function QuotaBlock(props) {
    const t = props.t
    // The Refresh button must bypass the server cache; a plain reload would show
    // the same 300-second-old answer and look broken.
    const forceRef = ACC.useRef(false)
    const state = ACC.useAsync((context) => {
      const force = forceRef.current
      forceRef.current = false
      return ACC.api('quota.list', force ? { force: true } : {}, context)
    }, [props.nonce])
    const data = state.status === 'ready' ? state.data : null
    const refresh = () => {
      forceRef.current = true
      state.reload()
    }
    const detectionNote = data !== null && data.detection && data.detection.enabled === true
      ? h(DetectionNote, { detection: data.detection, t })
      : null
    // One session for the whole card: the provider row shows the sign-out action,
    // the sign-in card shows the flow, and both read the same status.
    const od = useOpenDesignSession({ t, onDone: () => state.reload() })
    // Sign-in is offered whenever detection names an OpenDesign endpoint, so a
    // run where every probe failed (no credential yet) still reaches the button
    // that would fix it, instead of only an unavailable notice.
    const openDesignRelevant = (() => {
      const skipped = data !== null && Array.isArray(data.detection?.skipped) ? data.detection.skipped : []
      if (skipped.some((entry) => /OpenDesign|VELA_CONTROL_KEY/.test(String(entry.reason ?? '')))) return true
      const providers = data !== null && Array.isArray(data.providers) ? data.providers : []
      return providers.some((entry) => String(entry.flavor ?? '').startsWith('opendesign'))
    })()
    return h(
      C.Card,
      {
        title: t('usage.quotaTitle'),
        subtitle: t('usage.quotaSubtitle'),
        actions: h(C.Btn, { onClick: refresh, disabled: state.refreshing === true, ariaLabel: t('usage.quotaRefresh') }, t('usage.quotaRefresh')),
      },
      state.status === 'loading' ? h(C.Loading, { label: t('usage.quotaLoading') })
        : state.status === 'error'
          ? h(C.ErrorBox, { error: state.error, label: t('usage.quotaFailed'), onRetry: refresh })
          : data === null || data.available !== true
            // Unavailable is the state the detection summary and the sign-in entry
            // exist for: print the reason, then what was detected and why each
            // endpoint was skipped, then the way to sign in.
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
                h(C.Notice, { tone: 'info' }, `${t('usage.quotaUnconfigured')} — ${String(data && data.reason ? data.reason : '')}`, h('span', { style: { fontSize: '11px', color: TOKENS.faint, display: 'block', marginTop: '4px' } }, t('usage.quotaUnconfiguredHint'))),
                detectionNote,
                h(OpenDesignSignIn, { t, relevant: openDesignRelevant, session: od }),
              )
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
                ...data.providers.map((provider, index) => h(
                  'div',
                  {
                    key: provider.id,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      ...(index === 0 ? {} : { borderTop: `1px solid ${TOKENS.border}`, paddingTop: '12px' }),
                    },
                  },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '8px', alignItems: 'center' } },
                    h(C.Tip, { label: provider.detectDetail || '' }, h('strong', { style: { fontSize: 13, color: TOKENS.text } }, provider.label)),
                    provider.plan ? h(C.Badge, { tone: 'neutral' }, provider.plan) : null,
                    provider.kind === 'balance' ? h(C.Badge, { tone: 'neutral' }, t('usage.quotaKindBalance')) : null,
                    provider.status === 'ok' ? null : h(C.Badge, { tone: 'warn' }, t(`usage.quotaStatus.${provider.status}`)),
                    // The account action belongs next to the account it controls,
                    // not in a second block repeating the same state.
                    openDesignProvider(provider) && od.signedIn
                      ? h(C.Btn, { tone: 'ghost', disabled: od.busy, onClick: od.signOut, ariaLabel: t('usage.odSignOut') }, od.busy ? t('usage.odSigningOut') : t('usage.odSignOutShort'))
                      : null,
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
                                h('span', { style: { fontSize: '12px', color: TOKENS.weak } }, String(provider.balance.label || t('usage.quotaBalance'))),
                                h('strong', { style: { fontSize: 13, color: TOKENS.text } }, amountText(provider.balance, t)),
                              ),
                              // A grant balance lapses at the period end; without the
                              // date the number looks like money the user paid.
                              typeof provider.balance.expiresAt === 'number' && provider.balance.expiresAt > 0
                                ? h(
                                    'span',
                                    { style: { fontSize: '11px', color: TOKENS.faint, textAlign: 'right' } },
                                    t('usage.quotaBalanceExpires', { at: ACC.l10n.dateTime(provider.balance.expiresAt * 1000, t) }),
                                  )
                                : null,
                            )
                          : null,
                        ...provider.windows.map((window, index) => h(QuotaWindow, { key: `${provider.id}-${index}`, window, t })),
                      )
                    : h('span', { style: { fontSize: '12px', color: TOKENS.weak } }, String(provider.detail || '')),
                  Array.isArray(provider.notes) && provider.notes.length > 0
                    ? h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, provider.notes.join('；'))
                    : null,
                )),
                h(OpenDesignSignIn, { t, relevant: openDesignRelevant, session: od }),
                h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.quotaFootnote', { seconds: String(data.cacheSeconds || 300), count: String(data.providers.length) })),
                detectionNote,
              ),
    )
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

  /** @param {number} value @returns {string} `42.3%` for a 0..1 share */
  function percent(value) {
    const share = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
    return `${(share * 100).toFixed(share >= 0.995 || share <= 0.005 ? 0 : 1)}%`
  }

  /** @param {{ label: unknown, value: unknown, hint?: unknown, tone?: string, title?: string }} props */
  /**
   * One compact metric. A hero number carries the weight; the rest are the same
   * size, because four equal numbers read as a row instead of four cards. The bar
   * is only for a 0–100% share.
   * @param {{ label: string, value: string, hero?: boolean, bar?: number | null, title?: string }} props
   */
  function Metric(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }, title: props.title },
      h('span', { className: 'acc-stat-label' }, props.label),
      h(
        'span',
        { className: 'acc-stat-value', style: props.hero === true ? { fontSize: 20, lineHeight: '28px' } : undefined },
        props.value,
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

  /**
   * The recent-call list: one row per model call, rebuilt from session logs on
   * demand. This is the plugin's own "usage records" view — the OpenDesign console
   * exposes the same idea behind a web session, which the plugin deliberately
   * does not hold.
   * @param {{ t: Function, days: number }} props
   */
  function RecordsBlock(props) {
    const t = props.t
    const [limit, setLimit] = ACC.useState(50)
    const state = ACC.useAsync((context) => ACC.api('usage.records', { days: props.days, limit }, context), [props.days, limit])
    // A host older than this page answers `unknown method`. That is not an error
    // to show: the card simply did not exist when the host booted, and a red box
    // explaining a missing RPC helps nobody. It appears after the host restarts.
    const unknownMethod = state.status === 'error' && (state.error?.code === 'not_found' || /未知方法|unknown method/i.test(String(state.error?.message ?? '')))
    if (unknownMethod) return null
    const data = state.status === 'ready' && state.data !== null && typeof state.data === 'object' ? state.data : null
    const rows = data !== null && Array.isArray(data.records) ? data.records : []
    const more = limit < 200 ? h(
      C.Btn,
      { tone: 'ghost', onClick: () => setLimit((value) => Math.min(200, value + 50)) },
      t('usage.recordsMore'),
    ) : null
    return h(
      C.Card,
      {
        title: t('usage.recordsTitle'),
        subtitle: t('usage.recordsSubtitle', { count: String(limit) }),
        actions: more,
      },
      data === null || data.available !== true
        ? h(C.Notice, { tone: 'info' }, `${t('usage.recordsUnavailable')} — ${String(data?.reason ?? '')}`)
        : rows.length === 0
          ? h(C.Empty, { title: t('usage.recordsEmpty'), hint: t('usage.recordsEmptyHint') })
          : h(C.Table, {
              columns: [
                { key: 'at', label: t('usage.recordsTime'), render: (row) => ACC.l10n.dateTime(row.at, t) },
                { key: 'route', label: t('usage.recordsRoute'), render: (row) => `${row.provider} · ${row.model}` },
                { key: 'input', label: t('usage.recordsInput'), align: 'right', render: (row) => ACC.fmt.tokens(row.uncachedInputTokens) },
                { key: 'read', label: t('usage.recordsRead'), align: 'right', render: (row) => ACC.fmt.tokens(row.cacheReadTokens) },
                { key: 'write', label: t('usage.recordsWrite'), align: 'right', render: (row) => ACC.fmt.tokens(row.cacheWriteTokens) },
                { key: 'output', label: t('usage.recordsOutput'), align: 'right', render: (row) => ACC.fmt.tokens(row.outputTokens) },
                { key: 'cost', label: t('usage.recordsCost'), align: 'right', render: (row) => (typeof row.cost === 'number' ? ACC.fmt.money(row.cost, row.currency) : '—') },
              ],
              rows,
              rowKey: (row, index) => `${row.at}-${index}`,
            }),
      data !== null && data.available === true && data.truncated === true
        ? h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('usage.recordsTruncated', { shown: String(rows.length), total: String(data.total ?? rows.length) }))
        : null,
    )
  }

  /**
   * Cache reads as a share of billed input, over the routes that report cache
   * activity. Summing a caching route (99% reads) together with a relay that
   * reports no cache fields (0 reads) answers a different question — "what share
   * of all input was a cache read" — and reports caching as far worse than it is.
   * The server sends both scopes; this prefers the cache-capable one and falls
   * back to the raw totals when the host is older than that field.
   * @param {Record<string, any>} cache - `day.cache` from `usage.overview`
   * @param {Record<string, any>} totals - the day's summed totals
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

  /**
   * One line saying what the headline hit rate covers, when it does not cover
   * everything: a route with no cache accounting is not a route with a 0% hit
   * rate, and the difference changes the number a lot.
   * @param {Record<string, any> | null} cache
   * @param {Function} t
   * @returns {string}
   */
  function cacheScopeNote(cache, t) {
    if (cache === null || cache === undefined || typeof cache !== 'object') return ''
    const excluded = Number(cache.excludedRoutes ?? 0)
    if (excluded <= 0) return ''
    return t('usage.cacheScope', { count: String(excluded), input: ACC.fmt.tokens(Number(cache.excludedInput ?? 0)) })
  }

  /** @returns {string} one decimal, or an em dash when there is nothing to divide */
  function hitRate(cache, totals) {
    const share = hitShare(cache, totals)
    return share === null ? '—' : `${share.toFixed(1)}%`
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
      .map((model) => `${model.unknown ? props.t('usage.unknownProvider') : model.model} ${num(model.totals.totalTokens)} tokens · ${num(model.totals.calls)} ${props.t('usage.calls')} · ${percent(model.share)}`)
      .join(ACC.l10n.lang() === 'en' ? '; ' : '；')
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
        style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '4px 0', borderRadius: TOKENS.radius },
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
          h('span', { style: { color: TOKENS.faint, fontVariantNumeric: 'tabular-nums' } }, percent(row.share)),
        ),
      ),
      h('div', { className: 'acc-muted', style: { fontSize: 11, color: TOKENS.faint } }, modelText),
    )
  }

  /**
   * One slim bar per day of the window. Empty days are still rendered (with a
   * tooltip that says the day has no records) so gaps are visible instead of
   * silently collapsed.
   * @param {{ series: any[], t: Function }} props
   */
  function DailyStrip(props) {
    const series = Array.isArray(props.series) ? props.series : []
    if (series.length === 0) return null
    const max = series.reduce((value, entry) => Math.max(value, Number(entry.totals && entry.totals.totalTokens) || 0), 0)
    return h(
      'div',
      { role: 'img', 'aria-label': props.t('usage.dailyAria', { days: series.length }), style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: '2px', height: '36px' } },
        series.map((entry) =>
          h(
            'div',
            {
              key: String(entry.day || entry.date),
              title: entry.totals && entry.totals.totalTokens > 0
                ? props.t('usage.dailyPoint', { date: String(entry.day || entry.date), tokens: num(entry.totals.totalTokens), calls: num(entry.totals.calls) })
                : props.t('usage.dailyEmpty', { date: String(entry.day || entry.date) }),
              style: {
                flex: '1 1 0',
                minWidth: '3px',
                height: max > 0 && entry.totals && entry.totals.totalTokens > 0 ? `${Math.max(6, Math.round((entry.totals.totalTokens / max) * 100))}%` : '2px',
                background: entry.totals && entry.totals.totalTokens > 0 ? TOKENS.bar : TOKENS.border,
                borderRadius: '2px 2px 0 0',
              },
            },
          ),
        ),
      ),
      h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: TOKENS.faint } },
        h('span', null, monthDay(series[0].day || series[0].date)),
        h('span', null, monthDay(series[series.length - 1].day || series[series.length - 1].date)),
      ),
    )
  }


  /**
   * Provider and model usage over a window, derived from the same ledger as the
   * daily table. The provider table keeps each provider's models inline (no
   * drill-down state) and the model table answers "which model costs the most";
   * cost only appears when `usagePrices` is configured, and unpriced rows are
   * named instead of being counted as free.
   * @param {{ t: Function }} props
   */
  /**
   * Label and tone for the resolved price source, so a cost is never presented
   * without saying which table produced it.
   * @param {{ source?: string, builtinAsOf?: string, tablePath?: string | null } | undefined} prices
   * @param {Function} t
   * @param {number} configured
   * @returns {string}
   */
  function priceSourceLabel(prices, t, configured) {
    const source = prices?.source ?? (configured > 0 ? 'config' : 'none')
    if (source === 'none') return t('usage.priceSourceNone')
    if (source === 'config') return t('usage.priceSourceConfig')
    if (source === 'table') return t('usage.priceSourceTable', { path: String(prices?.tablePath || '') })
    if (source === 'builtin') return t('usage.priceSourceBuiltin', { asOf: String(prices?.builtinAsOf || '') })
    return t('usage.priceSourceMixed')
  }

  /** @param {{ source?: string } | undefined} prices @returns {'success'|'neutral'|'warn'} */
  function priceSourceTone(prices) {
    const source = prices?.source ?? 'none'
    return source === 'none' ? 'warn' : source === 'builtin' ? 'neutral' : 'success'
  }

  /** @param {{ state?: string, offPeakRatio?: number }} | undefined} peak @returns {'warn'|'success'} */
  function peakTone(peak) {
    return peak?.state === 'peak' ? 'warn' : 'success'
  }

  /**
   * "Peak now, next change at 14:30" (or off-peak with the half-rate note).
   * @param {{ state?: string, nextChangeAt?: string | null, offPeakRatio?: number, reason?: string } | undefined} peak
   * @param {Function} t
   * @returns {string}
   */
  function peakLabel(peak, t) {
    if (peak === undefined) return ''
    const state = peak.state === 'peak' ? t('usage.peakOn') : t('usage.peakOff')
    const ratio = Number(peak.offPeakRatio ?? 0.5) * 100
    const detail = peak.state === 'peak' ? t('usage.peakPeakDetail') : t('usage.peakOffDetail', { ratio: String(Math.round(ratio)) })
    const next = peak.nextChangeAt
      ? t('usage.peakNext', { time: ACC.fmt.dateTime(peak.nextChangeAt) })
      : ''
    // The rule exempts Chinese public holidays; when the calendar was never
    // configured a weekday holiday is billed at peak, and the label must admit it.
    const unconfigured = peak.holidaysConfigured === false ? t('usage.peakNoHolidays') : ''
    return [state, detail, next, unconfigured].filter((part) => part.length > 0).join(' · ')
  }

  function ProviderModelBlock(props) {
    const t = props.t
    const [days, setDays] = ACC.useState(30)
    const state = ACC.useAsync((context) => ACC.api('usage.byProvider', { days }, context), [days])
    const [openRows, setOpenRows] = ACC.useState({})
    if (state.status === 'loading') return h(C.Card, { title: t('usage.byProviderTitle') }, h(C.Loading, { label: t('common.loading') }))
    if (state.status === 'error') return h(C.Card, { title: t('usage.byProviderTitle') }, h(C.ErrorBox, { error: state.error, onRetry: state.reload }))
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      return h(C.Card, { title: t('usage.byProviderTitle') }, h(C.Empty, { title: String(data.reason || t('usage.byProviderEmpty')), hint: String(data.hint || ''), icon: 'info' }))
    }
    const totals = data.totals !== null && typeof data.totals === 'object' ? data.totals : {}
    const providers = Array.isArray(data.providers) ? data.providers : []
    const models = Array.isArray(data.models) ? data.models : []
    const unpriced = Array.isArray(data.unpriced) ? data.unpriced : []
    const pricesConfigured = Number(data.pricesConfigured || 0)
    const noPrices = (data.prices?.source ?? (pricesConfigured > 0 ? 'config' : 'none')) === 'none'
    const singleCurrency = Array.isArray(data.currencies) && data.currencies.length === 1 ? String(data.currencies[0]) : null
    const costText = (value, currency) =>
      typeof value === 'number' ? ACC.fmt.money(value, currency || singleCurrency) : '—'
    const perMillion = (cost, tokens) =>
      typeof cost === 'number' && Number(tokens) > 0
        ? ACC.fmt.money((Number(cost) / Number(tokens)) * 1_000_000, singleCurrency)
        : '—'
    const cacheShare = (row) => {
      const billed = Number(row?.billedInputTokens ?? 0)
      return billed > 0 ? `${((Number(row?.cacheReadTokens ?? 0) / billed) * 100).toFixed(1)}%` : '—'
    }
    const deltaChip = (value) => {
      if (value === null || value === undefined) {
        return h(C.Badge, { tone: 'neutral', title: t('usage.deltaHint') }, t('usage.deltaNone'))
      }
      const tone = value > 0 ? 'warn' : value < 0 ? 'success' : 'neutral'
      const arrow = value > 0 ? '↑' : value < 0 ? '↓' : '='
      return h(C.Badge, { tone, title: t('usage.deltaHint') }, `${arrow} ${String(Math.abs(value))}%`)
    }
    const statCell = (label, value, hint, delta) =>
      h(
        'div',
        { className: 'acc-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('span', { className: 'acc-stat-label' }, label),
        h('span', { className: 'acc-row', style: { gap: '6px', alignItems: 'baseline' } }, h('span', { className: 'acc-stat-value' }, value), delta === undefined ? null : deltaChip(delta)),
        hint ? h('span', { className: 'acc-stat-label', style: { fontSize: '11px' } }, hint) : null,
      )
    const providerRow = (row) =>
      h(
        'tr',
        { key: `p-${row.provider}` },
        h(
          'td',
          null,
          h(
            'button',
            {
              type: 'button',
              className: 'acc-btn acc-btn-ghost',
              style: { padding: '0 4px' },
              'aria-expanded': openRows[row.provider] !== false ? 'true' : 'false',
              onClick: () => setOpenRows((value) => ({ ...value, [row.provider]: value[row.provider] === false })),
            },
            `${openRows[row.provider] === false ? '▸' : '▾'} ${String(row.provider)}`,
          ),
        ),
        h('td', { className: 'acc-align-right' }, num(row.totals.totalTokens)),
        h('td', { className: 'acc-align-right' }, num(row.totals.calls)),
        h('td', { className: 'acc-align-right' }, cacheShare(row.totals)),
        h(
          'td',
          { className: 'acc-align-right', style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
          h('span', null, costText(row.cost, row.currency)),
          row.offPeakShare === null || row.offPeakShare === undefined
            ? null
            : h('span', { style: { color: TOKENS.weak, fontSize: '11px' } }, t('usage.offPeakShare', { percent: String(Math.round(Number(row.offPeakShare) * 100)) })),
          row.costMethod === 'partial'
            ? h('span', { style: { color: TOKENS.weak, fontSize: '11px' } }, t('usage.partialEstimate', { percent: String(Math.round(Number(row.classifiedShare ?? 0) * 100)) }))
            : null,
        ),
        h('td', { className: 'acc-align-right' }, deltaChip(row.delta?.totalTokens ?? null)),
      )
    const modelRow = (row, provider) =>
      h(
        'tr',
        { key: `m-${provider}-${row.model}`, style: { opacity: 0.9 } },
        h('td', null, h('span', { className: 'acc-muted' }, `└ ${String(row.model)}`)),
        h('td', { className: 'acc-align-right' }, num(row.totals.totalTokens)),
        h('td', { className: 'acc-align-right' }, num(row.totals.calls)),
        h('td', { className: 'acc-align-right' }, cacheShare(row.totals)),
        h('td', { className: 'acc-align-right' }, costText(row.cost, row.currency)),
        h('td', { className: 'acc-align-right' }, deltaChip(row.delta?.totalTokens ?? null)),
      )
    const providerRows = []
    for (const row of providers) {
      providerRows.push(providerRow(row))
      if (openRows[row.provider] !== false) for (const model of row.models) providerRows.push(modelRow(model, row.provider))
    }
    const periodPicker = h(
      'select',
      {
        className: 'acc-select',
        value: String(days),
        'aria-label': t('usage.byProviderPeriod'),
        onChange: (event) => setDays(Number(event.target.value)),
      },
      [7, 30, 90].map((value) => h('option', { key: String(value), value: String(value) }, t('usage.byProviderDays', { count: value }))),
    )
    return h(
      C.Card,
      {
        title: t('usage.byProviderTitle'),
        subtitle: t('usage.byProviderSubtitle', { from: String(data.window?.from || ''), to: String(data.window?.to || '') }),
        actions: h('div', { className: 'acc-row' }, periodPicker, h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: () => state.reload(true), title: t('usage.byProviderRefresh') }, t('usage.byProviderRefresh'))),
      },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          'div',
          { className: 'acc-stat-grid is-dense' },
          // A priced window shows its spend even when every price came from the
          // built-in list: "0 configured" describes the operator's config, not
          // whether an amount exists.
          statCell(
            t('usage.byProviderSpend'),

          (() => {
            const b = data.breakdown
            if (!b || typeof b.amount !== 'number') return null
            const hit = b.cacheHitRate === null || b.cacheHitRate === undefined ? null : Math.round(Number(b.cacheHitRate) * 100)
            const line = (label, part) => h(
              'span',
              { key: label, className: 'acc-cost-part' },
              `${label} ${ACC.fmt.money(part.amount, singleCurrency)}`,
              h('span', { style: { color: TOKENS.faint } }, ` · ${ACC.fmt.tokens(part.tokens)} tok @ ${ACC.fmt.money(part.rate, singleCurrency)}/M`),
            )
            return h(
              'div',
              { className: 'acc-row', style: { flexWrap: 'wrap', gap: '4px 12px', fontSize: '11px', color: TOKENS.weak } },
              line(t('usage.costPartInput'), b.input),
              line(t('usage.costPartOutput'), b.output),
              line(t('usage.costPartCacheRead'), b.cacheRead),
              b.cacheWrite && b.cacheWrite.tokens > 0 ? line(t('usage.costPartCacheWrite'), b.cacheWrite) : null,
              hit === null ? null : h('span', { className: 'acc-cost-hit' }, t('usage.cacheHitRate', { percent: String(hit) })),
            )
          })(),
            data.cost === null || data.cost === undefined ? t('usage.byProviderNoPrices') : costText(data.cost, singleCurrency),
            data.cost === null || data.cost === undefined ? t('usage.byProviderNoPricesHint') : null,
            data.totalsDelta?.cost ?? null,
          ),
          statCell(t('usage.byProviderTokens'), num(totals.totalTokens), t('usage.byProviderTokensHint', { calls: num(totals.calls) }), data.totalsDelta?.totalTokens ?? null),
          statCell(t('usage.byProviderCacheShare'), cacheShare(totals), t('usage.byProviderCacheShareHint'), null),
          statCell(t('usage.byProviderUnpriced'), num(unpriced.length), unpriced.length > 0 ? t('usage.byProviderUnpricedHint') : null),
        ),
        providers.length === 0
          ? h(C.Empty, { title: t('usage.byProviderEmpty'), hint: t('usage.byProviderEmptyHint'), icon: 'inbox' })
          : h(
              'div',
              { className: 'acc-table-wrap' },
              h(
                'table',
                { className: 'acc-table' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { scope: 'col' }, t('usage.byProviderColumnProvider')),

                    h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnTokens')),
                    h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnCalls')),
                    h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnCache')),
                    h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnCost')),
                    h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnDelta')),
                  ),
                ),
                h('tbody', null, providerRows),
              ),
            ),
        models.length === 0
          ? null
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('h4', { style: { margin: 0 } }, t('usage.byModelTitle')),
              h(
                'div',
                { className: 'acc-table-wrap is-tall' },
                h(
                  'table',
                  { className: 'acc-table' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { scope: 'col' }, t('usage.byModelColumnModel')),
                      h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byModelColumnTokens')),
                      h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byModelColumnCalls')),
                      h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byModelColumnCache')),
                      h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byModelColumnCost')),
                      h('th', { scope: 'col', className: 'acc-align-right' }, t('usage.byProviderColumnDelta')),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    models.map((row) =>
                      h(
                        'tr',
                        { key: `model-${row.model}` },
                        h(
                          'td',
                          {
                            title: `${row.providers.map((entry) => String(entry.provider)).join(', ')}${row.outlier === true ? ` — ${t('usage.outlierHint', { multiple: String(Math.round(Number(row.multiple) * 10) / 10) })}` : ''}`,
                            style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0, maxWidth: '260px' },
                          },
                          h('span', { style: { display: 'flex', gap: '4px', alignItems: 'center', minWidth: 0 } },
                            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(row.model)),
                            row.outlier === true ? h(C.Badge, { tone: 'warn' }, t('usage.outlierBadge')) : null),
                          h('span', { style: { color: TOKENS.weak, fontSize: '11px' } }, row.perMillion === null || row.perMillion === undefined ? '—' : `${singleCurrency || ''} ${Number(row.perMillion).toFixed(2)} / M`),
                        ),
                        h('td', { className: 'acc-align-right' }, num(row.totals.totalTokens)),
                        h('td', { className: 'acc-align-right' }, num(row.totals.calls)),
                        h('td', { className: 'acc-align-right' }, cacheShare(row.totals)),
                        h(
                          'td',
                          { className: 'acc-align-right', style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                          h('span', null, costText(row.cost, row.currency)),
                          h('span', { style: { color: TOKENS.weak, fontSize: '11px' } }, perMillion(row.cost, row.totals.totalTokens)),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        h(
          'div',
          { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
          h(C.Badge, { tone: priceSourceTone(data.prices) }, priceSourceLabel(data.prices, t, pricesConfigured)),
          h(
            C.Badge,
            { tone: peakTone(data.peak) },
            peakLabel(data.peak, t),
          ),
          data.previous?.available === false
            ? h(C.Badge, { tone: 'neutral' }, t('usage.deltaNoPreviousWindow'))
            : h(C.Badge, { tone: 'neutral' }, t('usage.deltaPreviousWindow', { from: String(data.previous?.window?.from || ''), to: String(data.previous?.window?.to || '') })),
        ),
        noPrices
          ? h(C.Notice, { tone: 'info' }, t('usage.byProviderNoPricesBody'))
          : unpriced.length > 0
            ? h(
                C.Notice,
                { tone: 'warn' },
                t('usage.byProviderUnpricedBody', {
                  count: num(unpriced.length),
                  examples: unpriced.slice(0, 3).map((entry) => `${entry.provider}/${entry.model}`).join(', '),
                }),
              )
            : null,
      ),
    )
  }

  /** @param {{ trend: any, t: Function, tz: string }} props */
  function TrendChart(props) {
    const trend = props.trend || {}
    const rows = Array.isArray(trend.providers) ? trend.providers : []
    const series = Array.isArray(trend.series) ? trend.series : []
    const days = String(trend.days ?? TREND_DAYS)
    const summary = props.t('usage.chartSummary', {
      days,
      tokens: num(trend.totals && trend.totals.totalTokens),
      calls: num(trend.totals && trend.totals.calls),
      providers: String(trend.totalProviders ?? rows.length),
    })
    return h(
      C.Card,
      {
        title: props.t('usage.trendTitle', { days }),
        subtitle: props.t('usage.trendHint'),
      },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, props.t('usage.windowTotals', {
          tokens: num(trend.totals && trend.totals.totalTokens),
          calls: num(trend.totals && trend.totals.calls),
          days: String(trend.daysWithData ?? 0),
        })),
        h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, props.t('usage.tzNote', { tz: props.tz })),
      ),
      h(DailyStrip, { series, t: props.t }),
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
          share: model.share,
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
          {
            key: 'share',
            label: props.t('usage.share'),
            align: 'right',
            render: (row) =>
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: '90px' } },
                h(
                  'span',
                  { 'aria-hidden': 'true', style: { flex: '1 1 auto', height: '6px', background: TOKENS.hover, borderRadius: '999px', overflow: 'hidden', minWidth: '48px' } },
                  h('span', { style: { display: 'block', width: width(row.share), height: '100%', background: TOKENS.bar } }),
                ),
                h('span', { style: { color: TOKENS.weak, fontVariantNumeric: 'tabular-nums' } }, percent(row.share)),
              ),
          },
        ],
        rows,
        rowKey: 'key',
        empty: h('div', { style: { color: TOKENS.weak } }, props.t('usage.dayEmpty')),
      }),
    )
  }

  /** @param {{ data: any, open: boolean, onToggle: Function, t: Function }} props */
  function Caliber(props) {
    const data = props.data
    const calibration = data.calibration || {}
    const days = String(data.retentionDays ?? calibration.retentionDays ?? '')
    const timezone = String(calibration.timezone ?? props.tz)
    return h(
      C.Card,
      { title: props.t('usage.caliberTitle'), subtitle: props.t('usage.caliberSummary') },
      h(C.Disclosure, {
        open: props.open,
        onToggle: props.onToggle,
        label: props.t('usage.caliberToggle'),
        children: h('ul', { style: { margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '4px' } }, [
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
      }),
    )
  }

  /**
   * Compact day picker: previous/next buttons around a select grouped by month,
   * plus a "today" shortcut. The list can hold one entry per recorded day
   * (months), so grouping keeps the dropdown usable instead of a 180-row list.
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
      { className: 'acc-row', style: { gap: '6px' } },
      h(C.Btn, { tone: 'ghost', disabled: previous === null, onClick: () => props.onPick(previous), title: previous ? monthDay(previous) : props.t('usage.dateEdge'), 'aria-label': props.t('usage.datePrev') }, '◀'),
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
            keys.map((key) => h('option', { key, value: key }, key === props.today ? `${props.t('usage.today')} · ${key.slice(5)}` : key.slice(5))),
          ),
        ),
      ),
      h(C.Btn, { tone: 'ghost', disabled: next === null, onClick: () => props.onPick(next), title: next ? monthDay(next) : props.t('usage.dateEdge'), 'aria-label': props.t('usage.dateNext') }, '▶'),
      props.selected === props.today ? null : h(C.Btn, { tone: 'ghost', onClick: () => props.onPick(props.today), title: props.today }, props.t('usage.dateToday')),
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
    const [openCaliber, setOpenCaliber] = useState(false)
    const [openAnalysis, setOpenAnalysis] = useState(false)
    const [toggleError, setToggleError] = useState(null)
    // Bumped after an OpenDesign sign-in or sign-out so the quota block re-reads.
    const [quotaNonce, setQuotaNonce] = useState(0)
    const state = useOverview({ date, enabled: true })
    const data = state.status === 'ready' ? state.data : null
    const enabled = data === null ? true : data.enabled !== false
    const reloadRef = useRef(state.reload)
    reloadRef.current = state.reload
    const tz = String((data && data.calibration && data.calibration.timezone) || 'local')

    // Auto-refresh only while collection is enabled (spec D2-4 / acceptance 5):
    // a disabled ledger has nothing new to show, so the interval is torn down.
    // While the first replay runs the page re-asks every couple of seconds so the
    // progress line advances instead of showing stale numbers for a minute.
    useEffect(() => {
      if (!enabled) return undefined
      const pending = data !== null && data.pending === true
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden === true) return
        reloadRef.current(false)
      }, pending ? PENDING_POLL_INTERVAL_MS : POLL_INTERVAL_MS)
      return () => clearInterval(timer)
    }, [enabled, data === null ? false : data.pending === true])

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
    const consistency = overview.consistency || {}
    const availableDays = Array.isArray(overview.availableDays) ? overview.availableDays : []
    const today = overview.today && overview.today.date ? overview.today.date : ''
    const dates = [...new Set([...availableDays, today].filter((key) => typeof key === 'string' && key.length === 10))].sort()
    const selected = date.length > 0 && dates.includes(date) ? date : today
    const updatedAt = overview.updatedAt ? ACC.l10n.dateTime(overview.updatedAt, t) : t('usage.never')
    const hasDayData = day.hasData === true
    const trendProviders = Array.isArray(overview.trend && overview.trend.providers) ? overview.trend.providers : []
    const empty = hasDayData !== true && trendProviders.length === 0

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

    const pending = overview.pending === true
    // A day without records has no bucket sizes either: printing 0 for them made
    // the detail line contradict the em dashes directly above it.
    const cellValue = (value) => (hasDayData && pending !== true ? num(value) : '—')

    const partial = overview.partial && typeof overview.partial === 'object' ? overview.partial : {}
    const partialVisible = partial.available === true && num(partial.skippedLarge) > 0
    // Naming the sessions is what makes the warning actionable; the server keeps
    // at most 20 ids and the notice shows the first few.
    const ids = Array.isArray(partial.ids) ? partial.ids.filter((id) => typeof id === 'string').slice(0, 3) : []
    const replay = overview.replay && typeof overview.replay === 'object' && overview.replay.progress && typeof overview.replay.progress === 'object'
      ? overview.replay.progress
      : {}
    const progress = replay
    const progressText = num(progress.total) > 0
      ? t('usage.pendingProgress', { scanned: num(progress.scanned), total: num(progress.total) })
      : t('usage.pendingProgressUnknown')

    return pageRoot([
      partialVisible
        ? h(
            C.Notice,
            { tone: 'warn' },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('span', null, t('usage.partialTitle')),
              h(
                'span',
                { style: { color: TOKENS.weak, fontSize: '11px' } },
                t('usage.partialHint', {
                  count: num(partial.skippedLarge),
                  // These must stay numbers: fmt.num returns a formatted string,
                  // and fmt.bytes rejects a string, which is how both values used
                  // to render as 未知 next to a real count.
                  size: ACC.fmt.bytes(partial.skippedBytes),
                  limit: ACC.fmt.bytes(partial.maxBytes),
                }),
              ),
              ids.length > 0 ? h('div', { style: { color: TOKENS.weak, fontSize: '11px' } }, t('usage.partialSessions', { ids: ids.join('、') })) : null,
              h('div', { style: { color: TOKENS.faint, fontSize: '11px' } }, t('usage.partialAction')),
            ),
          )
        : null,
      pending
        ? h(
            C.Notice,
            { tone: 'info' },
            h('div', null, t('usage.pendingTitle')),
            h('div', { style: { color: TOKENS.weak } }, progressText),
          )
        : null,

      // One card answers the question the page exists for: how much did I use
      // today. The date, the switch and the refresh live in its header row so the
      // first screen is two cards and one disclosure, not seven blocks.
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
            C.Card,
            { title: t('usage.summaryTitle'), subtitle: hasDayData ? undefined : t('usage.dayNoData', { date: selected }) },
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' } },
                h('span', { style: { color: TOKENS.weak } }, t('usage.dateLabel')),
                h(DatePicker, { dates: dates.length > 0 ? dates : [today], today, selected, onPick: (key) => setDate(key === today ? '' : key), t }),
              ),
              h(
                'div',
                { className: 'acc-row', style: { gap: '10px' } },
                h('span', { title: t('usage.switchHint'), style: { fontSize: '12px', color: TOKENS.weak } }, t('usage.switch')),
                h(Switch, { enabled, busy: switching, onToggle: toggle, t }),
                h(
                  C.Btn,
                  { tone: 'ghost', onClick: () => state.reload(true), disabled: state.refreshing === true || switching, title: t('usage.updatedAt', { time: updatedAt }), ariaLabel: t('usage.refreshUsage') },
                  state.refreshing === true ? t('usage.refreshing') : t('usage.refresh'),
                ),
              ),
            ),
            enabled ? null : h(C.Notice, { tone: 'warn' }, `${t('usage.disabledTitle')} — ${t('usage.disabledHint')}`),
            toggleError ? h(C.ErrorBox, { error: toggleError, label: t('usage.toggleFailed'), onRetry: toggle }) : null,
            source.historyReplay === false
              ? h(
                  C.Notice,
                  { tone: 'warn' },
                  h('div', null, t('usage.since', { since: source.since ? ACC.fmt.dateTime(source.since) : t('usage.never') })),
                  h('div', null, ACC.l10n.host('usage.sinceReasonGeneric', source.sinceReason) || t('usage.replayUnavailable')),
                  ACC.l10n.raw(t('usage.rawHostText'), source.sinceReason),
                )
              : null,
            Number(consistency.invalidDayKeyCount) > 0
              ? h(C.Notice, { tone: 'warn' }, t('usage.consistencyWarn', { count: num(consistency.invalidDayKeyCount) }))
              : null,
            hasDayData
              ? null
              : h(
                  C.Notice,
                  { tone: 'info' },
                  h('div', null, t('usage.dayNoData', { date: selected })),
                  h('div', { style: { color: TOKENS.weak } }, t('usage.dayNoDataHint')),
                ),
            h(
              'div',
              { className: 'acc-stat-grid is-dense' },
              h(Metric, {
                label: t('usage.statTotal'),
                value: cellValue(totals.totalTokens),
                hero: true,
                title: hasDayData ? undefined : t('usage.dayNoData', { date: selected }),
              }),
              h(Metric, { label: t('usage.statCalls'), value: cellValue(totals.calls) }),
              h(Metric, { label: t('usage.statOutput'), value: cellValue(totals.outputTokens) }),
              // Cache hit rate is its own metric, the way mature usage panels show
              // it: it is the number that explains why a huge token count is
              // cheap, so it should not be buried in a footnote.
              h(Metric, {
                label: t('usage.statCacheHit'),
                value: hasDayData && pending !== true ? hitRate(day.cache, totals) : '—',
                bar: hasDayData && pending !== true ? hitShare(day.cache, totals) : null,
                hint: cacheScopeNote(day.cache, t),
              }),
            ),
            // The four buckets stay one muted line: they are the detail behind the
            // four numbers above, not four more numbers to read first.
            h(
              'p',
              { style: { margin: 0, fontSize: '11px', lineHeight: '16px', color: TOKENS.faint } },
              t('usage.bucketLine', {
                input: cellValue(totals.billedInputTokens),
                uncached: cellValue(totals.uncachedInputTokens),
                read: cellValue(totals.cacheReadTokens),
                write: cellValue(totals.cacheWriteTokens),
              }),
            ),
          ),

      h(QuotaBlock, { t, nonce: quotaNonce, onSignedIn: () => setQuotaNonce((value) => value + 1) }),

      // Everything analytical is one collapsed disclosure: the daily answer is
      // above it, and a chart plus two tables on first paint is what made this
      // page unreadable.
      empty
        ? null
        : h(C.Disclosure, {
            open: openAnalysis,
            label: t('usage.analysisTitle'),
            hint: t('usage.analysisHint', { days: String(TREND_DAYS) }),
            onToggle: () => setOpenAnalysis((value) => !value),
            children: h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
              h(TrendChart, { trend: overview.trend, t, tz }),
              h(ProviderModelBlock, { t }),
              h(DayTable, { day, t }),
              h(RecordsBlock, { t, days: TREND_DAYS }),
              h(Caliber, { data: overview, open: openCaliber, onToggle: () => setOpenCaliber((value) => !value), t, tz }),
              h(LimitsBlock, { t }),
            ),
          }),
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
