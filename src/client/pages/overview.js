/* Overview page — the calm front door of the console.
 *
 * Three things, top to bottom:
 *   1. What needs attention (only real diagnostics / instruction issues), or a
 *      quiet "all good" line.
 *   2. Today's call count and token total, with a refresh action.
 *   3. Two shortcuts into the pages that do the work.
 * Environment and module state moved behind the "Technical details" disclosure;
 * the full checks live on the Diagnostics page. */
(function overviewPage() {
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }

  /** @param {string} state @param {Function} t */
  function stateLabel(state, t) {
    const key =
      state === 'FULL' ? 'common.stateFull'
        : state === 'PARTIAL' ? 'common.statePartial'
          : state === 'ALTERNATIVE' ? 'common.stateAlternative'
            : state === 'BLOCKED' ? 'common.stateBlocked'
              : state === 'DEFERRED' ? 'common.stateDeferred'
                : 'common.stateUnknown'
    return t(key)
  }

  /**
   * "Needs attention" strip: diagnostics errors/warnings and instruction-file
   * issues, each linking to the page that owns the fix.
   * @param {{ summary: any, t: Function, navigate: Function }} props
   */
  function AttentionArea(props) {
    const { summary, t, navigate } = props
    const diagnostics = summary.diagnostics && summary.diagnostics.available === true ? summary.diagnostics : null
    const agents = summary.agents && summary.agents.available === true ? summary.agents : null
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
    if (problems.length > 0) {
      return h(C.Notice, { tone: 'warn' }, h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, problems))
    }
    return h(
      'div',
      { className: 'acc-row', role: 'status' },
      h(C.Badge, { tone: 'success' }, t('overview.allGood')),
      h('span', { className: 'acc-muted' }, t('overview.allGoodHint')),
    )
  }

  /**
   * One line of today's numbers. A pending replay or an unavailable source
   * explains itself instead of showing a fabricated zero.
   * @param {{ usage: any, t: Function, reload: Function }} props
   */
  function TodayLine(props) {
    const { usage, t, reload } = props
    const data = usage !== null && typeof usage === 'object' ? usage : {}
    let text
    if (data.available === false) text = t('overview.todayUnavailable')
    else if (data.enabled === false) text = t('overview.usageOff')
    else if (data.pending === true) text = t('overview.todayPending')
    else {
      const calls = ACC.fmt.num(Number(data.calls ?? 0))
      const tokens = ACC.fmt.tokens ? ACC.fmt.tokens(Number(data.totalTokens ?? 0)) : String(Number(data.totalTokens ?? 0))
      text = t('overview.todayLine', { calls, tokens })
    }
    return h(
      'div',
      { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px' } },
      h('span', null, text),
      h(C.Btn, { tone: 'ghost', onClick: reload, title: t('overview.refreshAll'), ariaLabel: t('overview.refreshAll') }, t('common.refresh')),
    )
  }

  /**
   * Environment and module summary, folded away until asked for.
   * @param {{ summary: any, t: Function }} props
   */
  function TechDetails(props) {
    const { summary, t } = props
    const [open, setOpen] = useState(false)
    const environment = summary.environment || {}
    const modules = Array.isArray(summary.modules) ? summary.modules : []
    const degraded = modules.filter((entry) => entry.state !== 'FULL')
    const dshVersion = environment.dshVersion
      ? String(environment.dshVersion)
      : h(C.Tip, { label: String(environment.dshVersionReason || '') }, h('span', null, String(t('common.unknown'))))
    const moduleValue = degraded.length === 0
      ? t('overview.modulesReady', { ready: modules.length, total: modules.length })
      : `${t('overview.modulesReady', { ready: modules.length - degraded.length, total: modules.length })} · ${t('overview.modulesDegraded', { modules: degraded.map((entry) => `${entry.id} (${stateLabel(entry.state, t)})`).join(', ') })}`
    return h(
      C.Disclosure,
      { open, label: t('overview.techDetails'), hint: t('overview.techHint'), onToggle: () => setOpen(!open) },
      h(C.KeyValues, {
        items: [
          { label: t('overview.pluginVersion'), value: String(summary.pluginVersion || '') },
          { label: t('overview.dshVersion'), value: dshVersion },
          { label: t('overview.node'), value: String(environment.node || '') },
          { label: t('overview.platform'), value: String(environment.platform || '') },
          { label: t('overview.profile'), value: environment.profile ? String(environment.profile) : t('common.unknown') },
          { label: t('overview.modules'), value: moduleValue },
        ],
      }),
    )
  }

  /** @param {{ summary: any, t: Function, navigate: Function, reload: Function }} props */
  function OverviewBody(props) {
    const { summary, t, navigate, reload } = props
    const pageIds = new Set((Array.isArray(ACC.pages) ? ACC.pages : []).map((page) => page.id))
    return h(
      'div',
      { style: PAGE_STYLE },
      h(AttentionArea, { summary, t, navigate }),
      h(
        C.Card,
        { title: t('overview.today'), subtitle: t('overview.todayHint') },
        h(TodayLine, { usage: summary.usageToday, t, reload }),
        h(
          'div',
          { className: 'acc-row' },
          pageIds.has('agents')
            ? h(C.Btn, { tone: 'primary', onClick: () => navigate('agents') }, t('overview.editAgents'))
            : null,
          pageIds.has('diagnostics')
            ? h(C.Btn, { onClick: () => navigate('diagnostics') }, t('overview.openDiagnostics'))
            : null,
        ),
      ),
      h(TechDetails, { summary, t }),
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function OverviewPage(props) {
    const summary = ACC.useAsync((context) => ACC.api('overview.summary', {}, context), [])
    if (summary.status === 'loading') return h(C.Loading, { label: props.t('common.loading') })
    if (summary.status === 'error') {
      return h(C.ErrorBox, { error: /** @type {Error} */ (summary.error), onRetry: summary.reload, label: props.t('overview.failed') })
    }
    return h(OverviewBody, { summary: summary.data, t: props.t, navigate: props.navigate, reload: summary.reload })
  }

  ACC.registerPage({
    id: 'overview',
    titleKey: 'nav.overview',
    descriptionKey: 'nav.desc.overview',
    order: 10,
    render: (props) => h(OverviewPage, props),
  })
})()
