/* Diagnostics page — one conclusion, actionable issues, then everything folded.
 *
 * Page order, top to bottom:
 *   1. Conclusion row: healthy or N issues with error/warning counts, plus
 *      recheck, AI prompt and report export buttons.
 *   2. Issue cards (error/warn) sorted by severity, each with a plain title,
 *      status badge, impact/action and evidence (copy lives inside evidence).
 *   3. "All checks" disclosure (collapsed by default): ok/unknown checks grouped,
 *      each row expanding to its own impact, action and evidence.
 *   4. "Technical details" disclosure (collapsed by default): fetches
 *      health.summary lazily on first open, renders compact aggregate rows and
 *      switches to plugins/settings/sections/drift/compat/origins sub-views
 *      whose RPCs run only when selected.
 * Fix confirmation, export (Markdown/JSON) and the AI prompt panel keep their
 * existing flows. Host evidence stays verbatim in its own evidence block; the
 * main row never prints check ids or internal codes. Instructions-group issues
 * link to the AGENTS.md page when navigation is available. */
(function diagnosticsPage() {
  const TONES = { ok: 'success', warn: 'warn', error: 'danger', unknown: 'neutral' }
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const EMPTY_VALUE = '—'
  const SEVERITY_RANK = { error: 0, warn: 1 }
  const STATUSES = ['ok', 'warn', 'error', 'unknown']
  const TECH_TABS = ['overview', 'plugins', 'settings', 'sections', 'drift', 'compat', 'origins']
  const TECH_METHODS = {
    plugins: 'health.plugins',
    settings: 'health.settings',
    sections: 'health.sections',
    drift: 'health.drift',
    compat: 'health.compat',
    origins: 'health.origins',
  }
  const ANOMALY_KIND_KEYS = {
    'missing-module': 'diagnostics.anomaly.missing-module',
    'duplicate-entry': 'diagnostics.anomaly.duplicate-entry',
  }
  const CONFLICT_KIND_KEYS = {
    'duplicate-id': 'diagnostics.conflict.duplicate-id',
  }
  const DRIFT_KIND_KEYS = {
    'startup-failed': 'diagnostics.driftKind.startup-failed',
    'enabled-not-running': 'diagnostics.driftKind.enabled-not-running',
    'disabled-but-running': 'diagnostics.driftKind.disabled-but-running',
    'addressable-not-in-profile': 'diagnostics.driftKind.addressable-not-in-profile',
    'declared-not-installed': 'diagnostics.driftKind.declared-not-installed',
  }
  const ORIGIN_CODE_KEYS = {
    loopback_peer: 'diagnostics.originsCode.loopback_peer',
    no_host: 'diagnostics.originsCode.no_host',
    unparsable_host: 'diagnostics.originsCode.unparsable_host',
    untrusted_host: 'diagnostics.originsCode.untrusted_host',
    cross_site: 'diagnostics.originsCode.cross_site',
    origin_unparsable: 'diagnostics.originsCode.origin_unparsable',
    origin_mismatch: 'diagnostics.originsCode.origin_mismatch',
    'host-admitted': 'diagnostics.originsCode.host-admitted',
    'host-only': 'diagnostics.originsCode.host-only',
    admitted: 'diagnostics.originsCode.admitted',
    'host-rejected': 'diagnostics.originsCode.host-rejected',
  }
  const ORIGIN_HINT_KEYS = {
    admitted: 'diagnostics.originsHint.admitted',
    'host-rejected': 'diagnostics.originsHint.host-rejected',
    'host-admitted': 'diagnostics.originsHint.host-admitted',
    'host-only': 'diagnostics.originsHint.host-only',
    loopback_peer: 'diagnostics.originsHint.legacy',
    no_host: 'diagnostics.originsHint.legacy',
    unparsable_host: 'diagnostics.originsHint.legacy',
    untrusted_host: 'diagnostics.originsHint.legacy',
    cross_site: 'diagnostics.originsHint.legacy',
    origin_unparsable: 'diagnostics.originsHint.legacy',
    origin_mismatch: 'diagnostics.originsHint.legacy',
  }

  /** @param {unknown} value @returns {boolean} */
  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** @param {unknown} value @returns {string} */
  function textOf(value) {
    return value === null || value === undefined ? '' : String(value).trim()
  }

  /**
   * Backend free text with the English-UI CJK guard: verbatim in Chinese and
   * for ASCII-only text, dropped in English when it carries CJK so untranslated
   * backend prose never leaks into the English interface.
   * @param {unknown} value
   * @returns {string}
   */
  function hostText(value) {
    const text = textOf(value)
    if (text.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text)) return ''
    return text
  }

  /** @param {unknown} value @returns {string} */
  function stringifySafe(value) {
    try {
      const text = JSON.stringify(value)
      return typeof text === 'string' ? text : String(value)
    } catch {
      return String(value)
    }
  }

  /** @param {Record<string, string>} map @param {string} key @returns {string | undefined} */
  function mapKey(map, key) {
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
  }

  /** @param {unknown} value @returns {string} */
  function countText(value) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.num(value) : EMPTY_VALUE
  }

  /** @param {unknown} left @param {unknown} right @returns {string} */
  function ratioText(left, right) {
    return left === null || left === undefined || right === null || right === undefined
      ? EMPTY_VALUE
      : `${ACC.fmt.num(left)} / ${ACC.fmt.num(right)}`
  }

  /** @param {{ label: unknown, value: unknown }} props */
  function Metric(props) {
    return h(
      'span',
      { style: { display: 'inline-flex', alignItems: 'baseline', gap: '5px', minWidth: 0 } },
      h('span', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px' } }, props.label),
      h('span', { style: { fontSize: '12px', lineHeight: '18px', fontWeight: '500', color: 'var(--acc-fg)', fontVariantNumeric: 'tabular-nums' } }, props.value),
    )
  }

  /** Two-column compact impact/action grid shared by problem cards and check rows. */
  function ImpactActionGrid(props) {
    const { t, id } = props
    const labelStyle = { fontSize: '11px', lineHeight: '18px', color: 'var(--acc-fg-weak)' }
    const bodyStyle = { fontSize: '12px', lineHeight: '18px', color: 'var(--acc-fg)', minWidth: 0, wordBreak: 'break-word' }
    return h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'minmax(36px, 64px) minmax(0, 1fr)', gap: '2px 8px', alignItems: 'start' } },
      h('span', { style: labelStyle }, t('diagnostics.impact')),
      h('div', { style: bodyStyle }, t(`diagnostics.impact.${id}`)),
      h('span', { style: labelStyle }, t('diagnostics.action')),
      h('div', { style: bodyStyle }, t(`diagnostics.action.${id}`)),
    )
  }

  /** The only page-level jump a check can offer inside the console. */
  function navigationTarget(row) {
    if (row === null || row === undefined) return null
    const id = typeof row.id === 'string' ? row.id : ''
    if (row.group === 'instructions' || id.indexOf('instructions.') === 0) {
      return { page: 'agents', labelKey: 'diagnostics.openAgents' }
    }
    return null
  }

  /** @param {{ status: string, t: Function }} props */
  function StatusBadge(props) {
    const status = Object.prototype.hasOwnProperty.call(TONES, props.status) ? props.status : 'unknown'
    return h(C.Badge, { tone: TONES[status] }, props.t(`diagnostics.status.${status}`))
  }

  /** @param {string} text @param {number} max */
  function clip(text, max) {
    const value = String(text === null || text === undefined ? '' : text)
    return value.length > max ? `${value.slice(0, max)}…` : value
  }

  /** Inline copy feedback; no toast service is available, so the label changes. */
  function CopyButton(props) {
    const [state, setState] = ACC.useState('idle')
    const copy = ACC.useCallback(() => {
      const text = String(props.text || '')
      const finish = (next) => setState(next)
      if (text.length === 0) {
        finish('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => finish('done'), () => finish('failed'))
        return
      }
      finish('failed')
    }, [props.text])
    ACC.useEffect(() => {
      if (state === 'idle') return undefined
      const timer = setTimeout(() => setState('idle'), 1800)
      return () => clearTimeout(timer)
    }, [state])
    const label = state === 'done' ? props.t('diagnostics.copied') : state === 'failed' ? props.t('diagnostics.copyFailed') : props.label || props.t('diagnostics.copy')
    const announcement = state === 'done' ? props.t('diagnostics.copied') : state === 'failed' ? props.t('diagnostics.copyFailed') : ''
    return h(
      'span',
      { style: { display: 'inline-flex', alignItems: 'center', minWidth: 0 } },
      h(C.Btn, { tone: 'ghost', onClick: copy, title: props.title || label, ariaLabel: props.ariaLabel }, label),
      h('span', { className: 'acc-sr-only', 'aria-live': 'polite' }, announcement),
    )
  }

  /** Download helper with URL cleanup on unmount (no leaked revoke timers). */
  function useDownload() {
    const timers = ACC.useRef([])
    const urls = ACC.useRef(new Set())
    ACC.useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
      for (const url of urls.current) {
        try {
          URL.revokeObjectURL(url)
        } catch {
          // the URL service may already be gone during teardown
        }
      }
      urls.current.clear()
    }, [])
    return ACC.useCallback((input) => {
      const blob = new Blob([input.text], { type: input.mime })
      const url = URL.createObjectURL(blob)
      urls.current.add(url)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = input.filename
      anchor.click()
      const timer = setTimeout(() => {
        try {
          URL.revokeObjectURL(url)
        } catch {
          // ignore teardown races
        }
        urls.current.delete(url)
      }, 1000)
      timers.current.push(timer)
    }, [])
  }

  /**
   * Split one host evidence string into machine `key=value` chips. Parenthetical
   * prose and CJK tokens are dropped from the chip row; the raw host text is not
   * repeated on the page by default.
   * @param {unknown} text
   * @returns {Array<{ key: string, value: string }>}
   */
  function evidenceChips(text) {
    const source = String(text === null || text === undefined ? '' : text)
    const visible = source.replace(/[（(]([^）)]*)[）)]/g, ' ')
    const chips = []
    for (const token of visible.split(/\s+/)) {
      if (token.length === 0) continue
      if (ACC.l10n.hasCjk(token)) continue
      const equals = token.indexOf('=')
      if (equals > 0) chips.push({ key: token.slice(0, equals), value: token.slice(equals + 1) })
      else chips.push({ key: '', value: token })
    }
    return chips
  }

  /** Compact evidence block: chips plus the row's own copy button. */
  function EvidenceBlock(props) {
    const { t } = props
    const chips = evidenceChips(props.text)
    return h(
      'div',
      { style: { display: 'flex', alignItems: 'flex-start', gap: '6px', minWidth: 0 } },
      h('span', { className: 'acc-muted', style: { flex: '0 0 auto', fontSize: '11px', lineHeight: '20px' } }, t('diagnostics.evidence')),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px', flex: '1 1 auto', minWidth: 0 } },
        chips.length === 0
          ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.evidenceEmpty'))
          : chips.map((chip, index) =>
              h(
                C.Tip,
                { key: `${chip.key}-${index}`, label: chip.key.length > 0 ? `${chip.key}=${chip.value}` : chip.value },
                h(
                  'span',
                  {
                    className: 'acc-mono',
                    style: {
                      display: 'inline-flex',
                      alignItems: 'baseline',
                      gap: '3px',
                      padding: '0 5px',
                      border: '0.5px solid var(--acc-border)',
                      borderRadius: '999px',
                      fontSize: '11px',
                      lineHeight: '16px',
                      maxWidth: '100%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  chip.key.length > 0 ? h('span', { style: { color: 'var(--acc-fg-faint)' } }, `${chip.key}=`) : null,
                  h('span', null, chip.value),
                ),
              ),
            ),
      ),
      props.copyText
        ? h(CopyButton, {
            text: props.copyText,
            t,
            title: t('diagnostics.copyEvidence'),
            ariaLabel: t('diagnostics.copyEvidenceFor', { title: String(props.copyTitle || '') }),
          })
        : null,
    )
  }

  /** One directly expanded issue card (error/warn), sorted above by severity. */
  function ProblemCard(props) {
    const { row, t, navigate } = props
    const title = t(`diagnostics.check.${row.id}`)
    const navTarget = navigationTarget(row)
    const canNavigate = typeof navigate === 'function' && navTarget !== null
    const hasActions = row.fixable === true || canNavigate
    return h(
      'div',
      { className: 'acc-card', style: { padding: '10px 12px', gap: '8px' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px' } },
          h('strong', { style: { fontSize: '13px' } }, title),
          h(StatusBadge, { status: row.status, t }),
        ),
        hasActions
          ? h(
              'div',
              { className: 'acc-row', style: { gap: '6px', justifyContent: 'flex-end' } },
              canNavigate
                ? h(
                    C.Btn,
                    {
                      tone: 'ghost',
                      onClick: () => navigate(navTarget.page),
                      title: t(navTarget.labelKey),
                      ariaLabel: `${t(navTarget.labelKey)}: ${title}`,
                    },
                    t(navTarget.labelKey),
                  )
                : null,
              row.fixable === true
                ? h(
                    C.Btn,
                    {
                      tone: row.status === 'error' ? 'danger' : 'default',
                      disabled: props.fixing !== null && props.fixing !== undefined,
                      onClick: () => props.onFix(row.id),
                      title: t('diagnostics.fix'),
                      ariaLabel: `${t('diagnostics.fix')}: ${title}`,
                    },
                    props.fixing === row.id ? t('diagnostics.fixing') : t('diagnostics.fix'),
                  )
                : null,
            )
          : null,
      ),
      h(ImpactActionGrid, { t, id: row.id }),
      h(EvidenceBlock, {
        t,
        text: row.evidence,
        copyText: `${row.id}\t${row.status}\t${String(row.evidence || '')}`,
        copyTitle: title,
      }),
    )
  }

  /** One ok/unknown check row inside "All checks"; expands on click. */
  function CheckRow(props) {
    const { row, t, navigate } = props
    const [open, setOpen] = ACC.useState(false)
    const title = t(`diagnostics.check.${row.id}`)
    const navTarget = navigationTarget(row)
    const canNavigate = typeof navigate === 'function' && navTarget !== null
    return h(
      'div',
      { style: { borderBottom: '0.5px solid var(--acc-border)' } },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px', flexWrap: 'nowrap' } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen(!open),
            'aria-expanded': open,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flex: '1 1 auto',
              minWidth: 0,
              padding: '6px 2px',
              border: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: 'pointer',
            },
          },
          h('span', { 'aria-hidden': 'true', className: 'acc-muted', style: { fontSize: '11px' } }, open ? '▾' : '▸'),
          h('span', { style: { flex: '1 1 auto', minWidth: 0, fontSize: '12px' } }, title),
          h(StatusBadge, { status: row.status, t }),
        ),
        canNavigate
          ? h(
              C.Btn,
              {
                tone: 'ghost',
                onClick: () => navigate(navTarget.page),
                title: t(navTarget.labelKey),
                ariaLabel: `${t(navTarget.labelKey)}: ${title}`,
              },
              t(navTarget.labelKey),
            )
          : null,
      ),
      open
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '0 2px 8px 18px' } },
            row.status !== 'ok' ? h(ImpactActionGrid, { t, id: row.id }) : null,
            h(EvidenceBlock, {
              t,
              text: row.evidence,
              copyText: `${row.id}\t${row.status}\t${String(row.evidence || '')}`,
              copyTitle: title,
            }),
          )
        : null,
    )
  }

  /** Collapsed list of every ok/unknown check, grouped by check group. */
  function AllChecks(props) {
    const { items, total, counts, t, navigate } = props
    const [open, setOpen] = ACC.useState(false)
    const order = []
    const grouped = new Map()
    for (const item of items) {
      const group = typeof item.group === 'string' ? item.group : ''
      if (!grouped.has(group)) {
        grouped.set(group, [])
        order.push(group)
      }
      grouped.get(group).push(item)
    }
    return h(
      C.Disclosure,
      {
        open,
        label: t('diagnostics.allChecks', { total }),
        hint: t('diagnostics.allChecksHint', { ok: counts.ok, unknown: counts.unknown }),
        onToggle: () => setOpen(!open),
      },
      items.length === 0
        ? h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('diagnostics.allChecksEmpty'))
        : order.map((group) =>
            h(
              'div',
              { key: group, style: { display: 'flex', flexDirection: 'column' } },
              h(
                'div',
                {
                  className: 'acc-muted',
                  style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '11px', padding: '4px 2px' },
                },
                h('span', null, t(`diagnostics.group.${group}`)),
                h(
                  'span',
                  { style: { fontVariantNumeric: 'tabular-nums' } },
                  t('diagnostics.groupOk', {
                    ok: grouped.get(group).filter((row) => row && row.status === 'ok').length,
                    total: grouped.get(group).length,
                  }),
                ),
              ),
              grouped.get(group).map((row) => h(CheckRow, { key: row.id, row, t, navigate })),
            ),
          ),
    )
  }

  /** @param {unknown} level @param {Function} t @returns {string} */
  function compatLabel(level, t) {
    if (level === 'full') return t('diagnostics.compat.full')
    if (level === 'degraded') return t('diagnostics.compat.degraded')
    if (level === 'unsupported') return t('diagnostics.compat.unsupported')
    if (level === 'unknown') return t('diagnostics.compat.unknown')
    return t('diagnostics.compat.unknown')
  }

  /** @param {unknown} level @returns {string} */
  function compatTone(level) {
    if (level === 'full') return 'success'
    if (level === 'unsupported') return 'danger'
    if (level === 'degraded' || level === 'unknown') return 'warn'
    return 'neutral'
  }

  /** One unavailable health answer rendered as a retryable error box. */
  function UnavailableBox(props) {
    const { t, data } = props
    const rawReason = hostText(data.reason)
    const rawHint = hostText(data.hint)
    const reason = rawReason.length > 0 ? rawReason : t('diagnostics.techUnavailable')
    const hint = rawHint.length > 0 ? rawHint : undefined
    return h(C.ErrorBox, {
      error: { code: t('common.unavailable'), message: reason, ...(hint === undefined ? {} : { hint }) },
      onRetry: props.onRetry,
      label: t('diagnostics.techUnavailable'),
    })
  }

  /** @param {string} code @param {string} fallback @param {Function} t @returns {string} */
  function originCodeLabel(code, fallback, t) {
    const key = mapKey(ORIGIN_CODE_KEYS, code)
    if (key !== undefined) return t(key)
    if (code.length > 0) return t('diagnostics.originsCodeFallback', { code })
    const safe = hostText(fallback)
    return safe.length > 0 ? safe : t('diagnostics.originsLayerUnknown')
  }

  /** @param {Record<string, any>} row @param {Function} t @returns {string} */
  function originVerdict(row, t) {
    const code = textOf(row.code)
    const key = mapKey(ORIGIN_CODE_KEYS, code)
    if (key !== undefined) return t(key)
    if (code.length > 0) return t('diagnostics.originsCodeFallback', { code })
    const verdict = hostText(row.verdict)
    return verdict.length > 0 ? verdict : EMPTY_VALUE
  }

  /** @param {Record<string, any>} row @param {Function} t @returns {string} */
  function originHint(row, t) {
    const code = textOf(row.code)
    const key = mapKey(ORIGIN_HINT_KEYS, code)
    if (key !== undefined) return t(key)
    return hostText(row.hint)
  }

  /** @param {unknown} layer @param {Function} t @returns {string} */
  function originLayerLabel(layer, t) {
    const value = textOf(layer)
    if (value === 'host') return t('diagnostics.originsLayerHost')
    if (value === 'plugin') return t('diagnostics.originsLayerPlugin')
    if (value === 'none') return t('diagnostics.originsLayerNone')
    const safe = hostText(value)
    return safe.length > 0 ? safe : EMPTY_VALUE
  }

  /** Source line shared by sub-views that report where their answer came from. */
  function SourceLine(props) {
    const source = hostText(props.source)
    if (source.length === 0) return null
    return h(
      'div',
      { className: 'acc-muted', style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '11px', lineHeight: '18px', minWidth: 0 } },
      h('span', { style: { flex: '0 0 auto' } }, `${props.t('diagnostics.techSource')}:`),
      h(C.Mono, { text: source }),
    )
  }

  /** Plugins sub-view: counts, load-blocking anomalies and the inventory table. */
  function PluginsDetail(props) {
    const { t, data } = props
    const items = Array.isArray(data.items) ? data.items.filter((item) => isRecord(item)) : []
    const rows = items.map((item) => ({ ...item, readOnlyReason: hostText(item.readOnlyReason) || null }))
    const anomalies = Array.isArray(data.anomalies) ? data.anomalies.filter((item) => isRecord(item)) : []
    const shared = Array.isArray(data.shared) ? data.shared.filter((item) => isRecord(item)) : []
    const sharedTotal = typeof data.sharedTotal === 'number' && Number.isFinite(data.sharedTotal)
      ? data.sharedTotal
      : Array.isArray(data.shared) ? data.shared.length : null
    const readOnlyCount = typeof data.readOnlyCount === 'number' && Number.isFinite(data.readOnlyCount) ? data.readOnlyCount : null
    const limit = 20
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 14px', alignItems: 'center' } },
        h(Metric, { label: t('diagnostics.pluginsTotal'), value: ACC.fmt.num(items.length) }),
        h(Metric, { label: t('diagnostics.pluginsAnomalies'), value: ACC.fmt.num(anomalies.length) }),
        h(Metric, { label: t('diagnostics.pluginsShared'), value: sharedTotal === null ? EMPTY_VALUE : ACC.fmt.num(sharedTotal) }),
        h(Metric, { label: t('diagnostics.pluginsReadOnly'), value: readOnlyCount === null ? EMPTY_VALUE : ACC.fmt.num(readOnlyCount) }),
      ),
      h(SourceLine, { t, source: data.source }),
      shared.length === 0
        ? null
        : h(
            'div',
            { className: 'acc-row', style: { gap: '4px 8px', alignItems: 'center' } },
            h('span', { className: 'acc-muted', style: { fontSize: '11px', flex: '0 0 auto' } }, `${t('diagnostics.pluginsShared')}:`),
            shared.slice(0, 12).map((entry, index) => {
              const name = textOf(entry.moduleName)
              const count = typeof entry.count === 'number' && Number.isFinite(entry.count) ? entry.count : 0
              const ids = Array.isArray(entry.entryIds) ? entry.entryIds.map((id) => textOf(id)).filter((id) => id.length > 0).join(', ') : ''
              return h(C.Mono, { key: `shared-${index}`, text: `${name || EMPTY_VALUE} × ${count}`, title: ids.length > 0 ? ids : undefined })
            }),
            shared.length > 12
              ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.truncated', { shown: 12, total: shared.length }))
              : null,
          ),
      h('div', { className: 'acc-section-title' }, t('diagnostics.pluginsAnomalyList')),
      anomalies.length === 0
        ? h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.pluginsNoAnomalies'))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            anomalies.slice(0, limit).map((anomaly, index) => {
              const kind = textOf(anomaly.kind)
              const kindKey = mapKey(ANOMALY_KIND_KEYS, kind)
              return h(
                'div',
                { key: `anomaly-${index}`, style: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 } },
                h(C.Badge, { tone: 'warn' }, kindKey === undefined ? t('diagnostics.anomaly.unknown') : t(kindKey)),
                h(
                  'span',
                  { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--acc-fg)', minWidth: 0, wordBreak: 'break-word' } },
                  hostText(anomaly.detail) || EMPTY_VALUE,
                ),
              )
            }),
            anomalies.length > limit
              ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.truncated', { shown: limit, total: anomalies.length }))
              : null,
          ),
      h('div', { className: 'acc-section-title' }, t('diagnostics.pluginsInventory')),
      h(C.Table, {
        columns: [
          { key: 'entryId', label: t('diagnostics.pluginsColEntry'), truncate: true },
          { key: 'moduleName', label: t('diagnostics.pluginsColModule'), truncate: true },
          { key: 'patchId', label: t('diagnostics.pluginsColPatch'), truncate: true },
          { key: 'readOnlyReason', label: t('diagnostics.pluginsColReadOnly'), truncate: true },
        ],
        rows,
        empty: h('div', { className: 'acc-muted', style: { fontSize: '12px' } }, t('diagnostics.pluginsEmpty')),
      }),
    )
  }

  /** Settings sub-view: metadata only; secret values never leave the host. */
  function SettingsDetail(props) {
    const { t, data } = props
    const namespaces = Array.isArray(data.namespaces) ? data.namespaces.filter((item) => isRecord(item)) : []
    const own = isRecord(data.own) ? data.own : {}
    const redactionVerified = data.redactionVerified === true
    const ownNs = textOf(own.ns)
    const rawNote = textOf(data.note)
    const fallbackNote = t('diagnostics.settingsNote')
    const note = rawNote.length > 0 ? ACC.l10n.hostOr('diagnostics.settingsNote', rawNote, fallbackNote) : fallbackNote
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 12px', alignItems: 'center' } },
        h(Metric, { label: t('diagnostics.settingsNamespaces'), value: ACC.fmt.num(namespaces.length) }),
        h(
          C.Badge,
          {
            tone: redactionVerified ? 'success' : 'danger',
            title: t(redactionVerified ? 'diagnostics.settingsRedactionOkHint' : 'diagnostics.settingsRedactionFailHint'),
          },
          t(redactionVerified ? 'diagnostics.settingsRedactionOk' : 'diagnostics.settingsRedactionFail'),
        ),
        ownNs.length === 0
          ? null
          : h(
              'span',
              { className: 'acc-row', style: { gap: '5px', alignItems: 'center' } },
              h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${t('diagnostics.settingsOwn')}:`),
              h(C.Mono, { text: ownNs }),
              h(
                C.Badge,
                { tone: own.declared === true ? 'success' : own.declared === false ? 'warn' : 'neutral' },
                own.declared === true ? t('diagnostics.settingsDeclared') : own.declared === false ? t('diagnostics.settingsNotDeclared') : EMPTY_VALUE,
              ),
              h(
                C.Badge,
                { tone: own.enabled === true ? 'success' : own.enabled === false ? 'warn' : 'neutral' },
                own.enabled === true ? t('diagnostics.settingsEnabled') : own.enabled === false ? t('diagnostics.settingsDisabled') : EMPTY_VALUE,
              ),
            ),
      ),
      h(C.Table, {
        columns: [
          { key: 'ns', label: t('diagnostics.settingsColNs'), truncate: true },
          { key: 'revision', label: t('diagnostics.settingsColRevision'), align: 'right' },
          {
            key: 'autoGenerate',
            label: t('diagnostics.settingsColAutoGenerate'),
            render: (row) => h(C.Badge, { tone: row.autoGenerate === true ? 'info' : 'neutral' }, row.autoGenerate === true ? t('diagnostics.yes') : t('diagnostics.no')),
          },
          {
            key: 'secretKeys',
            label: t('diagnostics.settingsColSecretKeys'),
            render: (row) => {
              const keys = Array.isArray(row.secretKeys)
                ? row.secretKeys.map((entry) => textOf(entry)).filter((entry) => entry.length > 0)
                : []
              if (keys.length === 0) return h('span', { className: 'acc-muted' }, EMPTY_VALUE)
              const joined = keys.join(', ')
              return h(
                'span',
                {
                  className: 'acc-mono',
                  title: joined,
                  style: {
                    display: 'inline-block',
                    maxWidth: '240px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    verticalAlign: 'bottom',
                    fontSize: '11px',
                  },
                },
                t('diagnostics.settingsSecretKeysValue', { count: keys.length, keys: joined }),
              )
            },
          },
        ],
        rows: namespaces,
        empty: h('div', { className: 'acc-muted', style: { fontSize: '12px' } }, t('diagnostics.settingsEmpty')),
      }),
      h('div', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px', wordBreak: 'break-word' } }, note),
    )
  }

  /** Sections sub-view: duplicate-id conflicts first, then the scan inventory. */
  function SectionsDetail(props) {
    const { t, data } = props
    const sections = Array.isArray(data.sections) ? data.sections.filter((item) => isRecord(item)) : []
    const conflicts = Array.isArray(data.conflicts) ? data.conflicts.filter((item) => isRecord(item)) : []
    const scanned = isRecord(data.scanned) ? data.scanned : null
    const packages = scanned !== null && typeof scanned.packages === 'number' && Number.isFinite(scanned.packages) ? scanned.packages : null
    const files = scanned !== null && typeof scanned.files === 'number' && Number.isFinite(scanned.files) ? scanned.files : null
    const rawNote = textOf(data.note)
    const fallbackNote = t('diagnostics.sectionsNote')
    const note = rawNote.length > 0 ? ACC.l10n.hostOr('diagnostics.sectionsNote', rawNote, fallbackNote) : fallbackNote
    const limit = 20
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 14px', alignItems: 'center' } },
        h(Metric, { label: t('diagnostics.sectionsCount'), value: ACC.fmt.num(sections.length) }),
        h(Metric, { label: t('diagnostics.sectionsConflicts'), value: ACC.fmt.num(conflicts.length) }),
        packages === null && files === null
          ? null
          : h(
              'span',
              { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px' } },
              t('diagnostics.sectionsScanned', {
                packages: packages === null ? EMPTY_VALUE : ACC.fmt.num(packages),
                files: files === null ? EMPTY_VALUE : ACC.fmt.num(files),
              }),
            ),
      ),
      h('div', { className: 'acc-section-title' }, t('diagnostics.sectionsConflictsTitle')),
      conflicts.length === 0
        ? h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.sectionsNoConflicts'))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            conflicts.slice(0, limit).map((conflict, index) => {
              const kind = textOf(conflict.kind)
              const kindKey = mapKey(CONFLICT_KIND_KEYS, kind)
              const id = textOf(conflict.id)
              const owners = Array.isArray(conflict.owners)
                ? conflict.owners.map((owner) => textOf(owner)).filter((owner) => owner.length > 0)
                : []
              let suggestion = hostText(conflict.suggestion)
              if (suggestion.length === 0 && kindKey !== undefined) suggestion = t(`${kindKey}.suggestion`)
              return h(
                C.Notice,
                { key: `conflict-${index}`, tone: 'warn' },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px' } },
                    h(C.Badge, { tone: 'warn' }, kindKey === undefined ? t('diagnostics.conflict.unknown') : t(kindKey)),
                    id.length > 0 ? h(C.Mono, { text: id }) : null,
                    owners.length > 0
                      ? h(
                          'span',
                          { style: { fontSize: '11px', color: 'var(--acc-fg-weak)' } },
                          `${t('diagnostics.conflictOwners')}: ${owners.join(', ')}`,
                        )
                      : null,
                  ),
                  suggestion.length > 0
                    ? h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--acc-fg-weak)', wordBreak: 'break-word' } }, suggestion)
                    : null,
                ),
              )
            }),
            conflicts.length > limit
              ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.truncated', { shown: limit, total: conflicts.length }))
              : null,
          ),
      h('div', { className: 'acc-section-title' }, t('diagnostics.sectionsListTitle')),
      h(C.Table, {
        columns: [
          { key: 'id', label: t('diagnostics.sectionsColId'), truncate: true },
          { key: 'owner', label: t('diagnostics.sectionsColOwner'), truncate: true },
          { key: 'file', label: t('diagnostics.sectionsColFile'), truncate: true },
        ],
        rows: sections,
        empty: h('div', { className: 'acc-muted', style: { fontSize: '12px' } }, t('diagnostics.sectionsEmpty')),
      }),
      h('div', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px', wordBreak: 'break-word' } }, note),
    )
  }

  /** Drift sub-view: declared-vs-running counts, drifts, notes and opt-in bundle scan. */
  function DriftDetail(props) {
    const { t, data, loading, onDeep } = props
    const checked = data.checked === true
    const drifts = Array.isArray(data.drifts) ? data.drifts.filter((item) => isRecord(item)) : []
    const notes = Array.isArray(data.notes) ? data.notes.map((note) => hostText(note)).filter((note) => note.length > 0) : []
    const rows = Array.isArray(data.rows) ? data.rows.length : typeof data.rows === 'number' && Number.isFinite(data.rows) ? data.rows : null
    const mounted = typeof data.mountedRows === 'number' && Number.isFinite(data.mountedRows) ? data.mountedRows : null
    const inProfile = typeof data.inProfileRows === 'number' && Number.isFinite(data.inProfileRows) ? data.inProfileRows : null
    const self = isRecord(data.self) ? data.self : null
    const bundlesChecked = data.bundlesChecked === true
    const limit = 20
    const driftList = drifts.length === 0
      ? null
      : h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          drifts.slice(0, limit).map((drift, index) => {
            const kind = textOf(drift.kind)
            const kindKey = mapKey(DRIFT_KIND_KEYS, kind)
            const id = textOf(drift.id)
            const detail = hostText(drift.detail)
            const suggestion = hostText(drift.suggestion) || hostText(drift.action)
            const tone = kind === 'startup-failed' ? 'danger' : 'warn'
            return h(
              C.Notice,
              { key: `drift-${index}`, tone },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                h(
                  'div',
                  { className: 'acc-row', style: { gap: '6px' } },
                  h(C.Badge, { tone }, kindKey === undefined ? t('diagnostics.driftKind.unknown') : t(kindKey)),
                  id.length > 0 ? h(C.Mono, { text: id }) : null,
                ),
                detail.length > 0 ? h('div', { style: { fontSize: '12px', lineHeight: '18px', wordBreak: 'break-word' } }, detail) : null,
                suggestion.length > 0
                  ? h(
                      'div',
                      { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '16px', wordBreak: 'break-word' } },
                      `${t('diagnostics.action')}: ${suggestion}`,
                    )
                  : null,
              ),
            )
          }),
          drifts.length > limit
            ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.truncated', { shown: limit, total: drifts.length }))
            : null,
        )
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 14px', alignItems: 'center' } },
        h(C.Badge, { tone: checked ? (drifts.length > 0 ? 'warn' : 'success') : 'warn' }, checked ? t('diagnostics.driftChecked') : t('diagnostics.techNotChecked')),
        h(Metric, { label: t('diagnostics.driftRows'), value: countText(rows) }),
        h(Metric, { label: t('diagnostics.driftMounted'), value: countText(mounted) }),
        inProfile === null ? null : h(Metric, { label: t('diagnostics.driftInProfile'), value: ACC.fmt.num(inProfile) }),
        h(Metric, { label: t('diagnostics.driftCount'), value: checked ? ACC.fmt.num(drifts.length) : EMPTY_VALUE }),
        bundlesChecked ? h(C.Badge, { tone: 'success' }, t('diagnostics.driftBundlesChecked')) : null,
      ),
      self === null
        ? null
        : h(
            'div',
            { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px', wordBreak: 'break-word' } },
            `${t('diagnostics.driftSelf')}: ${textOf(self.entryId) || EMPTY_VALUE}${textOf(self.profileId) && self.profileId !== self.entryId ? ` → ${textOf(self.profileId)}` : ''} · ${t('diagnostics.driftSelfEnabled')}: ${self.enabled === true ? t('diagnostics.yes') : self.enabled === false ? t('diagnostics.no') : EMPTY_VALUE} · ${hostText(self.fiberPhase) || EMPTY_VALUE}`,
          ),
      checked
        ? drifts.length === 0
          ? h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.driftEmpty'))
          : driftList
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.driftNotCheckedExplain')),
            driftList,
          ),
      !bundlesChecked
        ? h(
            'div',
            { className: 'acc-row', style: { gap: '8px', alignItems: 'center' } },
            h(
              C.Btn,
              { tone: 'ghost', disabled: loading === true, onClick: onDeep, title: t('diagnostics.driftCheckBundlesHint') },
              loading === true ? t('diagnostics.driftCheckingBundles') : t('diagnostics.driftCheckBundles'),
            ),
            h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.driftCheckBundlesHint')),
          )
        : null,
      notes.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { className: 'acc-section-title' }, t('diagnostics.techNotes')),
            notes.map((note, index) => h('div', { key: `drift-note-${index}`, className: 'acc-muted', style: { fontSize: '11px', lineHeight: '16px', wordBreak: 'break-word' } }, note)),
          )
        : null,
      h(SourceLine, { t, source: data.source }),
    )
  }

  /** Compatibility sub-view: level/version/read-only plus every reason. */
  function CompatDetail(props) {
    const { t, data } = props
    const level = textOf(data.level)
    const version = textOf(data.version)
    const readOnly = data.readOnly
    const reasons = Array.isArray(data.reasons) ? data.reasons : []
    return h(
      'div',
      { style: STACK_STYLE },
      h(C.KeyValues, {
        items: [
          { label: t('diagnostics.compatLevel'), value: level.length > 0 ? h(C.Badge, { tone: compatTone(level), title: level }, compatLabel(level, t)) : EMPTY_VALUE },
          { label: t('diagnostics.compatVersion'), value: version.length > 0 ? h(C.Mono, { text: version }) : h('span', { className: 'acc-muted' }, t('common.unknown')) },
          {
            label: t('diagnostics.compatReadOnly'),
            value:
              readOnly === true
                ? h(C.Badge, { tone: 'warn' }, t('diagnostics.readOnlyYes'))
                : readOnly === false
                  ? h(C.Badge, { tone: 'success' }, t('diagnostics.readOnlyNo'))
                  : EMPTY_VALUE,
          },
        ],
      }),
      h(SourceLine, { t, source: data.source }),
      h('div', { className: 'acc-section-title' }, t('diagnostics.compatReasons')),
      reasons.length === 0
        ? h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.compatReasonsNone'))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            reasons.map((reason, index) => {
              if (reason === null || reason === undefined) return null
              if (typeof reason === 'string') {
                const plain = hostText(reason)
                return plain.length === 0
                  ? null
                  : h('div', { key: `reason-${index}`, style: { fontSize: '12px', lineHeight: '18px', wordBreak: 'break-word' } }, plain)
              }
              if (!isRecord(reason)) {
                const plain = hostText(stringifySafe(reason))
                return plain.length === 0
                  ? null
                  : h('div', { key: `reason-${index}`, style: { fontSize: '12px', lineHeight: '18px', wordBreak: 'break-word' } }, plain)
              }
              const severity = reason.severity === 'error' || reason.severity === 'warn' ? reason.severity : 'info'
              const tone = severity === 'error' ? 'danger' : severity === 'warn' ? 'warn' : 'neutral'
              const code = textOf(reason.code)
              let detail = ''
              for (const candidate of [reason.text, reason.message, reason.detail, reason.explanation]) {
                detail = hostText(candidate)
                if (detail.length > 0) break
              }
              const fallback = code.length === 0 && detail.length === 0 ? hostText(stringifySafe(reason)) : ''
              if (code.length === 0 && detail.length === 0 && fallback.length === 0) return null
              return h(
                'div',
                { key: `reason-${index}`, style: { display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
                h(C.Badge, { tone }, t(`diagnostics.severity.${severity}`)),
                code.length > 0 ? h(C.Mono, { text: code }) : null,
                detail.length > 0
                  ? h('span', { style: { fontSize: '12px', lineHeight: '18px', minWidth: 0, wordBreak: 'break-word' } }, detail)
                  : fallback.length > 0
                    ? h('span', { style: { fontSize: '12px', lineHeight: '18px', minWidth: 0, wordBreak: 'break-word' } }, fallback)
                    : null,
              )
            }),
          ),
    )
  }

  /** Origins sub-view: allow-list, listener, counts, opt-in probe results and recent decisions. */
  function OriginsDetail(props) {
    const { t, data, loading, onProbe } = props
    const configured = Array.isArray(data.configured) ? data.configured.filter((item) => isRecord(item)) : []
    const recent = Array.isArray(data.recent) ? data.recent.filter((item) => isRecord(item)) : []
    const probes = Array.isArray(data.probes) ? data.probes.filter((item) => isRecord(item)) : []
    const counts = isRecord(data.counts) ? data.counts : {}
    const notes = Array.isArray(data.notes) ? data.notes.map((note) => hostText(note)).filter((note) => note.length > 0) : []
    const listener = isRecord(data.listener) ? data.listener : null
    const advertisedUrl = textOf(data.advertisedUrl)
    const enforcement = textOf(data.enforcement)
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 12px', alignItems: 'center' } },
        h(
          C.Badge,
          { tone: enforcement === 'host-connection' ? 'info' : 'neutral' },
          t(enforcement === 'host-connection' ? 'diagnostics.originsEnforcementHost' : 'diagnostics.originsEnforcementHostOnly'),
        ),
        h(Metric, { label: t('diagnostics.originsCountsTotal'), value: countText(counts.total) }),
        h(Metric, { label: t('diagnostics.originsCounts403'), value: countText(counts.rejected403) }),
        h(Metric, { label: t('diagnostics.originsCounts401'), value: countText(counts.unauthorized401) }),
        h(Metric, { label: t('diagnostics.originsCountsAllowed'), value: countText(counts.allowed) }),
        h(
          C.Btn,
          { tone: 'ghost', disabled: loading === true || typeof onProbe !== 'function', onClick: onProbe, title: t('diagnostics.originsTestHint') },
          loading === true ? t('diagnostics.originsProbing') : t('diagnostics.originsTest'),
        ),
      ),
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 12px', alignItems: 'center' } },
        listener === null
          ? null
          : h(
              'span',
              { className: 'acc-row', style: { gap: '5px', alignItems: 'center' } },
              h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${t('diagnostics.originsListener')}:`),
              h(C.Mono, { text: `${textOf(listener.host) || EMPTY_VALUE}:${textOf(listener.protocol) || EMPTY_VALUE}` }),
            ),
        h(
          'span',
          { className: 'acc-row', style: { gap: '5px', alignItems: 'center' } },
          h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${t('diagnostics.originsAdvertised')}:`),
          advertisedUrl.length > 0
            ? h(C.Mono, { text: advertisedUrl })
            : h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.originsNoAdvertised')),
        ),
      ),
      h(
        'div',
        { className: 'acc-row', style: { gap: '4px 8px', alignItems: 'center' } },
        h('span', { className: 'acc-muted', style: { fontSize: '11px', flex: '0 0 auto' } }, `${t('diagnostics.originsConfigured')}:`),
        configured.length === 0
          ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.originsConfiguredEmpty'))
          : configured.map((entry, index) => {
              const origin = textOf(entry.origin)
              const authority = [textOf(entry.scheme), textOf(entry.authority)].filter((part) => part.length > 0).join(' · ')
              return h(C.Mono, { key: `origin-${index}`, text: origin.length > 0 ? origin : EMPTY_VALUE, title: authority.length > 0 ? authority : undefined })
            }),
      ),
      probes.length === 0
        ? null
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-section-title' }, t('diagnostics.originsProbesTitle')),
            h(C.Table, {
              columns: [
                { key: 'host', label: t('diagnostics.originsColHost'), truncate: true },
                { key: 'origin', label: t('diagnostics.originsColOrigin'), truncate: true },
                {
                  key: 'hostLayer',
                  label: t('diagnostics.originsProbeHostLayer'),
                  render: (row) => {
                    const layer = isRecord(row.hostLayer) ? row.hostLayer : {}
                    const verdict = textOf(layer.verdict)
                    const detail = hostText(layer.detail)
                    const tone = verdict === 'trusted' ? 'success' : verdict === 'untrusted' ? 'danger' : 'warn'
                    const label = verdict === 'trusted'
                      ? t('diagnostics.originsLayerTrusted')
                      : verdict === 'untrusted'
                        ? t('diagnostics.originsLayerUntrusted')
                        : t('diagnostics.originsLayerUnknown')
                    return h(C.Badge, { tone, title: detail || undefined }, label)
                  },
                },
                {
                  key: 'pluginLayer',
                  label: t('diagnostics.originsProbePluginLayer'),
                  render: (row) => {
                    const layer = isRecord(row.pluginLayer) ? row.pluginLayer : {}
                    const code = textOf(layer.code)
                    const hint = originHint(layer, t)
                    return h(
                      C.Badge,
                      { tone: layer.accepted === true ? 'success' : 'danger', title: hint || undefined },
                      originCodeLabel(code, hostText(layer.verdict), t),
                    )
                  },
                },
                {
                  key: 'detail',
                  label: t('diagnostics.originsProbeDetail'),
                  render: (row) => {
                    const hostLayer = isRecord(row.hostLayer) ? row.hostLayer : {}
                    const pluginLayer = isRecord(row.pluginLayer) ? row.pluginLayer : {}
                    const detail = hostText(hostLayer.detail) || originHint(pluginLayer, t)
                    return h('span', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '16px', wordBreak: 'break-word' } }, detail || EMPTY_VALUE)
                  },
                },
              ],
              rows: probes,
            }),
          ),
      h('div', { className: 'acc-section-title' }, t('diagnostics.originsRecentTitle')),
      recent.length === 0
        ? h('div', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('diagnostics.originsNoRecent'))
        : h(C.Table, {
            columns: [
              {
                key: 'at',
                label: t('diagnostics.originsColTime'),
                render: (row) => h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, row.at ? ACC.l10n.relTime(row.at, t) : EMPTY_VALUE),
              },
              {
                key: 'request',
                label: t('diagnostics.originsColRequest'),
                render: (row) => h(C.Mono, { text: `${textOf(row.method)} ${textOf(row.path)}`.trim() || EMPTY_VALUE }),
              },
              {
                key: 'status',
                label: t('diagnostics.originsColStatus'),
                render: (row) =>
                  h(
                    C.Badge,
                    { tone: row.status === null || row.status === undefined ? 'success' : row.status === 403 ? 'danger' : 'warn' },
                    row.status === null || row.status === undefined ? t('diagnostics.originsStatusOk') : String(row.status),
                  ),
              },
              {
                key: 'layer',
                label: t('diagnostics.originsColLayer'),
                render: (row) => h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, originLayerLabel(row.layer, t)),
              },
              {
                key: 'code',
                label: t('diagnostics.originsColCode'),
                render: (row) => (textOf(row.code).length > 0 ? h(C.Mono, { text: textOf(row.code) }) : h('span', { className: 'acc-muted' }, EMPTY_VALUE)),
              },
              {
                key: 'verdict',
                label: t('diagnostics.originsColVerdict'),
                render: (row) => h('span', { title: originHint(row, t) || undefined, style: { fontSize: '12px', lineHeight: '18px' } }, originVerdict(row, t)),
              },
              { key: 'host', label: t('diagnostics.originsColHost'), truncate: true },
              { key: 'origin', label: t('diagnostics.originsColOrigin'), truncate: true },
            ],
            rows: recent,
          }),
      notes.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { className: 'acc-section-title' }, t('diagnostics.techNotes')),
            notes.map((note, index) => h('div', { key: `origins-note-${index}`, className: 'acc-muted', style: { fontSize: '11px', lineHeight: '16px', wordBreak: 'break-word' } }, note)),
          )
        : null,
    )
  }

  /** Dispatch one ready sub-view record to its renderer. */
  function TechSubBody(props) {
    const { t, tab, data, loading } = props
    if (tab === 'plugins') return h(PluginsDetail, { t, data })
    if (tab === 'settings') return h(SettingsDetail, { t, data })
    if (tab === 'sections') return h(SectionsDetail, { t, data })
    if (tab === 'drift') return h(DriftDetail, { t, data, loading, onDeep: props.onDeep })
    if (tab === 'compat') return h(CompatDetail, { t, data })
    if (tab === 'origins') return h(OriginsDetail, { t, data, loading, onProbe: props.onProbe })
    return null
  }

  /** One on-demand sub-view with its own loading, error and retry state. */
  function TechSubPanel(props) {
    const { t, tab, state } = props
    if (state === undefined || state.status === 'idle' || state.status === 'loading') {
      if (state !== undefined && state.status === 'loading' && state.data !== undefined) {
        const retained = isRecord(state.data) ? state.data : {}
        if (retained.available === false && (tab !== 'drift' || textOf(retained.reason).length > 0 || textOf(retained.hint).length > 0)) {
          return h(UnavailableBox, { t, data: retained, onRetry: props.onRetry })
        }
        return h(TechSubBody, { t, tab, data: retained, loading: true, onDeep: props.onDeep, onProbe: props.onProbe })
      }
      return h(C.Loading, { label: t('diagnostics.techLoading') })
    }
    if (state.status === 'error') {
      return h(C.ErrorBox, { error: state.error, onRetry: props.onRetry, label: t('diagnostics.techFailed') })
    }
    const data = isRecord(state.data) ? state.data : {}
    if (data.available === false && (tab !== 'drift' || textOf(data.reason).length > 0 || textOf(data.hint).length > 0)) {
      return h(UnavailableBox, { t, data, onRetry: props.onRetry })
    }
    return h(TechSubBody, { t, tab, data, loading: false, onDeep: props.onDeep, onProbe: props.onProbe })
  }

  /** Body of the technical details disclosure: summary aggregates plus sub-view tabs. */
  function TechDetailsBody(props) {
    const { t } = props
    const tabRefs = ACC.useRef({})
    const selectByIndex = (index, focus) => {
      const key = TECH_TABS[index]
      if (key === undefined) return
      props.onSelectTab(key)
      if (focus) {
        const node = tabRefs.current[key]
        if (node && typeof node.focus === 'function') node.focus()
      }
    }
    const moveTab = (delta) => {
      const current = TECH_TABS.indexOf(props.tab)
      const base = current === -1 ? 0 : current
      selectByIndex((base + delta + TECH_TABS.length) % TECH_TABS.length, true)
    }
    if (props.state.status === 'idle' || props.state.status === 'loading') {
      return h(C.Loading, { label: t('diagnostics.techLoading') })
    }
    if (props.state.status === 'error') {
      return h(C.ErrorBox, { error: props.state.error, onRetry: props.onRetry, label: t('diagnostics.techFailed') })
    }
    const data = isRecord(props.state.data) ? props.state.data : {}
    if (data.available === false) {
      return h(UnavailableBox, { t, data, onRetry: props.onRetry })
    }
    const plugins = isRecord(data.plugins) ? data.plugins : {}
    const settings = isRecord(data.settings) ? data.settings : {}
    const sections = isRecord(data.sections) ? data.sections : {}
    const drift = isRecord(data.drift) ? data.drift : {}
    const compat = isRecord(data.compat) ? data.compat : {}
    const compatLevel = typeof compat.level === 'string' && compat.level.length > 0 ? compat.level : null
    const readOnly = typeof compat.readOnly === 'boolean' ? compat.readOnly : null
    const compatValue =
      compatLevel === null && readOnly === null
        ? EMPTY_VALUE
        : h(
            'span',
            { className: 'acc-row', style: { gap: '6px' } },
            compatLevel === null ? null : h(C.Badge, { tone: compatTone(compatLevel), title: compatLevel }, compatLabel(compatLevel, t)),
            readOnly === null
              ? compatLevel === null
                ? null
                : h('span', { className: 'acc-muted' }, EMPTY_VALUE)
              : h(C.Badge, { tone: readOnly ? 'warn' : 'success' }, readOnly ? t('diagnostics.readOnlyYes') : t('diagnostics.readOnlyNo')),
          )
    const driftChecked = drift.checked === true
    const fields = [
      plugins.total,
      plugins.anomalies,
      plugins.shared,
      sections.count,
      sections.conflicts,
      settings.namespaces,
      driftChecked ? drift.count : null,
      drift.mounted,
      compatLevel,
      readOnly,
    ]
    const partial = fields.some((value) => value === null || value === undefined)
    const subview =
      props.tab === 'overview'
        ? null
        : h(TechSubPanel, {
            t,
            tab: props.tab,
            state: props.subStates[props.tab],
            onRetry: () => props.onRetrySub(props.tab),
            onDeep: props.onDeep,
            onProbe: props.onProbe,
          })
    return h(
      'div',
      { style: STACK_STYLE },
      partial ? h(C.Notice, { tone: 'info' }, t('diagnostics.techPartial')) : null,
      h(C.KeyValues, {
        items: [
          { label: t('diagnostics.techPlugins'), value: ratioText(plugins.anomalies, plugins.total) },
          { label: t('diagnostics.techShared'), value: ACC.fmt.num(plugins.shared) },
          { label: t('diagnostics.techSections'), value: ratioText(sections.conflicts, sections.count) },
          { label: t('diagnostics.techNamespaces'), value: ACC.fmt.num(settings.namespaces) },
          { label: t('diagnostics.techDrift'), value: driftChecked ? ratioText(drift.count, drift.mounted) : t('diagnostics.techNotChecked') },
          { label: t('diagnostics.techCompat'), value: compatValue },
        ],
      }),
      h(
        'div',
        { className: 'acc-tabs', role: 'tablist', 'aria-label': t('diagnostics.techTabsAria'), 'aria-orientation': 'horizontal' },
        TECH_TABS.map((key) =>
          h(
            'button',
            {
              key,
              ref: (node) => { tabRefs.current[key] = node },
              type: 'button',
              role: 'tab',
              id: `acc-diagnostics-tech-tab-${key}`,
              'aria-selected': props.tab === key,
              'aria-controls': `acc-diagnostics-tech-panel-${key}`,
              tabIndex: props.tab === key ? 0 : -1,
              className: `acc-tab${props.tab === key ? ' is-active' : ''}`,
              onClick: () => props.onSelectTab(key),
              onKeyDown: (event) => {
                if (event.key === 'ArrowRight') { event.preventDefault(); moveTab(1) }
                else if (event.key === 'ArrowLeft') { event.preventDefault(); moveTab(-1) }
                else if (event.key === 'Home') { event.preventDefault(); selectByIndex(0, true) }
                else if (event.key === 'End') { event.preventDefault(); selectByIndex(TECH_TABS.length - 1, true) }
              },
            },
            t(`diagnostics.techTab.${key}`),
          ),
        ),
      ),
      h(
        'div',
        {
          role: 'tabpanel',
          id: `acc-diagnostics-tech-panel-${props.tab}`,
          'aria-labelledby': `acc-diagnostics-tech-tab-${props.tab}`,
          tabIndex: 0,
          style: { minWidth: 0 },
        },
        subview,
      ),
    )
  }

  /**
   * Technical details disclosure. Collapsed until the viewer asks for it;
   * `health.summary` runs on first open (never on page mount) and each detail
   * sub-view fetches its own RPC only when selected. Closing/reopening or a new
   * diagnostics run clears the cached answers so they can be re-requested.
   */
  function TechDetails(props) {
    const { t } = props
    const reloadKey = props.reloadKey === undefined ? null : props.reloadKey
    const [open, setOpen] = ACC.useState(false)
    const [summary, setSummary] = ACC.useState({ status: 'idle' })
    const [tab, setTab] = ACC.useState('overview')
    const [subs, setSubs] = ACC.useState({})
    const controllers = ACC.useRef({ summary: null, subs: {} })
    const lastReload = ACC.useRef(reloadKey)

    const abortAll = () => {
      const active = controllers.current
      if (!isRecord(active)) return
      if (active.summary) {
        active.summary.abort()
        active.summary = null
      }
      if (!isRecord(active.subs)) {
        active.subs = {}
        return
      }
      for (const key of Object.keys(active.subs)) {
        const controller = active.subs[key]
        if (controller) controller.abort()
      }
      active.subs = {}
    }

    const loadSummary = () => {
      const active = controllers.current
      if (!isRecord(active)) return
      if (active.summary) active.summary.abort()
      const controller = new AbortController()
      active.summary = controller
      setSummary({ status: 'loading' })
      ACC.api('health.summary', {}, { signal: controller.signal }).then(
        (data) => {
          if (controller.signal.aborted) return
          if (active.summary === controller) active.summary = null
          setSummary({ status: 'ready', data })
        },
        (error) => {
          if (controller.signal.aborted || (error && error.name === 'AbortError')) return
          if (active.summary === controller) active.summary = null
          setSummary({ status: 'error', error })
        },
      )
    }

    const loadSub = (key, params) => {
      const method = mapKey(TECH_METHODS, key)
      if (method === undefined) return
      const active = controllers.current
      if (!isRecord(active) || !isRecord(active.subs)) return
      const previous = active.subs[key]
      if (previous) previous.abort()
      const controller = new AbortController()
      active.subs[key] = controller
      setSubs((current) => {
        const prior = current[key]
        return {
          ...current,
          [key]: prior !== undefined && prior.data !== undefined ? { status: 'loading', data: prior.data } : { status: 'loading' },
        }
      })
      ACC.api(method, params || {}, { signal: controller.signal }).then(
        (data) => {
          if (controller.signal.aborted) return
          if (active.subs[key] === controller) delete active.subs[key]
          setSubs((current) => ({ ...current, [key]: { status: 'ready', data } }))
        },
        (error) => {
          if (controller.signal.aborted || (error && error.name === 'AbortError')) return
          if (active.subs[key] === controller) delete active.subs[key]
          setSubs((current) => ({ ...current, [key]: { status: 'error', error } }))
        },
      )
    }

    const selectTab = (key) => {
      setTab(key)
      if (key === 'overview') return
      const active = controllers.current
      if (!isRecord(active) || !isRecord(active.subs)) return
      if (active.subs[key]) return
      const current = subs[key]
      if (current === undefined || current.status === 'idle') loadSub(key, {})
    }

    const checkBundles = () => loadSub('drift', { includeBundles: true })

    const probeOrigins = () => {
      let host = ''
      let origin = ''
      try {
        if (typeof window !== 'undefined' && window.location) {
          host = String(window.location.host || '')
          origin = String(window.location.origin || '')
        }
      } catch {
        host = ''
        origin = ''
      }
      if (host.length === 0) return
      loadSub('origins', { probe: [{ host, origin }] })
    }

    const toggle = () => {
      if (open) {
        abortAll()
        setOpen(false)
        setSummary({ status: 'idle' })
        setSubs({})
        setTab('overview')
        return
      }
      setOpen(true)
    }

    ACC.useEffect(() => {
      if (!open || summary.status !== 'idle') return undefined
      loadSummary()
      return undefined
    }, [open, summary.status])

    ACC.useEffect(() => {
      if (lastReload.current === reloadKey) return undefined
      lastReload.current = reloadKey
      abortAll()
      setSummary({ status: 'idle' })
      setSubs({})
      setTab('overview')
      return undefined
    }, [reloadKey])

    ACC.useEffect(() => () => {
      abortAll()
    }, [])

    return h(
      C.Disclosure,
      {
        open,
        label: t('diagnostics.techDetails'),
        hint: t('diagnostics.techHint'),
        onToggle: toggle,
      },
      h(TechDetailsBody, {
        t,
        state: summary,
        onRetry: loadSummary,
        tab,
        subStates: subs,
        onSelectTab: selectTab,
        onRetrySub: (key) => loadSub(key, {}),
        onDeep: checkBundles,
        onProbe: probeOrigins,
      }),
    )
  }

  /** Export result dialog: keeps the payload, offers download + copy with feedback. */
  function ExportDialog(props) {
    const { t, exported, onClose } = props
    const [downloaded, setDownloaded] = ACC.useState('idle')
    const download = useDownload()
    ACC.useEffect(() => {
      if (downloaded === 'idle') return undefined
      const timer = setTimeout(() => {
        setDownloaded('idle')
      }, 2200)
      return () => clearTimeout(timer)
    }, [downloaded])
    return h(
      C.Modal,
      { title: `${t('diagnostics.exportTitle')} · ${exported.filename}`, onClose, footer: null },
      h(
        'div',
        { style: STACK_STYLE },
        h(C.Notice, { tone: 'info' }, t('diagnostics.exportRedactionNote')),
        exported.text.length > 60000
          ? h('div', { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '18px' } }, t('diagnostics.exportPreviewClipped'))
          : null,
        h(C.Code, { text: clip(exported.text, 60000) }),
        h(
          'div',
          { className: 'acc-row' },
          h(
            C.Btn,
            {
              tone: 'primary',
              onClick: () => {
                download({
                  filename: exported.filename,
                  mime: exported.format === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8',
                  text: exported.text,
                })
                setDownloaded('done')
              },
            },
            downloaded === 'done' ? t('diagnostics.downloaded') : t('diagnostics.download'),
          ),
          h(CopyButton, { text: exported.text, t, label: t('diagnostics.copy'), title: t('diagnostics.copyReport') }),
          h('span', { className: 'acc-grow' }),
          h(C.Btn, { tone: 'ghost', onClick: onClose }, t('common.close')),
        ),
      ),
    )
  }

  /** Format chooser that opens from the single "Export report" button. */
  function ExportPicker(props) {
    const { t, exporting, onExport, onClose } = props
    return h(
      C.Modal,
      {
        title: t('diagnostics.exportTitle'),
        onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', onClick: onClose }, t('common.cancel')),
        ),
      },
      h(
        'div',
        { style: STACK_STYLE },
        h(C.Notice, { tone: 'info' }, t('diagnostics.exportRedactionNote')),
        h('div', { style: { fontSize: '12px' } }, t('diagnostics.exportChoose')),
        h(
          'div',
          { className: 'acc-row' },
          h(
            C.Btn,
            { tone: 'primary', disabled: exporting !== null, onClick: () => onExport('md') },
            exporting === 'md' ? t('diagnostics.exporting') : t('diagnostics.exportMd'),
          ),
          h(
            C.Btn,
            { disabled: exporting !== null, onClick: () => onExport('json') },
            exporting === 'json' ? t('diagnostics.exporting') : t('diagnostics.exportJson'),
          ),
        ),
      ),
    )
  }

  /**
   * The prompt panel: generated text stays editable, and the question line can
   * be re-aimed and regenerated without losing anything already copied.
   * @param {{ t: Function, prompt: any, question: string, onQuestion: Function, busy: boolean, onRegenerate: Function, onClose: Function }} props
   */
  function PromptPanel(props) {
    const { t, prompt } = props
    const [draft, setDraft] = ACC.useState(prompt.text)
    ACC.useEffect(() => setDraft(prompt.text), [prompt.text])
    const meta = [
      t('diagnostics.promptMeta', {
        kb: (prompt.bytes / 1024).toFixed(1),
        errors: String(prompt.items.error),
        warns: String(prompt.items.warn),
      }),
      prompt.redactions > 0 ? t('diagnostics.promptRedactions', { count: String(prompt.redactions) }) : null,
      prompt.truncated > 0 ? t('diagnostics.promptTruncated', { count: String(prompt.truncated) }) : null,
    ].filter(Boolean)
    return h(
      C.Card,
      {
        title: t('diagnostics.promptTitle'),
        subtitle: t('diagnostics.promptSubtitle'),
        actions: h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.close')),
      },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', alignItems: 'center' } },
          h('span', { id: 'acc-diagnostics-prompt-question', className: 'acc-muted', style: { flex: '0 0 auto' } }, t('diagnostics.promptQuestion')),
          h('input', {
            type: 'text',
            className: 'acc-input',
            value: props.question,
            placeholder: t('diagnostics.promptQuestionHint'),
            'aria-label': t('diagnostics.promptQuestion'),
            'aria-labelledby': 'acc-diagnostics-prompt-question',
            onChange: (event) => props.onQuestion(event.target.value),
            style: { flex: '1 1 260px', minWidth: 0 },
          }),
          h(C.Btn, { disabled: props.busy, onClick: props.onRegenerate }, props.busy ? t('diagnostics.promptGenerating') : t('diagnostics.promptRegenerate')),
        ),
        h('textarea', {
          className: 'acc-textarea',
          value: draft,
          onChange: (event) => setDraft(event.target.value),
          spellCheck: 'false',
          rows: 14,
          'aria-label': t('diagnostics.promptTitle'),
          style: { width: '100%', minHeight: '240px' },
        }),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
          h(CopyButton, { text: draft, t, label: t('diagnostics.promptCopy'), title: t('diagnostics.promptCopyHint') }),
          h('span', { className: 'acc-muted', 'aria-live': 'polite' }, meta.join(' · ')),
        ),
      ),
    )
  }

  /** Result of a safe fix: status summary plus before → after evidence excerpts. */
  function FixReportNotice(props) {
    const { report, t } = props
    const before = isRecord(report.before) ? report.before : {}
    const after = isRecord(report.after) ? report.after : {}
    const note = report.fixed === true
      ? t('diagnostics.fixApplied')
      : report.action === 'none'
        ? t('diagnostics.fixUnchanged')
        : t('diagnostics.fixNoChange')
    const beforeEvidence = clip(hostText(before.evidence) || EMPTY_VALUE, 200)
    const afterEvidence = clip(hostText(after.evidence) || EMPTY_VALUE, 200)
    return h(
      C.Notice,
      { tone: report.fixed === true ? 'success' : 'warn' },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('div', null, `${t('diagnostics.fixDone')}: ${t(`diagnostics.check.${report.id}`)}`),
        h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, note),
        h(
          'div',
          { className: 'acc-grid-2' },
          h(
            'div',
            null,
            h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.before')),
            h(StatusBadge, { status: before.status, t }),
            h('div', { className: 'acc-mono', style: { fontSize: '11px', wordBreak: 'break-word' } }, beforeEvidence),
          ),
          h(
            'div',
            null,
            h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.after')),
            h(StatusBadge, { status: after.status, t }),
            h('div', { className: 'acc-mono', style: { fontSize: '11px', wordBreak: 'break-word' } }, afterEvidence),
          ),
        ),
        report.recheckedAt
          ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, `${t('diagnostics.rechecked')}: ${ACC.l10n.dateTime(report.recheckedAt, t)}`)
          : null,
      ),
    )
  }

  /** @param {any} report @param {any[]} items */
  function statusCounts(report, items) {
    const counts = { ok: 0, warn: 0, error: 0, unknown: 0 }
    if (items.length > 0) {
      for (const item of items) {
        const status = item && item.status
        if (typeof status === 'string' && typeof counts[status] === 'number') counts[status] += 1
      }
      return counts
    }
    const summary = isRecord(report.summary) ? report.summary : {}
    for (const status of STATUSES) {
      if (typeof summary[status] === 'number' && Number.isFinite(summary[status])) counts[status] = summary[status]
    }
    return counts
  }

  /** @param {{ report: any, items: any[], t: Function, onFix: Function, fixing: string | null }} props */
  function DiagnosticsBody(props) {
    const { report, items, t, navigate } = props
    const summary = isRecord(report.summary) ? report.summary : {}
    const counts = statusCounts(report, items)
    const total = typeof summary.total === 'number' && Number.isFinite(summary.total) ? summary.total : items.length
    const problems = items
      .filter((item) => item && (item.status === 'error' || item.status === 'warn'))
      .sort((left, right) => (SEVERITY_RANK[left.status] ?? 9) - (SEVERITY_RANK[right.status] ?? 9))
    const normal = items.filter((item) => item && (item.status === 'ok' || item.status === 'unknown'))
    return h(
      'div',
      { style: STACK_STYLE },
      report.note ? h(C.Notice, { tone: 'info' }, t('diagnostics.noteBudgetUnknown')) : null,
      problems.length === 0
        ? null
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            problems.map((row) => h(ProblemCard, { key: row.id, row, t, navigate, onFix: props.onFix, fixing: props.fixing })),
          ),
      h(AllChecks, { items: normal, total, counts, t, navigate }),
      h(TechDetails, { t, reloadKey: props.reloadKey }),
    )
  }

  /** @param {{ t: Function, navigate?: Function }} props */
  function DiagnosticsPage(props) {
    const { t, navigate } = props
    // The explicit Recheck button must not reuse a cached pass.
    const forceRun = ACC.useRef(false)
    const state = ACC.useAsync((context) => {
      const refresh = forceRun.current
      forceRun.current = false
      return ACC.api('diagnostics.run', refresh ? { refresh: true } : {}, context)
    }, [])
    const [fixTarget, setFixTarget] = ACC.useState(null)
    const [fixing, setFixing] = ACC.useState(null)
    const [fixReport, setFixReport] = ACC.useState(null)
    const [fixError, setFixError] = ACC.useState(null)
    const [exportOpen, setExportOpen] = ACC.useState(false)
    const [exporting, setExporting] = ACC.useState(null)
    const [exported, setExported] = ACC.useState(null)
    const [exportError, setExportError] = ACC.useState(null)
    const [prompt, setPrompt] = ACC.useState(null)
    const [promptQuestion, setPromptQuestion] = ACC.useState('')
    const [promptBusy, setPromptBusy] = ACC.useState(false)
    const [promptError, setPromptError] = ACC.useState(null)
    // The server derives the question from the worst failing group; the field
    // stays empty until the operator types their own wording.
    const buildPrompt = ACC.useCallback(async (question) => {
      setPromptError(null)
      setPromptBusy(true)
      try {
        const params = question.length > 0 ? { question } : {}
        const result = await ACC.api('diagnostics.prompt', params)
        setPrompt(result)
      } catch (error) {
        setPromptError(error)
      } finally {
        setPromptBusy(false)
      }
    }, [])

    const fixingRef = ACC.useRef(false)
    const runFix = ACC.useCallback(async (id) => {
      if (fixingRef.current) return
      fixingRef.current = true
      setFixing(id)
      setFixError(null)
      setFixReport(null)
      try {
        const result = await ACC.api('diagnostics.fix', { id })
        setFixReport(result)
        state.reload()
      } catch (error) {
        setFixError(error)
      } finally {
        fixingRef.current = false
        setFixing(null)
        setFixTarget(null)
      }
    }, [state.reload])

    const runExport = ACC.useCallback(async (format) => {
      setExportError(null)
      setExporting(format)
      try {
        const result = await ACC.api('diagnostics.export', { format })
        const text = format === 'md' ? result.text : JSON.stringify(result.document, null, 2)
        setExported({ format, filename: result.filename, text })
        setExportOpen(false)
      } catch (error) {
        setExportError(error)
        setExportOpen(false)
      } finally {
        setExporting(null)
      }
    }, [])

    const hasReport = state.data !== undefined && state.data !== null
    if (state.status === 'loading' && !hasReport) return h(C.Loading, { label: t('diagnostics.running') })
    if (state.status === 'error' && !hasReport) {
      return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('diagnostics.failed') })
    }

    const report = isRecord(state.data) ? state.data : {}
    const items = Array.isArray(report.items) ? report.items : []
    const counts = statusCounts(report, items)
    const issueCount = counts.error + counts.warn
    const conclusionTone = counts.error > 0 ? 'danger' : counts.warn > 0 ? 'warn' : 'success'
    const conclusionText =
      issueCount === 0
        ? t('diagnostics.conclusionOk')
        : t('diagnostics.conclusionIssues', { count: issueCount, errors: counts.error, warns: counts.warn })
    const generatedText = report.generatedAt
      ? `${t('diagnostics.generatedAt')}: ${ACC.l10n.dateTime(report.generatedAt, t)}${report.cached === true ? ` · ${t('diagnostics.cached')}` : ''}`
      : t('diagnostics.fresh')
    const rerun = () => {
      forceRun.current = true
      state.reload()
    }
    const fixTitle = fixTarget === null ? '' : t(`diagnostics.check.${fixTarget}`)

    return h(
      'div',
      { style: PAGE_STYLE },
      state.status === 'error' && hasReport
        ? h(C.ErrorBox, { error: state.error, onRetry: rerun, label: t('diagnostics.failed') })
        : null,
      h(
        C.Card,
        null,
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'center', gap: '8px 12px' } },
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px' } },
            h(C.Badge, { tone: conclusionTone }, conclusionText),
            h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, generatedText),
          ),
          h(
            C.Toolbar,
            null,
            items.length === 0
              ? null
              : h(
                  C.Btn,
                  { tone: 'primary', onClick: rerun, disabled: state.status === 'loading' && hasReport },
                  state.status === 'loading' && hasReport ? t('diagnostics.running') : t('diagnostics.run'),
                ),
            h(C.Btn, { disabled: promptBusy, onClick: () => buildPrompt(promptQuestion) }, promptBusy ? t('diagnostics.promptGenerating') : t('diagnostics.promptOpen')),
            h(
              C.Btn,
              {
                disabled: exporting !== null,
                onClick: () => {
                  setExportError(null)
                  setExportOpen(true)
                },
              },
              t('diagnostics.exportReport'),
            ),
          ),
        ),
      ),
      exportError ? h(C.ErrorBox, { error: exportError, label: t('diagnostics.exportFailed') }) : null,
      fixError ? h(C.ErrorBox, { error: fixError, label: t('diagnostics.fixFailed') }) : null,
      fixReport ? h(FixReportNotice, { report: fixReport, t }) : null,
      promptError ? h(C.ErrorBox, { error: promptError, label: t('diagnostics.promptFailed') }) : null,
      prompt === null
        ? null
        : h(PromptPanel, {
            t,
            prompt,
            question: promptQuestion,
            onQuestion: setPromptQuestion,
            busy: promptBusy,
            onRegenerate: () => buildPrompt(promptQuestion),
            onClose: () => setPrompt(null),
          }),
      items.length === 0
        ? h(C.Empty, {
            title: t('diagnostics.empty'),
            hint: t('diagnostics.emptyHint'),
            action: h(
              C.Btn,
              { tone: 'primary', onClick: rerun, disabled: state.status === 'loading' && hasReport },
              state.status === 'loading' && hasReport ? t('diagnostics.running') : t('diagnostics.run'),
            ),
          })
        : h(DiagnosticsBody, {
            report,
            items,
            t,
            navigate,
            reloadKey: report.generatedAt ? `${report.generatedAt}:${report.cached === true ? 'c' : 'f'}` : '',
            onFix: (id) => setFixTarget(id),
            fixing,
          }),
      exported ? h(ExportDialog, { t, exported, onClose: () => setExported(null) }) : null,
      exportOpen ? h(ExportPicker, { t, exporting, onExport: runExport, onClose: () => setExportOpen(false) }) : null,
      fixTarget === null
        ? null
        : h(
            C.Modal,
            {
              title: t('diagnostics.fixTitle'),
              onClose: () => {
                if (fixing === null) setFixTarget(null)
              },
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', disabled: fixing !== null, onClick: () => { if (fixing === null) setFixTarget(null) } }, t('common.cancel')),
                h(
                  C.Btn,
                  {
                    tone: 'primary',
                    disabled: fixing !== null,
                    onClick: () => {
                      if (fixing === null) runFix(fixTarget)
                    },
                  },
                  fixing !== null ? t('diagnostics.fixing') : t('diagnostics.fixCta'),
                ),
              ),
            },
            h('p', { style: { margin: 0 } }, `${t('diagnostics.fixTarget')}: ${fixTitle}`),
            h(C.Notice, { tone: 'warn' }, t('diagnostics.fixConfirm')),
            h(C.Notice, { tone: 'info' }, t('diagnostics.fixScope')),
          ),
    )
  }

  ACC.registerPage({
    id: 'diagnostics',
    titleKey: 'nav.diagnostics',
    descriptionKey: 'nav.desc.diagnostics',
    order: 70,
    render: (props) => h(DiagnosticsPage, props),
  })
})()
