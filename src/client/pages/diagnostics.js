/* Diagnostics page — grouped, collapsible check report.
 *
 * Shape of the page:
 *   1. Toolbar: run again, export Markdown/JSON, last-run time.
 *   2. Four summary tiles; each tile is also the status filter (aria-pressed).
 *   3. One collapsible section per check group; only groups with visible items
 *      are rendered, and the section header keeps the group's own counts.
 *   4. Safe fixes are confirmed in a modal, show before → after, and never
 *      touch host data (only the plugin's own storage).
 *   5. Every evidence row can be copied, so a report can quote it verbatim. */
(function diagnosticsPage() {
  const TONES = { ok: 'success', warn: 'warn', error: 'danger', unknown: 'neutral' }
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const STATUS_ORDER = ['error', 'warn', 'unknown', 'ok']

  /** @param {{ status: string, t: Function }} props */
  function StatusBadge(props) {
    return h(C.Badge, { tone: TONES[props.status] || 'neutral', title: props.status }, props.t(`diagnostics.status.${props.status}`))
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
    ACC.useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
    }, [])
    return ACC.useCallback((input) => {
      const blob = new Blob([input.text], { type: input.mime })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = input.filename
      anchor.click()
      const timer = setTimeout(() => URL.revokeObjectURL(url), 1000)
      timers.current.push(timer)
    }, [])
  }

  /**
   * One collapsible group. The header is a real button with `aria-expanded`, so
   * keyboard and screen-reader users can fold the report without a pointer.
   * @param {{ title: unknown, counts: any, open: boolean, onToggle: Function, children?: unknown }} props
   */
  function GroupSection(props) {
    return h(
      'section',
      {
        style: {
          border: '.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
          borderRadius: 'var(--dsw-radius-sm, 8px)',
          overflow: 'hidden',
        },
      },
      h(
        'button',
        {
          type: 'button',
          onClick: props.onToggle,
          'aria-expanded': props.open,
          style: {
            display: 'flex',
            width: '100%',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '8px 12px',
            border: 0,
            background: props.open ? 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))' : 'transparent',
            color: 'inherit',
            font: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          },
        },
        h(
          'span',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
          h('span', { 'aria-hidden': 'true' }, props.open ? '▾' : '▸'),
          h('strong', null, props.title),
          h('span', { className: 'acc-muted' }, `(${props.counts.total})`),
        ),
        h(
          'span',
          { className: 'acc-row' },
          STATUS_ORDER.filter((status) => (props.counts[status] || 0) > 0).map((status) =>
            h(C.Badge, { key: status, tone: TONES[status] }, `${String(status)} ${props.counts[status]}`),
          ),
        ),
      ),
      props.open ? h('div', { style: { padding: '0 12px 12px' } }, props.children) : null,
    )
  }

  /**
   * Split one host evidence string into machine `key=value` chips plus the parts
   * that are prose (Chinese parentheticals in this build). Chips stay visible;
   * prose is folded into a Raw block so the English UI never prints host Chinese.
   * @param {unknown} text
   * @returns {{ chips: Array<{ key: string, value: string }>, raw: string }}
   */
  function splitEvidence(text) {
    const source = String(text === null || text === undefined ? '' : text)
    const hidden = []
    const visible = source.replace(/[（(]([^）)]*)[）)]/g, (match) => {
      hidden.push(match.trim())
      return ' '
    })
    const chips = []
    for (const token of visible.split(/\s+/)) {
      if (token.length === 0) continue
      if (ACC.l10n.hasCjk(token)) {
        hidden.push(token)
        continue
      }
      const equals = token.indexOf('=')
      if (equals > 0) chips.push({ key: token.slice(0, equals), value: token.slice(equals + 1) })
      else chips.push({ key: '', value: token })
    }
    const raw = hidden.length > 0 ? source : ''
    return { chips, raw }
  }

  /** Evidence chips for one check row, with the host's prose kept in a Raw fold. */
  function EvidenceCell(props) {
    const { t } = props
    const parsed = splitEvidence(props.text)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px', minWidth: 0 } },
        parsed.chips.length === 0 ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.evidenceEmpty')) : null,
        parsed.chips.map((chip, index) =>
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
        props.children,
      ),
      ACC.l10n.raw(t('diagnostics.rawEvidence'), parsed.raw),
    )
  }

  /** @param {{ label: string, value: number, tone: string, note?: string, onFilter: Function, active: boolean }} props */
  function SummaryTile(props) {
    const color =
      props.tone === 'danger' ? 'var(--dsw-alias-state-error-primary, #ec1313)'
        : props.tone === 'warn' ? 'var(--dsw-alias-state-warn-primary, #f59e0b)'
          : props.tone === 'success' ? 'var(--dsw-alias-state-success-primary, #22c55e)'
            : 'var(--dsw-alias-label-secondary, #61666b)'
    return h(
      'button',
      {
        type: 'button',
        className: 'acc-card acc-stat',
        onClick: props.onFilter,
        'aria-pressed': props.active,
        title: props.active ? props.titleOn : props.titleOff,
        style: props.active ? { borderColor: 'var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary, #4176e6))' } : undefined,
      },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value', style: { color } }, String(props.value)),
      props.note ? h('span', { className: 'acc-stat-reason', style: { color: 'var(--dsw-alias-label-secondary, #61666b)' } }, props.note) : null,
    )
  }

  /** Export result dialog: keeps the payload, offers download + copy with feedback. */
  function ExportDialog(props) {
    const { t, exported, onClose } = props
    const [copied, setCopied] = ACC.useState('idle')
    const [downloaded, setDownloaded] = ACC.useState('idle')
    const download = useDownload()
    ACC.useEffect(() => {
      if (copied === 'idle' && downloaded === 'idle') return undefined
      const timer = setTimeout(() => {
        setCopied('idle')
        setDownloaded('idle')
      }, 2200)
      return () => clearTimeout(timer)
    }, [copied, downloaded])
    return h(
      C.Modal,
      { title: `${t('diagnostics.exportTitle')} · ${exported.filename}`, onClose, footer: null },
      h('div', { style: STACK_STYLE },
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
          h('span', { className: 'acc-muted', 'aria-live': 'polite' }, copied === 'failed' ? t('diagnostics.copyFailed') : ''),
          h('span', { className: 'acc-grow' }),
          h(C.Btn, { tone: 'ghost', onClick: onClose }, t('common.close')),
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
            style: { flex: '1 1 260px', minWidth: 0, padding: '4px 8px', borderRadius: 'var(--dsw-radius-sm, 8px)', border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', background: 'transparent', color: 'inherit', font: 'inherit' },
          }),
          h(C.Btn, { disabled: props.busy, onClick: props.onRegenerate }, props.busy ? t('diagnostics.promptGenerating') : t('diagnostics.promptRegenerate')),
        ),
        h(
          'textarea',
          {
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
          },
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
          h(CopyButton, { text: draft, t, label: t('diagnostics.promptCopy'), title: t('diagnostics.promptCopyHint') }),
          h('span', { className: 'acc-muted', 'aria-live': 'polite' }, meta.join(' · ')),
        ),
      ),
    )
  }

  /** @param {{ report: any, t: Function, statusFilter: string, onStatus: Function, openGroups: any, toggleGroup: Function, onFix: Function, fixing: string | null, expanded: Function }} props */
  function DiagnosticsBody(props) {
    const { report, t } = props
    const summary = report.summary || { ok: 0, warn: 0, error: 0, unknown: 0, total: 0, groups: [] }
    const items = Array.isArray(report.items) ? report.items : []
    const capabilityItem = items.find((item) => item.id === 'capabilities.summary')
    const capabilities = capabilityItem && capabilityItem.details && Array.isArray(capabilityItem.details.capabilities)
      ? capabilityItem.details.capabilities
      : null
    const visibleItems = props.statusFilter === '' ? items : items.filter((item) => item.status === props.statusFilter)
    const groupOrder = []
    const grouped = new Map()
    for (const item of items) {
      if (!grouped.has(item.group)) {
        grouped.set(item.group, { group: item.group, total: 0, ok: 0, warn: 0, error: 0, unknown: 0, items: [] })
        groupOrder.push(item.group)
      }
      const bucket = grouped.get(item.group)
      bucket.total += 1
      bucket[item.status] = (bucket[item.status] || 0) + 1
      if (props.statusFilter === '' || item.status === props.statusFilter) bucket.items.push(item)
    }
    const sections = groupOrder
      .map((group) => grouped.get(group))
      .filter((bucket) => bucket.items.length > 0)

    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        'div',
        { className: 'acc-stat-grid', role: 'group', 'aria-label': t('diagnostics.filterStatus') },
        h(SummaryTile, {
          label: t('diagnostics.summary.error'), value: summary.error, tone: 'danger',
          onFilter: () => props.onStatus(props.statusFilter === 'error' ? '' : 'error'),
          active: props.statusFilter === 'error',
          titleOn: t('diagnostics.filterClear'), titleOff: t('diagnostics.filterOnly', { status: t('diagnostics.status.error') }),
        }),
        h(SummaryTile, {
          label: t('diagnostics.summary.warn'), value: summary.warn, tone: 'warn',
          onFilter: () => props.onStatus(props.statusFilter === 'warn' ? '' : 'warn'),
          active: props.statusFilter === 'warn',
          titleOn: t('diagnostics.filterClear'), titleOff: t('diagnostics.filterOnly', { status: t('diagnostics.status.warn') }),
        }),
        h(SummaryTile, {
          label: t('diagnostics.summary.unknown'), value: summary.unknown, tone: 'neutral',
          onFilter: () => props.onStatus(props.statusFilter === 'unknown' ? '' : 'unknown'),
          active: props.statusFilter === 'unknown',
          titleOn: t('diagnostics.filterClear'), titleOff: t('diagnostics.filterOnly', { status: t('diagnostics.status.unknown') }),
        }),
        h(SummaryTile, {
          label: t('diagnostics.summary.ok'), value: summary.ok, tone: 'success',
          note: t('diagnostics.summary.total', { total: summary.total }),
          onFilter: () => props.onStatus(props.statusFilter === 'ok' ? '' : 'ok'),
          active: props.statusFilter === 'ok',
          titleOn: t('diagnostics.filterClear'), titleOff: t('diagnostics.filterOnly', { status: t('diagnostics.status.ok') }),
        }),
      ),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h(
          'div',
          { className: 'acc-row' },
          h('span', { className: 'acc-muted' }, props.statusFilter === '' ? t('diagnostics.filterAllActive') : t('diagnostics.filterActive', { status: t(`diagnostics.status.${props.statusFilter}`), count: visibleItems.length })),
          props.statusFilter === '' ? null : h(C.Btn, { tone: 'ghost', onClick: () => props.onStatus('') }, t('diagnostics.filterClear')),
        ),
        h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, { tone: 'ghost', onClick: () => props.expanded(true) }, t('diagnostics.expandAll')),
          h(C.Btn, { tone: 'ghost', onClick: () => props.expanded(false) }, t('diagnostics.collapseAll')),
        ),
      ),
      h(
        C.Notice,
        { tone: summary.error > 0 ? 'danger' : summary.warn > 0 ? 'warn' : 'success' },
        summary.worst === null
          ? t('diagnostics.noneWorst')
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('div', null, h('strong', null, `${t('diagnostics.worst')}: ${t(`diagnostics.check.${summary.worst.id}`)}`), ` (${t(`diagnostics.status.${summary.worst.status}`)})`),
              h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t(`diagnostics.impact.${summary.worst.id}`)),
              h(EvidenceCell, { text: summary.worst.evidence, t }),
            ),
      ),
      report.note
        ? h(
            C.Notice,
            { tone: 'info' },
            ACC.l10n.host('diagnostics.noteBudgetUnknown', report.note),
            ACC.l10n.raw(t('diagnostics.rawEvidence'), report.note),
          )
        : null,
      sections.length === 0
        ? h(C.Empty, {
            title: t('diagnostics.noMatch'),
            hint: t('diagnostics.noMatchHint'),
            action: h(C.Btn, { onClick: () => props.onStatus('') }, t('diagnostics.filterClear')),
          })
        : sections.map((bucket) =>
            h(
              GroupSection,
              {
                key: bucket.group,
                title: t(`diagnostics.group.${bucket.group}`),
                counts: bucket,
                open: props.openGroups[bucket.group] !== false,
                onToggle: () => props.toggleGroup(bucket.group),
              },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column' } },
                bucket.items.map((row) =>
                  h(
                    'div',
                    {
                      key: row.id,
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '3px',
                        padding: '8px 2px',
                        borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, t(`diagnostics.check.${row.id}`)),
                      h(StatusBadge, { status: row.status, t }),
                      h('span', { className: 'acc-grow' }),
                      row.fixable === true
                        ? h(
                            C.Btn,
                            {
                              tone: row.status === 'error' ? 'danger' : 'default',
                              disabled: props.fixing !== null && props.fixing !== undefined,
                              onClick: () => props.onFix(row.id),
                              title: t('diagnostics.fixConfirm'),
                              'aria-label': `${t('diagnostics.fix')}: ${t(`diagnostics.check.${row.id}`)}`,
                            },
                            props.fixing === row.id ? t('diagnostics.fixing') : t('diagnostics.fix'),
                          )
                        : h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('diagnostics.notFixable')),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'flex-start', gap: '4px', minWidth: 0 } },
                      h('span', { className: 'acc-mono', style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #61666b)', flex: '0 0 auto' } }, `#${row.id}`),
                      h(EvidenceCell, { text: row.evidence, t }),
                      h(CopyButton, {
                        text: `${row.id}\t${row.status}\t${String(row.evidence || '')}`,
                        t,
                        title: t('diagnostics.copyEvidence'),
                        ariaLabel: t('diagnostics.copyEvidenceFor', { id: row.id }),
                      }),
                    ),
                    h(
                      'div',
                      { className: 'acc-muted', style: { fontSize: '11px', lineHeight: '1.5' } },
                      h('div', null, `${t('diagnostics.impact')}: ${t(`diagnostics.impact.${row.id}`)}`),
                      h('div', null, `${t('diagnostics.action')}: ${t(`diagnostics.action.${row.id}`)}`),
                    ),
                  ),
                ),
              ),
            ),
          ),
      capabilities === null
        ? null
        : h(
            C.Card,
            { title: t('diagnostics.capabilities') },
            h(C.Table, {
              columns: [
                {
                  key: 'name',
                  label: t('diagnostics.capabilityName'),
                  render: (row) =>
                    h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                      h('span', { className: 'acc-mono' }, row.name),
                      h(
                        'span',
                        { className: 'acc-muted acc-mono', style: { fontSize: '11px', wordBreak: 'break-word' } },
                        Array.isArray(row.methods) ? row.methods.join(', ') || '—' : '—',
                      ),
                      row.detail ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, ACC.l10n.host('diagnostics.capabilityDetailGeneric', row.detail)) : null,
                      row.detail ? ACC.l10n.raw(t('diagnostics.rawEvidence'), String(row.detail)) : null,
                    ),
                },
                {
                  key: 'present',
                  label: t('diagnostics.status'),
                  render: (row) => h(C.Badge, { tone: row.present ? 'success' : 'warn' }, row.present ? t('diagnostics.capabilityPresent') : t('diagnostics.capabilityMissing')),
                },
              ],
              rows: capabilities,
              rowKey: 'name',
            }),
          ),
    )
  }

  /** @param {{ t: Function }} props */
  function DiagnosticsPage(props) {
    const { t } = props
    // The explicit Run button must not reuse a cached pass.
    const forceRun = ACC.useRef(false)
    const state = ACC.useAsync((context) => {
      const refresh = forceRun.current
      forceRun.current = false
      return ACC.api('diagnostics.run', refresh ? { refresh: true } : {}, context)
    }, [])
    const [statusFilter, setStatusFilter] = ACC.useState('')
    const [closedGroups, setClosedGroups] = ACC.useState({})
    const [fixTarget, setFixTarget] = ACC.useState(null)
    const [fixing, setFixing] = ACC.useState(null)
    const [fixReport, setFixReport] = ACC.useState(null)
    const [fixError, setFixError] = ACC.useState(null)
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

    const runFix = ACC.useCallback(async (id) => {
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
      } catch (error) {
        setExportError(error)
      } finally {
        setExporting(null)
      }
    }, [])

    if (state.status === 'loading') return h(C.Loading, { label: t('diagnostics.running') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('diagnostics.failed') })

    const report = state.data || {}
    const filter = statusFilter
    const openGroups = {}
    for (const key of Object.keys(closedGroups)) openGroups[key] = !closedGroups[key]
    const fixTitle = fixTarget === null ? '' : t(`diagnostics.check.${fixTarget}`)

    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        C.Card,
        {
          title: t('diagnostics.title'),
          subtitle: t('diagnostics.subtitle'),
          actions: [
            h(C.Btn, { key: 'run', tone: 'primary', onClick: () => { forceRun.current = true; state.reload() } }, t('diagnostics.run')),
            h(C.Btn, { key: 'prompt', disabled: promptBusy, onClick: () => buildPrompt(promptQuestion) }, promptBusy ? t('diagnostics.promptGenerating') : t('diagnostics.promptOpen')),
            h(C.Btn, { key: 'md', disabled: exporting !== null, onClick: () => runExport('md') }, exporting === 'md' ? t('diagnostics.exporting') : t('diagnostics.exportMd')),
            h(C.Btn, { key: 'json', disabled: exporting !== null, onClick: () => runExport('json') }, exporting === 'json' ? t('diagnostics.exporting') : t('diagnostics.exportJson')),
          ],
        },
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between' } },
          h('span', { className: 'acc-muted' }, `${t('diagnostics.generatedAt')}: ${report.generatedAt ? ACC.l10n.dateTime(report.generatedAt, t) : '—'}`),
          h('span', { className: 'acc-muted' }, report.cached === true ? t('diagnostics.cached') : t('diagnostics.fresh')),
        ),
      ),
      exportError ? h(C.ErrorBox, { error: exportError, label: t('diagnostics.exportFailed') }) : null,
      fixError ? h(C.ErrorBox, { error: fixError, label: t('diagnostics.fixFailed') }) : null,
      fixReport
        ? h(
            C.Notice,
            { tone: fixReport.fixed ? 'success' : 'warn' },
            h('div', null, `${t('diagnostics.fixDone')}: ${t(`diagnostics.check.${fixReport.id}`)}`),
            h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, ACC.l10n.map(fixReport.fixed ? 'diagnostics.fixApplied' : 'diagnostics.fixNoChange')),
            ACC.l10n.raw(t('diagnostics.rawEvidence'), `${String(fixReport.action || '')}\n${String(fixReport.detail || '')}`),
            h(
              'div',
              { className: 'acc-grid-2', style: { marginTop: '6px' } },
              h('div', null, h('div', { className: 'acc-muted' }, `${t('diagnostics.before')} · ${fixReport.before.status}`), h('div', { className: 'acc-mono' }, clip(fixReport.before.evidence, 200))),
              h('div', null, h('div', { className: 'acc-muted' }, `${t('diagnostics.after')} · ${fixReport.after.status}`), h('div', { className: 'acc-mono' }, clip(fixReport.after.evidence, 200))),
            ),
            fixReport.recheckedAt ? h('div', { className: 'acc-muted' }, `${t('diagnostics.rechecked')}: ${ACC.l10n.dateTime(fixReport.recheckedAt, t)}`) : null,
          )
        : null,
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
      state.data && state.data.items && state.data.items.length === 0
        ? h(C.Empty, {
            title: t('diagnostics.empty'),
            hint: t('diagnostics.emptyHint'),
            action: h(C.Btn, { tone: 'primary', onClick: state.reload }, t('diagnostics.run')),
          })
        : h(DiagnosticsBody, {
            report,
            t,
            statusFilter: filter,
            onStatus: setStatusFilter,
            openGroups,
            toggleGroup: (group) => setClosedGroups((previous) => ({ ...previous, [group]: !previous[group] })),
            expanded: (open) => {
              if (open) {
                setClosedGroups({})
                return
              }
              const next = {}
              for (const bucket of report.summary && Array.isArray(report.summary.groups) ? report.summary.groups : []) next[bucket.group] = true
              setClosedGroups(next)
            },
            onFix: (id) => setFixTarget(id),
            fixing,
          }),
      exported ? h(ExportDialog, { t, exported, onClose: () => setExported(null) }) : null,
      fixTarget === null
        ? null
        : h(
            C.Modal,
            {
              title: t('diagnostics.fixTitle'),
              onClose: () => setFixTarget(null),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setFixTarget(null) }, t('common.cancel')),
                h(C.Btn, { tone: 'primary', onClick: () => runFix(fixTarget) }, t('diagnostics.fixCta')),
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
    order: 70,
    group: 'maintain',
    render: (props) => h(DiagnosticsPage, props),
  })
})()
