/* Overview page — the reference implementation every other page copies.
 * It shows environment facts, one number per data source with an explicit
 * "unavailable + reason" state, and shortcut cards that navigate internally. */
(function overviewPage() {
  /**
   * @param {unknown} source
   * @param {(key: string, values?: Record<string, string | number>) => string} t
   * @returns {string}
   */
  function countText(source, t) {
    if (source === null || typeof source !== 'object') return String(t('common.unknown'))
    const value = /** @type {Record<string, unknown>} */ (source)
    if (value.available === true && typeof value.value === 'number') return ACC.fmt.num(value.value)
    return String(t('common.unavailable'))
  }

  /**
   * @param {{ label: string, source: unknown, onOpen?: Function, t: Function }} props
   */
  function StatCard(props) {
    const source = /** @type {Record<string, unknown> | null} */ (props.source)
    const available = source !== null && source.available === true
    return h(
      'button',
      {
        type: 'button',
        className: `acc-card acc-stat${available ? '' : ' acc-stat-unavailable'}`,
        onClick: props.onOpen,
        title: available ? undefined : String((source && (source.hint || source.reason)) || ''),
      },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value' }, countText(source, props.t)),
      available ? null : h('span', { className: 'acc-stat-reason' }, String((source && source.reason) || props.t('common.unavailable'))),
    )
  }

  /** @param {{ summary: any, t: Function, navigate: Function }} props */
  function OverviewBody(props) {
    const { summary, t, navigate } = props
    const environment = summary.environment || {}
    const counts = summary.counts || {}
    const usage = summary.usageToday || {}
    const modules = Array.isArray(summary.modules) ? summary.modules : []
    const capabilities = summary.capabilities || { present: 0, total: 0, missing: [] }

    return h(
      'div',
      { className: 'acc-content-inner' },
      h(
        C.Card,
        { title: t('overview.environment') },
        h(C.KeyValues, {
          items: [
            { label: t('overview.pluginVersion'), value: String(summary.pluginVersion || '') },
            { label: t('overview.dshVersion'), value: environment.dshVersion ? String(environment.dshVersion) : String(environment.dshVersionReason || t('common.unknown')) },
            { label: t('overview.node'), value: String(environment.node || '') },
            { label: t('overview.platform'), value: String(environment.platform || '') },
            { label: t('overview.profile'), value: environment.profile ? String(environment.profile) : t('common.unknown') },
            { label: t('overview.cwd'), value: h('span', { className: 'acc-mono' }, String(environment.cwd || '')) },
            { label: t('overview.storage'), value: h('span', { className: 'acc-mono' }, String(environment.storageRoot || '')) },
            { label: t('overview.capabilities'), value: `${capabilities.present}/${capabilities.total}${capabilities.missing.length > 0 ? `（${t('overview.missing')}: ${capabilities.missing.join(', ')}）` : ''}` },
          ],
        }),
      ),
      h(
        'div',
        { className: 'acc-stat-grid' },
        h(StatCard, { label: t('overview.sessions'), source: counts.sessions, onOpen: () => navigate('sessions'), t }),
        h(StatCard, { label: t('overview.tools'), source: counts.tools, onOpen: () => navigate('tools'), t }),
        h(StatCard, { label: t('overview.presets'), source: counts.presets, onOpen: () => navigate('meta'), t }),
        h(StatCard, {
          label: t('overview.todayCalls'),
          source: usage && usage.available === true ? { available: true, value: usage.calls } : usage,
          onOpen: () => navigate('usage'),
          t,
        }),
        h(StatCard, { label: t('overview.backups'), source: summary.counters && summary.counters.backups, onOpen: () => navigate('agents'), t }),
      ),
      h(
        C.Card,
        { title: t('overview.modules'), subtitle: t('overview.modulesHint') },
        h(C.Table, {
          columns: [
            { key: 'id', label: t('overview.module'), render: (row) => t(row.titleKey) },
            { key: 'state', label: t('overview.state'), render: (row) => h(C.Badge, { tone: row.state === 'FULL' ? 'success' : row.state === 'BLOCKED' ? 'danger' : 'warn', title: row.detail }, row.state) },
            { key: 'methods', label: t('overview.methods'), align: 'right', render: (row) => String(row.methodCount) },
            { key: 'detail', label: t('common.detail'), render: (row) => (row.detail ? String(row.detail) : '—') },
          ],
          rows: modules,
          empty: h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') }),
        }),
      ),
      usage && usage.available === false
        ? h(C.Notice, { tone: 'warn' }, `${t('overview.usageUnavailable')} ${String(usage.reason || '')}`)
        : null,
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function OverviewPage(props) {
    const summary = ACC.useAsync((context) => ACC.api('overview.summary', {}, context), [])
    if (summary.status === 'loading') return h(C.Loading, { label: props.t('common.loading') })
    if (summary.status === 'error') return h(C.ErrorBox, { error: /** @type {Error} */ (summary.error), onRetry: summary.reload, label: props.t('overview.failed') })
    return h(OverviewBody, { summary: summary.data, t: props.t, navigate: props.navigate })
  }

  ACC.registerPage({
    id: 'overview',
    titleKey: 'nav.overview',
    order: 10,
    render: (props) => h(OverviewPage, props),
  })
})()
