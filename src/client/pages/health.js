/* Health page (module L) — one read-only, evidence-first health check.
 *
 * Page order, top to bottom:
 *   1. Read-only policy notice: this page never writes a plugin or config.
 *   2. Verdict card: worst-severity notice plus four status cells from
 *      `health.summary()` (plugins, settings namespaces, section conflicts,
 *      compatibility).
 *   3. Plugin inventory: `health.plugins()` rows and its anomalies, with the
 *      action each anomaly calls for.
 *   4. Settings namespaces: `health.settings()` metadata only, the redaction
 *      badge and this plugin's own declared/enabled row.
 *   5. Section static scan: `health.sections()` counts, sections, duplicate-id
 *      conflicts and the mandatory limitation note.
 *   6. Compatibility: `health.compat()` level, version, read-only flag and
 *      reasons.
 *
 * Each block loads, fails and reloads on its own: a missing host method shows
 * the reason plus the next step, never a fabricated value. Layout is vertical
 * rhythm only — the host settings column already scrolls. */
(function healthPage() {
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '8px' }
  const COLUMN_STYLE = { display: 'flex', flexDirection: 'column', gap: '2px' }
  const SMALL_STYLE = { fontSize: '11px' }
  const FLEX_WRAP_STYLE = { display: 'flex', flexWrap: 'wrap', gap: '8px' }
  const BREAK_STYLE = { wordBreak: 'break-word' }
  const EMPTY_VALUE = '—'

  const SEVERITY_TONE = { ok: 'success', warn: 'warn', error: 'danger', info: 'info' }
  const COMPAT_TONE = { full: 'success', degraded: 'warn', unknown: 'warn', unsupported: 'danger' }
  /** Anomaly kinds only cover conditions that break loading, so both are amber. */
  const ANOMALY_TONE = { 'missing-module': 'warn', 'duplicate-entry': 'warn' }
  /** Summary section id → navigation copy. */

/** Drift kinds carry their own tone: a startup failure is red, the rest amber. */
const DRIFT_TONE = { 'startup-failed': 'danger', 'enabled-not-running': 'warn', 'disabled-but-running': 'warn', 'addressable-not-in-profile': 'warn', 'declared-not-installed': 'warn' }
  const BLOCK_KEYS = {
    plugins: 'health.block.plugins',
    settings: 'health.block.settings',
    sections: 'health.block.sections',
    compat: 'health.block.compat',
  }

  /** @param {unknown} value @returns {string} */
  function textOf(value) {
    return value === null || value === undefined ? '' : String(value).trim()
  }

  /** @param {unknown} value @returns {boolean} */
  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** @param {unknown} value @returns {string} a formatted count, or — when the host had no number */
  function countText(value) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.num(value) : EMPTY_VALUE
  }

  /** @param {string} severity @param {Function} t @returns {string} */
  function severityLabel(severity, t) {
    if (severity === 'ok') return t('health.severity.ok')
    if (severity === 'warn') return t('health.severity.warn')
    if (severity === 'error') return t('health.severity.error')
    return t('health.severity.info')
  }

  /** @param {string} id @param {Function} t @returns {string} */
  function blockLabel(id, t) {
    const key = BLOCK_KEYS[id]
    return key === undefined ? textOf(id) || EMPTY_VALUE : t(key)
  }

  /**
   * Host free text for a note. In Chinese it is shown as-is; in English a mapped
   * translation wins, then ASCII host text is shown verbatim and CJK host text
   * falls back to the translated key so the English UI never prints Chinese.
   * @param {string} key @param {unknown} raw @param {Function} t @returns {string}
   */
  function noteText(key, raw, t) {
    const value = textOf(raw)
    if (value.length === 0) return t(key)
    if (ACC.l10n !== undefined && ACC.l10n !== null && typeof ACC.l10n.hostOr === 'function') {
      return ACC.l10n.hostOr(key, value, t(key))
    }
    return value
  }

  /** @param {string} kind @param {Function} t @returns {string} */
  function anomalyKindLabel(kind, t) {
    if (kind === 'missing-module') return t('health.anomalyKind.missing-module')
    if (kind === 'duplicate-entry') return t('health.anomalyKind.duplicate-entry')
    return t('health.anomalyKindUnknown')
  }

  /** @param {string} kind @param {Function} t @returns {string} */
  function anomalyAction(kind, t) {
    if (kind === 'missing-module') return t('health.anomalyAction.missing-module')
    if (kind === 'duplicate-entry') return t('health.anomalyAction.duplicate-entry')
    return t('health.anomalyActionGeneric')
  }

  /** @param {string} kind @param {Function} t @returns {string} */
  function driftKindLabel(kind, t) {
    if (kind === 'startup-failed') return t('health.driftKind.startup-failed')
    if (kind === 'enabled-not-running') return t('health.driftKind.enabled-not-running')
    if (kind === 'disabled-but-running') return t('health.driftKind.disabled-but-running')
    if (kind === 'addressable-not-in-profile') return t('health.driftKind.addressable-not-in-profile')
    if (kind === 'declared-not-installed') return t('health.driftKind.declared-not-installed')
    return t('health.driftKindUnknown')
  }

  /** @param {string} kind @param {Function} t @returns {string} */
  function driftAction(kind, t) {
    if (kind === 'startup-failed') return t('health.driftAction.startup-failed')
    if (kind === 'enabled-not-running') return t('health.driftAction.enabled-not-running')
    if (kind === 'disabled-but-running') return t('health.driftAction.disabled-but-running')
    if (kind === 'addressable-not-in-profile') return t('health.driftAction.addressable-not-in-profile')
    if (kind === 'declared-not-installed') return t('health.driftAction.declared-not-installed')
    return t('health.anomalyActionGeneric')
  }

  /** @param {string} kind @param {Function} t @returns {string} */
  function conflictKindLabel(kind, t) {
    return kind === 'duplicate-id' ? t('health.conflictKind.duplicate-id') : t('health.conflictKindUnknown')
  }

  /**
   * One truthy/falsey/absent own-row flag as a badge. An absent flag is data the
   * host did not provide, so it renders as — instead of a guessed state.
   * @param {unknown} value @param {Function} t @param {string} trueKey @param {string} falseKey
   * @returns {unknown}
   */
  function ownBadge(value, t, trueKey, falseKey) {
    if (value === true) return h(C.Badge, { tone: 'success' }, t(trueKey))
    if (value === false) return h(C.Badge, { tone: 'warn' }, t(falseKey))
    return h('span', { className: 'acc-muted' }, EMPTY_VALUE)
  }

  /**
   * Failure or `{available:false}` answer: the host reason, an optional hint and
   * the next step are all visible. A hint that is missing gets the generic next
   * step, so the block never ends without an action.
   * @param {{ t: Function, title?: string, reason?: unknown, code?: unknown, hint?: unknown, onRetry?: Function, extra?: unknown }} props
   */
  function FailurePanel(props) {
    const t = props.t
    const reason = textOf(props.reason)
    const hint = textOf(props.hint)
    return h(
      'div',
      { style: STACK_STYLE },
      h(C.ErrorBox, {
        error: {
          code: textOf(props.code) || 'unavailable',
          message: reason.length > 0 ? reason : t('health.reasonMissing'),
          hint: hint.length > 0 ? hint : undefined,
        },
        label: props.title || t('health.unavailable'),
        onRetry: props.onRetry,
      }),
      hint.length === 0 ? h(C.Notice, { tone: 'info' }, t('health.unavailableNextStep')) : null,
      props.extra === undefined ? null : props.extra,
    )
  }

  /**
   * Loader for a block whose host-side module is missing: it answers the
   * documented `{available:false, reason, hint}` record without posting a
   * request the host cannot serve (an old host would answer 404 for every
   * health method, which also shows up as a browser resource error).
   * @param {{ reason?: unknown, hint?: unknown }} gate
   * @returns {() => Promise<Record<string, unknown>>}
   */
  function gatedLoader(gate) {
    return () => Promise.resolve({ available: false, reason: textOf(gate.reason), hint: textOf(gate.hint) })
  }

  /**
   * Three-state body: loading, error/unavailable, or the block's own rendering.
   * @param {{ t: Function, state: any, extra?: (data: any) => unknown, render: (data: any) => unknown }} props
   */
  function BlockContent(props) {
    const t = props.t
    const state = props.state
    if (state.status === 'loading') return h(C.Loading, { label: t('health.loading') })
    if (state.status === 'error') {
      const error = state.error !== null && typeof state.error === 'object' ? state.error : {}
      return h(FailurePanel, {
        t,
        title: t('health.blockFailed'),
        reason: error.message,
        code: error.code || error.name,
        hint: error.hint,
        onRetry: state.reload,
      })
    }
    const data = isRecord(state.data) ? state.data : {}
    if (data.available === false) {
      return h(FailurePanel, {
        t,
        title: t('health.unavailable'),
        reason: data.reason,
        code: 'unavailable',
        hint: data.hint,
        onRetry: state.reload,
        extra: props.extra === undefined ? undefined : props.extra(data),
      })
    }
    return props.render(data)
  }

  /**
   * Card shell: a title, a subtitle and the block's own refresh control. The
   * refresh buttons get one unique accessible name each.
   * @param {{ t: Function, title: unknown, subtitle?: unknown, loading: boolean, onRefresh: Function, refreshLabel: string, children?: unknown }} props
   */
  function BlockCard(props) {
    const t = props.t
    return h(
      C.Card,
      {
        title: props.title,
        subtitle: props.subtitle,
        actions: h(
          C.Btn,
          {
            tone: 'ghost',
            icon: 'retry',
            onClick: props.onRefresh,
            disabled: props.loading === true,
            ariaLabel: props.refreshLabel,
            title: props.refreshLabel,
          },
          props.loading === true ? t('health.refreshing') : t('health.refresh'),
        ),
      },
      props.children,
    )
  }

  /** @param {{ label: unknown, value: unknown, hint?: unknown }} props */
  function StatusTile(props) {
    return h(
      'div',
      { className: 'acc-card acc-stat', style: { cursor: 'default' } },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value' }, props.value),
      props.hint === undefined || props.hint === null
        ? null
        : h('span', { className: 'acc-stat-label', style: SMALL_STYLE }, props.hint),
    )
  }

  /**
   * The mandatory limitation note of the section scan (and the settings source
   * note); the host text is used when it is shown as-is.
   * @param {{ t: Function, text: unknown }} props
   */
  function NoteLine(props) {
    return h(
      'div',
      { className: 'acc-muted', style: { ...SMALL_STYLE, ...BREAK_STYLE } },
      `${props.t('health.noteLabel')}: ${String(props.text)}`,
    )
  }

  /**
   * Worst-severity verdict: its severity owns the tone of this notice.
   * @param {{ t: Function, worst: any }} props
   */
  function VerdictNotice(props) {
    const t = props.t
    const worst = isRecord(props.worst) ? props.worst : null
    if (worst === null) return h(C.Notice, { tone: 'warn' }, t('health.summaryMissingWorst'))
    const severity = worst.severity === 'ok' || worst.severity === 'warn' || worst.severity === 'error' ? worst.severity : 'info'
    const tone = SEVERITY_TONE[severity] || 'info'
    if (severity === 'ok' || textOf(worst.id) === 'none') {
      return h(C.Notice, { tone }, h('span', null, h('strong', null, t('health.worst')), `: ${t('health.worstNone')}`))
    }
    return h(
      C.Notice,
      { tone },
      h(
        'div',
        { style: COLUMN_STYLE },
        h('span', null, h('strong', null, t('health.worst')), `: ${blockLabel(textOf(worst.id), t)} · ${severityLabel(severity, t)}`),
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.worstHint')),
      ),
    )
  }

  /** @param {{ t: Function, data: any }} props */
  function SummaryBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const plugins = isRecord(data.plugins) ? data.plugins : {}
    const settings = isRecord(data.settings) ? data.settings : {}
    const sections = isRecord(data.sections) ? data.sections : {}
    const compat = isRecord(data.compat) ? data.compat : {}
    const anomalies = plugins.anomalies
    const namespaces = settings.namespaces
    const conflicts = sections.conflicts
    const compatLevel = textOf(compat.level)
    const readOnly = compat.readOnly
    const redactionVerified = settings.redactionVerified === true
    const generatedAt = textOf(data.generatedAt)
    const partial = [plugins.total, anomalies, namespaces, conflicts, sections.count, compat.level].some(
      (value) => value === null || value === undefined,
    )
    return h(
      'div',
      { style: STACK_STYLE },
      h(VerdictNotice, { t, worst: data.worst }),
      h(
        'div',
        { className: 'acc-stat-grid', role: 'group', 'aria-label': t('health.tilesAria') },
        h(StatusTile, {
          label: t('health.tile.plugins'),
          value: countText(plugins.total),
          hint:
            typeof anomalies === 'number' && anomalies > 0
              ? h(C.Badge, { tone: 'warn', title: t('health.tileAnomalies', { count: anomalies }) }, t('health.tileAnomalies', { count: anomalies }))
              : typeof anomalies === 'number'
                ? t('health.tileNoAnomalies')
                : t('common.unknown'),
        }),
        h(StatusTile, {
          label: t('health.tile.settings'),
          value: countText(namespaces),
          hint: h(
            C.Badge,
            {
              tone: redactionVerified ? 'success' : 'danger',
              title: t(redactionVerified ? 'health.settingsRedactionOkHint' : 'health.settingsRedactionFailHint'),
            },
            t(redactionVerified ? 'health.redacted' : 'health.notRedacted'),
          ),
        }),
        h(StatusTile, {
          label: t('health.tile.sections'),
          value: countText(conflicts),
          hint: typeof sections.count === 'number' ? t('health.tileSectionsCount', { count: sections.count }) : t('common.unknown'),
        }),
        h(StatusTile, {
          label: t('health.tile.compat'),
          value: compatLevel.length > 0 ? compatLevel : EMPTY_VALUE,
          hint:
            readOnly === true
              ? h(C.Badge, { tone: 'warn' }, t('health.readOnlyYes'))
              : readOnly === false
                ? h(C.Badge, { tone: 'success' }, t('health.readOnlyNo'))
                : t('common.unknown'),
        }),
      ),
      partial ? h(C.Notice, { tone: 'warn' }, t('health.summaryPartial')) : null,
      generatedAt.length > 0
        ? h('div', { className: 'acc-muted', style: SMALL_STYLE }, t('health.generatedAt', { time: ACC.fmt.dateTime(generatedAt) }))
        : null,
    )
  }

  /** @param {{ t: Function }} props */
  function SummaryCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    const state = ACC.useAsync(blocked ? gatedLoader(gate) : (context) => ACC.api('health.summary', {}, context), [])
    return h(
      BlockCard,
      {
        t,
        title: t('health.summaryTitle'),
        subtitle: t('health.summarySubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.summary'),
      },
      h(BlockContent, { t, state, render: (data) => h(SummaryBody, { t, data }) }),
    )
  }

  /** @param {{ t: Function, drift: any }} props */
  function DriftNotice(props) {
    const t = props.t
    const drift = isRecord(props.drift) ? props.drift : {}
    const kind = textOf(drift.kind)
    return h(
      C.Notice,
      { tone: DRIFT_TONE[kind] || 'warn' },
      h(
        'div',
        { style: { ...COLUMN_STYLE, gap: '3px' } },
        h('span', null, h('strong', null, `${t('health.driftKindLabel')}: ${driftKindLabel(kind, t)}${kind.length > 0 ? ` · ${kind}` : ''}`)),
        textOf(drift.detail).length > 0 ? h('div', { style: BREAK_STYLE }, textOf(drift.detail)) : null,
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.anomalySuggestion')}: ${driftAction(kind, t)}`),
      ),
    )
  }

  /** @param {{ t: Function, data: any, onDeep?: Function, loading?: boolean }} props */
  function DriftBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const drifts = Array.isArray(data.drifts) ? data.drifts : []
    const notes = Array.isArray(data.notes) ? data.notes : []
    const rows = typeof data.rows === 'number' ? data.rows : (Array.isArray(data.rows) ? data.rows.length : null)
    const mounted = typeof data.mountedRows === 'number' ? data.mountedRows : null
    const inProfile = typeof data.inProfileRows === 'number' ? data.inProfileRows : null
    const self = isRecord(data.self) ? data.self : null
    const source = textOf(data.source)
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: FLEX_WRAP_STYLE },
        h(StatusTile, { label: t('health.driftTileRows'), value: countText(rows) }),
        h(StatusTile, { label: t('health.driftTileMounted'), value: countText(mounted) }),
        h(StatusTile, { label: t('health.driftTileInProfile'), value: countText(inProfile) }),
        h(StatusTile, {
          label: t('health.driftTileCount'),
          value: countText(drifts.length),
          hint: drifts.length === 0 ? h(C.Badge, { tone: 'success' }, t('health.driftClean')) : h(C.Badge, { tone: 'warn' }, t('health.driftFound')),
        }),
      ),
      self === null
        ? null
        : h(
            'div',
            { className: 'acc-muted', style: SMALL_STYLE },
            `${t('health.driftSelf')}: ${textOf(self.entryId) || EMPTY_VALUE} · ${t('health.driftSelfEnabled')} ${self.enabled === true ? t('health.yes') : self.enabled === false ? t('health.no') : EMPTY_VALUE} · ${textOf(self.fiberPhase) || EMPTY_VALUE}`,
          ),
      h(
        'div',
        { className: 'acc-row' },
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.source')}:`),
        h(C.Mono, { text: source.length > 0 ? source : EMPTY_VALUE }),
      ),
      drifts.length === 0
        ? h(C.Notice, { tone: 'success' }, t('health.driftEmpty'))
        : h(
            'div',
            { style: STACK_STYLE },
            drifts.map((drift, index) => h(DriftNotice, { key: `drift-${index}`, t, drift })),
          ),
      props.onDeep === undefined || data.bundlesChecked === true
        ? null
        : h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-start' } },
            h(
              C.Btn,
              { tone: 'ghost', onClick: props.onDeep, disabled: props.loading === true, title: t('health.driftCheckBundlesHint') },
              props.loading === true ? t('health.refreshing') : t('health.driftCheckBundles'),
            ),
            h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.driftCheckBundlesHint')),
          ),
      notes.length === 0
        ? null
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-section-title' }, t('health.driftNotes')),
            notes.map((note, index) =>
              h('div', { key: `note-${index}`, className: 'acc-muted', style: { ...SMALL_STYLE, ...BREAK_STYLE } }, String(note)),
            ),
          ),
      h(NoteLine, { t, text: data.note }),
    )
  }

  /** @param {{ t: Function, gate: any, onGateRefresh: Function }} props */
  function DriftCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    // Bundle inspection reads every install location and costs seconds, so it
    // is a deliberate extra step, not part of the first read.
    const [deep, setDeep] = ACC.useState(false)
    const state = ACC.useAsync(
      blocked
        ? gatedLoader(gate)
        : (context) => ACC.api('health.drift', deep ? { includeBundles: true } : {}, context),
      [deep],
    )
    return h(
      BlockCard,
      {
        t,
        title: t('health.driftTitle'),
        subtitle: t('health.driftSubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.drift'),
      },
      h(BlockContent, {
        t,
        state,
        render: (data) => h(DriftBody, { t, data, onDeep: () => setDeep(true), loading: state.status === 'loading' }),
      }),
    )
  }

  /** @param {{ t: Function, anomaly: any }} props */
  function AnomalyNotice(props) {
    const t = props.t
    const anomaly = isRecord(props.anomaly) ? props.anomaly : {}
    const kind = textOf(anomaly.kind)
    const detail = textOf(anomaly.detail)
    return h(
      C.Notice,
      { tone: ANOMALY_TONE[kind] || 'warn' },
      h(
        'div',
        { style: { ...COLUMN_STYLE, gap: '3px' } },
        h('span', null, h('strong', null, `${t('health.anomalyKindLabel')}: ${anomalyKindLabel(kind, t)}${kind.length > 0 ? ` · ${kind}` : ''}`)),
        detail.length > 0 ? h('div', { style: BREAK_STYLE }, detail) : null,
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.anomalySuggestion')}: ${anomalyAction(kind, t)}`),
      ),
    )
  }

  /** @param {{ t: Function, data: any, onRetry?: Function }} props */
  function PluginsBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const items = Array.isArray(data.items) ? data.items : []
    const anomalies = Array.isArray(data.anomalies) ? data.anomalies : []
    const shared = Array.isArray(data.shared) ? data.shared : []
    const sharedTotal = typeof data.sharedTotal === 'number' ? data.sharedTotal : shared.length
    const readOnlyCount = typeof data.readOnlyCount === 'number' ? data.readOnlyCount : null
    const source = textOf(data.source)
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row' },
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.source')}:`),
        h(C.Mono, { text: source.length > 0 ? source : EMPTY_VALUE }),
      ),
      items.length === 0
        ? h(C.Empty, {
            title: t('health.pluginsEmpty'),
            hint: t('health.pluginsEmptyHint'),
            icon: 'inbox',
            action: props.onRetry ? h(C.Btn, { onClick: props.onRetry }, t('common.retry')) : null,
          })
        : h(C.Table, {
            columns: [
              { key: 'entryId', label: t('health.pluginsColumnEntry'), truncate: true },
              { key: 'moduleName', label: t('health.pluginsColumnModule'), truncate: true },
              { key: 'patchId', label: t('health.pluginsColumnPatch'), truncate: true },
              { key: 'readOnlyReason', label: t('health.pluginsColumnReadOnly'), truncate: true },
            ],
            rows: items,
            empty: null,
          }),
      readOnlyCount === null || readOnlyCount === 0
        ? null
        : h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.readOnlySummary', { count: readOnlyCount })),
      sharedTotal === 0
        ? null
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-section-title' }, `${t('health.sharedTitle')} · ${t('health.sharedSummary', { count: sharedTotal })}`),
            h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.sharedHint')),
            shared.slice(0, 12).map((entry, index) =>
              h(
                'div',
                { key: `shared-${index}`, className: 'acc-muted', style: SMALL_STYLE },
                `${textOf(entry.moduleName)} × ${typeof entry.count === 'number' ? entry.count : 0}`,
              ),
            ),
          ),
      h(
        'div',
        { style: STACK_STYLE },
        h('div', { className: 'acc-section-title' }, t('health.anomaliesTitle')),
        anomalies.length === 0
          ? h(
              C.Notice,
              { tone: 'success' },
              h(
                'div',
                { style: COLUMN_STYLE },
                h('span', null, t('health.anomaliesNone')),
                h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.anomaliesNoneHint')),
              ),
            )
          : anomalies.map((anomaly, index) => h(AnomalyNotice, { key: `anomaly-${index}`, t, anomaly })),
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function PluginsCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    const state = ACC.useAsync(blocked ? gatedLoader(gate) : (context) => ACC.api('health.plugins', {}, context), [])
    return h(
      BlockCard,
      {
        t,
        title: t('health.pluginsTitle'),
        subtitle: t('health.pluginsSubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.plugins'),
      },
      h(BlockContent, {
        t,
        state,
        render: (data) => h(PluginsBody, { t, data, onRetry: state.reload }),
      }),
    )
  }

  /** @param {{ t: Function, data: any, onRetry?: Function }} props */
  function SettingsBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const namespaces = Array.isArray(data.namespaces) ? data.namespaces : []
    const own = isRecord(data.own) ? data.own : {}
    const redactionVerified = data.redactionVerified === true
    const note = noteText('health.settingsNote', data.note, t)
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { alignItems: 'flex-start' } },
        h(
          C.Badge,
          {
            tone: redactionVerified ? 'success' : 'danger',
            title: t(redactionVerified ? 'health.settingsRedactionOkHint' : 'health.settingsRedactionFailHint'),
          },
          t(redactionVerified ? 'health.settingsRedactionOk' : 'health.settingsRedactionFail'),
        ),
        h(
          'span',
          { className: 'acc-muted', style: { ...SMALL_STYLE, ...BREAK_STYLE } },
          t(redactionVerified ? 'health.settingsRedactionOkHint' : 'health.settingsRedactionFailHint'),
        ),
      ),
      h(
        'div',
        { className: 'acc-row' },
        h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.settingsOwn')}:`),
        h(C.Mono, { text: textOf(own.ns) || EMPTY_VALUE }),
        ownBadge(own.declared, t, 'health.settingsDeclared', 'health.settingsNotDeclared'),
        ownBadge(own.enabled, t, 'health.settingsEnabled', 'health.settingsDisabled'),
      ),
      namespaces.length === 0
        ? h(C.Empty, {
            title: t('health.settingsEmpty'),
            hint: t('health.settingsEmptyHint'),
            icon: 'inbox',
            action: props.onRetry ? h(C.Btn, { onClick: props.onRetry }, t('common.retry')) : null,
          })
        : h(C.Table, {
            columns: [
              { key: 'ns', label: t('health.settingsColumnNs'), truncate: true },
              { key: 'revision', label: t('health.settingsColumnRevision'), align: 'right' },
              {
                key: 'autoGenerate',
                label: t('health.settingsColumnAutoGenerate'),
                render: (row) =>
                  h(C.Badge, { tone: row.autoGenerate === true ? 'info' : 'neutral' }, row.autoGenerate === true ? t('health.yes') : t('health.no')),
              },
              {
                key: 'secretKeys',
                label: t('health.settingsColumnSecretKeys'),
                render: (row) => {
                  const list = Array.isArray(row.secretKeys) ? row.secretKeys : []
                  return h(
                    'span',
                    {
                      className: list.length === 0 ? 'acc-muted' : undefined,
                      title: list.length > 0 ? list.map((entry) => textOf(entry)).join(', ') : undefined,
                    },
                    t('health.secretKeyCount', { count: list.length }),
                  )
                },
              },
            ],
            rows: namespaces,
            empty: null,
          }),
      h(NoteLine, { t, text: note }),
    )
  }

  /** @param {{ t: Function }} props */
  function SettingsCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    const state = ACC.useAsync(blocked ? gatedLoader(gate) : (context) => ACC.api('health.settings', {}, context), [])
    return h(
      BlockCard,
      {
        t,
        title: t('health.settingsTitle'),
        subtitle: t('health.settingsSubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.settings'),
      },
      h(BlockContent, {
        t,
        state,
        extra: (data) => h(NoteLine, { t, text: noteText('health.settingsNote', isRecord(data) ? data.note : undefined, t) }),
        render: (data) => h(SettingsBody, { t, data, onRetry: state.reload }),
      }),
    )
  }

  /** @param {{ t: Function, conflict: any }} props */
  function ConflictNotice(props) {
    const t = props.t
    const conflict = isRecord(props.conflict) ? props.conflict : {}
    const kind = textOf(conflict.kind)
    const id = textOf(conflict.id)
    const owners = Array.isArray(conflict.owners) ? conflict.owners.map((owner) => textOf(owner)).filter((owner) => owner.length > 0) : []
    const suggestion = textOf(conflict.suggestion)
    return h(
      C.Notice,
      { tone: 'warn' },
      h(
        'div',
        { style: { ...COLUMN_STYLE, gap: '3px' } },
        h('span', null, h('strong', null, `${t('health.conflictKindLabel')}: ${conflictKindLabel(kind, t)}${kind.length > 0 ? ` · ${kind}` : ''}`), id.length > 0 ? ` · ${id}` : ''),
        owners.length > 0
          ? h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.conflictOwners')}: ${owners.join(', ')}`)
          : null,
        h(
          'span',
          { style: { ...BREAK_STYLE, fontSize: '11px' } },
          `${t('health.conflictSuggestion')}: ${suggestion.length > 0 ? suggestion : t('health.conflictSuggestionFallback')}`,
        ),
      ),
    )
  }

  /** @param {{ t: Function, data: any, onRetry?: Function }} props */
  function SectionsBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const scanned = isRecord(data.scanned) ? data.scanned : {}
    const sections = Array.isArray(data.sections) ? data.sections : []
    const conflicts = Array.isArray(data.conflicts) ? data.conflicts : []
    const method = textOf(data.method)
    const note = noteText('health.sectionsNote', data.note, t)
    const scannedText = t('health.sectionsScanned', { packages: countText(scanned.packages), files: countText(scanned.files) })
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Notice,
        { tone: 'info' },
        h(
          'div',
          { style: COLUMN_STYLE },
          h('span', null, method.length > 0 ? `${scannedText} · ${method}` : scannedText),
          h('span', { className: 'acc-muted', style: { ...SMALL_STYLE, ...BREAK_STYLE } }, `${t('health.noteLabel')}: ${note}`),
        ),
      ),
      sections.length === 0
        ? h(C.Empty, {
            title: t('health.sectionsEmpty'),
            hint: t('health.sectionsEmptyHint'),
            icon: 'diagnostics',
            action: props.onRetry ? h(C.Btn, { onClick: props.onRetry }, t('common.retry')) : null,
          })
        : h(C.Table, {
            columns: [
              { key: 'id', label: t('health.sectionsColumnId'), truncate: true },
              { key: 'owner', label: t('health.sectionsColumnOwner'), truncate: true },
              { key: 'file', label: t('health.sectionsColumnFile'), truncate: true },
            ],
            rows: sections,
            empty: null,
          }),
      h(
        'div',
        { style: STACK_STYLE },
        h('div', { className: 'acc-section-title' }, t('health.conflictsTitle')),
        conflicts.length === 0
          ? h(
              C.Notice,
              { tone: 'success' },
              h(
                'div',
                { style: COLUMN_STYLE },
                h('span', null, t('health.conflictsNone')),
                h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.conflictsNoneHint')),
              ),
            )
          : conflicts.map((conflict, index) => h(ConflictNotice, { key: `conflict-${index}`, t, conflict })),
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function SectionsCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    const state = ACC.useAsync(blocked ? gatedLoader(gate) : (context) => ACC.api('health.sections', {}, context), [])
    return h(
      BlockCard,
      {
        t,
        title: t('health.sectionsTitle'),
        subtitle: t('health.sectionsSubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.sections'),
      },
      h(BlockContent, {
        t,
        state,
        extra: (data) => h(NoteLine, { t, text: noteText('health.sectionsNote', isRecord(data) ? data.note : undefined, t) }),
        render: (data) => h(SectionsBody, { t, data, onRetry: state.reload }),
      }),
    )
  }

  /** @param {{ t: Function, reason: any }} props */
  function CompatReasonRow(props) {
    const t = props.t
    const reason = isRecord(props.reason) ? props.reason : {}
    const severity = reason.severity === 'error' || reason.severity === 'warn' ? reason.severity : 'info'
    const code = textOf(reason.code)
    const text = textOf(reason.text)
    return h(
      C.Notice,
      { tone: SEVERITY_TONE[severity] || 'info' },
      h(
        'div',
        { style: { ...COLUMN_STYLE, gap: '2px' } },
        h(
          'span',
          null,
          h(C.Badge, { tone: SEVERITY_TONE[severity] || 'info' }, severityLabel(severity, t)),
          code.length > 0 ? h('span', { style: { marginInlineStart: '6px' } }, h(C.Mono, { text: code })) : null,
        ),
        text.length > 0 ? h('span', { style: { ...BREAK_STYLE, fontSize: '11px' } }, text) : null,
      ),
    )
  }

  /** @param {{ t: Function, data: any }} props */
  function CompatBody(props) {
    const t = props.t
    const data = isRecord(props.data) ? props.data : {}
    const level = textOf(data.level)
    const version = textOf(data.version)
    const readOnly = data.readOnly
    const reasons = Array.isArray(data.reasons) ? data.reasons : []
    return h(
      'div',
      { style: STACK_STYLE },
      h(C.KeyValues, {
        items: [
          {
            label: t('health.compatLevel'),
            value: level.length > 0 ? h(C.Badge, { tone: COMPAT_TONE[level] || 'neutral' }, level) : EMPTY_VALUE,
          },
          {
            label: t('health.compatVersion'),
            value: version.length > 0 ? h(C.Mono, { text: version }) : h('span', { className: 'acc-muted' }, t('common.unknown')),
          },
          {
            label: t('health.compatReadOnly'),
            value:
              readOnly === true
                ? h(C.Badge, { tone: 'warn' }, t('health.readOnlyYes'))
                : readOnly === false
                  ? h(C.Badge, { tone: 'success' }, t('health.readOnlyNo'))
                  : EMPTY_VALUE,
          },
        ],
      }),
      h(
        'div',
        { style: STACK_STYLE },
        h('div', { className: 'acc-section-title' }, t('health.compatReasons')),
        reasons.length === 0
          ? h(
              C.Notice,
              { tone: 'info' },
              h(
                'div',
                { style: COLUMN_STYLE },
                h('span', null, t('health.compatReasonsNone')),
                h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.compatReasonsNoneHint')),
              ),
            )
          : reasons.map((reason, index) => h(CompatReasonRow, { key: `reason-${index}`, t, reason })),
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function CompatCard(props) {
    const t = props.t
    const gate = isRecord(props.gate) ? props.gate : {}
    const blocked = gate.available === false
    const state = ACC.useAsync(blocked ? gatedLoader(gate) : (context) => ACC.api('health.compat', {}, context), [])
    return h(
      BlockCard,
      {
        t,
        title: t('health.compatTitle'),
        subtitle: t('health.compatSubtitle'),
        loading: state.status === 'loading',
        onRefresh: blocked ? props.onGateRefresh : state.reload,
        refreshLabel: t('health.refresh.compat'),
      },
      h(BlockContent, { t, state, render: (data) => h(CompatBody, { t, data }) }),
    )
  }


  /**
   * Access fence: the configured origin whitelist, what the host layer says for
   * the address this page runs on, and the recent 401/403 decisions the HTTP
   * channel recorded. A test uses the page's own `location` so the answer is
   * about the deployment the user is actually looking at.
   * @param {{ t: Function }} props
   */
  function OriginsCard(props) {
    const t = props.t
    const [probes, setProbes] = ACC.useState([])
    const state = ACC.useAsync(
      (context) => ACC.api('health.origins', probes.length === 0 ? {} : { probe: probes }, context),
      [probes],
    )
    const testSelf = () => {
      try {
        setProbes([{ host: String(window.location.host ?? ''), origin: String(window.location.origin ?? '') }])
      } catch {
        setProbes([])
      }
    }
    const snippet = 'allowedOrigins:\n  - https://dsh.example.com'
    return h(
      BlockCard,
      {
        t,
        title: t('health.originsTitle'),
        subtitle: t('health.originsSubtitle'),
        loading: state.status === 'loading',
        onRefresh: state.reload,
        refreshLabel: t('health.refresh.origins'),
      },
      h(BlockContent, {
        t,
        state,
        render: (data) => {
          const view = isRecord(data) ? data : {}
          const configured = Array.isArray(view.configured) ? view.configured : []
          const recent = Array.isArray(view.recent) ? view.recent : []
          const results = Array.isArray(view.probes) ? view.probes : []
          const counts = isRecord(view.counts) ? view.counts : {}
          const notes = Array.isArray(view.notes) ? view.notes : []
          const enforcement = textOf(view.enforcement)
          const listener = isRecord(view.listener) ? view.listener : null
          return h(
            'div',
            { style: STACK_STYLE },
            h(
              'div',
              { className: 'acc-row', style: FLEX_WRAP_STYLE },
              h(
                C.Badge,
                { tone: enforcement === 'host-connection' ? 'info' : 'neutral' },
                enforcement === 'host-connection' ? t('health.originsEnforcementHost') : t('health.originsEnforcementPlugin'),
              ),
              listener === null
                ? null
                : h(C.Mono, { text: `${textOf(listener.host) || EMPTY_VALUE}:${textOf(listener.protocol) || EMPTY_VALUE}` }),
              view.advertisedUrl
                ? h(C.Mono, { text: textOf(view.advertisedUrl) })
                : h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.originsNoAdvertised')),
              h(
                'span',
                { className: 'acc-muted', style: SMALL_STYLE },
                t('health.originsCounts', {
                  total: ACC.fmt.num(counts.total ?? 0),
                  rejected: ACC.fmt.num(counts.rejected403 ?? 0),
                  unauthorized: ACC.fmt.num(counts.unauthorized401 ?? 0),
                }),
              ),
            ),
            h(
              'div',
              { className: 'acc-row', style: { alignItems: 'center', gap: '8px' } },
              h('span', { className: 'acc-muted', style: SMALL_STYLE }, `${t('health.originsConfigured')}:`),
              configured.length === 0
                ? h('span', { className: 'acc-muted', style: SMALL_STYLE }, t('health.originsConfiguredEmpty'))
                : h(
                    'span',
                    { style: { display: 'inline-flex', flexWrap: 'wrap', gap: '4px' } },
                    configured.map((entry, index) =>
                      h(C.Mono, {
                        key: `origin-${index}`,
                        text: textOf(isRecord(entry) ? entry.origin : ''),
                        title: isRecord(entry) ? `${textOf(entry.scheme)} · ${textOf(entry.authority)}` : undefined,
                      }),
                    ),
                  ),
              h(C.Btn, { tone: 'ghost', onClick: testSelf, title: t('health.originsTestHint') }, t('health.originsTest')),
            ),
            configured.length === 0
              ? h(C.Empty, { title: t('health.originsSnippetTitle'), hint: t('health.originsSnippetHint'), icon: 'info' })
              : null,
            configured.length === 0
              ? h('pre', { className: 'acc-mono', style: { margin: 0, padding: '8px', background: 'var(--acc-hover)', borderRadius: '6px', fontSize: '11px', whiteSpace: 'pre-wrap' } }, snippet)
              : null,
            results.length === 0
              ? null
              : h(C.Table, {
                  columns: [
                    { key: 'host', label: t('health.originsColumnHost'), truncate: true },
                    { key: 'origin', label: t('health.originsColumnOrigin'), truncate: true },
                    {
                      key: 'hostLayer',
                      label: t('health.originsColumnHostLayer'),
                      render: (row) => {
                        const layer = isRecord(row.hostLayer) ? row.hostLayer : {}
                        const verdict = textOf(layer.verdict)
                        const tone = verdict === 'trusted' ? 'success' : verdict === 'untrusted' ? 'danger' : 'warn'
                        const label = verdict === 'trusted'
                          ? t('health.originsLayerTrusted')
                          : verdict === 'untrusted'
                            ? t('health.originsLayerUntrusted')
                            : t('health.originsLayerUnknown')
                        return h(C.Badge, { tone, title: textOf(layer.detail) }, label)
                      },
                    },
                    {
                      key: 'pluginLayer',
                      label: t('health.originsColumnPluginLayer'),
                      render: (row) => {
                        const layer = isRecord(row.pluginLayer) ? row.pluginLayer : {}
                        const accepted = layer.accepted === true
                        return h(
                          C.Badge,
                          { tone: accepted ? 'success' : 'danger', title: textOf(layer.hint) },
                          accepted ? t('health.originsAccepted') : t('health.originsRefused'),
                        )
                      },
                    },
                    {
                      key: 'hint',
                      label: t('health.originsColumnHint'),
                      render: (row) => {
                        const pluginLayer = isRecord(row.pluginLayer) ? row.pluginLayer : {}
                        const hostLayer = isRecord(row.hostLayer) ? row.hostLayer : {}
                        const text = textOf(pluginLayer.hint) || textOf(hostLayer.detail) || EMPTY_VALUE
                        return h('span', { className: 'acc-muted', style: SMALL_STYLE, ...BREAK_STYLE }, text)
                      },
                    },
                  ],
                  rows: results,
                  empty: null,
                }),
            h(NoteLine, { t, text: t('health.originsHostDenialNote') }),
            recent.length === 0
              ? h(C.Empty, { title: t('health.originsRecentEmpty'), hint: t('health.originsRecentEmptyHint'), icon: 'inbox' })
              : h(C.Table, {
                  columns: [
                    { key: 'at', label: t('health.originsColumnTime'), render: (row) => h('span', { className: 'acc-muted', style: SMALL_STYLE }, ACC.fmt.relTime(row.at)) },
                    { key: 'request', label: t('health.originsColumnRequest'), render: (row) => h(C.Mono, { text: `${textOf(row.method)} ${textOf(row.path)}` }) },
                    {
                      key: 'status',
                      label: t('health.originsColumnStatus'),
                      render: (row) => h(
                        C.Badge,
                        { tone: row.status === null ? 'success' : row.status === 403 ? 'danger' : 'warn' },
                        row.status === null ? t('health.originsStatusOk') : String(row.status),
                      ),
                    },
                    { key: 'layer', label: t('health.originsColumnLayer'), render: (row) => h('span', { className: 'acc-muted', style: SMALL_STYLE }, textOf(row.layer)) },
                    { key: 'host', label: t('health.originsColumnHost'), truncate: true },
                    { key: 'origin', label: t('health.originsColumnOrigin'), truncate: true },
                    { key: 'verdict', label: t('health.originsColumnVerdict'), truncate: true },
                  ],
                  rows: recent,
                  empty: null,
                }),
            ...notes.map((note, index) => h(NoteLine, { key: `note-${index}`, t, text: note })),
          )
        },
      }),
    )
  }

  /**
   * Page shell. The plugin's own health endpoint is probed once to learn which
   * modules the running host actually loaded: a host that predates the health
   * module then shows the documented unavailable answer instead of posting five
   * requests it cannot serve.
   * @param {{ t: Function }} props
   */
  function HealthPage(props) {
    const t = props.t
    const gate = ACC.useAsync((context) => ACC.health(context), [])
    const notice = h(C.Notice, { tone: 'info' }, t('health.readOnlyNotice'))
    if (gate.status === 'loading') {
      return h('div', { style: PAGE_STYLE, 'data-acc-page': 'health' }, notice, h(C.Loading, { label: t('health.loading') }))
    }
    if (gate.status === 'error') {
      const error = isRecord(gate.error) ? gate.error : {}
      return h(
        'div',
        { style: PAGE_STYLE, 'data-acc-page': 'health' },
        notice,
        h(
          BlockCard,
          {
            t,
            title: t('health.hostHealthTitle'),
            loading: false,
            onRefresh: gate.reload,
            refreshLabel: t('health.refresh.host'),
          },
          h(FailurePanel, {
            t,
            title: t('health.blockFailed'),
            reason: error.message,
            code: error.code || error.name,
            hint: error.hint,
            onRetry: gate.reload,
          }),
        ),
      )
    }
    const host = isRecord(gate.data) ? gate.data : {}
    const modules = Array.isArray(host.modules) ? host.modules : []
    const module = modules.find((entry) => isRecord(entry) && entry.id === 'health')
    const gateView =
      module === undefined
        ? { available: false, reason: t('health.moduleMissingReason'), hint: t('health.moduleMissingHint') }
        : module.state === 'BLOCKED'
          ? { available: false, reason: textOf(module.detail) || t('health.moduleBlockedReason'), hint: t('health.moduleBlockedHint') }
          : { available: true }
    return h(
      'div',
      { style: PAGE_STYLE, 'data-acc-page': 'health' },
      notice,
      h(SummaryCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(PluginsCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(SettingsCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(SectionsCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(DriftCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(CompatCard, { t, gate: gateView, onGateRefresh: gate.reload }),
      h(OriginsCard, { t }),
    )
  }

  ACC.registerPage({
    id: 'health',
    titleKey: 'nav.health',
    descriptionKey: 'nav.desc.health',
    icon: 'diagnostics',
    order: 75,
    group: 'maintain',
    render: (props) => h(HealthPage, props),
  })
})()
