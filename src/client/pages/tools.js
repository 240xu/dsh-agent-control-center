/* Tools page — read-only registry inventory with the three status layers
 * (registered / visible to the selected Agent / called in history). Every
 * unavailable block shows its reason; the page never runs a tool probe. */
(function toolsPage() {
  /* Layout only: the host scrolls the content column, so pages never take over
   * height/overflow. Colors/typography come from the shared acc-* classes. */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }

  /** @param {string} value @param {Function} t */
  function statusBadge(value, t) {
    const tone = value === 'yes' ? 'success' : value === 'no' ? 'neutral' : 'warn'
    const label = value === 'yes' ? t('tools.yes') : value === 'no' ? t('tools.no') : value === 'unknown' ? t('tools.unknown') : t('common.unavailable')
    return h(C.Badge, { tone, title: String(value) }, label)
  }

  /** @param {unknown} rate @param {Function} t */
  function rateText(rate, t) {
    if (rate === null || typeof rate !== 'object') return String(t('common.unknown'))
    const source = /** @type {Record<string, any>} */ (rate)
    if (source.available === true && typeof source.value === 'number') return `${(source.value * 100).toFixed(1)}%`
    return String(t('common.unavailable'))
  }

  /** @param {number | null | undefined} value */
  function msText(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (value < 1000) return `${Math.round(value)} ms`
    return `${(value / 1000).toFixed(2)} s`
  }

  /** @param {{ value: unknown, onOpen: Function, t: Function }} props */
  function SourceBadge(props) {
    const source = props.value || {}
    const tone = source.kind === 'mcp' ? 'info' : source.kind === 'global' ? 'neutral' : source.kind === 'scoped' ? 'warn' : 'neutral'
    const label = source.kind === 'mcp' ? `MCP${source.server ? ` · ${source.server}` : ''}` : source.kind === 'global' ? props.t('tools.sourceGlobal') : source.kind === 'scoped' ? props.t('tools.sourceScoped') : props.t('tools.sourceUnknown')
    return h(C.Badge, { tone, title: String(source.basis || '') }, label)
  }

  /** @param {{ detail: any, t: Function }} props */
  function DetailBody(props) {
    const { detail, t } = props
    const definition = detail.definition || {}
    const history = detail.history || {}
    const checks = detail.checks || {}
    const clusters = Array.isArray(history.errorClusters) ? history.errorClusters : []
    const samples = Array.isArray(history.failureSamples) ? history.failureSamples : []
    const agents = Array.isArray(detail.visibility && detail.visibility.agents) ? detail.visibility.agents : []
    const presets = Array.isArray(detail.visibility && detail.visibility.presets) ? detail.visibility.presets : []
    const parameters = detail.schema && detail.schema.parameters
    const outputSchema = detail.schema && detail.schema.outputSchema
    const issues = Array.isArray(definition.issues) ? definition.issues : []

    return h(
      'div',
      { style: PAGE_STYLE },
      h(C.Notice, { tone: 'info' }, t('tools.probeNotice')),
      h(
        C.Card,
        { title: t('tools.detailChecks') },
        definition.available === false
          ? h(C.Notice, { tone: 'warn' }, String(definition.reason || ''))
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
                { key: 'message', label: t('tools.issueMessage') },
              ],
              rows: issues,
              rowKey: 'code',
            }),
      ),
      h(
        C.Card,
        { title: t('tools.statusTitle') },
        h(C.KeyValues, {
          items: [
            { label: t('tools.registered'), value: statusBadge(detail.status.registered === 'yes' ? 'yes' : 'no', t) },
            { label: t('tools.registeredWhere'), value: Array.isArray(detail.registeredWhere) && detail.registeredWhere.length > 0 ? detail.registeredWhere.join(', ') : '—' },
            { label: t('tools.visible'), value: statusBadge(detail.status.visibleToCurrentAgent, t) },
            { label: t('tools.called'), value: statusBadge(detail.status.called, t) },
            { label: t('tools.source'), value: h(SourceBadge, { value: detail.source, t }) },
            { label: t('tools.visibilityBasis'), value: String((detail.visibility && detail.visibility.basis) || '') },
          ],
        }),
        detail.visibility && detail.visibility.currentAgent && detail.visibility.currentAgent.available === false
          ? h(C.Notice, { tone: 'warn' }, `${t('tools.noAgent')} ${String(detail.visibility.currentAgent.reason || '')}`)
          : null,
      ),
      h(
        C.Card,
        { title: t('tools.visibilityAgents') },
        agents.length === 0
          ? h(C.Empty, { title: t('tools.noAgents'), hint: t('tools.noAgentsHint') })
          : h(C.Table, {
              columns: [
                { key: 'id', label: t('tools.agent'), render: (row) => h('span', { className: 'acc-mono' }, String(row.id)) },
                { key: 'visible', label: t('tools.visible'), render: (row) => (row.available === false ? h(C.Badge, { tone: 'warn', title: String(row.reason || '') }, t('common.unavailable')) : statusBadge(row.visible === true ? 'yes' : 'no', t)) },
                { key: 'conditional', label: t('tools.conditional'), render: (row) => (row.visible === true ? (row.conditional === true ? t('tools.conditionalTool') : row.conditional === false ? t('tools.unconditionalTool') : t('common.unknown')) : '—') },
                { key: 'basis', label: t('common.detail'), render: (row) => String(row.basis || '') },
              ],
              rows: agents,
              rowKey: 'id',
            }),
      ),
      h(
        C.Card,
        { title: t('tools.visibilityPresets') },
        presets.length === 0
          ? h(C.Empty, { title: t('tools.noPresets') })
          : h(C.Table, {
              columns: [
                { key: 'id', label: t('tools.preset'), render: (row) => h('span', { className: 'acc-mono' }, String(row.id)) },
                { key: 'visible', label: t('tools.visible'), render: (row) => (row.available === false ? h(C.Badge, { tone: 'warn', title: String(row.reason || '') }, t('common.unavailable')) : statusBadge(row.visible === true ? 'yes' : 'no', t)) },
              ],
              rows: presets,
              rowKey: 'id',
            }),
      ),
      h(
        C.Card,
        { title: t('tools.history') },
        history.available === false
          ? h(C.Notice, { tone: 'warn' }, `${t('tools.historyUnavailable')} ${String(history.reason || '')}`)
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  { label: t('tools.calls'), value: String(history.calls) },
                  { label: t('tools.successes'), value: String(history.successes) },
                  { label: t('tools.failures'), value: String(history.failures) },
                  { label: t('tools.unpaired'), value: String(history.unpaired), title: t('tools.unpairedHint') },
                  { label: t('tools.successRate'), value: rateText(history.successRate, t) },
                  { label: t('tools.lastCall'), value: history.lastCallAt ? ACC.fmt.dateTime(history.lastCallAt) : '—' },
                  { label: t('tools.duration'), value: history.duration && history.duration.available === true ? `${t('tools.durationMedian')} ${msText(history.duration.medianMs)}` : String(t('common.unavailable')) },
                ],
              }),
              history.duration && history.duration.available === true
                ? h(C.Notice, { tone: 'info' }, `${t('tools.durationSamples')} ${history.duration.samples} · ${t('tools.durationAvg')} ${msText(history.duration.avgMs)} · ${t('tools.durationMax')} ${msText(history.duration.maxMs)} · ${String(history.duration.basis || '')}`)
                : h(C.Notice, { tone: 'warn' }, String((history.duration && history.duration.reason) || t('tools.durationUnavailable'))),
              history.errorState && history.errorState.available === false
                ? h(C.Notice, { tone: 'warn' }, String(history.errorState.reason || ''))
                : null,
              h('h4', { className: 'acc-card-title' }, t('tools.errorDistribution')),
              clusters.length === 0
                ? h(C.Notice, { tone: 'success' }, t('tools.noErrors'))
                : h(C.Table, {
                    columns: [
                      { key: 'key', label: t('tools.cluster'), render: (row) => h('span', { className: 'acc-mono' }, String(row.key)) },
                      { key: 'kind', label: t('tools.clusterKind'), render: (row) => String(row.kind) },
                      { key: 'count', label: t('tools.clusterCount'), align: 'right', render: (row) => String(row.count) },
                      { key: 'lastAt', label: t('tools.clusterLast'), render: (row) => (row.lastAt ? ACC.fmt.dateTime(row.lastAt) : '—') },
                      { key: 'example', label: t('tools.clusterExample') },
                    ],
                    rows: clusters,
                    rowKey: 'key',
                  }),
              h('h4', { className: 'acc-card-title' }, t('tools.failureSamples')),
              samples.length === 0
                ? h(C.Notice, { tone: 'info' }, t('tools.noSamples'))
                : h(C.Table, {
                    columns: [
                      { key: 'at', label: t('tools.sampleTime'), render: (row) => (row.at ? ACC.fmt.dateTime(row.at) : '—') },
                      { key: 'tool', label: t('tools.sampleTool'), render: (row) => h('span', { className: 'acc-mono' }, String(row.tool)) },
                      { key: 'summary', label: t('tools.sampleError') },
                    ],
                    rows: samples,
                    rowKey: 'at',
                  }),
            ),
      ),
      h(
        C.Card,
        { title: t('tools.schema') },
        parameters === null || parameters === undefined
          ? h(C.Notice, { tone: 'warn' }, t('tools.schemaUnavailable'))
          : h(
              'div',
              { style: STACK_STYLE },
              h('div', { className: 'acc-muted' }, `${t('tools.parameters')} · ${parameters.bytes === undefined ? '' : ACC.fmt.bytes(parameters.bytes)}`),
              h(C.Code, { text: String(parameters.text || '') }),
              parameters.truncated ? h(C.Notice, { tone: 'warn' }, t('tools.schemaTruncated')) : null,
              outputSchema === null || outputSchema === undefined
                ? null
                : h('div', { style: STACK_STYLE }, h('div', { className: 'acc-muted' }, t('tools.outputSchema')), h(C.Code, { text: String(outputSchema.text || '') })),
            ),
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

    const list = ACC.useAsync((context) => ACC.api('tools.list', { days, agentId: agentId.length > 0 ? agentId : undefined, includePresets: true }, context), [days, agentId])
    const detail = ACC.useAsync(
      (context) => (selected.length === 0 ? Promise.resolve(null) : ACC.api('tools.detail', { name: selected, days, agentId: agentId.length > 0 ? agentId : undefined }, context)),
      [selected, days, agentId],
    )

    if (list.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (list.status === 'error') return h(C.ErrorBox, { error: list.error, onRetry: list.reload, label: t('tools.loadFailed') })
    const data = list.data
    if (data.available === false) {
      return h(C.Empty, { title: t('tools.registryUnavailable'), hint: String(data.reason || '') })
    }
    const registry = data.registry || {}
    const history = data.history || {}
    const items = Array.isArray(data.items) ? data.items : []
    const liveAgents = Array.isArray(registry.liveAgents) ? registry.liveAgents : []
    const filtered = items.filter((item) => {
      if (search.length > 0 && !String(item.name).toLowerCase().includes(search.toLowerCase())) return false
      if (sourceFilter !== 'all' && item.source && item.source.kind !== sourceFilter) return false
      if (onlyIssues && item.checks && Array.isArray(item.checks.issues)) {
        if (!item.checks.issues.some((issue) => issue.code !== 'description_missing')) return false
      } else if (onlyIssues) {
        return false
      }
      return true
    })

    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        C.Card,
        {
          title: t('tools.title'),
          subtitle: t('tools.subtitle'),
          actions: h(C.Btn, { onClick: () => { list.reload(); detail.reload() } }, t('common.refresh')),
        },
        h(C.KeyValues, {
          items: [
            { label: t('tools.globalCount'), value: String(registry.globalCount === undefined ? '—' : registry.globalCount) },
            { label: t('tools.liveAgents'), value: String(liveAgents.length) },
            { label: t('tools.currentAgent'), value: data.currentAgent && data.currentAgent.available === true ? h('span', { className: 'acc-mono' }, String(data.currentAgent.id)) : String((data.currentAgent && data.currentAgent.reason) || t('common.unavailable')) },
            { label: t('tools.historyWindow'), value: `${data.window ? String(data.window.days) : '—'} ${t('tools.daysUnit')} · ${t('tools.historyScanned')} ${history.available === true ? String(history.scannedSessions) : '—'}` },
            { label: t('tools.historyStatus'), value: history.available === true ? t('tools.available') : String(history.reason || t('common.unavailable')) },
          ],
        }),
        h(C.Notice, { tone: 'info' }, t('tools.statusLegend')),
        history.available === false
          ? h(C.Notice, { tone: 'warn' }, `${t('tools.historyUnavailable')} ${String(history.reason || '')}${history.hint ? ` · ${history.hint}` : ''}`)
          : history.empty === true
            ? h(C.Notice, { tone: 'info' }, `${t('tools.historyEmpty')} · ${t('tools.scanned')} ${history.scannedSessions}`)
            : h(C.Notice, { tone: 'info' }, `${t('tools.historyAvailable')} · ${t('tools.scanned')} ${history.scannedSessions} · ${t('tools.calls')} ${history.totals ? history.totals.calls : 0} · ${t('tools.failures')} ${history.totals ? history.totals.failures : 0}${history.truncated ? ` · ${t('tools.historyTruncated')}` : ''}`),
      ),
      h(
        C.Card,
        { title: t('tools.listTitle') },
        h(
          C.Toolbar,
          null,
          h('input', {
            className: 'acc-select',
            type: 'search',
            placeholder: t('tools.searchPlaceholder'),
            value: search,
            onChange: (event) => setSearch(event.target.value),
            'aria-label': t('tools.search'),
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
            { className: 'acc-select', value: agentId, onChange: (event) => setAgentId(event.target.value), 'aria-label': t('tools.agent') },
            h('option', { value: '' }, t('tools.agentAuto')),
            liveAgents.map((agent) => h('option', { key: String(agent.id), value: String(agent.id) }, String(agent.id))),
          ),
          h(
            'label',
            { className: 'acc-row' },
            h('input', { type: 'checkbox', checked: onlyIssues, onChange: (event) => setOnlyIssues(event.target.checked) }),
            h('span', { className: 'acc-muted' }, t('tools.onlyIssues')),
          ),
        ),
        filtered.length === 0
          ? h(C.Empty, { title: items.length === 0 ? t('tools.empty') : t('tools.filterEmpty'), hint: items.length === 0 ? t('tools.emptyHint') : t('tools.filterEmptyHint') })
          : h(C.Table, {
              columns: [
                {
                  key: 'name',
                  label: t('tools.name'),
                  render: (row) =>
                    h(
                      'button',
                      { type: 'button', className: 'acc-btn acc-btn-ghost', onClick: () => setSelected(row.name === selected ? '' : row.name) },
                      h('span', { className: 'acc-mono' }, String(row.name)),
                    ),
                },
                { key: 'source', label: t('tools.source'), render: (row) => h(SourceBadge, { value: row.source, t }) },
                { key: 'registered', label: t('tools.registered'), render: (row) => statusBadge(row.status.registered, t) },
                { key: 'visible', label: t('tools.visible'), render: (row) => statusBadge(row.status.visibleToCurrentAgent, t) },
                { key: 'called', label: t('tools.called'), render: (row) => statusBadge(row.status.called, t) },
                { key: 'calls', label: t('tools.calls'), align: 'right', render: (row) => (row.history && row.history.available === true ? String(row.history.calls) : String(t('common.unavailable'))) },
                { key: 'rate', label: t('tools.successRate'), align: 'right', render: (row) => rateText(row.history ? row.history.successRate : null, t) },
                {
                  key: 'issues',
                  label: t('tools.issueCount'),
                  align: 'right',
                  render: (row) => {
                    const issues = row.checks && Array.isArray(row.checks.issues) ? row.checks.issues.filter((issue) => issue.code !== 'description_missing') : []
                    return issues.length === 0 ? '—' : String(issues.length)
                  },
                },
              ],
              rows: filtered,
              rowKey: 'name',
            }),
        h(C.Truncated, { truncated: data.truncated === true, label: `${t('tools.truncatedList')} · ${t('tools.registryCount')} ${registry.globalCount === undefined ? '' : registry.globalCount}` }),
        h('div', { className: 'acc-muted' }, t('tools.selectHint')),
        Array.isArray(data.notes) && data.notes.length > 0 ? h('ul', { className: 'acc-muted' }, data.notes.map((note, index) => h('li', { key: String(index) }, String(note)))) : null,
      ),
      selected.length === 0
        ? null
        : h(
            C.Card,
            { title: `${t('tools.detailTitle')} · ${selected}`, actions: h(C.Btn, { tone: 'ghost', onClick: () => setSelected('') }, t('common.close')) },
            detail.status === 'loading'
              ? h(C.Loading, { label: t('common.loading') })
              : detail.status === 'error'
                ? h(C.ErrorBox, { error: detail.error, onRetry: detail.reload, label: t('tools.detailFailed') })
                : detail.data === null
                  ? h(C.Empty, { title: t('tools.detailEmpty') })
                  : h(DetailBody, { detail: detail.data, t }),
          ),
    )
  }

  ACC.registerPage({
    id: 'tools',
    titleKey: 'nav.tools',
    order: 20,
    render: (props) => h(ToolsPage, props),
  })
})()
