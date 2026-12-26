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
 *      health.summary lazily on first open and renders compact key/value rows.
 * Fix confirmation, export (Markdown/JSON) and the AI prompt panel keep their
 * existing flows. Host evidence stays verbatim in its own evidence block; the
 * main row never prints check ids or internal codes. */
(function diagnosticsPage() {
  const TONES = { ok: 'success', warn: 'warn', error: 'danger', unknown: 'neutral' }
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const EMPTY_VALUE = '—'
  const SEVERITY_RANK = { error: 0, warn: 1 }
  const STATUSES = ['ok', 'warn', 'error', 'unknown']

  /** @param {unknown} value @returns {boolean} */
  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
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
    return h(
      C.Btn,
      { tone: 'ghost', onClick: copy, title: props.title || label, ariaLabel: props.ariaLabel },
      label,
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
                      border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
                      borderRadius: '999px',
                      fontSize: '11px',
                      lineHeight: '16px',
                      maxWidth: '100%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  chip.key.length > 0 ? h('span', { style: { color: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))' } }, `${chip.key}=`) : null,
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
    const { row, t } = props
    const title = t(`diagnostics.check.${row.id}`)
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
      ),
      h(
        'div',
        { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '1.5' } },
        h('div', null, `${t('diagnostics.impact')}: ${t(`diagnostics.impact.${row.id}`)}`),
        h('div', null, `${t('diagnostics.action')}: ${t(`diagnostics.action.${row.id}`)}`),
      ),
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
    const { row, t } = props
    const [open, setOpen] = ACC.useState(false)
    const title = t(`diagnostics.check.${row.id}`)
    return h(
      'div',
      { style: { borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))' } },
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
            width: '100%',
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
      open
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '0 2px 8px 18px' } },
            h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '1.5' } },
              h('div', null, `${t('diagnostics.impact')}: ${t(`diagnostics.impact.${row.id}`)}`),
              h('div', null, `${t('diagnostics.action')}: ${t(`diagnostics.action.${row.id}`)}`),
            ),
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
    const { items, total, counts, t } = props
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
              h('div', { className: 'acc-muted', style: { fontSize: '11px', padding: '4px 2px' } }, t(`diagnostics.group.${group}`)),
              grouped.get(group).map((row) => h(CheckRow, { key: row.id, row, t })),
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

  /** Body of the technical details disclosure: loading, failure, or key/value rows. */
  function TechDetailsBody(props) {
    const { t } = props
    if (props.state.status === 'idle' || props.state.status === 'loading') {
      return h(C.Loading, { label: t('diagnostics.techLoading') })
    }
    if (props.state.status === 'error') {
      return h(C.ErrorBox, { error: props.state.error, onRetry: props.onRetry, label: t('diagnostics.techFailed') })
    }
    const data = isRecord(props.state.data) ? props.state.data : {}
    if (data.available === false) {
      const reason = typeof data.reason === 'string' && data.reason.trim().length > 0 ? data.reason : t('diagnostics.techUnavailable')
      const error = {
        code: t('common.unavailable'),
        message: reason,
        hint: typeof data.hint === 'string' && data.hint.trim().length > 0 ? data.hint : undefined,
      }
      return h(C.ErrorBox, { error, onRetry: props.onRetry, label: t('diagnostics.techUnavailable') })
    }
    const plugins = isRecord(data.plugins) ? data.plugins : {}
    const settings = isRecord(data.settings) ? data.settings : {}
    const sections = isRecord(data.sections) ? data.sections : {}
    const drift = isRecord(data.drift) ? data.drift : {}
    const compat = isRecord(data.compat) ? data.compat : {}
    const ratio = (left, right) => (left === null || left === undefined || right === null || right === undefined
      ? EMPTY_VALUE
      : `${ACC.fmt.num(left)} / ${ACC.fmt.num(right)}`)
    const compatLevel = typeof compat.level === 'string' && compat.level.length > 0 ? compat.level : null
    const readOnly = typeof compat.readOnly === 'boolean' ? compat.readOnly : null
    const compatValue =
      compatLevel === null && readOnly === null
        ? EMPTY_VALUE
        : h(
            'span',
            { className: 'acc-row', style: { gap: '6px' } },
            compatLevel === null ? null : h(C.Badge, { tone: compatTone(compatLevel) }, compatLabel(compatLevel, t)),
            readOnly === null
              ? compatLevel === null
                ? null
                : h('span', { className: 'acc-muted' }, EMPTY_VALUE)
              : h(C.Badge, { tone: readOnly ? 'warn' : 'success' }, readOnly ? t('diagnostics.readOnlyYes') : t('diagnostics.readOnlyNo')),
          )
    const fields = [
      plugins.total,
      plugins.anomalies,
      plugins.shared,
      sections.count,
      sections.conflicts,
      settings.namespaces,
      drift.checked === false ? null : drift.count,
      drift.mounted,
      compatLevel,
      readOnly,
    ]
    const partial = fields.some((value) => value === null || value === undefined)
    return h(
      'div',
      { style: STACK_STYLE },
      partial ? h(C.Notice, { tone: 'info' }, t('diagnostics.techPartial')) : null,
      h(C.KeyValues, {
        items: [
          { label: t('diagnostics.techPlugins'), value: ratio(plugins.anomalies, plugins.total) },
          { label: t('diagnostics.techShared'), value: ACC.fmt.num(plugins.shared) },
          { label: t('diagnostics.techSections'), value: ratio(sections.conflicts, sections.count) },
          { label: t('diagnostics.techNamespaces'), value: ACC.fmt.num(settings.namespaces) },
          { label: t('diagnostics.techDrift'), value: drift.checked === false ? t('diagnostics.techNotChecked') : ratio(drift.count, drift.mounted) },
          { label: t('diagnostics.techCompat'), value: compatValue },
        ],
      }),
    )
  }

  /**
   * Technical details disclosure. Collapsed until the viewer asks for it; the
   * health.summary probe runs once on first open (never on page mount) and the
   * in-flight request is aborted on unmount.
   */
  function TechDetails(props) {
    const { t } = props
    const [open, setOpen] = ACC.useState(false)
    const [state, setState] = ACC.useState({ status: 'idle' })
    const controllerRef = ACC.useRef(null)
    const load = ACC.useCallback(() => {
      const previous = controllerRef.current
      if (previous) previous.abort()
      const controller = new AbortController()
      controllerRef.current = controller
      setState({ status: 'loading' })
      ACC.api('health.summary', {}, { signal: controller.signal }).then(
        (data) => {
          if (controller.signal.aborted) return
          setState({ status: 'ready', data })
        },
        (error) => {
          if (controller.signal.aborted || (error && error.name === 'AbortError')) return
          setState({ status: 'error', error })
        },
      )
    }, [])
    ACC.useEffect(() => {
      if (!open || state.status !== 'idle') return undefined
      load()
      return undefined
    }, [open, state.status])
    ACC.useEffect(() => () => {
      const controller = controllerRef.current
      if (controller) controller.abort()
    }, [])
    return h(
      C.Disclosure,
      {
        open,
        label: t('diagnostics.techDetails'),
        hint: t('diagnostics.techHint'),
        onToggle: () => setOpen(!open),
      },
      h(TechDetailsBody, { t, state, onRetry: load }),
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
          h('span', { className: 'acc-muted', style: { flex: '0 0 auto' } }, t('diagnostics.promptQuestion')),
          h('input', {
            type: 'text',
            value: props.question,
            placeholder: t('diagnostics.promptQuestionHint'),
            onChange: (event) => props.onQuestion(event.target.value),
            style: {
              flex: '1 1 260px',
              minWidth: 0,
              padding: '4px 8px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
            },
          }),
          h(C.Btn, { disabled: props.busy, onClick: props.onRegenerate }, props.busy ? t('diagnostics.promptGenerating') : t('diagnostics.promptRegenerate')),
        ),
        h('textarea', {
          value: draft,
          onChange: (event) => setDraft(event.target.value),
          spellCheck: 'false',
          rows: 14,
          'aria-label': t('diagnostics.promptTitle'),
          style: {
            width: '100%',
            boxSizing: 'border-box',
            resize: 'vertical',
            padding: '10px 12px',
            borderRadius: 'var(--dsw-radius-sm, 8px)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))',
            background: 'var(--dsw-alias-bg-layer-2, transparent)',
            color: 'inherit',
            font: '12px/1.55 var(--ds-font-family-code, ui-monospace, monospace)',
          },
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
            h('div', { className: 'acc-mono', style: { fontSize: '11px', wordBreak: 'break-word' } }, clip(before.evidence, 200)),
          ),
          h(
            'div',
            null,
            h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.after')),
            h(StatusBadge, { status: after.status, t }),
            h('div', { className: 'acc-mono', style: { fontSize: '11px', wordBreak: 'break-word' } }, clip(after.evidence, 200)),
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
    const { report, items, t } = props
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
            problems.map((row) => h(ProblemCard, { key: row.id, row, t, onFix: props.onFix, fixing: props.fixing })),
          ),
      h(AllChecks, { items: normal, total, counts, t }),
      h(TechDetails, { t }),
    )
  }

  /** @param {{ t: Function }} props */
  function DiagnosticsPage(props) {
    const { t } = props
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
      state.status === 'loading' && hasReport
        ? h(C.Notice, { tone: 'info' }, t('diagnostics.running'))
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
            h(C.Btn, { tone: 'primary', onClick: rerun, disabled: state.status === 'loading' && hasReport }, state.status === 'loading' && hasReport ? t('diagnostics.running') : t('diagnostics.run')),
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
            action: h(C.Btn, { tone: 'primary', onClick: rerun }, t('diagnostics.run')),
          })
        : h(DiagnosticsBody, {
            report,
            items,
            t,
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
