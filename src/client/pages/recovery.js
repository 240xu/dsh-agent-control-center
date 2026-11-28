/* Recovery page (module I) — read-only interruption detection.
 *
 * Every candidate comes from event semantics the host itself recorded: a final
 * turn closed by crash repair (`interrupted`), an open raw tail that belongs to
 * no running Agent, or synthetic `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`
 * tool results. The page never offers a "continue" action: continuing happens in
 * the host's native session UI, and this page only says so. */
(function recoveryPage() {
  var SIGNAL_KEYS = {
    'turn-interrupted': 'recovery.signalTurnInterrupted',
    'turn-open': 'recovery.signalTurnOpen',
    'step-open': 'recovery.signalStepOpen',
    'tool-outcome-unknown': 'recovery.signalOutcomeUnknown',
    'tool-not-started': 'recovery.signalNotStarted',
  }

  var ADVICE_KEYS = {
    'continue-in-native-ui': 'recovery.adviceContinue',
    'check-stalled-turn': 'recovery.adviceStalled',
    'inspect-incomplete-log': 'recovery.adviceIncomplete',
    'verify-tool-outcome': 'recovery.adviceVerifyTools',
  }

  var PAGE_ROOT_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  var MONO_STYLE = { fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)', fontSize: '11px' }
  var MUTED_STYLE = { color: 'var(--dsw-alias-label-secondary, inherit)' }

  var LIVENESS_KEYS = {
    running: 'recovery.livenessRunning',
    idle: 'recovery.livenessIdle',
    'not-live': 'recovery.livenessNotLive',
    unknown: 'recovery.livenessUnknown',
  }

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
      .join('，')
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
    return h(
      C.Card,
      {
        title: h(
          'span',
          { className: 'acc-row' },
          candidate.title ? String(candidate.title) : String(t('recovery.untitled')),
          h(C.Badge, { tone: 'info' }, `${t('recovery.confidence')}: ${t(confidenceKey)}`),
          h(C.Badge, { tone: candidate.live === true ? 'neutral' : 'warn' }, candidate.live === true ? t('recovery.liveSession') : t('recovery.storedSession')),
        ),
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
      h(C.KeyValues, {
        items: [
          { label: t('recovery.sessionId'), value: h('span', { style: MONO_STYLE }, String(candidate.sessionId || '')) },
          { label: t('recovery.interruptedAt'), value: timeText(candidate.interruptedAt, t) },
          {
            label: t('recovery.lastEvent'),
            value: candidate.lastEvent
              ? h('span', { style: MONO_STYLE }, `#${String(candidate.lastEvent.seq)} ${String(candidate.lastEvent.type)}`)
              : String(t('common.unknown')),
          },
          { label: t('recovery.turn'), value: candidate.turn === null || candidate.turn === undefined ? String(t('common.unknown')) : String(candidate.turn) },
          { label: t('recovery.liveness'), value: t(LIVENESS_KEYS[String(candidate.liveness || 'unknown')] || 'recovery.livenessUnknown') },
          { label: t('recovery.cwd'), value: candidate.cwd ? h('span', { style: MONO_STYLE }, String(candidate.cwd)) : String(t('common.unknown')) },
          {
            label: t('recovery.tools'),
            value: `${toolsText(candidate.tools, t)}${toolsSourceKey === null ? '' : ` ${t(toolsSourceKey)}`}`,
          },
          {
            label: t('recovery.lastUserMessage'),
            value:
              message && typeof message === 'object' && typeof message.text === 'string' && message.text.length > 0
                ? h(C.Code, { text: String(message.text) })
                : h('span', { style: MUTED_STYLE }, t('recovery.noUserMessage')),
          },
        ],
      }),
      evidence.length > 0
        ? h(
            'div',
            null,
            h('div', { style: MUTED_STYLE }, t('recovery.evidence')),
            h(
              C.Code,
              {
                text: evidence
                  .map((item) => `#${String(item.seq)} ${String(item.type)} — ${evidenceText(item, t)}`)
                  .join('\n'),
              },
            ),
            typeof candidate.evidenceTruncated === 'number' && candidate.evidenceTruncated > 0
              ? h('div', { style: MUTED_STYLE }, t('recovery.evidenceTruncated', { count: ACC.fmt.num(candidate.evidenceTruncated) }))
              : null,
          )
        : null,
      h(
        C.Notice,
        { tone: 'info' },
        h('div', null, h('strong', null, `${t('recovery.advice')}：`), t(adviceKey)),
        Array.isArray(candidate.tools) && candidate.tools.length > 0
          ? h('div', { style: MUTED_STYLE }, `${t('recovery.tools')}：${toolsText(candidate.tools, t)}`)
          : null,
      ),
    )
  }

  /** @param {{ data: Record<string, any>, t: Function, reload: Function }} props */
  function RecoveryBody(props) {
    const data = props.data
    const t = props.t
    if (data.available === false) {
      return h(
        'div',
        { style: PAGE_ROOT_STYLE },
        h(C.Notice, { tone: 'warn' }, t('recovery.detectOnly')),
        h(
          C.Card,
          { title: t('recovery.unavailableTitle'), actions: h(C.Btn, { onClick: props.reload }, t('recovery.scan')) },
          h(C.Notice, { tone: 'warn' }, String(data.reason || t('common.unavailable'))),
          data.hint ? h('div', { style: MUTED_STYLE }, String(data.hint)) : null,
          h('div', null, t('recovery.alternative')),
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
      h(C.Notice, { tone: 'warn' }, t('recovery.detectOnly')),
      h(
        C.Card,
        {
          title: t('recovery.summaryTitle'),
          actions: h(C.Btn, { onClick: props.reload }, t('recovery.scan')),
        },
        h(C.KeyValues, {
          items: [
            { label: t('recovery.scanned'), value: t('recovery.scannedValue', { scanned: ACC.fmt.num(data.scanned), total: ACC.fmt.num(data.total) }) },
            { label: t('recovery.candidateCount'), value: ACC.fmt.num(candidates.length) },
            { label: t('recovery.activeCount'), value: ACC.fmt.num(active.length) },
            { label: t('recovery.errorCount'), value: ACC.fmt.num(errors.length) },
            {
              label: t('recovery.capabilityScan'),
              value: scan.available === false ? String(scan.reason || t('common.unavailable')) : t('recovery.capabilityScanMethod', { method: methodText(scan.method, t) }),
            },
            {
              label: t('recovery.capabilityResume'),
              value: resume.available === false ? t('recovery.resumeUnavailable') : t('recovery.resumeNative'),
            },
            {
              label: t('common.audit'),
              value: audit.recorded === true ? t('recovery.auditRecorded') : t('recovery.auditFailed', { reason: String(audit.reason || t('common.unknown')) }),
            },
          ],
        }),
        h(C.Truncated, { truncated: data.truncated === true, label: t('recovery.truncated', { limit: ACC.fmt.num(data.limit) }) }),
        data.budgetExceeded === true ? h(C.Notice, { tone: 'warn' }, t('recovery.budget')) : null,
      ),
      candidates.length === 0
        ? h(C.Empty, { title: t('recovery.empty'), hint: t('recovery.emptyHint') })
        : h(
            'div',
            null,
            candidates.map((candidate) => h(CandidateCard, { key: String(candidate.sessionId), candidate, t })),
          ),
      active.length > 0
        ? h(
            C.Notice,
            { tone: 'neutral' },
            t('recovery.activeNotice', { count: ACC.fmt.num(active.length) }),
            h(
              'div',
              { style: MUTED_STYLE },
              active
                .slice(0, 5)
                .map((entry) => `${entry.title ? String(entry.title) : String(entry.sessionId)}（turn ${String(entry.turn)}）`)
                .join('，'),
            ),
          )
        : null,
      errors.length > 0
        ? h(
            C.Notice,
            { tone: 'warn' },
            t('recovery.errorsNotice', { count: ACC.fmt.num(errors.length) }),
            h(
              'div',
              { style: MUTED_STYLE },
              errors
                .slice(0, 5)
                .map((entry) => `${String(entry.sessionId)}: ${String(entry.code)}`)
                .join('，'),
            ),
          )
        : null,
      h(
        C.Card,
        { title: t('recovery.capabilityTitle') },
        h(C.KeyValues, {
          items: [
            {
              label: t('recovery.capabilityScan'),
              value: scan.available === false ? String(scan.reason || t('common.unavailable')) : t('recovery.capabilityScanMethod', { method: methodText(scan.method, t) }),
            },
            {
              label: t('recovery.capabilityResume'),
              value: resume.available === false ? t('recovery.resumeUnavailable') : t('recovery.resumeNative'),
            },
            {
              label: t('recovery.policyTitle'),
              value: t('recovery.policyBody'),
            },
          ],
        }),
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function RecoveryPage(props) {
    const state = ACC.useAsync((context) => ACC.api('recovery.scan', { limit: 30 }, context), [])
    if (state.status === 'loading') return h(C.Loading, { label: props.t('recovery.scanning') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: props.t('recovery.failed') })
    return h(RecoveryBody, { data: state.data, t: props.t, reload: state.reload })
  }

  ACC.registerPage({
    id: 'recovery',
    titleKey: 'nav.recovery',
    order: 90,
    render: (props) => h(RecoveryPage, props),
  })
})()
