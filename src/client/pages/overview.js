/* Overview page — the calm front door of the console.
 *
 * Four layers, top to bottom:
 *   1. Attention: diagnostics, instruction issues or modules that are not fully
 *      ready, plus the single diagnostics shortcut.
 *   2. Today's usage: compact metrics, cache hit rate and the four token
 *      buckets, with refresh and the AGENTS.md shortcut in the card header.
 *   3. Environment and status: one dense row of module readiness, environment,
 *      host counts, backups and capability coverage.
 *   4. Technical details: the full environment, capability, count and module
 *      snapshot, folded away until asked for. */
(function overviewPage() {
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }

  /* Host theme tokens only: every colour flips with the host theme. */
  const TOKENS = {
    text: 'var(--acc-fg)',
    weak: 'var(--acc-fg-weak)',
    faint: 'var(--acc-fg-faint)',
    warn: 'var(--acc-warn-text)',
  }

  /** @param {string} state @param {Function} t */
  function stateLabel(state, t) {
    const key =
      state === 'FULL' ? 'common.stateFull'
        : state === 'PARTIAL' ? 'common.statePartial'
          : state === 'ALTERNATIVE' ? 'common.stateAlternative'
            : state === 'BLOCKED' ? 'common.stateBlocked'
              : state === 'DEFERRED' ? 'common.stateDeferred'
                : 'common.stateUnknown'
    return t(key)
  }

  /** @param {unknown} value @returns {number} */
  function positiveCount(value) {
    const amount = Number(value)
    return Number.isFinite(amount) && amount > 0 ? amount : 0
  }

  /** Backend reason with the English-UI CJK guard; never empty. */
  function reasonText(reason, t) {
    const text = typeof reason === 'string' ? reason : ''
    if (text.length > 0 && !(ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text))) return text
    return t('overview.sourceReasonUnavailable')
  }

  /** Host data that must not leak CJK into the English UI. */
  function safeText(value, t) {
    const text = value === null || value === undefined ? '' : String(value)
    if (text.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text)) return t('overview.sourceReasonUnavailable')
    return text
  }

  /** Host evidence: ASCII verbatim, CJK dropped in English, bounded length. */
  function safeEvidence(value) {
    const text = value === null || value === undefined ? '' : String(value)
    if (text.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text)) return ''
    return text.length > 180 ? `${text.slice(0, 179)}…` : text
  }

  /** Local wall-clock `HH:mm` for an ISO timestamp; '' when unreadable. */
  function clock(value) {
    const time = typeof value === 'number' ? value : Date.parse(String(value))
    if (!Number.isFinite(time)) return ''
    const date = new Date(time)
    const pad = (input) => String(input).padStart(2, '0')
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  }

  /** @param {unknown} value @returns {string} */
  function tokensText(value) {
    const amount = Number(value)
    return ACC.fmt.tokens(amount)
  }

  /** Normalize a backend `count()` / `unavailable()` result (or a bare number). */
  function readCount(entry) {
    if (typeof entry === 'number' && Number.isFinite(entry)) return { available: true, value: entry, reason: '' }
    if (entry !== null && typeof entry === 'object') {
      if (entry.available === false) return { available: false, value: null, reason: typeof entry.reason === 'string' ? entry.reason : '' }
      if (typeof entry.value === 'number' && Number.isFinite(entry.value)) return { available: true, value: entry.value, reason: '' }
      if (entry.available === true) return { available: true, value: null, reason: '' }
    }
    return { available: false, value: null, reason: '' }
  }

  /** @param {unknown} entry @param {Function} t */
  function countSummary(entry, t) {
    const parsed = readCount(entry)
    if (parsed.available && typeof parsed.value === 'number') {
      return { text: ACC.fmt.num(parsed.value), title: undefined, unavailable: false }
    }
    return {
      text: '—',
      title: parsed.reason.length > 0 ? reasonText(parsed.reason, t) : t('overview.sourceReasonUnavailable'),
      unavailable: true,
    }
  }

  /** Localized diagnostics check title; falls back to the raw check id. */
  function checkTitle(id, t) {
    const raw = String(id)
    const key = 'diagnostics.check.' + raw
    const value = t(key)
    return typeof value === 'string' && value.length > 0 && value !== key ? value : raw
  }

  /** @param {{ usage: any, t: Function }} props */
  function pendingText(usage, t) {
    const replay = usage.replay !== null && typeof usage.replay === 'object' ? usage.replay : {}
    const progress = replay.progress !== null && typeof replay.progress === 'object' ? replay.progress : null
    const scanned = progress === null ? NaN : Number(progress.scanned)
    const total = progress === null ? NaN : Number(progress.total)
    const base = t('overview.todayPending')
    if (Number.isFinite(scanned) && Number.isFinite(total) && total > 0) {
      const bounded = Math.max(0, Math.min(total, scanned))
      return `${base} · ${t('overview.todayPendingProgress', { scanned: String(bounded), total: String(total) })}`
    }
    return base
  }

  /**
   * One compact metric. The number carries the weight; the label stays small so
   * three figures read as a dense row, not three separate tiles.
   * @param {{ label: unknown, value: unknown, title?: string }} props
   */
  function Metric(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }, title: props.title },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value', style: { fontSize: 18, lineHeight: '24px' } }, props.value),
    )
  }

  /**
   * One cell of the dense environment strip.
   * @param {{ label: unknown, value: unknown, title?: string, tone?: string }} props
   */
  function MetaCell(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }, title: props.title },
      h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.weak } }, props.label),
      h(
        'span',
        { style: { fontSize: 13, lineHeight: '20px', fontWeight: 500, color: props.tone || TOKENS.text, overflowWrap: 'anywhere' } },
        props.value,
      ),
    )
  }

  /**
   * "Needs attention" strip. Four states:
   *   - real diagnostics / instruction issues or non-FULL modules, with the
   *     worst diagnostics check called out;
   *   - a source that could not be read (unavailable) — never rendered as the
   *     green all-good line;
   *   - degraded modules with healthy sources — a yellow notice, not green;
   *   - both sources healthy, every module FULL and zero issues.
   * Exactly one diagnostics entry is rendered: in the all-good row or the
   * notice footer when diagnostics is available, or on its unknown row when it
   * is not.
   * @param {{ summary: any, t: Function, navigate: Function }} props
   */
  function AttentionArea(props) {
    const { summary, t, navigate } = props
    const diagnostics = summary.diagnostics && typeof summary.diagnostics === 'object' ? summary.diagnostics : {}
    const agents = summary.agents && typeof summary.agents === 'object' ? summary.agents : {}
    const modules = (Array.isArray(summary.modules) ? summary.modules : []).filter((entry) => entry !== null && typeof entry === 'object')
    const degraded = modules.filter((entry) => entry.state !== 'FULL')
    const diagnosticsOk = diagnostics.available === true
    const agentsOk = agents.available === true
    const diagErrors = diagnosticsOk ? positiveCount(diagnostics.error) : 0
    const diagWarns = diagnosticsOk ? positiveCount(diagnostics.warn) : 0
    const diagUnknown = diagnosticsOk ? positiveCount(diagnostics.unknown) : 0
    const worst = diagnosticsOk && diagnostics.worst !== null && typeof diagnostics.worst === 'object'
      && typeof diagnostics.worst.id === 'string' && diagnostics.worst.id.length > 0
      ? diagnostics.worst
      : null
    const diagProblems = diagnosticsOk && (diagErrors > 0 || diagWarns > 0 || diagUnknown > 0 || worst !== null)
    const issueErrors = agentsOk && agents.issues ? positiveCount(agents.issues.error) : 0
    const issueWarnings = agentsOk && agents.issues ? positiveCount(agents.issues.warn) : 0
    const agentProblems = agentsOk && (issueErrors > 0 || issueWarnings > 0)
    const hasProblems = diagProblems || agentProblems || degraded.length > 0
    const realError = (diagnosticsOk && diagErrors > 0) || (agentsOk && issueErrors > 0)
    const unknown = []
    if (!diagnosticsOk) {
      unknown.push({
        key: 'unknown-diag',
        source: t('overview.sourceDiagnostics'),
        reason: typeof diagnostics.reason === 'string' && diagnostics.reason.length > 0 ? diagnostics.reason : '',
        page: 'diagnostics',
        action: t('overview.viewDiagnostics'),
        ariaLabel: t('overview.attentionDiagnosticsCta'),
      })
    }
    if (!agentsOk) {
      unknown.push({
        key: 'unknown-agents',
        source: t('overview.sourceAgents'),
        reason: typeof agents.reason === 'string' && agents.reason.length > 0 ? agents.reason : '',
        page: 'agents',
        action: t('overview.viewAgents'),
        ariaLabel: t('overview.viewAgents'),
      })
    }
    if (!hasProblems && unknown.length === 0) {
      return h(
        'div',
        { className: 'acc-row', role: 'status', style: { justifyContent: 'space-between', gap: '8px' } },
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px' } },
          h(C.Badge, { tone: 'success' }, t('overview.allGood')),
          h('span', { className: 'acc-muted' }, t('overview.allGoodHint')),
        ),
        h(C.Btn, { tone: 'ghost', onClick: () => navigate('diagnostics'), ariaLabel: t('overview.attentionDiagnosticsCta') }, t('overview.viewDiagnostics')),
      )
    }
    const problems = []
    if (diagProblems) {
      const label = diagErrors > 0 || diagWarns > 0
        ? t('overview.attentionDiagnostics', { errors: diagErrors, warnings: diagWarns })
        : diagUnknown > 0
          ? t('overview.attentionDiagnosticsUnknown', { unknown: diagUnknown })
          : t('overview.attentionDiagnosticsIssue')
      const evidence = worst ? safeEvidence(worst.evidence) : ''
      problems.push(
        h(
          'div',
          { key: 'diag', style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
          h(
            'div',
            { className: 'acc-row' },
            h(C.Badge, { tone: diagErrors > 0 ? 'danger' : 'warn' }, label),
          ),
          worst
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                h(
                  'span',
                  { style: { fontSize: 12, lineHeight: '18px', color: TOKENS.text } },
                  t('overview.attentionWorst', { check: checkTitle(worst.id, t) }),
                ),
                evidence.length > 0
                  ? h(
                      'span',
                      {
                        className: 'acc-mono',
                        title: evidence,
                        style: {
                          display: '-webkit-box',
                          fontSize: 11,
                          lineHeight: '16px',
                          color: TOKENS.weak,
                          overflow: 'hidden',
                          overflowWrap: 'anywhere',
                          WebkitBoxOrient: 'vertical',
                          WebkitLineClamp: 2,
                        },
                      },
                      evidence,
                    )
                  : null,
              )
            : null,
        ),
      )
    }
    if (agentProblems) {
      problems.push(
        h(
          'div',
          { key: 'agents', className: 'acc-row' },
          h(C.Badge, { tone: issueErrors > 0 ? 'danger' : 'warn' }, t('overview.attentionAgents', { errors: issueErrors, warnings: issueWarnings })),
          h(C.Btn, { tone: 'ghost', onClick: () => navigate('agents') }, t('overview.viewAgents')),
        ),
      )
    }
    if (degraded.length > 0) {
      problems.push(
        h(
          'div',
          { key: 'modules', className: 'acc-row', style: { gap: '6px 8px' } },
          h(C.Badge, { tone: 'warn' }, t('overview.modulesDegradedBadge', { count: degraded.length })),
          h(
            'span',
            { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } },
            degraded.map((entry) => `${String(entry.id || '—')} · ${stateLabel(entry.state, t)}`).join(', '),
          ),
        ),
      )
    }
    const tone = realError ? 'danger' : hasProblems ? 'warn' : 'info'
    return h(
      C.Notice,
      { tone },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        unknown.length > 0
          ? h(
              'div',
              { className: 'acc-row' },
              h(C.Badge, { tone: 'neutral' }, t('overview.partialUnknown')),
              h('span', { className: 'acc-muted' }, t('overview.sourceUnknownHint')),
            )
          : null,
        problems,
        unknown.map((entry) =>
          h(
            'div',
            { key: entry.key, className: 'acc-row' },
            h('span', null, t('overview.sourceUnavailable', {
              source: entry.source,
              reason: entry.reason.length > 0 && !(ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(entry.reason))
                ? entry.reason
                : t('overview.sourceReasonUnavailable'),
            })),
            h(C.Btn, { tone: 'ghost', onClick: () => navigate(entry.page), ariaLabel: entry.ariaLabel }, entry.action),
          ),
        ),
        diagnosticsOk
          ? h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'flex-end' } },
              h(C.Btn, { tone: 'ghost', onClick: () => navigate('diagnostics'), ariaLabel: t('overview.attentionDiagnosticsCta') }, t('overview.viewDiagnostics')),
            )
          : null,
      ),
    )
  }

  /**
   * Today's numbers. A pending replay or an unavailable source explains itself
   * instead of showing a fabricated zero.
   * @param {{ usage: any, t: Function }} props
   */
  function TodayBody(props) {
    const { usage, t } = props
    const data = usage !== null && typeof usage === 'object' ? usage : {}
    if (data.available === false) {
      const reason = typeof data.reason === 'string' ? data.reason : ''
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('span', null, t('overview.todayUnavailable')),
        reason.length > 0
          ? h('span', { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.weak } }, t('overview.unavailableReason', { reason: reasonText(reason, t) }))
          : null,
      )
    }
    if (data.enabled === false) return h('span', null, t('overview.usageOff'))
    if (data.pending === true) return h('span', null, pendingText(data, t))
    const calls = Number(data.calls ?? 0)
    const totalTokens = Number(data.totalTokens ?? 0)
    const billed = Number(data.billedInputTokens ?? 0)
    const cacheRead = Number(data.cacheReadTokens ?? 0)
    const cacheHit = billed > 0 && Number.isFinite(billed) && Number.isFinite(cacheRead)
      ? `${((cacheRead / billed) * 100).toFixed(1)}%`
      : '—'
    const bucketDefs = [
      ['overview.bucketInput', 'uncachedInputTokens'],
      ['overview.bucketCacheRead', 'cacheReadTokens'],
      ['overview.bucketCacheWrite', 'cacheWriteTokens'],
      ['overview.bucketOutput', 'outputTokens'],
    ]
    const buckets = bucketDefs.filter(([, field]) => typeof data[field] === 'number' && Number.isFinite(data[field]))
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h(
        'div',
        { className: 'acc-stat-grid is-compact', style: { gap: '8px 12px' } },
        h(Metric, { label: t('overview.metricTokens'), value: tokensText(totalTokens), title: ACC.fmt.num(totalTokens) }),
        h(Metric, { label: t('overview.metricCalls'), value: ACC.fmt.num(calls) }),
        h(Metric, { label: t('overview.metricCacheHit'), value: cacheHit }),
      ),
      buckets.length > 0
        ? h(
            'div',
            { className: 'acc-row', style: { gap: '4px 12px', fontSize: 11, lineHeight: '16px', color: TOKENS.weak } },
            buckets.map(([key, field]) =>
              h('span', { key: field, title: ACC.fmt.num(Number(data[field])) }, `${t(key)} ${tokensText(data[field])}`),
            ),
          )
        : null,
    )
  }

  /**
   * Dense environment strip below the today card. Every value comes from the
   * overview summary that is already on screen; missing data reads as an em
   * dash with the reason in the cell title, never as a fabricated zero.
   * @param {{ summary: any, t: Function }} props
   */
  function EnvironmentStrip(props) {
    const { summary, t } = props
    const environment = summary.environment !== null && typeof summary.environment === 'object' ? summary.environment : {}
    const modules = (Array.isArray(summary.modules) ? summary.modules : []).filter((entry) => entry !== null && typeof entry === 'object')
    const degraded = modules.filter((entry) => entry.state !== 'FULL')
    const counts = summary.counts !== null && typeof summary.counts === 'object' ? summary.counts : null
    const capabilities = summary.capabilities !== null && typeof summary.capabilities === 'object' ? summary.capabilities : null
    const backups = countSummary(summary.counters && typeof summary.counters === 'object' ? summary.counters.backups : undefined, t)
    const profile = typeof environment.profile === 'string' && environment.profile.length > 0 ? environment.profile : ''
    const dshVersion = typeof environment.dshVersion === 'string' && environment.dshVersion.length > 0 ? environment.dshVersion : ''
    const dshReason = typeof environment.dshVersionReason === 'string' ? environment.dshVersionReason : ''
    const moduleCell = modules.length === 0
      ? { label: t('overview.modules'), value: t('overview.modulesEmpty'), title: t('overview.modulesEmpty'), tone: TOKENS.faint }
      : degraded.length === 0
        ? { label: t('overview.modules'), value: t('overview.modulesReady', { ready: modules.length, total: modules.length }) }
        : {
            label: t('overview.modules'),
            value: `${t('overview.modulesReady', { ready: modules.length - degraded.length, total: modules.length })} · ${t('overview.modulesNotReadyCount', { count: degraded.length })}`,
            title: t('overview.modulesDegraded', { modules: degraded.map((entry) => `${String(entry.id || '—')} (${stateLabel(entry.state, t)})`).join(', ') }),
            tone: TOKENS.warn,
          }
    let capabilitiesCell
    if (capabilities === null) {
      capabilitiesCell = { label: t('overview.capabilities'), value: '—', title: t('overview.sourceReasonUnavailable'), tone: TOKENS.faint }
    } else if (Array.isArray(capabilities.missing)) {
      const missing = capabilities.missing.map((name) => String(name))
      capabilitiesCell = missing.length === 0
        ? { label: t('overview.capabilities'), value: t('overview.capabilitiesComplete') }
        : {
            label: t('overview.capabilities'),
            value: t('overview.capabilitiesMissing', { count: missing.length }),
            title: missing.join(', '),
            tone: TOKENS.warn,
          }
    } else {
      const present = Number(capabilities.present)
      const total = Number(capabilities.total)
      capabilitiesCell = {
        label: t('overview.capabilities'),
        value: Number.isFinite(present) && Number.isFinite(total) ? `${present}/${total}` : '—',
      }
    }
    const countCells = [
      ['sessions', t('overview.countSessions')],
      ['tools', t('overview.countTools')],
      ['presets', t('overview.countPresets')],
    ].map(([field, label]) => {
      const value = countSummary(counts === null ? undefined : counts[field], t)
      return {
        id: field,
        label,
        value: value.text,
        title: value.title,
        tone: value.unavailable ? TOKENS.faint : undefined,
      }
    })
    const items = [
      { id: 'modules', ...moduleCell },
      {
        id: 'environment',
        label: t('overview.environment'),
        value: t('overview.environmentLine', { profile: profile.length > 0 ? profile : '—', dshVersion: dshVersion.length > 0 ? dshVersion : '—' }),
        title: dshVersion.length === 0 && dshReason.length > 0 ? reasonText(dshReason, t) : undefined,
      },
      ...countCells,
      {
        id: 'backups',
        label: t('overview.backups'),
        value: backups.text,
        title: backups.title,
        tone: backups.unavailable ? TOKENS.faint : undefined,
      },
      { id: 'capabilities', ...capabilitiesCell },
    ]
    return h(
      C.Card,
      { title: t('overview.envStatus') },
      h(
        'div',
        { className: 'acc-stat-grid is-compact', style: { gap: '8px 12px' } },
        items.map((item) => h(MetaCell, { key: item.id, label: item.label, value: item.value, title: item.title, tone: item.tone })),
      ),
    )
  }

  /**
   * Environment, capability, count and module snapshot, folded away until
   * asked for. Renders from the loaded summary only; no extra request.
   * @param {{ summary: any, t: Function }} props
   */
  function TechDetails(props) {
    const { summary, t } = props
    const [open, setOpen] = useState(false)
    const environment = summary.environment !== null && typeof summary.environment === 'object' ? summary.environment : {}
    const modules = (Array.isArray(summary.modules) ? summary.modules : []).filter((entry) => entry !== null && typeof entry === 'object')
    const degraded = modules.filter((entry) => entry.state !== 'FULL')
    const capabilities = summary.capabilities !== null && typeof summary.capabilities === 'object' ? summary.capabilities : null
    const counts = summary.counts !== null && typeof summary.counts === 'object' ? summary.counts : {}
    const backups = summary.counters !== null && typeof summary.counters === 'object' ? summary.counters.backups : undefined
    const profileValue = typeof environment.profile === 'string' && environment.profile.length > 0 ? environment.profile : t('common.unknown')
    const dshVersionRaw = typeof environment.dshVersion === 'string' && environment.dshVersion.length > 0 ? environment.dshVersion : ''
    const dshReasonRaw = typeof environment.dshVersionReason === 'string' ? environment.dshVersionReason : ''
    const dshVersion = dshVersionRaw.length > 0
      ? dshVersionRaw
      : h(
          'span',
          { title: dshReasonRaw.length > 0 ? dshReasonRaw : undefined },
          dshReasonRaw.length > 0
            ? t('overview.dshVersionUnavailable', { reason: reasonText(dshReasonRaw, t) })
            : t('common.unknown'),
        )
    const environmentItems = [
      { label: t('overview.pluginVersion'), value: String(summary.pluginVersion || environment.pluginVersion || '') },
      { label: t('overview.dshVersion'), value: dshVersion },
      { label: t('overview.profile'), value: profileValue },
      { label: t('overview.node'), value: String(environment.node || '') },
      { label: t('overview.platform'), value: String(environment.platform || '') },
      { label: t('overview.installDir'), value: environment.installDir ? h(C.Mono, { text: String(environment.installDir) }) : '' },
      { label: t('overview.cwd'), value: environment.cwd ? h(C.Mono, { text: String(environment.cwd) }) : '' },
      { label: t('overview.storageRoot'), value: environment.storageRoot ? h(C.Mono, { text: String(environment.storageRoot) }) : '' },
    ]
    if (typeof environment.readOnly === 'boolean') {
      environmentItems.push({
        label: t('overview.readOnly'),
        value: environment.readOnly ? t('overview.readOnlyOn') : t('overview.readOnlyOff'),
      })
    }
    const capsItems = []
    if (capabilities !== null) {
      const present = Number(capabilities.present)
      const total = Number(capabilities.total)
      capsItems.push({
        label: t('overview.capabilitiesCoverage'),
        value: Number.isFinite(present) && Number.isFinite(total) ? `${present}/${total}` : '—',
      })
      if (Array.isArray(capabilities.missing)) {
        const missing = capabilities.missing.map((name) => String(name))
        capsItems.push({
          label: t('overview.capabilitiesMissingList'),
          value: missing.length > 0
            ? h('span', { className: 'acc-mono', style: { fontSize: 11, lineHeight: '16px' } }, missing.join(', '))
            : t('overview.capabilitiesNone'),
        })
      }
    } else {
      capsItems.push({ label: t('overview.capabilitiesCoverage'), value: t('common.unknown') })
    }
    const detailCount = (entry) => {
      const parsed = readCount(entry)
      if (parsed.available && typeof parsed.value === 'number') return ACC.fmt.num(parsed.value)
      if (parsed.available) return t('common.unknown')
      return h('span', { title: parsed.reason.length > 0 ? reasonText(parsed.reason, t) : t('overview.sourceReasonUnavailable') }, '—')
    }
    const countItems = [
      { label: t('overview.countSessions'), value: detailCount(counts.sessions) },
      { label: t('overview.countTools'), value: detailCount(counts.tools) },
      { label: t('overview.countPresets'), value: detailCount(counts.presets) },
      { label: t('overview.backups'), value: detailCount(backups) },
    ]
    const moduleSummary = modules.length === 0
      ? t('overview.modulesEmpty')
      : degraded.length === 0
        ? t('overview.modulesReady', { ready: modules.length, total: modules.length })
        : `${t('overview.modulesReady', { ready: modules.length - degraded.length, total: modules.length })} · ${t('overview.modulesDegraded', { modules: degraded.map((entry) => `${String(entry.id || '—')} (${stateLabel(entry.state, t)})`).join(', ') })}`
    const moduleTable = modules.length === 0
      ? null
      : h(C.Table, {
          columns: [
            {
              key: 'id',
              label: t('overview.moduleColumnId'),
              render: (row) => h(
                'span',
                {
                  className: 'acc-mono',
                  style: { fontSize: 12, lineHeight: '18px', color: row.state === 'FULL' ? TOKENS.text : TOKENS.warn },
                },
                String(row.id || '—'),
              ),
            },
            {
              key: 'state',
              label: t('overview.moduleColumnState'),
              render: (row) => h(C.Badge, { tone: row.state === 'FULL' ? 'success' : 'warn' }, stateLabel(row.state, t)),
            },
            {
              key: 'methods',
              label: t('overview.moduleColumnMethods'),
              align: 'right',
              render: (row) => ACC.fmt.num(Number(row.methodCount)),
            },
            {
              key: 'detail',
              label: t('overview.moduleColumnDetail'),
              render: (row) => {
                const detail = typeof row.detail === 'string' ? row.detail : ''
                if (detail.length === 0) return h('span', { className: 'acc-cell-empty' }, '—')
                return h(
                  'span',
                  { style: { fontSize: 11, lineHeight: '16px', color: TOKENS.weak, overflowWrap: 'anywhere' } },
                  safeText(detail, t),
                )
              },
            },
          ],
          rows: modules,
        })
    const sectionTitle = (label) =>
      h('h4', { style: { margin: 0, fontSize: 12, lineHeight: '18px', fontWeight: 500, color: TOKENS.weak } }, label)
    return h(
      C.Disclosure,
      { open, label: t('overview.techDetails'), hint: t('overview.techHint'), onToggle: () => setOpen(!open) },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          sectionTitle(t('overview.environment')),
          h(C.KeyValues, { items: environmentItems }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          sectionTitle(t('overview.capabilities')),
          h(C.KeyValues, { items: capsItems }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          sectionTitle(t('overview.counts')),
          h(C.KeyValues, { items: countItems }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h(
            'div',
            { className: 'acc-row', style: { gap: '6px 8px' } },
            sectionTitle(t('overview.modules')),
            h('span', { className: 'acc-muted', style: { fontSize: 11, lineHeight: '16px' } }, moduleSummary),
          ),
          moduleTable,
        ),
      ),
    )
  }

  /** @param {{ summary: any, t: Function, navigate: Function, reload: Function, reloading?: boolean, error?: Error | null }} props */
  function OverviewBody(props) {
    const { summary, t, navigate, reload, reloading, error } = props
    const pageIds = new Set((Array.isArray(ACC.pages) ? ACC.pages : []).map((page) => page.id))
    const usageToday = summary.usageToday !== null && typeof summary.usageToday === 'object' ? summary.usageToday : {}
    const updatedClock = clock(summary.generatedAt) || clock(usageToday.updatedAt)
    const todaySubtitle = updatedClock.length > 0 ? t('overview.todayUpdatedAt', { time: updatedClock }) : undefined
    return h(
      'div',
      { style: PAGE_STYLE },
      error !== null && error !== undefined
        ? h(C.ErrorBox, { error, onRetry: reload, label: t('overview.failed') })
        : null,
      h(AttentionArea, { summary, t, navigate }),
      h(
        C.Card,
        {
          title: t('overview.today'),
          subtitle: todaySubtitle,
          actions: h(
            C.Toolbar,
            null,
            h(
              C.Btn,
              { tone: 'ghost', onClick: reload, disabled: reloading === true, title: t('overview.refreshAll'), ariaLabel: t('overview.refreshAll') },
              reloading === true ? t('overview.refreshing') : t('common.refresh'),
            ),
            pageIds.has('agents')
              ? h(C.Btn, { tone: 'primary', onClick: () => navigate('agents') }, t('overview.editAgents'))
              : null,
          ),
        },
        h(TodayBody, { usage: summary.usageToday, t }),
      ),
      h(EnvironmentStrip, { summary, t }),
      h(TechDetails, { summary, t }),
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function OverviewPage(props) {
    const t = props.t
    const forceRefreshRef = useRef(false)
    const summary = ACC.useAsync((context) => {
      const refresh = forceRefreshRef.current
      forceRefreshRef.current = false
      return ACC.api('overview.summary', refresh ? { refresh: true } : {}, context)
    }, [])
    const refresh = useCallback(() => {
      forceRefreshRef.current = true
      summary.reload()
    }, [summary.reload])
    const pending = summary.data && summary.data.usageToday && summary.data.usageToday.pending === true
    // Only poll while the usage replay actually reports pending; an idle
    // Overview must not reload on a timer.
    useEffect(() => {
      if (!pending) return undefined
      const timer = setInterval(() => summary.reload(), 2_000)
      return () => clearInterval(timer)
    }, [pending, summary.reload])
    const data = summary.data !== undefined ? summary.data : null
    if (summary.status === 'loading' && data === null) return h(C.Loading, { label: t('common.loading') })
    if (summary.status === 'error' && data === null) {
      return h(C.ErrorBox, { error: /** @type {Error} */ (summary.error), onRetry: refresh, label: t('overview.failed') })
    }
    return h(OverviewBody, {
      summary: data || {},
      t,
      navigate: props.navigate,
      reload: refresh,
      reloading: summary.status === 'loading',
      error: summary.status === 'error' ? summary.error : null,
    })
  }

  ACC.overviewFacts = { TechDetails }

  ACC.registerPage({
    id: 'overview',
    titleKey: 'nav.overview',
    descriptionKey: 'nav.desc.overview',
    order: 10,
    inConsole: false,
    render: (props) => h(OverviewPage, props),
  })
})()
