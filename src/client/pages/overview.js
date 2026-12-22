/* Overview page — the front door of the console.
 *
 * Information hierarchy, top to bottom:
 *   1. "Needs attention" strip (only when a module reports a real problem).
 *   2. Environment facts (identity of the running host).
 *   3. Key counts — each card is a button that opens the owning page; a count
 *      that cannot be read shows the reason, never a fabricated 0.
 *   4. Module status table — one row per module, with the exact detail and a
 *      button that opens that module's page.
 *
 * Layout only lives here: the settings column already scrolls, so the page
 * never claims height/overflow. */
(function overviewPage() {
  // Re-read while the usage replay is still folding; the interval used to be
  // referenced from usage.js's separate IIFE scope, which threw on first load.
  const PENDING_POLL_INTERVAL_MS = 2_000
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STAT_HINT_STYLE = { color: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary))', font: '12px/16px var(--dsw-font-family, sans-serif)' }
  const CLAMP_STYLE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }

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

  /** @param {string} state @param {Function} t */
  function stateLabel(state, t) {
    const key =
      state === 'FULL' ? 'common.stateFull'
        : state === 'PARTIAL' ? 'common.statePartial'
          : state === 'ALTERNATIVE' ? 'common.stateAlternative'
            : state === 'BLOCKED' ? 'common.stateBlocked'
              : state === 'DEFERRED' ? 'common.stateDeferred'
                : 'common.stateUnknown'
    return `${String(state)} · ${t(key)}`
  }

  /** @param {string} state */
  function stateTone(state) {
    if (state === 'FULL') return 'success'
    if (state === 'BLOCKED') return 'danger'
    if (state === 'PARTIAL' || state === 'ALTERNATIVE' || state === 'DEFERRED') return 'warn'
    return 'neutral'
  }

  /**
   * One clickable number. Unavailable sources show the reason instead of 0 and
   * the button still opens the owning page (which shows the full explanation).
   * @param {{ label: string, source: unknown, page?: string, pageTitle?: string, onOpen: Function, t: Function }} props
   */
  function StatCard(props) {
    const source = /** @type {Record<string, unknown> | null} */ (props.source)
    const available = source !== null && typeof source === 'object' && source.available === true
    const reason = source !== null && typeof source === 'object' ? String(source.reason || '') : ''
    const hint = source !== null && typeof source === 'object' ? String(source.hint || '') : ''
    const value = countText(source, props.t)
    const openLabel = props.pageTitle ? props.t('overview.openPage', { page: props.pageTitle }) : undefined
    // A count whose surface lives in another plugin (会话管理) has no console
    // page here; rendering it as a button would promise a navigation that
    // silently does nothing.
    const element = props.onOpen === undefined ? 'div' : 'button'
    const interactive = props.onOpen === undefined ? {} : { type: 'button', onClick: props.onOpen }
    return h(
      element,
      {
        ...interactive,
        className: `acc-card acc-stat${available ? '' : ' acc-stat-unavailable'}`,
        title: available ? openLabel : `${reason}${hint ? ` · ${hint}` : ''}`,
        'aria-label': `${props.label}: ${value}${available ? '' : ` (${props.t('common.unavailable')}: ${reason})`}${openLabel ? ` - ${openLabel}` : ''}`,
      },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value' }, value),
      available
        ? h('span', { style: STAT_HINT_STYLE }, openLabel || '')
        : h('span', { className: 'acc-stat-reason', title: reason }, reason || props.t('common.unavailable')),
    )
  }

  /** Small badge row used for the state distribution. @param {{ counts: Record<string, number>, t: Function }} props */
  function StateSummary(props) {
    const order = ['FULL', 'PARTIAL', 'ALTERNATIVE', 'DEFERRED', 'BLOCKED', 'UNKNOWN']
    const entries = order.filter((state) => (props.counts[state] || 0) > 0)
    if (entries.length === 0) return null
    return h(
      'div',
      { className: 'acc-row', 'aria-label': props.t('overview.modulesSummary') },
      entries.map((state) =>
        h(C.Badge, { key: state, tone: stateTone(state), title: stateLabel(state, props.t) }, `${state} × ${props.counts[state]}`),
      ),
    )
  }

  /**
   * "Needs attention" row: diagnostics errors/warnings and instruction-file
   * issues, each linking to the page that owns the fix. Renders nothing when
   * everything is clean, so the strip never becomes decoration.
   * @param {{ summary: any, t: Function, navigate: Function }} props
   */
  function AttentionStrip(props) {
    const { summary, t, navigate } = props
    const diagnostics = summary.diagnostics && summary.diagnostics.available === true ? summary.diagnostics : null
    const agents = summary.agents && summary.agents.available === true ? summary.agents : null
    const usage = summary.usageToday && summary.usageToday.available === true ? summary.usageToday : null
    const problems = []
    if (diagnostics !== null && (diagnostics.error > 0 || diagnostics.warn > 0)) {
      problems.push(
        h(
          'div',
          { key: 'diag', className: 'acc-row' },
          h(C.Badge, { tone: diagnostics.error > 0 ? 'danger' : 'warn' }, t('overview.attentionDiagnostics', { errors: diagnostics.error, warnings: diagnostics.warn })),
          h(C.Btn, { tone: 'ghost', onClick: () => navigate('diagnostics'), ariaLabel: t('overview.attentionDiagnosticsCta') }, t('overview.viewDiagnostics')),
        ),
      )
    }
    const issueErrors = agents !== null && agents.issues ? agents.issues.error : 0
    const issueWarnings = agents !== null && agents.issues ? agents.issues.warn : 0
    if (issueErrors > 0 || issueWarnings > 0) {
      problems.push(
        h(
          'div',
          { key: 'agents', className: 'acc-row' },
          h(C.Badge, { tone: issueErrors > 0 ? 'danger' : 'warn' }, t('overview.attentionAgents', { errors: issueErrors, warnings: issueWarnings })),
          h(C.Btn, { tone: 'ghost', onClick: () => navigate('agents') }, t('overview.viewAgents')),
        ),
      )
    }
    if (usage !== null && usage.enabled === false) {
      problems.push(
        h(
          'div',
          { key: 'usage', className: 'acc-row' },
          h(C.Badge, { tone: 'warn' }, t('overview.attentionUsageOff')),
          // 使用统计的门在「设置 → 使用统计」，控制台里不再有它的页面。
          h('span', { className: 'acc-muted' }, t('overview.usageOffHint')),
        ),
      )
    }
    if (problems.length === 0) return null
    return h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, problems))
  }

  /** @param {{ usage: any, t: Function }} args @returns {string} */
  function overviewPendingText(usage, t) {
    const progress = usage && usage.replay && usage.replay.progress && typeof usage.replay.progress === 'object' ? usage.replay.progress : null
    const total = progress && Number.isFinite(progress.total) ? progress.total : 0
    const scanned = progress && Number.isFinite(progress.scanned) ? progress.scanned : 0
    return total > 0 ? t('usage.pendingProgress', { scanned, total }) : t('usage.pendingProgressUnknown')
  }

  /** @param {{ summary: any, t: Function, navigate: Function, reload: Function }} props */
  function OverviewBody(props) {
    const { summary, t, navigate, reload } = props
    const environment = summary.environment || {}
    const counts = summary.counts || {}
    const usage = summary.usageToday || {}
    const agents = summary.agents && summary.agents.available === true ? summary.agents : null
    const modules = Array.isArray(summary.modules) ? summary.modules : []
    const pageIds = new Set((Array.isArray(ACC.pages) ? ACC.pages : []).map((page) => page.id))
    const capabilities = summary.capabilities || { present: 0, total: 0, missing: [] }
    const missing = Array.isArray(capabilities.missing) ? capabilities.missing : []
    const stateCounts = {}
    for (const entry of modules) stateCounts[entry.state] = (stateCounts[entry.state] || 0) + 1
    const capabilityRatio = capabilities.total > 0 ? capabilities.present / capabilities.total : 0
    const instructions = agents === null
      ? { available: false, reason: /** @type {any} */ (summary.agents || {}).reason }
      : { available: true, value: agents.files ? agents.files.total : 0 }
    const generatedAt = summary.generatedAt ? ACC.fmt.dateTime(summary.generatedAt) : ''

    const statCards = [
      { key: 'sessions', label: t('overview.sessions'), source: counts.sessions },
      { key: 'tools', label: t('overview.tools'), source: counts.tools, page: 'tools' },
      { key: 'presets', label: t('overview.presets'), source: counts.presets, page: 'meta' },
      {
        key: 'calls',
        label: t('overview.todayCalls'),
        source: usage && usage.available === true && usage.pending === true
          ? { available: false, reason: overviewPendingText(usage, t) }
          : usage && usage.available === true
            ? { available: true, value: usage.calls }
            : usage,
        page: 'usage',
      },
      { key: 'backups', label: t('overview.backups'), source: summary.counters && summary.counters.backups, page: 'agents' },
      { key: 'instructions', label: t('overview.instructions'), source: instructions, page: 'agents' },
    ]

    return h(
      'div',
      { style: PAGE_STYLE },
      h(AttentionStrip, { summary, t, navigate }),
      h(
        C.Card,
        {
          title: t('overview.environment'),
          subtitle: `${String(environment.platform || '')} · Node ${String(environment.node || '')}`,
          actions: [
            generatedAt ? h('span', { key: 'at', className: 'acc-muted' }, t('overview.generatedAt', { time: generatedAt })) : null,
            h(C.Btn, { key: 'refresh', onClick: reload, title: t('overview.refreshAll'), ariaLabel: t('overview.refreshAll') }, t('common.refresh')),
          ],
        },
        h(C.KeyValues, {
          items: [
            { label: t('overview.pluginVersion'), value: String(summary.pluginVersion || '') },
            {
              label: t('overview.dshVersion'),
              value: environment.dshVersion
                ? String(environment.dshVersion)
                : h(C.Tip, { label: String(environment.dshVersionReason || '') }, h('span', null, String(t('common.unknown')))),
            },
            { label: t('overview.node'), value: String(environment.node || '') },
            { label: t('overview.platform'), value: String(environment.platform || '') },
            { label: t('overview.profile'), value: environment.profile ? String(environment.profile) : t('common.unknown') },
            { label: t('overview.cwd'), value: h('span', { className: 'acc-mono' }, String(environment.cwd || '')) },
            { label: t('overview.storage'), value: h('span', { className: 'acc-mono' }, String(environment.storageRoot || '')) },
            {
              label: t('overview.capabilities'),
              value: h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h(
                  C.Tip,
                  { label: missing.length > 0 ? `${t('overview.missing')}: ${missing.join(', ')}` : t('common.none') },
                  h('span', null, t('overview.capabilitiesValue', { present: capabilities.present, total: capabilities.total })),
                ),
                h(
                  'div',
                  {
                    className: 'acc-bar',
                    role: 'img',
                    'aria-label': t('overview.capabilitiesValue', { present: capabilities.present, total: capabilities.total }),
                    style: { maxWidth: '240px' },
                  },
                  h('div', { className: 'acc-bar-fill', style: { width: `${Math.round(capabilityRatio * 100)}%` } }),
                ),
              ),
            },
            {
              label: t('overview.missing'),
              value: missing.length === 0 ? t('common.none') : h(C.Tip, { label: missing.join(', ') }, h('span', { className: 'acc-mono' }, missing.join(', '))),
            },
          ],
        }),
      ),
      h(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'aria-label': t('overview.countsGroup') },
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between' } },
          h('h3', { className: 'acc-section-title' }, t('overview.countsGroup')),
          h('span', { className: 'acc-muted' }, t('overview.countsHint')),
        ),
        h(
          'div',
          { className: 'acc-stat-grid' },
          statCards.map((card) =>
            h(StatCard, {
              key: card.key,
              label: card.label,
              source: card.source,
              ...(card.page === undefined ? {} : { pageTitle: t(`nav.${card.page}`), onOpen: () => navigate(card.page) }),
              t,
            }),
          ),
        ),
      ),
      h(
        C.Card,
        {
          title: t('overview.modules'),
          subtitle: t('overview.modulesHint'),
          actions: h(StateSummary, { counts: stateCounts, t }),
        },
        /* Three columns only: the settings column is ~360px wide, so the method
         * count and the state detail ride along as a second line instead of
         * forcing a horizontal scrollbar. */
        h(C.Table, {
          columns: [
            {
              key: 'id',
              label: t('overview.module'),
              render: (row) =>
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 } },
                  h('span', null, t(row.titleKey)),
                  h(
                    'span',
                    { className: 'acc-muted', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '180px' }, title: String(row.detail || '') },
                    t('overview.methodsValue', { count: row.methodCount }),
                  ),
                  row.detail ? h('span', { style: { fontSize: '11px', color: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))' } }, ACC.l10n.host(`overview.moduleDetail.${row.id}`, row.detail)) : null,
                  row.detail ? ACC.l10n.raw(t('overview.rawHostText'), row.detail) : null,
                ),
            },
            {
              key: 'state',
              label: t('overview.state'),
              render: (row) => h(C.Badge, { tone: stateTone(row.state), title: String(row.detail || '') }, stateLabel(row.state, t)),
            },
            {
              key: 'open',
              label: '',
              align: 'right',
              render: (row) => (pageIds.has(row.id)
                ? h(
                    C.Btn,
                    {
                      tone: 'ghost',
                      onClick: () => navigate(row.id),
                      title: t('overview.openPage', { page: t(row.titleKey) }),
                      ariaLabel: t('overview.openPage', { page: t(row.titleKey) }),
                    },
                    t('overview.open'),
                  )
                : null),
            },
          ],
          rows: modules,
          rowKey: 'id',
          empty: h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint'), action: h(C.Btn, { onClick: reload }, t('common.refresh')) }),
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
    // The first usage pass takes seconds on a large corpus; overview answers
    // `pending`, so keep re-reading until the numbers are final.
    ACC.useEffect(() => {
      const usage = summary.status === 'ready' && summary.data ? summary.data.usageToday : null
      if (usage === null || typeof usage !== 'object' || usage.pending !== true) return undefined
      const timer = setTimeout(() => summary.reload(), PENDING_POLL_INTERVAL_MS)
      return () => clearTimeout(timer)
    }, [summary.status, summary.data])
    if (summary.status === 'loading') return h(C.Loading, { label: props.t('common.loading') })
    if (summary.status === 'error') {
      return h(C.ErrorBox, { error: /** @type {Error} */ (summary.error), onRetry: summary.reload, label: props.t('overview.failed') })
    }
    return h(OverviewBody, { summary: summary.data, t: props.t, navigate: props.navigate, reload: summary.reload })
  }

  ACC.registerPage({
    id: 'overview',
    titleKey: 'nav.overview',
    order: 10,
    group: 'insight',
    render: (props) => h(OverviewPage, props),
  })
})()
