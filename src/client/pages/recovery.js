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
            'div',
            { style: STACK_STYLE },
            h('span', { style: FACT_LABEL_STYLE }, t('recovery.evidenceLabel', { count: evidence.length })),
            h(C.Code, { text: evidenceText_ }),
            typeof candidate.evidenceTruncated === 'number' && candidate.evidenceTruncated > 0
              ? h('div', { style: MUTED_STYLE }, t('recovery.evidenceTruncated', { count: ACC.fmt.num(candidate.evidenceTruncated) }))
              : null,
          )
        : null,
      hasMessage
        ? h(
            'div',
            { style: STACK_STYLE },
            h('span', { style: FACT_LABEL_STYLE }, t('recovery.messageLabel')),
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
      h(AutoContinueCard, { t, onDone: props.reload }),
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
              'div',
              { style: STACK_STYLE },
              h('h4', { style: { margin: 0 } }, `${t('recovery.activeTitle')}（${active.length}）`),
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
              'div',
              { style: STACK_STYLE },
              h('h4', { style: { margin: 0 } }, `${t('recovery.errorsTitle')}（${errors.length}）`),
              h(C.Notice, { tone: 'warn' }, t('recovery.errorsNotice', { count: ACC.fmt.num(errors.length) })),
              h(
                'ul',
                { style: { margin: 0, paddingLeft: '18px', ...MUTED_STYLE } },
                errors.map((entry) => h('li', { key: `${String(entry.sessionId)}:${String(entry.code)}` }, `${String(entry.sessionId)}: ${String(entry.code)}`)),
              ),
            )
          : null,
        h(
          'div',
          { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
          h(
            C.Badge,
            { tone: scan.available === false ? 'warn' : 'neutral' },
            scan.available === false
              ? ACC.l10n.host('recovery.scanUnavailable', scan.reason) || t('common.unavailable')
              : t('recovery.capabilityScanBadge', { method: methodText(scan.method, t) }),
          ),
          h(
            C.Badge,
            { tone: resume.available === false ? 'warn' : 'success' },
            resume.available === false ? t('recovery.capabilityResumeMissing') : t('recovery.capabilityResumeBadge'),
          ),
          h(
            C.Badge,
            { tone: audit.recorded === true ? 'neutral' : 'warn' },
            audit.recorded === true ? t('recovery.auditRecorded') : t('recovery.auditFailedGeneric'),
          ),
        ),
      ),
      h(ResumeCard, { t, limit: props.limit, onDone: props.reload }),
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
    )
  }

  /** Continuation kinds the host/plugin can execute. */
  const KIND_KEYS = {
    failed: 'recovery.kindFailed',
    interrupted: 'recovery.kindInterrupted',
    queued: 'recovery.kindQueued',
    none: 'recovery.kindNone',
  }
  /** Strategy labels shown under the state badge. */
  const STRATEGY_KEYS = {
    official: 'recovery.strategyOfficial',
    retry: 'recovery.strategyRetry',
    text: 'recovery.strategyText',
  }

  /**
   * Manual continuation. The table is the read-only plan (`recovery.resumePlan`);
   * the button writes one new user turn after an explicit confirmation. Nothing
   * here runs automatically: the automatic switch is the next stage.
   * @param {{ t: Function, onDone: Function, limit: number }} props
   */
  function ResumeCard(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('recovery.resumePlan', { limit: props.limit }, context), [props.limit, props.reloadKey])
    const [pending, setPending] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState('')
    const [result, setResult] = ACC.useState(null)
    const [failure, setFailure] = ACC.useState(null)

    if (state.status === 'loading') return h(C.Card, { title: t('recovery.resumeTitle') }, h(C.Loading, { label: t('recovery.resumeLoading') }))
    if (state.status === 'error') return h(C.Card, { title: t('recovery.resumeTitle') }, h(C.ErrorBox, { error: state.error, onRetry: state.reload }))
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      return h(
        C.Card,
        { title: t('recovery.resumeTitle') },
        h(C.Empty, { title: String(data.reason || t('recovery.resumeUnavailable')), hint: String(data.hint || ''), icon: 'info' }),
      )
    }
    const continuation = data.continuation !== null && typeof data.continuation === 'object' ? data.continuation : {}
    const rows = Array.isArray(data.candidates) ? data.candidates : []
    const run = () => {
      const target = pending
      setPending(null)
      setBusy(String(target.sessionId))
      setFailure(null)
      ACC.api('recovery.resumeOnce', { sessionId: target.sessionId, confirm: true, limit: props.limit })
        .then((value) => {
          setResult({ sessionId: String(target.sessionId), value })
          state.reload()
          if (typeof props.onDone === 'function') props.onDone()
        })
        .catch((error) => setFailure({ message: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    return h(
      C.Card,
      {
        title: t('recovery.resumeTitle'),
        subtitle: t('recovery.resumeSubtitle'),
        actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: state.reload, title: t('recovery.resumeRefresh') }, t('recovery.resumeRefresh')),
      },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
          h(
            C.Badge,
            { tone: continuation.available === true ? 'success' : 'warn' },
            continuation.available === true ? t('recovery.resumeApiReady') : t('recovery.resumeApiMissing'),
          ),
          h(C.Badge, { tone: 'neutral' }, t('recovery.resumeModeNewTurn')),
          h(C.Badge, { tone: 'neutral' }, t('recovery.resumeCounts', { eligible: ACC.fmt.num(data.eligibleCount ?? 0), total: ACC.fmt.num(rows.length) })),
        ),
        h('div', { style: MUTED_STYLE }, String(continuation.note || data.note || '')),
        h('div', { style: MUTED_STYLE }, t('recovery.resumeTextLabel', { text: String(data.text || '') })),
        failure !== null
          ? h(C.Notice, { tone: 'danger' }, `${failure.message}${failure.hint ? ` — ${failure.hint}` : ''}`)
          : null,
        result !== null
          ? h(
              C.Notice,
              { tone: 'success' },
              t('recovery.resumeAccepted', {
                sessionId: result.sessionId,
                requestId: String(result.value !== null && typeof result.value === 'object' && result.value.requestId ? result.value.requestId : ''),
                strategy: String(result.value !== null && typeof result.value === 'object' && result.value.strategy ? t(STRATEGY_KEYS[String(result.value.strategy)] || 'recovery.strategyOfficial') : ''),
              }),
            )
          : null,
        rows.length === 0
          ? h(C.Empty, { title: t('recovery.resumeEmpty'), hint: t('recovery.resumeEmptyHint'), icon: 'inbox' })
          : h(C.Table, {
              columns: [
                {
                  key: 'sessionId',
                  label: t('recovery.resumeColumnSession'),
                  render: (row) =>
                    h(
                      'span',
                      { title: String(row.sessionId), style: { display: 'inline-flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                      h('span', null, row.title ? String(row.title) : t('recovery.untitled')),
                      h('span', { style: { ...MUTED_STYLE, ...MONO_STYLE } }, `${String(row.sessionId).slice(0, 12)}…`),
                    ),
                },
                {
                  key: 'kind',
                  label: t('recovery.resumeColumnKind'),
                  render: (row) =>
                    h(
                      'span',
                      { style: { display: 'inline-flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                      h(
                        C.Badge,
                        { tone: row.kind === 'failed' ? 'success' : row.kind === 'interrupted' ? 'warn' : 'neutral' },
                        t(KIND_KEYS[String(row.kind || 'none')] || 'recovery.kindNone'),
                      ),
                      h('span', { style: MUTED_STYLE }, t('recovery.resumeSignal', { turn: String(row.turn ?? '?'), seq: String(row.lastEventSeq ?? '?') })),
                    ),
                },
                {
                  key: 'eligible',
                  label: t('recovery.resumeColumnState'),
                  render: (row) =>
                    h(
                      'span',
                      { style: { display: 'inline-flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                      h(
                        C.Badge,
                        { tone: row.eligible === true ? 'success' : 'neutral', title: String(row.reason || '') },
                        row.eligible === true ? t('recovery.resumeReady') : t('recovery.resumeNotReady', { reason: String(row.reason || row.code || '') }),
                      ),
                      row.strategy === null || row.strategy === undefined
                        ? null
                        : h('span', { style: MUTED_STYLE }, t(STRATEGY_KEYS[String(row.strategy)] || 'recovery.resumeActionHint')),
                    ),
                },
                {
                  key: 'action',
                  label: t('recovery.resumeColumnAction'),
                  render: (row) =>
                    h(
                      C.Btn,
                      {
                        tone: 'primary',
                        disabled: row.eligible !== true || busy !== '',
                        onClick: () => setPending(row),
                        title: row.eligible === true ? t('recovery.resumeActionHint') : String(row.reason || ''),
                      },
                      busy === String(row.sessionId) ? t('recovery.resumeRunning') : t('recovery.resumeAction'),
                    ),
                },
              ],
              rows,
              rowKey: 'sessionId',
              empty: null,
            }),
      ),
      pending === null
        ? null
        : h(
            C.Modal,
            {
              title: t('recovery.resumeConfirmTitle'),
              tone: 'warning',
              onClose: () => setPending(null),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setPending(null) }, t('common.cancel')),
                h(C.Btn, { tone: 'primary', onClick: run }, t('recovery.resumeConfirmAction')),
              ),
            },
            h(
              'div',
              { style: STACK_STYLE },
              h('div', null, t('recovery.resumeConfirmBody', { sessionId: String(pending.sessionId), turn: String(pending.turn ?? '?') })),
              h('div', { style: MUTED_STYLE }, t('recovery.resumeConfirmText', { text: String(data.text || '') })),
            ),
          ),
    )
  }

  /**
   * Automatic continuation (P2). The switch is the user opt-in; the deployment
   * can still refuse it. `notify` only records candidates; `auto` writes one new
   * user turn per eligible session, bounded by the policy shown here.
   * @param {{ t: Function, onDone?: Function }} props
   */
  function AutoContinueCard(props) {
    const t = props.t
    const [nonce, setNonce] = ACC.useState(0)
    // The switch is the whole feature for most people; policy numbers, the
    // fallback strategies and the evidence tables live one click deeper.
    const [advanced, setAdvanced] = ACC.useState(false)
    const state = ACC.useAsync((context) => ACC.api('recovery.autoContinue.get', {}, context), [nonce])
    const writes = ACC.useAsync((context) => ACC.api('recovery.writes', { limit: 10 }, context), [nonce])
    const [busy, setBusy] = ACC.useState('')
    const [notice, setNotice] = ACC.useState(null)
    const [confirm, setConfirm] = ACC.useState(null)
    const reload = () => setNonce((value) => value + 1)

    if (state.status === 'loading') return h(C.Card, { title: t('recovery.autoTitle') }, h(C.Loading, { label: t('recovery.autoLoading') }))
    if (state.status === 'error') return h(C.Card, { title: t('recovery.autoTitle') }, h(C.ErrorBox, { error: state.error, onRetry: reload }))
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      return h(C.Card, { title: t('recovery.autoTitle') }, h(C.Empty, { title: String(data.reason || t('recovery.resumeUnavailable')), hint: String(data.hint || ''), icon: 'info' }))
    }
    const policy = data.policy !== null && typeof data.policy === 'object' ? data.policy : {}
    const lastPass = data.lastPass !== null && typeof data.lastPass === 'object' ? data.lastPass : null
    const lastCounts = lastPass !== null && lastPass.counts !== null && typeof lastPass.counts === 'object' ? lastPass.counts : {}
    const records = Array.isArray(data.records) ? data.records.slice(0, 12) : []
    const mode = String(data.mode || 'off')
    const enabled = data.enabled === true
    const continuation = data.continuation !== null && typeof data.continuation === 'object' ? data.continuation : {}

    const setMode = (next) => {
      setBusy('set')
      setNotice(null)
      ACC.api('recovery.autoContinue.set', { enabled: next !== 'off', mode: next })
        .then(() => reload())
        .catch((error) => setNotice({ tone: 'danger', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    const setToggle = (key, value) => {
      setBusy('toggle')
      setNotice(null)
      ACC.api('recovery.autoContinue.set', { enabled, mode, [key]: value })
        .then(() => reload())
        .catch((error) => setNotice({ tone: 'danger', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    const switchButton = (key, value) =>
      h(
        C.Btn,
        {
          tone: value === true ? 'primary' : 'ghost',
          role: 'switch',
          'aria-checked': value === true ? 'true' : 'false',
          disabled: busy !== '',
          onClick: () => setToggle(key, value !== true),
        },
        value === true ? t('recovery.autoOn') : t('recovery.autoOff'),
      )
    const runPass = (runMode) => {
      if (runMode === 'auto') {
        setConfirm(true)
        return
      }
      setBusy('run')
      setNotice(null)
      ACC.api('recovery.autoContinue.run', { mode: runMode })
        .then((result) => {
          const counts = result !== null && typeof result === 'object' && result.counts !== null && typeof result.counts === 'object' ? result.counts : {}
          setNotice({ tone: 'success', text: t('recovery.autoRan', { candidates: String(counts.candidates ?? 0), continued: String(counts.continued ?? 0), skipped: String(counts.skipped ?? 0) }) })
          reload()
          if (typeof props.onDone === 'function') props.onDone()
        })
        .catch((error) => setNotice({ tone: 'danger', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    const confirmRun = () => {
      setConfirm(null)
      setBusy('run')
      ACC.api('recovery.autoContinue.run', { mode: 'auto', confirm: true })
        .then((result) => {
          const counts = result !== null && typeof result === 'object' && result.counts !== null && typeof result.counts === 'object' ? result.counts : {}
          setNotice({ tone: 'success', text: t('recovery.autoRan', { candidates: String(counts.candidates ?? 0), continued: String(counts.continued ?? 0), skipped: String(counts.skipped ?? 0) }) })
          reload()
          if (typeof props.onDone === 'function') props.onDone()
        })
        .catch((error) => setNotice({ tone: 'danger', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    const modeButton = (value, labelKey) =>
      h(
        C.Btn,
        {
          tone: mode === value ? 'primary' : 'ghost',
          'aria-pressed': mode === value ? 'true' : 'false',
          disabled: busy !== '' || (value !== 'off' && data.configEnabled !== true),
          onClick: () => setMode(value),
          title: value === 'auto' ? t('recovery.autoModeAutoHint') : value === 'notify' ? t('recovery.autoModeNotifyHint') : t('recovery.autoModeOffHint'),
        },
        t(labelKey),
      )

    const switchRow = h(
      'div',
      { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
      modeButton('off', 'recovery.autoModeOff'),
      modeButton('notify', 'recovery.autoModeNotify'),
      modeButton('auto', 'recovery.autoModeAuto'),
      h(
        C.Badge,
        { tone: continuation.available === true ? 'success' : 'warn' },
        continuation.available === true ? t('recovery.resumeApiReady') : t('recovery.resumeApiMissing'),
      ),
      h(C.Badge, { tone: enabled ? (mode === 'auto' ? 'warn' : 'info') : 'neutral' }, t(enabled ? 'recovery.autoEnabled' : 'recovery.autoDisabled')),
    )
    const cardHead = {
      title: t('recovery.autoTitle'),
      subtitle: t('recovery.autoSubtitle'),
      actions: h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h(
          C.Btn,
          {
            tone: 'ghost',
            'aria-expanded': advanced ? 'true' : 'false',
            onClick: () => setAdvanced((value) => !value),
          },
          advanced ? t('recovery.advancedHide') : t('recovery.advancedShow'),
        ),
        h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, title: t('recovery.autoRefresh') }, t('recovery.autoRefresh')),
      ),
    }
    // The switch is the feature; everything else is evidence behind one click.
    if (!advanced) {
      return h(
        C.Card,
        cardHead,
        h(
          'div',
          { style: STACK_STYLE },
          switchRow,
          h('div', { style: MUTED_STYLE }, t('recovery.autoSimpleHint')),
          data.configEnabled !== true ? h(C.Notice, { tone: 'warn' }, t('recovery.autoDeploymentOff')) : null,
          lastPass === null ? null : h('div', { style: MUTED_STYLE }, t('recovery.autoSimpleLast', {
            at: ACC.fmt.dateTime(lastPass.at),
            continued: String(lastCounts.continued ?? 0),
            skipped: String(lastCounts.skipped ?? 0),
          })),
        ),
      )
    }

    return h(
      C.Card,
      cardHead,
      switchRow,
      h(
        'div',
        { style: STACK_STYLE },
        data.configEnabled !== true
          ? h(C.Notice, { tone: 'warn' }, t('recovery.autoDeploymentOff'))
          : null,
        advanced ? h('div', { style: MUTED_STYLE }, String(data.note || '')) : null,
        h(
          'div',
          { style: MUTED_STYLE },
          t('recovery.policyChips', {
            attempts: ACC.fmt.num(policy.maxAttempts ?? 0),
            cooldown: t('recovery.autoMinutes', { count: String(Math.round(Number(policy.cooldownMs ?? 0) / 60_000)) }),
            stale: t('recovery.autoMinutes', { count: String(Math.round(Number(policy.staleMs ?? 0) / 60_000)) }),
            perPass: ACC.fmt.num(policy.maxPerPass ?? 0),
          }),
          ' ',
          h(C.Mono, { text: `${t('recovery.autoBootId')} ${String(data.bootId || '').slice(0, 8)}` }),
        ),
        h(
          'div',
          { className: 'acc-row', style: { flexWrap: 'wrap', gap: '14px' } },
          h(
            'span',
            { className: 'acc-row', style: { gap: '6px' } },
            h('span', { style: MUTED_STYLE }, t('recovery.autoCopyRetry')),
            switchButton('copyRetry', data.copyRetry === true),
          ),
          h(
            'span',
            { className: 'acc-row', style: { gap: '6px' } },
            h('span', { style: MUTED_STYLE }, t('recovery.autoTextFallback')),
            switchButton('textFallback', data.textFallback === true),
          ),
        ),
        h('div', { style: MUTED_STYLE }, t('recovery.autoStrategyHint')),
        h(
          'div',
          { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
          h(C.Btn, { tone: 'default', disabled: busy !== '' || !enabled, onClick: () => runPass('notify') }, t('recovery.autoRunNotify')),
          h(C.Btn, { tone: 'primary', disabled: busy !== '' || !enabled, onClick: () => runPass('auto'), title: t('recovery.autoRunAutoHint') }, t('recovery.autoRunAuto')),
        ),
        notice !== null ? h(C.Notice, { tone: notice.tone }, `${notice.text}${notice.hint ? ` — ${notice.hint}` : ''}`) : null,
        lastPass === null
          ? h('div', { style: MUTED_STYLE }, t('recovery.autoNoPass'))
          : h(
              'div',
              { style: STACK_STYLE },
              h('span', { style: FACT_LABEL_STYLE }, t('recovery.autoLastPass', { at: ACC.fmt.dateTime(lastPass.at), mode: String(lastPass.mode || '') })),
              h(
                'div',
                { className: 'acc-row', style: { flexWrap: 'wrap', gap: '6px' } },
                h(C.Badge, { tone: 'neutral' }, t('recovery.autoCountCandidates', { count: String(lastCounts.candidates ?? 0) })),
                h(C.Badge, { tone: Number(lastCounts.continued ?? 0) > 0 ? 'success' : 'neutral' }, t('recovery.autoCountContinued', { count: String(lastCounts.continued ?? 0) })),
                h(C.Badge, { tone: 'neutral' }, t('recovery.autoCountSkipped', { count: String(lastCounts.skipped ?? 0) })),
                h(C.Badge, { tone: Number(lastCounts.failed ?? 0) > 0 ? 'danger' : 'neutral' }, t('recovery.autoCountFailed', { count: String(lastCounts.failed ?? 0) })),
                h(C.Badge, { tone: 'neutral' }, t('recovery.autoCountStrategies', { official: String(lastCounts.official ?? 0), retry: String(lastCounts.retry ?? 0), text: String(lastCounts.text ?? 0) })),
              ),
            ),
        records.length === 0
          ? h(C.Empty, { title: t('recovery.autoEmpty'), hint: t('recovery.autoEmptyHint'), icon: 'inbox' })
          : h(C.Table, {
              columns: [
                { key: 'sessionId', label: t('recovery.resumeColumnSession'), truncate: true },
                {
                  key: 'status',
                  label: t('recovery.resumeColumnState'),
                  render: (row) =>
                    h(
                      C.Badge,
                      { tone: row.status === 'continued' ? 'success' : row.status === 'failed' ? 'danger' : row.status === 'detected' ? 'info' : 'neutral', title: String(row.reason || '') },
                      String(row.status || ''),
                    ),
                },
                {
                  key: 'kind',
                  label: t('recovery.resumeColumnKind'),
                  render: (row) =>
                    h(
                      'span',
                      { style: { display: 'inline-flex', flexDirection: 'column', gap: '1px' } },
                      h(C.Badge, { tone: 'neutral' }, t(KIND_KEYS[String(row.kind || 'none')] || 'recovery.kindNone')),
                      row.strategy ? h('span', { style: MUTED_STYLE }, t(STRATEGY_KEYS[String(row.strategy)] || 'recovery.strategyOfficial')) : null,
                    ),
                },
                { key: 'attempts', label: t('recovery.autoColumnAttempts'), render: (row) => ACC.fmt.num(row.attempts ?? 0) },
                { key: 'nextEligibleAt', label: t('recovery.autoColumnNext'), render: (row) => (row.nextEligibleAt ? ACC.fmt.relTime(row.nextEligibleAt) : '—') },
              ],
              rows: records,
              rowKey: 'sessionId',
              empty: null,
            }),
      ),
        h(
          'div',
          { style: STACK_STYLE },
          h('h4', { style: { margin: 0 } }, t('recovery.writesTitle')),
          h('div', { style: MUTED_STYLE }, t('recovery.writesHint')),
          writes.status === 'loading'
            ? h(C.Loading, { label: t('common.loading') })
            : writes.status === 'error'
              ? h(C.ErrorBox, { error: writes.error, onRetry: writes.reload })
              : (() => {
                const data = writes.data !== null && typeof writes.data === 'object' && !Array.isArray(writes.data) ? writes.data : {}
                const entries = Array.isArray(data.entries) ? data.entries : []
                if (data.available === false) return h(C.Notice, { tone: 'warn' }, String(data.reason || t('common.unavailable')))
                if (entries.length === 0) return h('div', { style: MUTED_STYLE }, t('recovery.writesEmpty'))
                return h(C.Table, {
                  columns: [
                    { key: 'ts', label: t('recovery.writesColumnTime'), render: (row) => (row.ts ? ACC.fmt.dateTime(row.ts) : '—') },
                    { key: 'op', label: t('recovery.writesColumnOp'), render: (row) => t(String(row.op) === 'recovery.autoContinue' ? 'recovery.writesOpAuto' : 'recovery.writesOpResume') },
                    { key: 'sessionId', label: t('recovery.writesColumnSession'), truncate: true, render: (row) => String(row.sessionId || '—') },
                    {
                      key: 'result',
                      label: t('recovery.writesColumnResult'),
                      render: (row) => h(C.Badge, { tone: row.result === 'ok' ? 'success' : row.result === 'failed' ? 'danger' : 'neutral' }, String(row.result || '')),
                    },
                    { key: 'detail', label: t('recovery.writesColumnDetail'), truncate: true, render: (row) => String(row.detail || '') },
                  ],
                  rows: entries,
                  rowKey: 'ts',
                  empty: null,
                })
              })(),
        ),
      confirm === null
        ? null
        : h(
            C.Modal,
            {
              title: t('recovery.autoConfirmTitle'),
              tone: 'warning',
              onClose: () => setConfirm(null),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setConfirm(null) }, t('common.cancel')),
                h(C.Btn, { tone: 'primary', onClick: confirmRun }, t('recovery.autoConfirmAction')),
              ),
            },
            h('div', { style: STACK_STYLE },
              h('div', null, t('recovery.autoConfirmBody', { count: String(policy.maxPerPass ?? 3) })),
              h('div', { style: MUTED_STYLE }, t('recovery.resumeConfirmText', { text: String(policy.prompt || '') })),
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
