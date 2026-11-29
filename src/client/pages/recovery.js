/* Recovery page (module I) — read-only interruption detection.
 *
 * Every candidate comes from event semantics the host itself recorded: a final
 * turn closed by crash repair (`interrupted`), an open raw tail that belongs to
 * no running Agent, or synthetic `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`
 * tool results. The page never offers a "continue" action: continuing happens in
 * the host's native session UI, and this page only says so — loudly, at the top.
 *
 * Layout: policy banner → scan controls + progress → candidate cards → running
 * sessions and scan errors (collapsible) → capability facts. */
(function recoveryPage() {
  const SIGNAL_KEYS = {
    'turn-interrupted': 'recovery.signalTurnInterrupted',
    'turn-open': 'recovery.signalTurnOpen',
    'step-open': 'recovery.signalStepOpen',
    'tool-outcome-unknown': 'recovery.signalOutcomeUnknown',
    'tool-not-started': 'recovery.signalNotStarted',
  }

  const ADVICE_KEYS = {
    'continue-in-native-ui': 'recovery.adviceContinue',
    'check-stalled-turn': 'recovery.adviceStalled',
    'inspect-incomplete-log': 'recovery.adviceIncomplete',
    'verify-tool-outcome': 'recovery.adviceVerifyTools',
  }

  const LIVENESS_KEYS = {
    running: 'recovery.livenessRunning',
    idle: 'recovery.livenessIdle',
    'not-live': 'recovery.livenessNotLive',
    unknown: 'recovery.livenessUnknown',
  }

  const PAGE_ROOT_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '8px' }
  const MONO_STYLE = { fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)', fontSize: '11px' }
  const MUTED_STYLE = { color: 'var(--dsw-alias-label-secondary, inherit)' }
  const FACT_STYLE = { display: 'flex', flexDirection: 'column', gap: '2px' }
  const FACT_LABEL_STYLE = { color: 'var(--dsw-alias-label-tertiary)', font: '12px/16px var(--dsw-font-family, sans-serif)' }

  /** @param {unknown} value @param {Function} t @returns {string} */
  function timeText(value, t) {
    if (typeof value !== 'string' || value.length === 0) return String(t('common.unknown'))
    return ACC.fmt.dateTime(value)
  }

  /** @param {string | null | undefined} method @param {Function} t @returns {string} */
  function methodText(method, t) {
    if (method === 'readSession') return t('recovery.methodReadSession')
    if (method === 'inspectSession') return t('recovery.methodInspectSession')
    return String(method || t('common.unknown'))
  }

  /** @param {Array<{ name: string | null, count: number }>} tools @param {Function} t @returns {string} */
  function toolsText(tools, t) {
    if (!Array.isArray(tools) || tools.length === 0) return String(t('recovery.noTools'))
    return tools
      .map((tool) => `${tool.name === null || tool.name === undefined ? t('common.unknown') : String(tool.name)} × ${ACC.fmt.num(tool.count)}`)
      .join(ACC.l10n.lang() === 'en' ? ', ' : '，')
  }

  /** @param {Record<string, unknown>} item @param {Function} t @returns {string} */
  function evidenceText(item, t) {
    switch (item.kind) {
      case 'turn-interrupted':
        return t('recovery.evidenceTurnInterrupted', { turn: String(item.turn === null || item.turn === undefined ? '?' : item.turn) })
      case 'turn-open':
        return t('recovery.evidenceTurnOpen', { turn: String(item.turn === null || item.turn === undefined ? '?' : item.turn) })
      case 'step-open':
        return t('recovery.evidenceStepOpen', { step: String(item.step === null || item.step === undefined ? '?' : item.step) })
      case 'tool-outcome-unknown':
      case 'tool-not-started':
        return t('recovery.evidenceToolUnknown', { tool: item.tool === null || item.tool === undefined ? t('common.unknown') : String(item.tool), code: String(item.code || '') })
      case 'tool-pending':
        return t('recovery.evidenceToolPending', { tool: item.tool === null || item.tool === undefined ? t('common.unknown') : String(item.tool) })
      default:
        // SessionEventMap is merge-extensible; an unknown evidence kind stays readable text.
        return String(item.detail || '')
    }
  }

  /** Inline copy feedback (the host has no toast service). */
  function CopyButton(props) {
    const [state, setState] = ACC.useState('idle')
    const copy = ACC.useCallback(() => {
      const text = String(props.text || '')
      if (text.length === 0) {
        setState('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => setState('done'), () => setState('failed'))
        return
      }
      setState('failed')
    }, [props.text])
    ACC.useEffect(() => {
      if (state === 'idle') return undefined
      const timer = setTimeout(() => setState('idle'), 1800)
      return () => clearTimeout(timer)
    }, [state])
    const label = state === 'done' ? props.t('recovery.copied') : state === 'failed' ? props.t('recovery.copyFailed') : props.label || props.t('recovery.copy')
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label, style: { padding: '0 6px' } }, label)
  }

  /** Collapsible block with a real button header (keyboard + ARIA). */
  function Disclosure(props) {
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'button',
        {
          type: 'button',
          onClick: props.onToggle,
          'aria-expanded': props.open,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '2px 0',
            border: 0,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
            textAlign: 'left',
          },
        },
        h('span', { 'aria-hidden': 'true' }, props.open ? '▾' : '▸'),
        h('span', { style: MUTED_STYLE }, props.label),
      ),
      props.open ? props.children : null,
    )
  }

  /** Prominent "detect only" banner: this page cannot and will not resume. */
  function PolicyBanner(props) {
    const { t } = props
    return h(
      C.Notice,
      { tone: 'warn' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('strong', null, t('recovery.detectOnlyTitle')),
        h('div', null, t('recovery.detectOnlyBody')),
        h('ul', { style: { margin: '2px 0 0', paddingLeft: '18px' } },
          h('li', null, t('recovery.detectOnlyBullet1')),
          h('li', null, t('recovery.detectOnlyBullet2')),
          h('li', null, t('recovery.detectOnlyBullet3')),
        ),
      ),
    )
  }

  /** @param {{ title?: unknown, candidate: Record<string, unknown>, t: Function }} props */
  function CandidateCard(props) {
    const candidate = props.candidate
    const t = props.t
    const signals = Array.isArray(candidate.signals) ? candidate.signals : []
    const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : []
    const message = candidate.lastUserMessage
    const adviceKey = ADVICE_KEYS[String(candidate.recommendation || '')] || 'recovery.adviceDefault'
    const confidenceKey = candidate.confidence === 'high' ? 'recovery.confidenceHigh' : candidate.confidence === 'medium' ? 'recovery.confidenceMedium' : 'recovery.confidenceLow'
    const toolsSourceKey = candidate.toolsSource === 'unknown-outcome' ? 'recovery.toolsSourceUnknown' : candidate.toolsSource === 'pending' ? 'recovery.toolsSourcePending' : null
    const [openEvidence, setOpenEvidence] = ACC.useState(false)
    const [openMessage, setOpenMessage] = ACC.useState(false)
    const hasMessage = message && typeof message === 'object' && typeof message.text === 'string' && message.text.length > 0
    const evidenceText_ = evidence.map((item) => `#${String(item.seq)} ${String(item.type)} — ${evidenceText(item, t)}`).join('\n')
    const summaryText = [
      `${t('recovery.sessionId')}: ${String(candidate.sessionId || '')}`,
      `${t('recovery.interruptedAt')}: ${timeText(candidate.interruptedAt, t)}`,
      `${t('recovery.confidence')}: ${t(confidenceKey)}`,
      `${t('recovery.liveness')}: ${t(LIVENESS_KEYS[String(candidate.liveness || 'unknown')] || 'recovery.livenessUnknown')}`,
      `${t('recovery.tools')}: ${toolsText(candidate.tools, t)}`,
      `${t('recovery.advice')}: ${t(adviceKey)}`,
      evidenceText_,
    ].join('\n')

    /** One small fact cell. */
    const fact = (label, value) => h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, label), h('span', null, value))

    return h(
      C.Card,
      {
        title: h(
          'span',
          { className: 'acc-row' },
          candidate.title ? String(candidate.title) : String(t('recovery.untitled')),
          h(C.Badge, { tone: 'info' }, `${t('recovery.confidence')}: ${t(confidenceKey)}`),
          h(C.Badge, { tone: candidate.live === true ? 'neutral' : 'warn' }, candidate.live === true ? t('recovery.liveSession') : t('recovery.storedSession')),
          h(C.Badge, { tone: 'neutral' }, t(LIVENESS_KEYS[String(candidate.liveness || 'unknown')] || 'recovery.livenessUnknown')),
        ),
        actions: h(CopyButton, { text: summaryText, t, label: t('recovery.copyEvidence') }),
      },
      signals.length > 0
        ? h(
            'div',
            { className: 'acc-row' },
            signals.map((signal) =>
              h(C.Badge, { key: String(signal), tone: 'neutral', title: String(signal) }, t(SIGNAL_KEYS[String(signal)] || 'recovery.signalOther')),
            ),
          )
        : null,
      h(
        'div',
        { className: 'acc-grid-fit' },
        fact(t('recovery.sessionId'), h('span', { style: MONO_STYLE }, String(candidate.sessionId || ''))),
        fact(t('recovery.interruptedAt'), timeText(candidate.interruptedAt, t)),
        fact(
          t('recovery.lastEvent'),
          candidate.lastEvent ? h('span', { style: MONO_STYLE }, `#${String(candidate.lastEvent.seq)} ${String(candidate.lastEvent.type)}`) : String(t('common.unknown')),
        ),
        fact(t('recovery.turn'), candidate.turn === null || candidate.turn === undefined ? String(t('common.unknown')) : String(candidate.turn)),
        fact(t('recovery.tools'), `${toolsText(candidate.tools, t)}${toolsSourceKey === null ? '' : ` ${t(toolsSourceKey)}`}`),
        fact(t('recovery.cwd'), candidate.cwd ? h('span', { style: MONO_STYLE }, String(candidate.cwd)) : String(t('common.unknown'))),
      ),
      h(
        C.Notice,
        { tone: 'info' },
        h('div', null, h('strong', null, `${t('recovery.advice')}: `), t(adviceKey)),
      ),
      evidence.length > 0
        ? h(
            Disclosure,
            { open: openEvidence, onToggle: () => setOpenEvidence((value) => !value), label: t('recovery.evidenceToggle', { count: evidence.length }) },
            h(C.Code, { text: evidenceText_ }),
            typeof candidate.evidenceTruncated === 'number' && candidate.evidenceTruncated > 0
              ? h('div', { style: MUTED_STYLE }, t('recovery.evidenceTruncated', { count: ACC.fmt.num(candidate.evidenceTruncated) }))
              : null,
          )
        : null,
      hasMessage
        ? h(
            Disclosure,
            { open: openMessage, onToggle: () => setOpenMessage((value) => !value), label: t('recovery.messageToggle') },
            h(C.Code, { text: String(message.text) }),
          )
        : h('div', { style: MUTED_STYLE }, t('recovery.noUserMessage')),
    )
  }

  /**
   * A read-only scan with a visible clock and a cancel path. The scan is one
   * request; cancelling aborts it so a slow host never looks stuck.
   * @param {number} limit
   */
  function useScan(limit) {
    const [state, setState] = ACC.useState({ status: 'loading' })
    const [attempt, setAttempt] = ACC.useState(0)
    const controllerRef = ACC.useRef(null)
    ACC.useEffect(() => {
      const controller = new AbortController()
      controllerRef.current = controller
      let alive = true
      setState({ status: 'loading' })
      ACC.api('recovery.scan', { limit, refresh: true }, { signal: controller.signal }).then(
        (data) => {
          if (alive) setState({ status: 'ready', data })
        },
        (error) => {
          if (!alive) return
          if (error && error.name === 'AbortError') {
            setState({ status: 'cancelled' })
            return
          }
          setState({ status: 'error', error })
        },
      )
      return () => {
        alive = false
        controller.abort()
      }
    }, [limit, attempt])
    return {
      ...state,
      reload: ACC.useCallback(() => setAttempt((value) => value + 1), []),
      cancel: ACC.useCallback(() => {
        if (controllerRef.current !== null) controllerRef.current.abort()
      }, []),
    }
  }

  /** Loading state for the scan: elapsed time, scan bound and a cancel button. */
  function ScanProgress(props) {
    const { t, limit, onCancel } = props
    const [elapsed, setElapsed] = ACC.useState(0)
    ACC.useEffect(() => {
      const started = Date.now()
      const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 500)
      return () => clearInterval(timer)
    }, [])
    return h(
      'div',
      { className: 'acc-card', 'aria-live': 'polite', style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h(
          'div',
          { className: 'acc-row' },
          h('span', { className: 'acc-spinner', 'aria-hidden': 'true' }),
          h('strong', null, t('recovery.scanningProgress', { seconds: elapsed })),
        ),
        h(C.Btn, { tone: 'ghost', onClick: onCancel, title: t('recovery.cancelHint') }, t('recovery.cancel')),
      ),
      h('div', { style: MUTED_STYLE }, `${t('recovery.scanningHint', { limit: ACC.fmt.num(limit) })} · ${t('recovery.elapsed', { seconds: elapsed })}`),
    )
  }

  /** @param {{ data: Record<string, any>, t: Function, reload: Function, navigate: Function, limit: number, onLimit: Function }} props */
  function RecoveryBody(props) {
    const data = props.data
    const t = props.t
    // Hooks stay unconditional: every branch below renders from these.
    const [openActive, setOpenActive] = ACC.useState(false)
    const [openErrors, setOpenErrors] = ACC.useState(false)
    const [openCapability, setOpenCapability] = ACC.useState(false)
    if (data.available === false) {
      return h(
        'div',
        { style: PAGE_ROOT_STYLE },
        h(
          C.Card,
          { title: t('recovery.unavailableTitle'), actions: h(C.Btn, { onClick: props.reload }, t('recovery.scan')) },
          h(
            C.Notice,
            { tone: 'warn' },
            ACC.l10n.host('recovery.scanUnavailable', data.reason) || t('common.unavailable'),
            ACC.l10n.raw(t('recovery.rawHostText'), data.reason),
          ),
          ACC.l10n.host('recovery.scanUnavailableHint', data.hint) ? h('div', { style: MUTED_STYLE }, ACC.l10n.host('recovery.scanUnavailableHint', data.hint)) : null,
          ACC.l10n.raw(t('recovery.rawHostText'), data.hint),
          h('div', null, t('recovery.alternative')),
          h(C.Btn, { onClick: () => props.navigate('diagnostics') }, t('recovery.openDiagnostics')),
        ),
      )
    }
    const candidates = Array.isArray(data.candidates) ? data.candidates : []
    const active = Array.isArray(data.active) ? data.active : []
    const errors = Array.isArray(data.errors) ? data.errors : []
    const capabilities = data.capabilities || {}
    const scan = capabilities.scan || {}
    const resume = capabilities.resume || {}
    const audit = data.audit || {}

    return h(
      'div',
      { style: PAGE_ROOT_STYLE },
      h(
        C.Card,
        {
          title: t('recovery.summaryTitle'),
          subtitle: data.generatedAt ? `${t('recovery.generatedAt')}: ${ACC.l10n.dateTime(data.generatedAt, t)}` : undefined,
          actions: h(
            'div',
            { className: 'acc-row' },
            h(
              'select',
              {
                className: 'acc-select',
                value: String(props.limit),
                'aria-label': t('recovery.scanRange'),
                title: t('recovery.scanRangeHint'),
                onChange: (event) => props.onLimit(Number(event.target.value)),
              },
              [30, 60, 100].map((value) => h('option', { key: String(value), value: String(value) }, t('recovery.scanRangeN', { count: value }))),
            ),
            h(C.Btn, { onClick: props.reload }, t('recovery.scan')),
          ),
        },
        h(
          'div',
          { className: 'acc-grid-fit' },
          h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, t('recovery.scanned')), h('strong', null, t('recovery.scannedValue', { scanned: ACC.fmt.num(data.scanned), total: ACC.fmt.num(data.total) }))),
          h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, t('recovery.scannedEvents')), h('strong', null, ACC.fmt.num(data.eventsRead))),
          h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, t('recovery.candidateCount')), h('strong', null, ACC.fmt.num(candidates.length))),
          h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, t('recovery.activeCount')), h('strong', null, ACC.fmt.num(active.length))),
          h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, t('recovery.errorCount')), h('strong', null, ACC.fmt.num(errors.length))),
        ),
        h(C.Truncated, { truncated: data.truncated === true, label: t('recovery.truncated', { limit: ACC.fmt.num(data.limit) }) }),
        data.budgetExceeded === true ? h(C.Notice, { tone: 'warn' }, t('recovery.budget')) : null,
        active.length > 0
          ? h(
              Disclosure,
              { open: openActive, onToggle: () => setOpenActive((value) => !value), label: `${t('recovery.activeTitle')}（${active.length}）` },
              h(C.Notice, { tone: 'neutral' }, t('recovery.activeNotice', { count: ACC.fmt.num(active.length) })),
              h(
                'ul',
                { style: { margin: 0, paddingLeft: '18px', ...MUTED_STYLE } },
                active.map((entry) =>
                  h('li', { key: String(entry.sessionId) }, `${entry.title ? String(entry.title) : String(entry.sessionId)}（turn ${String(entry.turn)}）`),
                ),
              ),
            )
          : null,
        errors.length > 0
          ? h(
              Disclosure,
              { open: openErrors, onToggle: () => setOpenErrors((value) => !value), label: `${t('recovery.errorsTitle')}（${errors.length}）` },
              h(C.Notice, { tone: 'warn' }, t('recovery.errorsNotice', { count: ACC.fmt.num(errors.length) })),
              h(
                'ul',
                { style: { margin: 0, paddingLeft: '18px', ...MUTED_STYLE } },
                errors.map((entry) => h('li', { key: `${String(entry.sessionId)}:${String(entry.code)}` }, `${String(entry.sessionId)}: ${String(entry.code)}`)),
              ),
            )
          : null,
      ),
      candidates.length === 0
        ? h(C.Empty, {
            title: t('recovery.empty'),
            hint: t('recovery.emptyHint'),
            action: h(
              'div',
              { className: 'acc-row' },
              h(C.Btn, { tone: 'primary', onClick: props.reload }, t('recovery.emptyRescan')),
              h(C.Btn, { onClick: () => props.navigate('sessions') }, t('recovery.emptySessions')),
            ),
          })
        : h(
            'div',
            { style: STACK_STYLE },
            h('h3', { className: 'acc-section-title' }, t('recovery.candidatesHeading', { count: candidates.length })),
            candidates.map((candidate) => h(CandidateCard, { key: String(candidate.sessionId), candidate, t })),
          ),
      h(
        C.Card,
        { title: t('recovery.capabilityTitle') },
        h(
          Disclosure,
          { open: openCapability, onToggle: () => setOpenCapability((value) => !value), label: t('recovery.capabilityToggle') },
          h(C.KeyValues, {
            items: [
              {
                label: t('recovery.capabilityScan'),
                value: scan.available === false ? ACC.l10n.host('recovery.scanUnavailable', scan.reason) || t('common.unavailable') : t('recovery.capabilityScanMethod', { method: methodText(scan.method, t) }),
              },
              {
                label: t('recovery.capabilityResume'),
                value: resume.available === false ? t('recovery.resumeUnavailable') : t('recovery.resumeNative'),
              },
              { label: t('recovery.policyTitle'), value: t('recovery.policyBody') },
              {
                label: t('recovery.auditLabel'),
                value:
                  audit.recorded === true
                    ? t('recovery.auditRecorded')
                    : t('recovery.auditFailedGeneric'),
              },
            ],
          }),
        ),
      ),
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function RecoveryPage(props) {
    const [limit, setLimit] = ACC.useState(30)
    const state = useScan(limit)
    return h(
      'div',
      { style: PAGE_ROOT_STYLE },
      h(PolicyBanner, { t: props.t }),
      state.status === 'loading'
        ? h(ScanProgress, { t: props.t, limit, onCancel: state.cancel })
        : state.status === 'cancelled'
          ? h(
              C.Notice,
              { tone: 'info' },
              props.t('recovery.cancelled'),
              h(C.Btn, { onClick: state.reload, icon: 'retry' }, props.t('recovery.rescan')),
            )
          : state.status === 'error'
            ? h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: props.t('recovery.failed') })
            : h(RecoveryBody, {
              data: state.data,
              t: props.t,
              reload: state.reload,
              navigate: props.navigate,
              limit,
              onLimit: setLimit,
            }),
    )
  }

  ACC.registerPage({
    id: 'recovery',
    titleKey: 'nav.recovery',
    order: 90,
    group: 'maintain',
    render: (props) => h(RecoveryPage, props),
  })
})()
