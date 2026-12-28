/* Streamlined Tool inventory panel — shared by Settings & About → Tools.
 *
 * Read-only: `tools.list` gives the registry inventory plus folded call counts,
 * `tools.detail` gives the full description and parameter schema. The panel
 * only keeps the fields a user acts on; historical error clusters, failure
 * samples and definition-check noise are intentionally not rendered.
 */
(function toolsPanelComponent() {
  const h = React.createElement
  const { useState, useCallback } = React
  const C = ACC.components
  const STACK = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }
  const SMALL_MUTED = { color: 'var(--acc-fg-weak)', fontSize: '11px', lineHeight: '16px' }

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** Hide CJK host prose from the English UI; keep user data untouched. */
  function hostText(value) {
    const text = value === null || value === undefined ? '' : String(value)
    if (text.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(text)) return ''
    return text
  }

  function displayError(error, fallbackLabel) {
    const record = isRecord(error) || error instanceof Error ? error : null
    const rawMessage = record !== null
      ? (record.message !== undefined && record.message !== null ? record.message : '')
      : error
    const message = hostText(rawMessage)
    const code = record !== null && record.code !== undefined && record.code !== null ? String(record.code) : ''
    const hint = record !== null && typeof record.hint === 'string' ? hostText(record.hint) : ''
    const next = new Error(message.length > 0 ? message : (code.length > 0 ? code : String(fallbackLabel || 'error')))
    if (code.length > 0) next.code = code
    if (hint.length > 0) next.hint = hint
    return next
  }

  function unavailableError(t, payload, fallbackKey) {
    const record = isRecord(payload) ? payload : {}
    const reason = hostText(record.reason) || t(fallbackKey)
    const error = new Error(reason)
    error.code = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'unavailable'
    const hint = hostText(record.hint)
    if (hint.length > 0) error.hint = hint
    return error
  }

  function formatPercent(rate) {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
    return `${(rate * 100).toFixed(1)}%`
  }

  function listJoin(list) {
    if (!Array.isArray(list) || list.length === 0) return '—'
    return list.map((item) => String(item)).join(', ')
  }

  /** @param {unknown} source @param {Function} t */
  function sourceBadge(source, t) {
    const value = isRecord(source) ? source : {}
    const title = hostText(value.basis) || undefined
    if (value.kind === 'mcp') {
      return h(C.Badge, { tone: 'info', title }, `MCP${value.server ? ` · ${value.server}` : ''}`)
    }
    if (value.kind === 'global') return h(C.Badge, { tone: 'neutral', title }, t('tools.sourceGlobal'))
    if (value.kind === 'scoped') return h(C.Badge, { tone: 'warn', title }, t('tools.sourceScoped'))
    return h(C.Badge, { tone: 'neutral', title }, t('tools.sourceUnknown'))
  }

  /** @param {unknown} status @param {Function} t */
  function visibilityBadge(status, t) {
    const value = isRecord(status) ? status : {}
    if (value.visibleToCurrentAgent === 'yes') return h(C.Badge, { tone: 'success' }, t('tools.visibleYes'))
    if (value.visibleToCurrentAgent === 'no') return h(C.Badge, { tone: 'neutral' }, t('tools.visibleNo'))
    return h(C.Badge, { tone: 'neutral' }, t('tools.visibleUnknown'))
  }

  /** @param {unknown} row @param {Function} t */
  function callsCell(row, t) {
    const value = isRecord(row) ? row : {}
    const history = isRecord(value.history) ? value.history : {}
    if (history.available !== true) return h('span', { className: 'acc-muted' }, '—')
    const calls = typeof history.calls === 'number' && Number.isFinite(history.calls) ? history.calls : 0
    if (calls <= 0) return h('span', { className: 'acc-muted' }, '—')
    const rate = isRecord(history.successRate) && history.successRate.available === true
      ? formatPercent(history.successRate.value)
      : null
    return h(
      'span',
      { style: { display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1px', minWidth: 0 } },
      h('span', { style: { fontSize: '12px', fontVariantNumeric: 'tabular-nums' } }, ACC.fmt.num(calls)),
      rate !== null ? h('span', { style: SMALL_MUTED }, t('tools.successRate', { rate })) : null,
    )
  }

  function filterOptions(t) {
    return [
      { id: 'all', label: t('tools.filterAll') },
      { id: 'global', label: t('tools.filterGlobal') },
      { id: 'mcp', label: t('tools.filterMcp') },
      { id: 'scoped', label: t('tools.filterScoped') },
      { id: 'unknown', label: t('tools.filterUnknown') },
    ]
  }

  function ToolsPanel(props) {
    const t = props.t
    const [query, setQuery] = useState('')
    const [sourceFilter, setSourceFilter] = useState('all')
    const [detailName, setDetailName] = useState('')
    const refreshRef = React.useRef(false)
    const state = ACC.useAsync((context) => {
      const refresh = refreshRef.current
      refreshRef.current = false
      return ACC.api('tools.list', { includeHistory: true, limit: 300, days: 7, ...(refresh ? { refresh: true } : {}) }, context)
    }, [])
    const reload = useCallback(() => {
      refreshRef.current = true
      state.reload()
    }, [state.reload])
    const data = isRecord(state.data) ? state.data : null
    const loading = state.status === 'loading'
    const error = state.status === 'error' ? state.error : null
    const title = t('tools.title')
    const subtitle = t('tools.subtitle')

    if (data === null) {
      return h(
        C.Card,
        { title, subtitle, actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')) },
        error !== null
          ? h(C.ErrorBox, { error: displayError(error, t('tools.unavailable')), onRetry: reload, label: t('tools.unavailable') })
          : h(C.Loading, { label: t('common.loading') }),
      )
    }
    if (data.available === false) {
      return h(
        C.Card,
        { title, subtitle, actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')) },
        h(C.ErrorBox, { error: unavailableError(t, data, 'tools.unavailable'), onRetry: reload, label: t('tools.unavailable') }),
      )
    }

    const items = Array.isArray(data.items) ? data.items : []
    const needle = query.trim().toLowerCase()
    const filtered = items.filter((item) => {
      const value = isRecord(item) ? item : {}
      const sourceKind = isRecord(value.source) && typeof value.source.kind === 'string' ? value.source.kind : 'unknown'
      if (sourceFilter !== 'all' && sourceKind !== sourceFilter) return false
      if (needle.length === 0) return true
      const name = String(value.name ?? '').toLowerCase()
      const description = String(value.description ?? '').toLowerCase()
      const source = isRecord(value.source) ? `${String(value.source.kind ?? '')} ${String(value.source.server ?? '')}`.toLowerCase() : ''
      return name.includes(needle) || description.includes(needle) || source.includes(needle)
    })
    const calledCount = items.filter((item) => isRecord(item) && isRecord(item.status) && item.status.called === 'yes').length
    const openDetail = (name) => setDetailName(String(name))
    const options = filterOptions(t)

    return h(
      'div',
      { style: STACK },
      error !== null
        ? h(C.ErrorBox, { error: displayError(error, t('tools.unavailable')), onRetry: reload, label: t('tools.unavailable') })
        : null,
      h(
        C.Card,
        {
          title,
          subtitle,
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, disabled: loading, title: t('common.refresh'), ariaLabel: t('common.refresh') }, loading ? t('common.loading') : t('common.refresh')),
        },
        h(
          'div',
          { style: STACK },
          h(
            'div',
            { className: 'acc-row', style: { gap: '6px 16px' } },
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('tools.summaryTotal', { count: ACC.fmt.num(items.length) })),
            h('span', { className: 'acc-muted', style: { fontSize: '12px' } }, t('tools.summaryCalled', { count: ACC.fmt.num(calledCount) })),
            data.truncated === true
              ? h(C.Badge, { tone: 'warn', title: t('common.truncated', { shown: String(items.length), total: String(data.total ?? items.length) }) }, t('tools.truncatedBadge'))
              : null,
          ),
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px' } },
            h('input', {
              type: 'search',
              className: 'acc-input',
              value: query,
              placeholder: t('tools.searchPlaceholder'),
              'aria-label': t('tools.searchLabel'),
              onChange: (event) => setQuery(event.target.value),
              style: { flex: '1 1 200px', maxWidth: '340px' },
            }),
            h(
              'div',
              { className: 'acc-tabs', role: 'group', 'aria-label': t('tools.filterLabel'), style: { maxWidth: '100%' } },
              options.map((option) => h(
                'button',
                {
                  key: option.id,
                  type: 'button',
                  className: 'acc-tab',
                  'aria-pressed': sourceFilter === option.id,
                  onClick: () => setSourceFilter(option.id),
                },
                option.label,
              )),
            ),
            needle.length > 0 || sourceFilter !== 'all'
              ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('tools.filterCount', { shown: ACC.fmt.num(filtered.length), total: ACC.fmt.num(items.length) }))
              : null,
          ),
          h(C.Table, {
            columns: [
              {
                key: 'name',
                label: t('tools.colName'),
                render: (row) => h(C.Mono, { text: String(isRecord(row) ? row.name ?? '' : '') }),
              },
              {
                key: 'source',
                label: t('tools.colSource'),
                render: (row) => {
                  const value = isRecord(row) ? row : {}
                  return h(
                    'div',
                    { className: 'acc-row', style: { gap: '4px', flexWrap: 'nowrap' } },
                    sourceBadge(value.source, t),
                    visibilityBadge(value.status, t),
                  )
                },
              },
              {
                key: 'description',
                label: t('tools.colDescription'),
                truncate: true,
                render: (row) => {
                  const value = isRecord(row) ? row : {}
                  const description = String(value.description ?? '')
                  return h('span', { title: description.length > 0 ? description : undefined, style: { display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, description.length > 0 ? description : h('span', { className: 'acc-muted' }, '—'))
                },
              },
              {
                key: 'calls',
                label: t('tools.colCalls'),
                align: 'right',
                render: (row) => callsCell(row, t),
              },
            ],
            rows: filtered,
            rowKey: 'name',
            rowProps: (row) => {
              const name = String(isRecord(row) ? row.name ?? '' : '')
              return {
                style: { cursor: 'pointer' },
                tabIndex: 0,
                'aria-label': t('tools.openAria', { name }),
                onClick: () => openDetail(name),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openDetail(name)
                  }
                },
              }
            },
            empty: h(C.Empty, {
              icon: 'tools',
              title: items.length === 0 ? t('tools.empty') : t('tools.noMatch'),
              hint: items.length === 0 ? t('tools.emptyHint') : t('tools.noMatchHint'),
            }),
          }),
        ),
      ),
      detailName !== ''
        ? h(ToolDetailModal, { key: detailName, name: detailName, t, onClose: () => setDetailName('') })
        : null,
    )
  }

  function ToolDetailModal(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('tools.detail', { name: props.name, includePresets: true }, context), [props.name])
    const data = isRecord(state.data) ? state.data : null
    const title = t('tools.detailTitle', { name: props.name })
    let body
    if (state.status === 'loading' && data === null) {
      body = h(C.Loading, { label: t('common.loading') })
    } else if (state.status === 'error' && data === null) {
      body = h(C.ErrorBox, { error: displayError(state.error, t('tools.detailFailed')), onRetry: state.reload, label: t('tools.detailFailed') })
    } else if (data !== null && data.available === false) {
      body = h(C.ErrorBox, { error: unavailableError(t, data, 'tools.detailFailed'), onRetry: state.reload, label: t('tools.detailFailed') })
    } else if (data === null) {
      body = h(C.Empty, { icon: 'tools', title: t('common.none') })
    } else {
      body = h(
        'div',
        { style: STACK },
        state.status === 'error'
          ? h(C.ErrorBox, { error: displayError(state.error, t('tools.detailFailed')), onRetry: state.reload, label: t('tools.detailFailed') })
          : null,
        h(ToolDetailBody, { detail: data, t }),
      )
    }
    return h(
      C.Modal,
      {
        title,
        onClose: props.onClose,
        footer: h('div', { className: 'acc-row', style: { justifyContent: 'flex-end' } }, h(C.Btn, { onClick: props.onClose }, t('common.close'))),
      },
      body,
    )
  }

  function ToolDetailBody(props) {
    const t = props.t
    const detail = isRecord(props.detail) ? props.detail : {}
    const visibility = isRecord(detail.visibility) ? detail.visibility : {}
    const agents = Array.isArray(visibility.agents) ? visibility.agents : []
    const presets = Array.isArray(visibility.presets) ? visibility.presets : []
    const schema = isRecord(detail.schema) ? detail.schema : {}
    const status = isRecord(detail.status) ? detail.status : {}
    const parameters = isRecord(schema.parameters) ? schema.parameters : null
    const description = typeof detail.description === 'string' ? detail.description : ''
    const visibleAgents = agents.filter((row) => isRecord(row) && row.available !== false && row.visible === true)
    const visiblePresets = presets.filter((row) => isRecord(row) && row.available !== false && row.visible === true)
    const calledKey = status.called === 'yes' ? 'tools.calledYes' : status.called === 'no' ? 'tools.calledNo' : 'tools.calledUnknown'
    return h(
      'div',
      { style: STACK },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        sourceBadge(detail.source, t),
        h(C.Badge, { tone: status.registered === 'no' ? 'warn' : 'success' }, status.registered === 'no' ? t('tools.notRegistered') : t('tools.registered')),
        visibilityBadge(status, t),
        h(C.Badge, { tone: status.called === 'yes' ? 'success' : 'neutral' }, t(calledKey)),
      ),
      h(
        'p',
        { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '13px', lineHeight: '20px' } },
        description.length > 0 ? description : h('span', { className: 'acc-muted' }, t('tools.descriptionEmpty')),
      ),
      h(
        'div',
        { style: STACK },
        h('span', { className: 'acc-section-title' }, t('tools.sectionOverview')),
        h(C.KeyValues, {
          items: [
            { label: t('tools.registeredWhere'), value: listJoin(detail.registeredWhere) },
          ],
        }),
      ),
      h(
        'div',
        { style: STACK },
        h('span', { className: 'acc-section-title' }, t('tools.sectionSchema')),
        schema.available === true && parameters !== null
          ? h(
              'div',
              { style: STACK },
              h(C.Code, { text: String(parameters.text || '') }),
              parameters.truncated === true ? h(C.Notice, { tone: 'warn' }, t('tools.schemaTruncated')) : null,
            )
          : h('span', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('tools.schemaNone')),
      ),
      h(
        'div',
        { style: STACK },
        h('span', { className: 'acc-section-title' }, t('tools.sectionVisibility')),
        visibleAgents.length === 0 && visiblePresets.length === 0
          ? h('span', { className: 'acc-muted', style: { fontSize: '12px', lineHeight: '18px' } }, t('tools.visibilityEmpty'))
          : null,
        visibleAgents.length > 0
          ? h(
              'div',
              { className: 'acc-row', style: { gap: '4px' } },
              h('span', { style: SMALL_MUTED }, `${t('tools.agent')}:`),
              visibleAgents.map((row) => h(C.Badge, { key: `agent-${String(row.id)}`, tone: 'neutral' }, String(row.id))),
            )
          : null,
        visiblePresets.length > 0
          ? h(
              'div',
              { className: 'acc-row', style: { gap: '4px' } },
              h('span', { style: SMALL_MUTED }, `${t('tools.preset')}:`),
              visiblePresets.map((row) => h(C.Badge, { key: `preset-${String(row.id)}`, tone: 'neutral' }, String(row.id))),
            )
          : null,
      ),
    )
  }

  ACC.toolsPanel = { ToolsPanel }
})()
