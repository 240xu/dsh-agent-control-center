/* Diagnostics page — grouped check table with status badges, evidence, impact,
 * suggested action, one safe fix per fixable row (before/after comparison), and
 * Markdown/JSON report export. */
(function diagnosticsPage() {
  const TONES = { ok: 'success', warn: 'warn', error: 'danger', unknown: 'neutral' }

  /** @param {{ status: string, t: Function }} props */
  function StatusBadge(props) {
    return h(C.Badge, { tone: TONES[props.status] || 'neutral', title: props.status }, props.t(`diagnostics.status.${props.status}`))
  }

  /** @param {string} text @param {number} max */
  function clip(text, max) {
    const value = String(text === null || text === undefined ? '' : text)
    return value.length > max ? `${value.slice(0, max)}…` : value
  }

  /** @param {{ label: string, value: number, tone: string, note?: string }} props */
  function SummaryCard(props) {
    const color = props.tone === 'danger' ? 'var(--dsw-alias-state-error-primary, var(--acc-danger))' : props.tone === 'warn' ? 'var(--dsw-alias-state-warn-primary, var(--acc-warn))' : props.tone === 'success' ? 'var(--dsw-alias-state-success-primary, var(--acc-success))' : 'var(--dsw-alias-label-secondary, var(--acc-fg-weak))'
    return h(
      'div',
      { className: 'acc-card acc-stat' },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value', style: { color } }, String(props.value)),
      props.note ? h('span', { className: 'acc-stat-reason', style: { color: 'var(--dsw-alias-label-secondary, var(--acc-fg-weak))' } }, props.note) : null,
    )
  }

  /** @param {{ filename: string, mime: string, text: string }} input */
  function download(input) {
    const blob = new Blob([input.text], { type: input.mime })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = input.filename
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  /** @param {{ report: any, t: Function, filter: string, onFilter: Function, onFix: Function, fixing: string | null }} props */
  function DiagnosticsBody(props) {
    const { report, t } = props
    const summary = report.summary || { ok: 0, warn: 0, error: 0, unknown: 0, total: 0, groups: [] }
    const items = Array.isArray(report.items) ? report.items : []
    const groups = Array.isArray(summary.groups) ? summary.groups : []
    const visible = props.filter === '' ? items : items.filter((item) => item.group === props.filter)
    const capabilityItem = items.find((item) => item.id === 'capabilities.summary')
    const capabilities = capabilityItem && capabilityItem.details && Array.isArray(capabilityItem.details.capabilities)
      ? capabilityItem.details.capabilities
      : null

    return h(
      'div',
      { className: 'acc-content-inner' },
      h(
        'div',
        { className: 'acc-stat-grid' },
        h(SummaryCard, { label: t('diagnostics.summary.error'), value: summary.error, tone: 'danger' }),
        h(SummaryCard, { label: t('diagnostics.summary.warn'), value: summary.warn, tone: 'warn' }),
        h(SummaryCard, { label: t('diagnostics.summary.unknown'), value: summary.unknown, tone: 'neutral' }),
        h(SummaryCard, { label: t('diagnostics.summary.ok'), value: summary.ok, tone: 'success', note: t('diagnostics.summary.total', { total: summary.total }) }),
      ),
      h(
        C.Notice,
        { tone: summary.error > 0 ? 'danger' : summary.warn > 0 ? 'warn' : 'success' },
        summary.worst === null
          ? t('diagnostics.noneWorst')
          : `${t('diagnostics.worst')}：${summary.worst.id}（${t(`diagnostics.status.${summary.worst.status}`)}）— ${clip(summary.worst.evidence, 240)}`,
      ),
      h(
        C.Card,
        {
          title: t('diagnostics.title'),
          subtitle: t('diagnostics.subtitle'),
          actions: h(
            'div',
            { className: 'acc-row' },
            h(
              'select',
              {
                className: 'acc-select',
                value: props.filter,
                'aria-label': t('diagnostics.filterLabel'),
                onChange: (event) => props.onFilter(event.target.value),
              },
              h('option', { value: '' }, t('diagnostics.filterAll')),
              groups.map((group) => h('option', { key: group.group, value: group.group }, `${t(`diagnostics.group.${group.group}`)} （${group.total}）`)),
            ),
          ),
        },
        h(C.Table, {
          columns: [
            {
              key: 'title',
              label: t('diagnostics.check'),
              render: (row) => h(
                'div',
                null,
                h('strong', null, t(`diagnostics.check.${row.id}`)),
                h('div', { className: 'acc-muted acc-mono' }, row.id),
              ),
            },
            {
              key: 'status',
              label: t('diagnostics.status'),
              render: (row) => h(StatusBadge, { status: row.status, t }),
            },
            {
              key: 'evidence',
              label: t('diagnostics.evidence'),
              render: (row) => h('span', { className: 'acc-mono', title: String(row.evidence || '') }, clip(row.evidence || '—', 120)),
            },
            {
              key: 'impact',
              label: t('diagnostics.impact'),
              render: (row) => h('span', { style: { maxWidth: '260px', display: 'inline-block' } }, t(`diagnostics.impact.${row.id}`)),
            },
            {
              key: 'action',
              label: t('diagnostics.action'),
              render: (row) => h('span', { style: { maxWidth: '240px', display: 'inline-block' } }, t(`diagnostics.action.${row.id}`)),
            },
            {
              key: 'fix',
              label: t('diagnostics.fixable'),
              render: (row) => (row.fixable === true
                ? h(
                  C.Btn,
                  {
                    tone: row.status === 'error' ? 'danger' : 'default',
                    disabled: props.fixing !== null && props.fixing !== undefined,
                    onClick: () => props.onFix(row.id),
                    title: t('diagnostics.fixConfirm'),
                  },
                  props.fixing === row.id ? t('diagnostics.fixing') : t('diagnostics.fix'),
                )
                : h('span', { className: 'acc-muted' }, t('diagnostics.notFixable'))),
            },
          ],
          rows: visible,
          rowKey: 'id',
          empty: h(C.Empty, { title: t('diagnostics.empty'), hint: t('diagnostics.emptyHint') }),
        }),
      ),
      capabilities === null
        ? null
        : h(
          C.Card,
          { title: t('diagnostics.capabilities'), subtitle: capabilityItem.evidence },
          h(C.Table, {
            columns: [
              { key: 'name', label: t('diagnostics.capabilityName'), render: (row) => h('span', { className: 'acc-mono' }, row.name) },
              {
                key: 'present',
                label: t('diagnostics.status'),
                render: (row) => h(C.Badge, { tone: row.present ? 'success' : 'warn' }, row.present ? t('diagnostics.capabilityPresent') : t('diagnostics.capabilityMissing')),
              },
              { key: 'methods', label: t('diagnostics.capabilityMethods'), render: (row) => h('span', { className: 'acc-mono' }, Array.isArray(row.methods) ? row.methods.join(', ') || '—' : '—') },
              { key: 'detail', label: t('diagnostics.capabilityDetail'), render: (row) => row.detail || '—' },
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
    const state = ACC.useAsync((context) => ACC.api('diagnostics.run', {}, context), [])
    const [filter, setFilter] = useState('')
    const [fixing, setFixing] = useState(null)
    const [fixReport, setFixReport] = useState(null)
    const [fixError, setFixError] = useState(null)
    const [exported, setExported] = useState(null)
    const [exportError, setExportError] = useState(null)

    const runFix = useCallback(async (id) => {
      setFixing(id)
      setFixError(null)
      try {
        const result = await ACC.api('diagnostics.fix', { id })
        setFixReport(result)
        state.reload()
      } catch (error) {
        setFixError(error)
      } finally {
        setFixing(null)
      }
    }, [state.reload])

    const runExport = useCallback(async (format) => {
      setExportError(null)
      try {
        const result = await ACC.api('diagnostics.export', { format })
        const text = format === 'md' ? result.text : JSON.stringify(result.document, null, 2)
        setExported({ format, filename: result.filename, text })
      } catch (error) {
        setExportError(error)
      }
    }, [])

    if (state.status === 'loading') return h(C.Loading, { label: t('diagnostics.running') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('diagnostics.failed') })

    const report = state.data || {}
    return h(
      'div',
      { className: 'acc-content-inner' },
      h(
        C.Toolbar,
        null,
        h(C.Btn, { tone: 'primary', onClick: state.reload }, t('diagnostics.run')),
        h(C.Btn, { onClick: () => runExport('md') }, t('diagnostics.exportMd')),
        h(C.Btn, { onClick: () => runExport('json') }, t('diagnostics.exportJson')),
        h('span', { className: 'acc-muted' }, `${t('diagnostics.generatedAt')}：${report.generatedAt || '—'}`),
      ),
      exportError ? h(C.ErrorBox, { error: exportError, label: t('diagnostics.exportFailed') }) : null,
      fixError ? h(C.ErrorBox, { error: fixError, label: t('diagnostics.fixFailed') }) : null,
      fixReport
        ? h(
          C.Notice,
          { tone: fixReport.fixed ? 'success' : 'warn' },
          h('div', null, `${t('diagnostics.fixDone')}：${fixReport.id} · ${fixReport.action}${fixReport.detail ? `（${fixReport.detail}）` : ''}`),
          h('div', { className: 'acc-mono' }, `${t('diagnostics.before')}: ${fixReport.before.status} → ${t('diagnostics.after')}: ${fixReport.after.status}`),
          h('div', { className: 'acc-mono' }, clip(fixReport.before.evidence, 200)),
          h('div', { className: 'acc-mono' }, clip(fixReport.after.evidence, 200)),
        )
        : null,
      h(DiagnosticsBody, {
        report,
        t,
        filter,
        onFilter: setFilter,
        onFix: runFix,
        fixing,
      }),
      exported
        ? h(
          C.Modal,
          { title: `${t('diagnostics.exportTitle')} · ${exported.filename}`, onClose: () => setExported(null) },
          h(C.Code, { text: clip(exported.text, 60000) }),
          h(
            'div',
            { className: 'acc-row' },
            h(
              C.Btn,
              {
                tone: 'primary',
                onClick: () => download({
                  filename: exported.filename,
                  mime: exported.format === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8',
                  text: exported.text,
                }),
              },
              t('diagnostics.download'),
            ),
            h(
              C.Btn,
              {
                onClick: () => {
                  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    navigator.clipboard.writeText(exported.text)
                  }
                },
              },
              t('diagnostics.copy'),
            ),
          ),
        )
        : null,
    )
  }

  ACC.registerPage({
    id: 'diagnostics',
    titleKey: 'nav.diagnostics',
    order: 70,
    render: (props) => h(DiagnosticsPage, props),
  })
})()
