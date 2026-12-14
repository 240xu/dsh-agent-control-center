/* Tools page — read-only registry inventory with the three status layers
 * (registered / visible to the selected Agent / called in history).
 *
 * Interaction rules kept here:
 *   - The inventory is filterable and never calls a probe.
 *   - A tool row is one button (`aria-expanded`) that opens the detail card;
 *     `/` focuses the search field and Esc collapses the open detail.
 *   - Every unavailable block shows its reason instead of a 0.
 *   - Schema text and evidence rows are copyable, so a report can quote them. */
(function toolsPage() {
  /* Layout only: the host scrolls the content column, so the page never takes
   * over height/overflow. Colors/typography come from the shared acc-* classes. */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const CLAMP_STYLE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block', maxWidth: '260px' }

  /** Host prose is folded in the English UI; ASCII host text stays inline. */
  function hostInline(text, t, mappingKey) {
    const raw = text === null || text === undefined ? '' : String(text)
    if (raw.length === 0) return ''
    if (mappingKey !== undefined) {
      const mapped = ACC.l10n.host(mappingKey, raw)
      if (mapped.length > 0) return mapped
    }
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(raw)) return ''
    return raw
  }

  /** @param {{ text: unknown, t: Function }} props */
  function RawFold(props) {
    return ACC.l10n.raw(props.t('tools.rawHostText'), props.text)
  }

  /** Collapsed explanation block so the inventory stays on the first screen. */
  function InfoPanel(props) {
    const [open, setOpen] = ACC.useState(false)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      h(
        'button',
        {
          type: 'button',
          onClick: () => setOpen((value) => !value),
          'aria-expanded': open,
          style: { display: 'flex', alignItems: 'center', gap: '6px', padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '11px', cursor: 'pointer', textAlign: 'left' },
        },
        h('span', { 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { className: 'acc-muted' }, `${props.t('tools.aboutTitle')} - ${props.t('tools.aboutSummary')}`),
      ),
      open
        ? h(
            'ul',
            { style: { margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #61666b)' } },
            props.items.map((text, index) => h('li', { key: String(index) }, text)),
          )
        : null,
    )
  }

  /** @param {string} value @param {Function} t */
  function statusBadge(value, t) {
    const tone = value === 'yes' ? 'success' : value === 'no' ? 'neutral' : 'warn'
    const label = value === 'yes' ? t('tools.yes') : value === 'no' ? t('tools.no') : value === 'unknown' ? t('tools.unknown') : t('common.unavailable')
    return h(C.Badge, { tone, title: String(value) }, label)
  }

  /**
   * A named layer badge ("✓ registered" / "✗ visible") so three yes/no badges
   * in a row stay distinguishable without hovering.
   * @param {{ label: string, value: string, t: Function }} props
   */
  function layerBadge(props) {
    const tone = props.value === 'yes' ? 'success' : props.value === 'no' ? 'neutral' : 'warn'
    const glyph = props.value === 'yes' ? '✓' : props.value === 'no' ? '✗' : '?'
    const text = props.value === 'yes' ? props.t('tools.yes') : props.value === 'no' ? props.t('tools.no') : props.value === 'unknown' ? props.t('tools.unknown') : props.t('common.unavailable')
    return h(C.Badge, { tone, title: `${props.label}: ${text}` }, `${glyph} ${props.label}`)
  }

  /** @param {unknown} rate @param {Function} t */
  function rateValue(rate) {
    if (rate === null || typeof rate !== 'object') return null
    const source = /** @type {Record<string, any>} */ (rate)
    if (source.available === true && typeof source.value === 'number') return source.value
    return null
  }

  /** @param {unknown} rate @param {Function} t */
  function rateText(rate, t) {
    const value = rateValue(rate)
    if (value === null) return String(t('common.unavailable'))
    return `${(value * 100).toFixed(1)}%`
  }

  /** @param {number | null | undefined} value */
  function msText(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (value < 1000) return `${Math.round(value)} ms`
    return `${(value / 1000).toFixed(2)} s`
  }

  /**
   * Share of one cluster inside the failed calls of the window, rendered as a
   * bar with the exact numbers in its text alternative.
   * @param {{ count: number, total: number, t: Function }} props
   */
  function RatioBar(props) {
    const total = props.total > 0 ? props.total : 0
    const ratio = total === 0 ? 0 : Math.min(1, props.count / total)
    const percent = total === 0 ? '0' : (ratio * 100).toFixed(0)
    const label = props.t('tools.clusterShare', { count: props.count, percent })
    return h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '150px' } },
      h(
        'div',
        { className: 'acc-bar', role: 'img', 'aria-label': label, title: label, style: { flex: '1 1 auto' } },
        h('div', { className: 'acc-bar-fill is-danger', style: { width: `${Math.round(ratio * 100)}%` } }),
      ),
      h('span', { className: 'acc-muted', style: { fontVariantNumeric: 'tabular-nums' } }, `${percent}%`),
    )
  }

  /** Copy one block of evidence text; feedback is inline, not a toast. */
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
    const label = state === 'done' ? props.t('tools.copied') : state === 'failed' ? props.t('tools.copyFailed') : props.label || props.t('tools.copy')
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label, 'aria-live': 'polite' }, label)
  }

  /** @param {{ value: unknown, onOpen: Function, t: Function }} props */
  function SourceBadge(props) {
    const source = props.value || {}
    const tone = source.kind === 'mcp' ? 'info' : source.kind === 'global' ? 'neutral' : source.kind === 'scoped' ? 'warn' : 'neutral'
    const label = source.kind === 'mcp' ? `MCP${source.server ? ` · ${source.server}` : ''}` : source.kind === 'global' ? props.t('tools.sourceGlobal') : source.kind === 'scoped' ? props.t('tools.sourceScoped') : props.t('tools.sourceUnknown')
    return h(C.Badge, { tone, title: hostInline(source.basis, props.t) || undefined }, label)
  }

  /** @param {{ detail: any, t: Function, onClose: Function }} props */
  function DetailBody(props) {
    const { detail, t, onClose } = props
    const definition = detail.definition || {}
    const history = detail.history || {}
    const checks = detail.checks || {}
    const status = detail.status || {}
    const clusters = Array.isArray(history.errorClusters) ? history.errorClusters : []
    const samples = Array.isArray(history.failureSamples) ? history.failureSamples : []
    const agents = Array.isArray(detail.visibility && detail.visibility.agents) ? detail.visibility.agents : []
    const presets = Array.isArray(detail.visibility && detail.visibility.presets) ? detail.visibility.presets : []
    const parameters = detail.schema && detail.schema.parameters
    const outputSchema = detail.schema && detail.schema.outputSchema
    const issues = Array.isArray(definition.issues) ? definition.issues : []
    const failures = typeof history.failures === 'number' ? history.failures : 0
    const clusterMax = clusters.reduce((max, cluster) => Math.max(max, Number(cluster.count) || 0), 0)
    const schemaText = parameters === null || parameters === undefined ? '' : String(parameters.text || '')

    return h(
      'div',
      { style: STACK_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h(
          'div',
          { className: 'acc-row' },
          statusBadge(status.registered, t),
          statusBadge(status.visibleToCurrentAgent, t),
          statusBadge(status.called, t),
          h(SourceBadge, { value: detail.source, t }),
        ),
        h(C.Btn, { tone: 'ghost', onClick: onClose, title: t('tools.closeDetailHint') }, t('tools.closeDetail')),
      ),
      h(C.Notice, { tone: 'info' }, t('tools.probeNotice')),
      h('h4', { className: 'acc-section-title' }, t('tools.sectionStatus')),
      h(C.KeyValues, {
        items: [
          { label: t('tools.registeredWhere'), value: Array.isArray(detail.registeredWhere) && detail.registeredWhere.length > 0 ? detail.registeredWhere.join(', ') : '—' },
          {
            label: t('tools.visibilityBasis'),
            value: h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('span', null, hostInline(detail.visibility && detail.visibility.basis, t, 'tools.basisGeneric')),
              h(RawFold, { text: detail.visibility && detail.visibility.basis, t }),
            ),
          },
          { label: t('tools.conditional'), value: detail.conditional === true ? t('tools.conditionalTool') : detail.conditional === false ? t('tools.unconditionalTool') : t('common.unknown') },
        ],
      }),
      detail.visibility && detail.visibility.currentAgent && detail.visibility.currentAgent.available === false
        ? h(C.Notice, { tone: 'warn' }, `${t('tools.noAgent')} ${String(detail.visibility.currentAgent.reason || '')}`)
        : null,
      h('h4', { className: 'acc-section-title' }, t('tools.sectionDefinition')),
      definition.available === false
        ? h(C.Notice, { tone: 'warn' }, hostInline(definition.reason, t, 'tools.definitionUnavailable'), h(RawFold, { text: definition.reason, t }))
        : h(C.KeyValues, {
            items: [
              { label: t('tools.definitionComplete'), value: statusBadge(definition.definitionComplete === true ? 'yes' : 'no', t) },
              { label: t('tools.schemaParsable'), value: statusBadge(definition.schemaParsable === true ? 'yes' : 'no', t) },
              { label: t('tools.executablePresent'), value: statusBadge(definition.hasExecute === true ? 'yes' : 'no', t) },
              { label: t('tools.nameUnique'), value: statusBadge(checks.nameUnique === true ? 'yes' : checks.nameUnique === false ? 'no' : 'unknown', t) },
              { label: t('tools.parameterCount'), value: String(definition.parameterCount === undefined ? '—' : definition.parameterCount) },
              { label: t('tools.definitionTimeout'), value: definition.timeoutMs === null || definition.timeoutMs === undefined ? '—' : msText(definition.timeoutMs) },
              { label: t('tools.shadowedIn'), value: Array.isArray(checks.shadowedIn) && checks.shadowedIn.length > 0 ? checks.shadowedIn.join(', ') : t('common.none') },
            ],
          }),
      issues.length === 0
        ? h(C.Notice, { tone: 'success' }, t('tools.noIssues'))
        : h(C.Table, {
            columns: [
              { key: 'code', label: t('tools.issueCode'), render: (row) => h('span', { className: 'acc-mono' }, row.code) },
              {
                key: 'message',
                label: t('tools.issueMessage'),
                render: (row) =>
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h(C.Tip, { label: String(row.message || '') }, h('span', null, hostInline(row.message, t, `tools.issue.${row.code}`))),
                    h(RawFold, { text: row.message, t }),
                  ),
              },
            ],
            rows: issues,
            rowKey: 'code',
          }),
      h('h4', { className: 'acc-section-title' }, t('tools.sectionVisibility')),
      agents.length === 0
        ? h(C.Empty, { title: t('tools.noAgents'), hint: t('tools.noAgentsHint') })
        : h(C.Table, {
            columns: [
              {
                key: 'id',
                label: t('tools.agent'),
                render: (row) =>
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                    h('span', { className: 'acc-mono' }, String(row.id)),
                    h(
                      C.Tip,
                      { label: String(row.basis || '') },
                      h(
                        'span',
                        { className: 'acc-muted', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '180px' } },
                        row.visible === true
                          ? row.conditional === true ? t('tools.conditionalTool') : row.conditional === false ? t('tools.unconditionalTool') : t('common.unknown')
                          : String(row.basis || '—'),
                      ),
                    ),
                  ),
              },
              { key: 'visible', label: t('tools.visible'), render: (row) => (row.available === false ? h(C.Badge, { tone: 'warn', title: String(row.reason || '') }, t('common.unavailable')) : statusBadge(row.visible === true ? 'yes' : 'no', t)) },
            ],
            rows: agents,
            rowKey: 'id',
          }),
      presets.length === 0
        ? null
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-muted' }, `${t('tools.visibilityPresets')} · ${presets.length}`),
            h(C.Table, {
              columns: [
                { key: 'id', label: t('tools.preset'), render: (row) => h('span', { className: 'acc-mono' }, String(row.id)) },
                { key: 'visible', label: t('tools.visible'), render: (row) => (row.available === false ? h(C.Badge, { tone: 'warn', title: String(row.reason || '') }, t('common.unavailable')) : statusBadge(row.visible === true ? 'yes' : 'no', t)) },
              ],
              rows: presets,
              rowKey: 'id',
            }),
          ),
      h('h4', { className: 'acc-section-title' }, t('tools.sectionHistory')),
      history.available === false
        ? h(C.Notice, { tone: 'warn' }, `${t('tools.historyUnavailable')} ${hostInline(history.reason, t, 'tools.historyUnavailableReason')}`, h(RawFold, { text: history.reason, t }))
        : h(
            'div',
            { style: STACK_STYLE },
            h(C.KeyValues, {
              items: [
                { label: t('tools.calls'), value: String(history.calls) },
                { label: t('tools.successes'), value: String(history.successes) },
                { label: t('tools.failures'), value: String(history.failures) },
                { label: t('tools.unpaired'), value: h(C.Tip, { label: t('tools.unpairedHint') }, h('span', null, String(history.unpaired))) },
                { label: t('tools.successRate'), value: rateText(history.successRate, t) },
                { label: t('tools.lastCall'), value: history.lastCallAt ? ACC.fmt.dateTime(history.lastCallAt) : '—' },
                {
                  label: t('tools.duration'),
                  value: history.duration && history.duration.available === true ? `${t('tools.durationMedian')} ${msText(history.duration.medianMs)}` : String(t('common.unavailable')),
                },
              ],
            }),
            history.duration && history.duration.available === true
              ? h(
                  C.Notice,
                  { tone: 'info' },
                  `${t('tools.durationSamples')} ${history.duration.samples} · ${t('tools.durationAvg')} ${msText(history.duration.avgMs)} · ${t('tools.durationMax')} ${msText(history.duration.maxMs)}`,
                  h(RawFold, { text: history.duration.basis, t }),
                )
              : h(C.Notice, { tone: 'warn' }, String((history.duration && history.duration.reason) || t('tools.durationUnavailable'))),
            history.errorState && history.errorState.available === false
              ? h(C.Notice, { tone: 'info' }, `${t('tools.historyNoErrorState')} ${hostInline(history.errorState.reason, t, 'tools.errorStateReason')}`, h(RawFold, { text: history.errorState.reason, t }))
              : null,
          ),
      history.available === false
        ? null
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-row', style: { justifyContent: 'space-between' } },
              h('h4', { className: 'acc-section-title' }, t('tools.errorDistribution')),
              h('span', { className: 'acc-muted' }, t('tools.errorsTotal', { count: failures })),
            ),
            clusters.length === 0
              ? h(C.Notice, { tone: 'success' }, t('tools.noErrors'))
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px', fontSize: '11px' } },
                    h('span', { className: 'acc-muted', style: { flex: '1 1 auto' } }, t('tools.cluster')),
                    h('span', { className: 'acc-muted', style: { flex: '0 0 auto' } }, `${t('tools.clusterCount')} · ${t('tools.clusterShareLabel')}`),
                  ),
                  clusters.map((cluster) =>
                    h(
                      'div',
                      {
                        key: String(cluster.key),
                        style: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '6px 8px', border: '.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))', borderRadius: 'var(--dsw-radius-sm, 8px)' },
                      },
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'baseline', gap: '6px', minWidth: 0 } },
                        h(C.Tip, { label: String(cluster.key) }, h('span', { className: 'acc-mono', style: { ...CLAMP_STYLE, maxWidth: '150px' } }, String(cluster.key))),
                        h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, String(cluster.kind)),
                        h('span', { className: 'acc-grow' }),
                        h('span', { style: { fontVariantNumeric: 'tabular-nums', fontSize: '12px' } }, ACC.fmt.num(Number(cluster.count) || 0)),
                      ),
                      h(RatioBar, { count: Number(cluster.count) || 0, total: Math.max(failures, clusterMax), t }),
                      h(
                        'div',
                        { className: 'acc-muted', style: { fontSize: '11px', display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                        h('span', null, cluster.lastAt ? ACC.l10n.dateTime(cluster.lastAt, t) : '—'),
                        hostInline(cluster.example, t).length > 0
                          ? h(C.Tip, { label: String(cluster.example) }, h('span', { style: { ...CLAMP_STYLE, maxWidth: '210px' } }, hostInline(cluster.example, t)))
                          : null,
                        h(RawFold, { text: cluster.example, t }),
                      ),
                    ),
                  ),
                ),
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'space-between' } },
              h('h4', { className: 'acc-section-title' }, t('tools.failureSamples')),
              h(CopyButton, {
                text: samples.map((sample) => `${sample.at ? new Date(Number(sample.at)).toISOString() : ''}\t${sample.tool}\t${sample.summary}`).join('\n'),
                t,
                label: t('tools.copySamples'),
                ariaLabel: t('tools.copySamplesAria'),
              }),
            ),
            h(C.Notice, { tone: 'info' }, t('tools.redactionNote')),
            samples.length === 0
              ? h(C.Notice, { tone: 'info' }, t('tools.noSamples'))
              : h(C.Table, {
                  columns: [
                    {
                      key: 'at',
                      label: t('tools.sampleTime'),
                      render: (row) =>
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                          h('span', { style: { fontSize: '11px' } }, row.at ? ACC.l10n.dateTime(row.at, t) : '—'),
                          h('span', { className: 'acc-mono', style: { fontSize: '11px' } }, String(row.tool)),
                        ),
                    },
                    {
                      key: 'summary',
                      label: t('tools.sampleError'),
                      render: (row) =>
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          hostInline(row.summary, t).length > 0
                            ? h(C.Tip, { label: String(row.summary || '') }, h('span', { style: { maxWidth: '190px', display: 'inline-block' } }, hostInline(row.summary, t)))
                            : h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('tools.sampleFolded')),
                          h(RawFold, { text: row.summary, t }),
                        ),
                    },
                  ],
                  rows: samples,
                  rowKey: 'at',
                }),
          ),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h('h4', { className: 'acc-section-title' }, t('tools.schema')),
        parameters === null || parameters === undefined ? null : h(CopyButton, { text: schemaText, t, label: t('tools.copySchema') }),
      ),
      parameters === null || parameters === undefined
        ? h(C.Notice, { tone: 'warn' }, t('tools.schemaUnavailable'))
        : h(
            'div',
            { style: STACK_STYLE },
            h('div', { className: 'acc-muted' }, `${t('tools.parameters')} · ${parameters.bytes === undefined ? '' : ACC.fmt.bytes(parameters.bytes)}`),
            h(C.Code, { text: schemaText }),
            parameters.truncated ? h(C.Notice, { tone: 'warn' }, t('tools.schemaTruncated')) : null,
            outputSchema === null || outputSchema === undefined
              ? null
              : h('div', { style: STACK_STYLE }, h('div', { className: 'acc-muted' }, t('tools.outputSchema')), h(C.Code, { text: String(outputSchema.text || '') })),
          ),
    )
  }

  /** @param {{ t: Function }} props */
  function ToolsPage(props) {
    const t = props.t
    const [days, setDays] = ACC.useState(7)
    const [agentId, setAgentId] = ACC.useState('')
    const [search, setSearch] = ACC.useState('')
    const [sourceFilter, setSourceFilter] = ACC.useState('all')
    const [onlyIssues, setOnlyIssues] = ACC.useState(false)
    const [selected, setSelected] = ACC.useState('')
    const searchRef = ACC.useRef(null)

    // One-shot bypass flags: the first load may use the cache, an explicit
    // Refresh must see fresh host state.
    const forceList = ACC.useRef(false)
    const forceHistory = ACC.useRef(false)
    const forceDetail = ACC.useRef(false)
    // The page paints from the registry view, which answers in well under a
    // second; the history fold scans sessions and takes seconds, so it is a
    // second request whose result swaps in when it arrives. Both start at once,
    // so waiting for the history never delays the first paint.
    const list = ACC.useAsync((context) => {
      const refresh = forceList.current
      forceList.current = false
      return ACC.api('tools.list', { days, agentId: agentId.length > 0 ? agentId : undefined, includePresets: true, includeHistory: false, ...(refresh ? { refresh: true } : {}) }, context)
    }, [days, agentId])
    const historyLoad = ACC.useAsync((context) => {
      const refresh = forceHistory.current
      forceHistory.current = false
      return ACC.api('tools.list', { days, agentId: agentId.length > 0 ? agentId : undefined, includePresets: true, includeHistory: true, ...(refresh ? { refresh: true } : {}) }, context)
    }, [days, agentId])
    const detail = ACC.useAsync(
      (context) => {
        if (selected.length === 0) return Promise.resolve(null)
        const refresh = forceDetail.current
        forceDetail.current = false
        return ACC.api('tools.detail', { name: selected, days, agentId: agentId.length > 0 ? agentId : undefined, ...(refresh ? { refresh: true } : {}) }, context)
      },
      [selected, days, agentId],
    )

    // Escape closes the host Settings dialog. Local state (an open detail row or a
    // non-empty search) must consume the key first: a capture-phase listener runs
    // before the host's document-level handler, and stopPropagation keeps it from
    // reaching the dialog.
    ACC.useEffect(() => {
      // The host may close the Settings dialog from any of the three key events
      // at any level, so the whole Escape gesture is consumed here: keydown
      // decides whether the page owns it, keypress/keyup follow for the same
      // gesture so a later phase cannot reopen the dialog's close path.
      let ownedByPage = false
      const handler = (event) => {
        if (event.key !== 'Escape') return
        const input = searchRef.current
        if (event.type === 'keydown') {
          ownedByPage = selected !== '' || search !== '' || (input !== null && document.activeElement === input)
        }
        if (!ownedByPage) return
        event.preventDefault()
        event.stopPropagation()
        if (event.type !== 'keydown') return
        if (selected !== '') {
          setSelected('')
          return
        }
        if (search !== '') {
          setSearch('')
          return
        }
        if (input !== null) input.blur()
      }
      const types = ['keydown', 'keypress', 'keyup']
      for (const type of types) window.addEventListener(type, handler, true)
      return () => {
        for (const type of types) window.removeEventListener(type, handler, true)
      }
    }, [selected, search])
    ACC.useEffect(() => {
      const onKey = (event) => {
        if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
        const tag = event.target && event.target.tagName ? String(event.target.tagName).toLowerCase() : ''
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return
        event.preventDefault()
        if (searchRef.current) searchRef.current.focus()
      }
      document.addEventListener('keydown', onKey)
      return () => document.removeEventListener('keydown', onKey)
    }, [])

    if (list.status === 'loading') return h(C.Loading, { label: t('common.loading'), list: true })
    if (list.status === 'error') return h(C.ErrorBox, { error: list.error, onRetry: list.reload, label: t('tools.loadFailed') })
    const data = historyLoad.status === 'ready' ? historyLoad.data : list.data
    // A history failure keeps the registry view usable and says why.
    const historyPending = historyLoad.status === 'loading'
    if (data.available === false) {
      return h(C.Empty, {
        title: t('tools.registryUnavailable'),
        hint: String(data.reason || ''),
        action: h(C.Btn, { onClick: list.reload }, t('common.retry')),
      })
    }
    const registry = data.registry || {}
    const history = data.history || {}
    const items = Array.isArray(data.items) ? data.items : []
    const liveAgents = Array.isArray(registry.liveAgents) ? registry.liveAgents : []
    const hasFilters = search.length > 0 || sourceFilter !== 'all' || onlyIssues
    const filtered = items.filter((item) => {
      if (search.length > 0 && !String(item.name).toLowerCase().includes(search.toLowerCase())) return false
      if (sourceFilter !== 'all' && item.source && item.source.kind !== sourceFilter) return false
      if (onlyIssues) {
        const issues = item.checks && Array.isArray(item.checks.issues) ? item.checks.issues : []
        if (!issues.some((issue) => issue.code !== 'description_missing')) return false
      }
      return true
    })
    const registeredCount = items.filter((item) => item.status && item.status.registered === 'yes').length
    const visibleCount = items.filter((item) => item.status && item.status.visibleToCurrentAgent === 'yes').length
    const calledCount = items.filter((item) => item.status && item.status.called === 'yes').length
    const currentAgent = data.currentAgent && data.currentAgent.available === true ? String(data.currentAgent.id) : String((data.currentAgent && data.currentAgent.reason) || t('common.unavailable'))

    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        C.Card,
        {
          title: t('tools.listTitle'),
          subtitle: t('tools.subtitle'),
          actions: [h(C.Btn, {
            key: 'r',
            onClick: () => {
              forceList.current = true
              forceHistory.current = true
              if (selected.length > 0) forceDetail.current = true
              list.reload()
              historyLoad.reload()
              if (selected.length > 0) detail.reload()
            },
            ariaLabel: t('tools.refreshList'),
          }, t('common.refresh'))],
        },
        h(
          'div',
          { className: 'acc-row', 'aria-label': t('tools.registrySummary') },
          h(C.Badge, { tone: 'neutral' }, t('tools.registryBadge', { count: registry.globalCount === undefined ? '—' : registry.globalCount })),
          h(C.Badge, { tone: 'neutral' }, t('tools.liveAgentBadge', { count: liveAgents.length })),
          h(C.Badge, { tone: data.currentAgent && data.currentAgent.available === true ? 'info' : 'warn', title: String((data.currentAgent && data.currentAgent.reason) || '') }, `${t('tools.currentAgent')}: ${currentAgent}`),
          h(C.Badge, { tone: 'neutral' }, `${data.window ? String(data.window.days) : '—'} ${t('tools.daysUnit')}`),
          h(
            C.Badge,
            { tone: history.available === true ? (history.empty === true ? 'neutral' : 'success') : 'warn' },
            history.available === true
              ? `${t('tools.scanned')} ${history.scannedSessions}`
              : String(history.reason || t('common.unavailable')),
          ),
        ),
        h(
          C.Toolbar,
          { className: 'acc-row' },
          h('input', {
            ref: searchRef,
            className: 'acc-select',
            type: 'search',
            placeholder: t('tools.searchPlaceholder'),
            value: search,
            onChange: (event) => setSearch(event.target.value),
            onKeyDown: (event) => {
              if (event.key !== 'Escape') return
              // The page-level capture handler already clears the query; keep the
              // dialog open if it ever arrives here first.
              event.preventDefault()
            },
            'aria-label': t('tools.search'),
            style: { minWidth: '180px' },
          }),
          h(
            'select',
            { className: 'acc-select', value: sourceFilter, onChange: (event) => setSourceFilter(event.target.value), 'aria-label': t('tools.filterSource') },
            h('option', { value: 'all' }, t('tools.sourceAll')),
            h('option', { value: 'mcp' }, t('tools.sourceMcp')),
            h('option', { value: 'global' }, t('tools.sourceGlobal')),
            h('option', { value: 'scoped' }, t('tools.sourceScoped')),
            h('option', { value: 'unknown' }, t('tools.sourceUnknown')),
          ),
          h(
            'select',
            { className: 'acc-select', value: String(days), onChange: (event) => setDays(Number(event.target.value)), 'aria-label': t('tools.days') },
            h('option', { value: '7' }, t('tools.days7')),
            h('option', { value: '30' }, t('tools.days30')),
            h('option', { value: '90' }, t('tools.days90')),
          ),
          h(
            'select',
            { className: 'acc-select', value: agentId, onChange: (event) => setAgentId(event.target.value), 'aria-label': t('tools.agent'), title: t('tools.agent') },
            h('option', { value: '' }, t('tools.agentAuto')),
            liveAgents.map((agent) => h('option', { key: String(agent.id), value: String(agent.id) }, String(agent.id))),
          ),
          h(
            'label',
            { className: 'acc-row', style: { cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: onlyIssues, onChange: (event) => setOnlyIssues(event.target.checked) }),
            h('span', { className: 'acc-muted' }, t('tools.onlyIssues')),
          ),
          hasFilters
            ? h(C.Btn, { tone: 'ghost', onClick: () => { setSearch(''); setSourceFilter('all'); setOnlyIssues(false) } }, t('tools.clearFilters'))
            : null,
        ),
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between' } },
          h('span', { className: 'acc-muted' }, t('tools.resultsCount', { shown: filtered.length, total: items.length })),
          h(
            'span',
            { className: 'acc-muted' },
            t('tools.layersSummary', { registered: registeredCount, visible: visibleCount, called: calledCount }),
          ),
        ),
        h(InfoPanel, { t, items: [t('tools.statusLegend'), t('tools.probeNotice'), t('tools.hostNotesFold')] }),
        historyPending
          ? h(C.Loading, { label: t('tools.historyLoading'), list: true })
          : history.available === false
          ? h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('span', null, `${t('tools.historyUnavailable')} ${hostInline(history.reason, t, 'tools.historyUnavailableReason')}`),
              h(RawFold, { text: `${String(history.reason || '')}\n${String(history.hint || '')}`, t }),
            )
          : h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px' } },
              history.empty === true
                ? `${t('tools.historyEmpty')} - ${t('tools.scanned')} ${history.scannedSessions}`
                : `${t('tools.historyAvailable')} - ${t('tools.scanned')} ${history.scannedSessions} - ${t('tools.calls')} ${history.totals ? history.totals.calls : 0} - ${t('tools.failures')} ${history.totals ? history.totals.failures : 0}${history.truncated ? ` - ${t('tools.historyTruncated')}` : ''}`,
            ),
        filtered.length === 0
          ? h(C.Empty, {
              title: items.length === 0 ? t('tools.empty') : t('tools.filterEmpty'),
              hint: items.length === 0 ? t('tools.emptyHint') : t('tools.filterEmptyHint'),
              action: items.length === 0
                ? h(C.Btn, { onClick: list.reload }, t('common.retry'))
                : h(C.Btn, { onClick: () => { setSearch(''); setSourceFilter('all'); setOnlyIssues(false) } }, t('tools.clearFilters')),
            })
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column' } },
              filtered.map((row) => {
                const isOpen = row.name === selected
                const issues = row.checks && Array.isArray(row.checks.issues) ? row.checks.issues.filter((issue) => issue.code !== 'description_missing') : []
                return h(
                  'button',
                  {
                    key: row.name,
                    type: 'button',
                    'aria-expanded': isOpen,
                    'aria-label': `${isOpen ? t('tools.collapseDetail') : t('tools.expandDetail')}: ${row.name}`,
                    title: isOpen ? t('tools.collapseDetail') : t('tools.expandDetail'),
                    onClick: () => setSelected(isOpen ? '' : row.name),
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'stretch',
                      gap: '4px',
                      padding: '8px 10px',
                      border: 0,
                      borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
                      background: isOpen ? 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))' : 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      textAlign: 'left',
                      cursor: 'pointer',
                    },
                  },
                  h(
                    'span',
                    { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
                    h('span', { 'aria-hidden': 'true' }, isOpen ? '▾' : '▸'),
                    h('span', { className: 'acc-mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(row.name)),
                    h('span', { className: 'acc-grow' }),
                    issues.length > 0 ? h(C.Badge, { tone: 'warn', title: t('tools.issueCount') }, `${t('tools.issueCount')} ${issues.length}`) : null,
                    row.source ? h(SourceBadge, { value: row.source, t }) : null,
                  ),
                  h(
                    'span',
                    { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', paddingLeft: '18px' } },
                    h(layerBadge, { label: t('tools.registeredShort'), value: row.status.registered, t }),
                    h(layerBadge, { label: t('tools.visibleShort'), value: row.status.visibleToCurrentAgent, t }),
                    h(layerBadge, { label: t('tools.calledShort'), value: row.status.called, t }),
                    h(
                      'span',
                      { className: 'acc-muted', style: { fontSize: '11px' } },
                      row.history && row.history.available === true
                        ? `${t('tools.calls')} ${ACC.fmt.num(row.history.calls)} · ${t('tools.successRate')} ${rateText(row.history.successRate, t)}`
                        : t('tools.historyUnavailableShort'),
                    ),
                  ),
                )
              }),
            ),
        h(C.Truncated, { truncated: data.truncated === true, label: `${t('tools.truncatedList')} · ${t('tools.registryCount')} ${registry.globalCount === undefined ? '' : registry.globalCount}` }),
        h('div', { className: 'acc-muted' }, t('tools.selectHint')),
        Array.isArray(data.notes) && data.notes.length > 0
          ? h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('span', null, t('tools.hostNotesFold')),
              h(RawFold, { text: data.notes.join('\n'), t }),
            )
          : null,
      ),
      selected.length === 0
        ? null
        : h(
            C.Card,
            { title: `${t('tools.detailTitle')} · ${selected}`, actions: h(C.Btn, { tone: 'ghost', onClick: () => setSelected(''), title: t('tools.closeDetailHint') }, t('tools.closeDetail')) },
            detail.status === 'loading'
              ? h(C.Loading, { label: t('common.loading'), list: true })
              : detail.status === 'error'
                ? h(C.ErrorBox, { error: detail.error, onRetry: detail.reload, label: t('tools.detailFailed') })
                : detail.data === null
                  ? h(C.Empty, { title: t('tools.detailEmpty'), hint: t('tools.detailEmptyHint') })
                  : h(DetailBody, { detail: detail.data, t, onClose: () => setSelected('') }),
          ),
    )
  }

  ACC.registerPage({
    id: 'tools',
    titleKey: 'nav.tools',
    order: 20,
    group: 'insight',
    render: (props) => h(ToolsPage, props),
  })
})()
